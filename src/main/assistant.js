/**
 * DeviceOn 模式的對話邏輯：
 *  - 數量／狀態／哪台有問題：直接用監控快取回答（不經過 LLM，秒回）
 *  - 其他輸入：交給 OpenClaw 的 pet-deviceon agent
 *
 * 寵物這邊「不做」任何確認：要動設備時 agent 會呼叫 confirm_action，
 * 由 deviceon-confirm-gate plugin 發出核准請求，寵物的 ApprovalWatcher 彈出確認卡片。
 *
 * agent 的 AGENTS.md 規定回覆第一行是結論（已解決／未解決／需要人工），這裡據此判斷結果。
 */

const { chat } = require('./openclaw/gateway');
const { TraceTail, sessionKeyFor } = require('./openclaw/trace');
const { inspectServers } = require('./deviceon/mcp-client');
const { issuePrompt } = require('./issue-prompt');

const HELP = [
  '我可以幫你：',
  '• 目前連接幾台設備？／哪台有問題？／設備狀態怎麼樣？（我直接回答）',
  '• 幫我看一下 <設備> 最近是不是怪怪的',
  '• 幫我處理 <設備>',
  '• <設備> 的程式卡住了／幫 <設備> 截圖／記憶體超過 85% 通知我',
  '',
  '要動到設備的操作，我會先跳出確認卡片，你按「允許」才會執行。',
  '',
  '指令：',
  '• /mcp：列出已安裝的 MCP server 與工具',
  '• /mcp <server>：列出該 server 每個工具的說明',
  '• /help：顯示這段說明',
].join('\n');

function classify(text) {
  const first = String(text).trim().split('\n')[0].replace(/[*#>\s]/g, '');
  if (/^(已解決|已完成|已處理|已建立|已刪除|已設定|處理完成|完成)/.test(first)) return 'success';
  if (/^(未解決|需要人工|失敗|處理失敗|無法)/.test(first)) return 'fail';
  if (/^(未執行|已停止|已取消)/.test(first)) return 'cancelled';
  return 'info';
}

const DEFAULT_SUGGESTIONS = ['目前連接幾台設備？', '哪台有問題？', '設備狀態怎麼樣？', '說明'];
const MAX_SUGGESTIONS = 4;
const NEXT_HEAD = /^\s*(?:[*_#>]+\s*)?[\[【]?\s*下一步(?:建議)?\s*[\]】]?\s*[:：]?\s*(?:[*_]+)?\s*$/;
const BULLET = /^\s*(?:[-*•‧]|\d+[.)、])\s+/;

/**
 * 從 agent 回覆拆出最後的「[下一步]」清單（AGENTS.md 規定的格式）。
 * 回傳 { text: 拿掉清單後的內容, suggestions: [...] }；找不到就原樣回傳。
 */
function extractSuggestions(raw) {
  const lines = String(raw || '').split('\n');
  let head = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (NEXT_HEAD.test(lines[i])) {
      head = i;
      break;
    }
  }
  if (head < 0) return { text: String(raw || ''), suggestions: [] };
  const suggestions = [];
  for (const line of lines.slice(head + 1)) {
    if (/^\s*(```)?\s*$/.test(line)) continue;
    if (!BULLET.test(line)) break;
    suggestions.push(line.replace(BULLET, ''));
  }
  if (!suggestions.length) return { text: String(raw || ''), suggestions: [] };
  // 清單前若包著 ``` 一起拿掉
  let cut = head;
  while (cut > 0 && /^\s*(```\w*)?\s*$/.test(lines[cut - 1])) cut -= 1;
  return { text: lines.slice(0, cut).join('\n').trimEnd(), suggestions: cleanSuggestions(suggestions) };
}

/** 去掉 markdown、引號、過長與重複，最多 4 個 */
function cleanSuggestions(list) {
  const out = [];
  for (let s of list) {
    s = String(s || '').replace(/[*`]/g, '').replace(/^[「"']+|[」"']+$/g, '').trim();
    if (!s || s.length > 60 || out.includes(s)) continue;
    out.push(s);
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

/** 補救按鈕送出的指令：請 agent 用剛剛的 confirm_token 呼叫 confirm_action（還是要使用者在卡片上按允許） */
const CONFIRM_PROMPT = '請直接呼叫 confirm_action 執行剛剛準備的動作（token 過期就重新 request）';

/**
 * agent 有時只呼叫 request_* 就停下來（回「已準備，尚未執行」），沒有接 confirm_action，
 * 所以不會彈出確認卡片。從處理過程找出這種情況：最後一個成功的 request_* 之後沒有 confirm_action。
 * 回傳 { tool, expiresAt } 或 null。
 */
function pendingRequest(trace) {
  let pending = null;
  for (const r of trace || []) {
    const tool = String(r.tool || '');
    if (/(^|__)confirm_action$/.test(tool)) pending = null;
    else if (r.t === 'end' && r.ok && /(^|__)request_\w+$/.test(tool)) {
      let ttl = 300;
      try {
        ttl = Number(JSON.parse(r.result).expires_in_sec) || ttl;
      } catch {}
      pending = { tool: tool.replace(/^.*__/, ''), expiresAt: (Number(r.at) || Date.now()) + ttl * 1000, prompt: CONFIRM_PROMPT };
    }
  }
  return pending;
}

class Assistant {
  constructor(provider, cfg) {
    this.p = provider;
    this.oc = cfg.openclaw;
    this.newSession();
  }

  newSession() {
    this.session = `${this.oc.sessionPrefix}:${Date.now()}`;
  }

  /** onStep(record)：處理過程中每一步 MCP 工具呼叫的即時紀錄 */
  async handle(input, onStep) {
    const res = await this._handle(input, onStep);
    res.suggestions = await this.suggestionsFor(res);
    return res;
  }

  async _handle(input, onStep) {
    const t = String(input || '').trim();
    if (!t) return { type: 'text', text: '請輸入問題，或點下面的快捷問題。' };

    if (t.startsWith('/')) return this.command(t);
    if (/^(說明|help|你會什麼|怎麼用)/i.test(t)) return { type: 'text', text: HELP };
    if (/^(幾台|目前連接幾台|有幾台|多少台)/.test(t) || /^目前連接幾台設備/.test(t)) return this.countText();
    if (/^(哪台有問題|有哪些異常|哪台異常)/.test(t)) return this.issuesText();
    if (/^(設備狀態怎麼樣|狀態總覽)/.test(t)) return this.statusText();

    const device = this.p.findDeviceInText(t);
    const started = Date.now();
    const tail = new TraceTail(sessionKeyFor(this.oc.agent, this.session), onStep).start();
    let text;
    try {
      text = await chat({ agent: this.oc.agent, user: this.session, text: t, timeoutMs: this.oc.timeoutSec * 1000 });
    } catch (err) {
      err.trace = tail.stop();
      throw err;
    }
    const parsed = extractSuggestions(text);
    const trace = tail.stop();
    return {
      type: 'agent',
      text: parsed.text,
      agentSuggestions: parsed.suggestions,
      trace,
      pendingRequest: pendingRequest(trace),
      outcome: classify(text),
      deviceName: device?.name,
      elapsedMs: Date.now() - started,
    };
  }

  /**
   * 每次回覆後給 3~4 個下一步，第一個最重要（Tab 會帶入它）。
   * agent 有附「[下一步]」就用它的，不夠再依目前的提醒、提到的設備補上。
   */
  async suggestionsFor(res) {
    const list = [...(res.agentSuggestions || [])];
    delete res.agentSuggestions;
    let issues = [];
    try {
      issues = [...this.p.issues.values()];
    } catch {}
    const fix = issuePrompt;
    const name = res.deviceName;

    if (res.type === 'agent') {
      if (res.pendingRequest) list.unshift(CONFIRM_PROMPT);
      if (name && res.outcome === 'fail') list.push(`幫我看一下 ${name} 最近是不是怪怪的`, `幫 ${name} 截圖`);
      else if (name) list.push(`${name} 現在狀況如何？`, `幫 ${name} 截圖`);
      issues.filter((i) => i.deviceName !== name).slice(0, 2).forEach((i) => list.push(fix(i)));
    } else if (res.kind === 'issues') {
      issues.slice(0, 2).forEach((i) => list.push(fix(i)));
      if (issues[0]) list.push(`幫我看一下 ${issues[0].deviceName} 最近是不是怪怪的`);
      list.push('設備狀態怎麼樣？');
    } else if (res.kind === 'count') {
      if (issues[0]) list.push(fix(issues[0]));
      list.push('哪台有問題？', '設備狀態怎麼樣？', '列出所有離線設備');
    } else if (res.kind === 'status') {
      if (issues[0]) list.push(fix(issues[0]));
      (res.onlineNames || []).slice(0, 2).forEach((n) => list.push(`${n} 現在狀況如何？`));
      list.push('哪台有問題？', '檢查哪些設備有可用的 OTA 更新');
    } else if (issues[0]) {
      list.push(fix(issues[0]));
    }
    return cleanSuggestions([...list, ...DEFAULT_SUGGESTIONS]);
  }

  /** 斜線指令：直接在寵物這邊處理，不經過 LLM */
  async command(t) {
    const [cmd, ...args] = t.slice(1).trim().split(/\s+/);
    switch ((cmd || '').toLowerCase()) {
      case 'help':
      case '?':
        return { type: 'text', text: HELP };
      case 'mcp':
        return this.mcpText(args[0]);
      default:
        return { type: 'text', text: `不認得指令 /${cmd}。可用：/mcp、/mcp <server>、/help` };
    }
  }

  async mcpText(server) {
    let results;
    try {
      results = await inspectServers(server);
    } catch (err) {
      return { type: 'text', text: `讀不到 OpenClaw 的 MCP 設定：${err.message}` };
    }
    if (!results.length) {
      return { type: 'text', text: server ? `沒有名為「${server}」的 MCP server。輸入 /mcp 看全部。` : 'OpenClaw 沒有設定任何 MCP server。' };
    }
    const blocks = results.map((r) => {
      if (r.error) return `🔴 ${r.server}：無法連線（${r.error}）`;
      const head = `🟢 ${r.server}（${r.tools.length} 個工具，agent 看到的名稱為 ${r.server}__<工具>）`;
      const lines = server
        ? r.tools.map((x) => `• ${x.name}${x.description ? `\n  ${x.description.split('\n')[0]}` : ''}`)
        : r.tools.map((x) => `• ${x.name}`);
      return [head, ...lines].join('\n');
    });
    const foot = server ? '' : '\n\n輸入 /mcp <server> 看每個工具的說明。';
    return { type: 'text', text: blocks.join('\n\n') + foot };
  }

  async countText() {
    const s = await this.p.summary();
    if (s.error && !s.total) return { type: 'text', text: `讀不到 DeviceOn 設備清單：${s.error}` };
    const offline = s.total - s.online;
    return { type: 'text', kind: 'count', text: `DeviceOn 上有 ${s.total} 台設備，${s.online} 台在線${offline ? `、${offline} 台離線` : ''}。` };
  }

  async issuesText() {
    const s = await this.p.summary();
    if (!s.issues.length) return { type: 'text', kind: 'issues', text: '目前沒有需要處理的提醒 ✨' };
    const lines = s.issues.map((i) => `⚠ ${i.deviceName}：${i.title}（${new Date(i.createdAt).toLocaleTimeString('zh-TW', { hour12: false })}）`);
    const first = s.issues[0];
    return {
      type: 'text',
      kind: 'issues',
      text: `有 ${s.issues.length} 個提醒：\n${lines.join('\n')}`,
      suggest: issuePrompt(first),
    };
  }

  async statusText() {
    const devices = await this.p.listDevices();
    const online = devices.filter((d) => d.connected);
    const issues = new Set([...this.p.issues.values()].map((i) => i.deviceName));
    const lines = online.map((d) => `${issues.has(d.name) ? '🟠' : '🟢'} ${d.name}（did ${d.did}，${d.os || '—'}）`);
    return {
      type: 'text',
      kind: 'status',
      onlineNames: online.map((d) => d.name),
      text: `在線 ${online.length} / ${devices.length} 台：\n${lines.join('\n') || '（沒有在線設備）'}\n\n要看某台的 CPU、記憶體，直接問我「<設備> 現在狀況如何？」`,
    };
  }
}

module.exports = { Assistant, classify, extractSuggestions, pendingRequest, CONFIRM_PROMPT, DEFAULT_SUGGESTIONS, HELP };

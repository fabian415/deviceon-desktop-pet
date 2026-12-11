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
  '• 目前連接幾台設備？／哪台有問題？／設備狀態怎麼樣？／列出所有離線設備（我直接回答）',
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
  if (/^(已解決|已完成|已處理|已建立|已刪除|已設定|已更新|已上架|處理完成|完成)/.test(first)) return 'success';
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
    delete res.recentOffline;
    delete res.wakeable;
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
    if (/^(列出)?(所有)?離線(的)?設備(清單)?[？?]?$|^哪些設備離線/.test(t)) return this.offlineText();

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
    } else if (res.kind === 'offline') {
      for (const n of res.recentOffline || []) {
        list.push(`幫我看一下 ${n} 離線前最後的狀態與事件`);
        if ((res.wakeable || []).includes(n)) list.push(`幫 ${n} 送 Wake-on-LAN 喚醒`);
      }
      list.push('設備狀態怎麼樣？');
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
    const devices = await this.p.listDevices();
    if (this.p.error && !devices.length) return { type: 'text', text: `讀不到 DeviceOn 設備清單：${this.p.error}` };
    const online = devices.filter((d) => d.connected);
    const offline = devices.filter((d) => !d.connected);
    const issues = this.p.currentIssues();
    const pct = devices.length ? Math.round((online.length / devices.length) * 100) : 0;
    const out = [
      '### DeviceOn 設備總覽',
      `共 **${devices.length}** 台：🟢 在線 **${online.length}** 台、⚪ 離線 **${offline.length}** 台（在線率 ${pct}%）。`,
      issues.length
        ? `⚠ 目前有 **${issues.length}** 個待處理提醒，輸入「哪台有問題？」看詳細。`
        : '✨ 目前沒有待處理的提醒。',
    ];
    if (online.length) {
      out.push('', '**在線設備**', '', ...deviceTable(online, this.issueNames()));
    }
    const os = countBy(devices, (d) => d.os || '未知');
    if (os.length > 1) {
      out.push('', '**作業系統分布**', ...os.slice(0, 6).map(([k, n]) => `- ${k}：${n} 台`));
      if (os.length > 6) out.push(`- 其他 ${os.length - 6} 種：${os.slice(6).reduce((a, [, n]) => a + n, 0)} 台`);
    }
    if (offline.length) out.push('', '**離線設備**', ...offlineDigest(offline));
    out.push('', dataNote(this.p));
    return { type: 'text', kind: 'count', text: out.join('\n') };
  }

  async issuesText() {
    const s = await this.p.summary();
    const lookback = this.p.cfg?.eventLookbackMin;
    if (!s.issues.length) {
      return {
        type: 'text',
        kind: 'issues',
        text: [
          '### 目前沒有需要處理的提醒 ✨',
          `我正在監控 **${s.online}** 台在線設備（共 ${s.total} 台），沒有發現異常。`,
          '',
          '**我會盯的項目**',
          '- 在線設備突然離線',
          '- 告警規則觸發（CPU、記憶體、溫度等超出門檻），恢復正常後會自動解除',
          `- 設備的 Warning／Error 事件${lookback ? `（每次查最近 ${lookback} 分鐘）` : ''}`,
          '',
          s.total - s.online
            ? `另外有 ${s.total - s.online} 台設備原本就離線，離線期間收不到它們的事件；輸入「列出所有離線設備」可以看清單。`
            : '',
          '',
          dataNote(this.p),
        ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n'),
      };
    }
    const KIND = { offline: '離線', threshold: '告警規則', event: '設備事件' };
    const lines = s.issues.map((i, n) => {
      const when = fmtClock(i.createdAt);
      const again = i.count > 1 ? `，重複 ${i.count} 次（最近 ${fmtClock(i.lastAt)}）` : '';
      return [
        `${n + 1}. **${md(i.deviceName)}**：${md(i.title)}（${KIND[i.kind] || '提醒'}）`,
        `   - ${md(i.message)}`,
        `   - 發生於 ${when}${again}`,
      ].join('\n');
    });
    const devs = new Set(s.issues.map((i) => i.deviceName));
    const first = s.issues[0];
    return {
      type: 'text',
      kind: 'issues',
      text: [
        `### 有 ${s.issues.length} 個待處理提醒（${devs.size} 台設備）`,
        ...lines,
        '',
        `建議先處理 **${md(first.deviceName)}** 的「${md(first.title)}」：按下方按鈕帶入處理指令，我會查原因；要動到設備前會先跳出確認卡片。`,
        '',
        dataNote(this.p),
      ].join('\n'),
      suggest: issuePrompt(first),
    };
  }

  async statusText() {
    const devices = await this.p.listDevices();
    const online = devices.filter((d) => d.connected);
    const offline = devices.filter((d) => !d.connected);
    const names = this.issueNames();
    const out = [`### 設備狀態：在線 ${online.length} / ${devices.length} 台`];
    if (online.length) {
      out.push('', ...deviceTable(online, names, { cpu: true }));
      const warn = online.filter((d) => names.has(d.name));
      out.push('', warn.length ? `🟠 有提醒：${warn.map((d) => md(d.name)).join('、')}（輸入「哪台有問題？」看詳細）` : '🟢 在線設備都沒有待處理的提醒。');
      const noDiag = online.filter((d) => d.canDiagnoseProcesses === false);
      if (noDiag.length) out.push(`ℹ ${noDiag.map((d) => md(d.name)).join('、')} 不支援程序診斷（看不到程序清單）。`);
    } else {
      out.push('', '目前沒有在線設備。');
    }
    if (offline.length) out.push('', '**離線設備**', ...offlineDigest(offline));
    out.push('', '要看某台的 CPU、記憶體與程序，直接問我「<設備> 現在狀況如何？」', dataNote(this.p));
    return { type: 'text', kind: 'status', onlineNames: online.map((d) => d.name), text: out.join('\n') };
  }

  async offlineText() {
    const devices = await this.p.listDevices();
    const offline = devices.filter((d) => !d.connected).sort(byLastSeen);
    if (!offline.length) return { type: 'text', kind: 'offline', text: `### 所有設備都在線 🟢\n共 ${devices.length} 台。\n\n${dataNote(this.p)}` };
    const MAX = 30;
    const rows = offline.slice(0, MAX).map((d) => `| ${cell(d.name)} | ${ago(d.lastConnectedAt)} | ${cell(d.localIp)} | ${cell(shortOs(d.os))} |`);
    const out = [
      `### 離線設備 ${offline.length} 台（共 ${devices.length} 台）`,
      '依最後連線時間排序，最近離線的在最上面。',
      '',
      '| 設備 | 最後連線 | IP | 作業系統 |',
      '| --- | --- | --- | --- |',
      ...rows,
    ];
    if (offline.length > MAX) out.push('', `…另外還有 ${offline.length - MAX} 台，最後連線都在 ${ago(offline[MAX].lastConnectedAt)}或更早。`);
    const [total, , ...rest] = offlineDigest(offline); // 「最近離線」表格第一列就看得到，不重複
    out.push('', total, ...rest);
    const wol = offline.filter((d) => d.wakeOnLan?.relay).length;
    if (wol) out.push(`- 其中 ${wol} 台可以透過同網段的在線設備送 Wake-on-LAN 喚醒（要我做時會先跳出確認卡片）。`);
    out.push('', dataNote(this.p));
    const wakeable = offline.filter((d) => d.wakeOnLan?.relay).map((d) => d.name);
    return { type: 'text', kind: 'offline', recentOffline: offline.slice(0, 2).map((d) => d.name), wakeable, text: out.join('\n') };
  }

  issueNames() {
    return new Set(this.p.currentIssues().map((i) => i.deviceName));
  }
}

/* ---------------- 快速回答的格式工具（設備名稱等來自設備端，只做顯示用的跳脫） ---------------- */
const DAY = 86400_000;
// 小幫手的 markdown 不支援反斜線跳脫：拿掉會被當成格式的字元，| 換成全形避免切壞表格
const md = (v) => String(v ?? '').replace(/[*`~]/g, '').replace(/_{2,}/g, '_').replace(/\|/g, '／');
const cell = (v) => (v == null || v === '' ? '—' : md(v).replace(/\n/g, ' '));
const shortOs = (os) => String(os || '').replace(/^Microsoft\s+/, '').replace(/\s+(Enterprise|Professional|Pro)\b/, ' $1');
const fmtClock = (ts) => new Date(ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
const byLastSeen = (a, b) => (Date.parse(b.lastConnectedAt) || 0) - (Date.parse(a.lastConnectedAt) || 0);

function ago(iso) {
  const t = Date.parse(iso);
  if (!t) return '未知';
  const ms = Date.now() - t;
  if (ms < 3600_000) return `${Math.max(1, Math.round(ms / 60000))} 分鐘前`;
  if (ms < DAY) return `${Math.round(ms / 3600_000)} 小時前`;
  if (ms < 60 * DAY) return `${Math.round(ms / DAY)} 天前`;
  if (ms < 365 * DAY) return `${Math.round(ms / (30 * DAY))} 個月前`;
  return `${(ms / (365 * DAY)).toFixed(1).replace(/\.0$/, '')} 年前`;
}

function countBy(list, key) {
  const m = new Map();
  for (const x of list) m.set(key(x), (m.get(key(x)) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function deviceTable(list, issueNames, { cpu = false } = {}) {
  const head = cpu ? '| | 設備 | 作業系統 | IP | CPU | 群組 |' : '| | 設備 | 作業系統 | IP |';
  const sep = cpu ? '| --- | --- | --- | --- | --- | --- |' : '| --- | --- | --- | --- |';
  const rows = list.map((d) => {
    const base = `| ${issueNames.has(d.name) ? '🟠' : '🟢'} | ${cell(d.name)} | ${cell(shortOs(d.os))} | ${cell(d.localIp)} |`;
    if (!cpu) return base;
    const groups = [...new Set(d.groups || [])].join('、');
    return `${base} ${cell(String(d.cpu || '').replace(/\(R\)|\(TM\)|CPU\s*@.*$/g, '').trim())} | ${cell(groups)} |`;
  });
  return [head, sep, ...rows];
}

/** 離線設備摘要：依最後連線時間分組，列出最近離線的幾台 */
function offlineDigest(offline) {
  const now = Date.now();
  const age = (d) => now - (Date.parse(d.lastConnectedAt) || 0);
  const buckets = [
    ['24 小時內', (d) => age(d) < DAY],
    ['1～30 天', (d) => age(d) >= DAY && age(d) < 30 * DAY],
    ['30 天～1 年', (d) => age(d) >= 30 * DAY && age(d) < 365 * DAY],
    ['超過 1 年', (d) => age(d) >= 365 * DAY],
  ]
    .map(([label, f]) => [label, offline.filter(f).length])
    .filter(([, n]) => n);
  const recent = [...offline].sort(byLastSeen).slice(0, 3);
  return [
    `- 共 ${offline.length} 台；最後連線時間：${buckets.map(([l, n]) => `${l} ${n} 台`).join('、')}。`,
    `- 最近離線：${recent.map((d) => `${md(d.name)}（${ago(d.lastConnectedAt)}）`).join('、')}。`,
    ...(buckets.some(([l]) => l === '超過 1 年') ? ['- 超過 1 年沒連線的多半是已除役或測試機，可以考慮在 DeviceOn 上整理。'] : []),
  ];
}

function dataNote(p) {
  return p.lastRefresh ? `*資料來自 DeviceOn，更新於 ${fmtClock(p.lastRefresh)}。*` : '';
}

module.exports = { Assistant, classify, extractSuggestions, pendingRequest, CONFIRM_PROMPT, DEFAULT_SUGGESTIONS, HELP };

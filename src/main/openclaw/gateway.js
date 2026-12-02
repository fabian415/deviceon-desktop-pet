/**
 * OpenClaw Gateway 連線：
 *  - chat()：POST /v1/chat/completions 給 pet-deviceon agent
 *  - ApprovalWatcher：寵物當核准端，透過 approver-bridge.mjs 對 Gateway 維持 WebSocket 長連線
 *
 * 為什麼用 http 模組而不是 fetch：fetch（undici）預設等回應標頭最多 300 秒就斷線，
 * 而一次處理可能包含「等使用者核准（最多 240 秒）＋ 診斷（最多 600 秒）」。
 * 核准為什麼不再用 CLI 輪詢：OpenClaw 2026.11 起沒有連線中的核准端，核准請求會立刻被取消（見 ApprovalWatcher）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const readline = require('readline');
const { traceFileFor } = require('./trace');
const { EventEmitter } = require('events');

function readGatewayConfig() {
  const file = process.env.OPENCLAW_CONFIG_PATH || path.join(os.homedir(), '.openclaw', 'openclaw.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    port: cfg?.gateway?.port || 18789,
    token: process.env.OPENCLAW_GATEWAY_TOKEN || cfg?.gateway?.auth?.token,
  };
}

/** 呼叫 agent，回傳最後的回覆文字。timeoutMs 是整個請求的上限 */
function chat({ agent, user, text, timeoutMs = 15 * 60_000 }) {
  const { port, token } = readGatewayConfig();
  const body = JSON.stringify({
    model: `openclaw/${agent}`,
    user,
    messages: [{ role: 'user', content: text }],
  });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          clearTimeout(timer);
          if (res.statusCode !== 200) return reject(new Error(`Gateway HTTP ${res.statusCode}：${data.slice(0, 200)}`));
          try {
            const content = JSON.parse(data)?.choices?.[0]?.message?.content;
            if (!content) return reject(new Error('OpenClaw 回覆是空的'));
            resolve(content.trim());
          } catch (err) {
            reject(new Error(`無法解析 OpenClaw 回覆：${err.message}`));
          }
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error(`OpenClaw 超過 ${Math.round(timeoutMs / 60000)} 分鐘沒有回應`)), timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err.code === 'ECONNREFUSED' ? new Error('連不到 OpenClaw Gateway（127.0.0.1:' + port + '）') : err);
    });
    req.end(body);
  });
}

/** 把 plugin 的 description（「摘要：<JSON>\n⚠ 警示」）拆成結構化資料 */
function parseDescription(desc) {
  const out = { summary: null, warnings: [], raw: desc };
  const m = desc.match(/摘要：([\s\S]*?)(?:\n⚠ ([\s\S]*))?$/);
  if (m) {
    try {
      out.summary = JSON.parse(m[1]);
    } catch {
      out.summary = null;
    }
    if (m[2]) out.warnings = m[2].split('；').map((s) => s.trim()).filter(Boolean);
  }
  return out;
}

/**
 * 寵物當 OpenClaw 的核准端。事件：
 *  - request(approval)：新的待核准項目 { id, title, action, summary, warnings, raw, severity, agentId, sessionKey, createdAtMs, expiresAtMs }
 *  - gone(id, decision)：項目結束（已決定、逾時、取消，或在別處被處理）
 *  - status({ online, error })：與 Gateway 的核准連線狀態
 *
 * OpenClaw 2026.11 起，核准請求提出當下必須有連線中的核准端，否則立刻取消，所以不能再用 CLI 輪詢。
 * 官方 @openclaw/gateway-client 需要 Node ≥ 22.19，而 Electron 33 內建 Node 20，
 * 因此由系統的 node 執行 approver-bridge.mjs 維持 WebSocket 長連線，雙方以 stdin/stdout 的 JSON 行溝通。
 */
class ApprovalWatcher extends EventEmitter {
  constructor({ titlePrefix = 'DeviceOn：', nodeBin = process.env.PET_NODE_BIN || 'node' } = {}) {
    super();
    this.titlePrefix = titlePrefix;
    this.nodeBin = nodeBin;
    this.known = new Map();
    this.waiting = new Map(); // reqId -> { resolve, reject, timer }
    this.reqSeq = 0;
    this.child = null;
    this.stopped = true;
    this.online = null;
    this.restartDelay = 2000;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this._spawn();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    if (this.child) {
      this.child.stdin.end(); // bridge 收到 stdin 結束就自行離開
      const c = this.child;
      setTimeout(() => c.exitCode == null && c.kill('SIGTERM'), 1500).unref();
    }
  }

  _spawn() {
    // 打包後 bridge 與它的 node_modules 解壓在 app.asar.unpacked，外部的 node 才讀得到
    const script = path.join(__dirname, 'approver-bridge.mjs').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    let child;
    try {
      child = spawn(this.nodeBin, [script], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PET_VERSION: process.env.npm_package_version || '' } });
    } catch (err) {
      this._setOnline(false, `無法啟動核准端：${err.message}`);
      return this._scheduleRestart();
    }
    this.child = child;
    child.on('error', (err) => this._setOnline(false, `無法啟動核准端（需要 Node ≥ 22.19）：${err.message}`));
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => this._onLine(line));
    let errTail = '';
    child.stderr.on('data', (d) => (errTail = (errTail + d).slice(-2000)));
    child.on('exit', (code) => {
      this.child = null;
      for (const [, w] of this.waiting) w.reject(new Error('核准端已中斷'));
      this.waiting.clear();
      if (this.stopped) return;
      this._setOnline(false, `核准端結束（code ${code}）${errTail ? `：${errTail.trim().split('\n').pop()}` : ''}`);
      this._scheduleRestart();
    });
  }

  _scheduleRestart() {
    if (this.stopped) return;
    this.restartTimer = setTimeout(() => this._spawn(), this.restartDelay);
    this.restartDelay = Math.min(this.restartDelay * 2, 30_000);
  }

  _onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'status':
        if (msg.online) this.restartDelay = 2000;
        this._setOnline(!!msg.online, msg.error);
        break;
      case 'request': {
        const item = this._toApproval(msg.item);
        if (!item || this.known.has(item.id)) return;
        this.known.set(item.id, item);
        this.emit('request', item);
        break;
      }
      case 'gone':
        if (this.known.delete(msg.id)) this.emit('gone', msg.id, msg.decision);
        break;
      case 'result': {
        const w = this.waiting.get(msg.reqId);
        if (!w) return;
        this.waiting.delete(msg.reqId);
        clearTimeout(w.timer);
        if (msg.ok) w.resolve();
        else w.reject(new Error(msg.error || '送出失敗'));
        break;
      }
      case 'log':
        console[msg.level === 'warn' ? 'warn' : 'log']('[approver]', msg.message);
        break;
      default:
    }
  }

  /** 標題「DeviceOn：<action>」；摘要優先取 plugin 追蹤檔裡的完整內容（description 有 512 字上限，可能被截斷） */
  _toApproval(it) {
    if (!it || !String(it.title || '').startsWith(this.titlePrefix)) return null;
    const parsed = parseDescription(it.description || '');
    const full = findTraceStart(it.sessionKey, it.toolCallId);
    return {
      id: it.id,
      title: it.title,
      action: full?.action || it.title.slice(this.titlePrefix.length),
      summary: full?.summary ?? parsed.summary,
      warnings: full?.warnings?.length ? full.warnings : parsed.warnings,
      raw: parsed.raw,
      severity: it.severity,
      agentId: it.agentId,
      sessionKey: it.sessionKey,
      createdAtMs: it.createdAtMs,
      expiresAtMs: it.expiresAtMs,
    };
  }

  /** decision：'allow-once' | 'deny' */
  resolve(id, decision) {
    if (!['allow-once', 'deny'].includes(decision)) return Promise.reject(new Error(`不支援的決定：${decision}`));
    if (!this.child) return Promise.reject(new Error('核准端目前沒有連上 OpenClaw'));
    const reqId = ++this.reqSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(reqId);
        reject(new Error('送出逾時'));
      }, 15_000);
      this.waiting.set(reqId, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ cmd: 'resolve', reqId, id, decision })}\n`);
    }).then(() => {
      this.known.delete(id);
      return { applied: true };
    });
  }

  _setOnline(online, error) {
    if (this.online === online && !error) return;
    if (this.online === online && online) return;
    this.online = online;
    this.emit('status', { online, error });
  }
}

/** 從 plugin 追蹤檔找出這次 confirm_action 的開始紀錄（含完整 action / summary / warnings） */
function findTraceStart(sessionKey, toolCallId) {
  if (!sessionKey || !toolCallId) return null;
  try {
    const lines = fs.readFileSync(traceFileFor(sessionKey), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes(toolCallId)) continue;
      const r = JSON.parse(lines[i]);
      if (r.t === 'start' && r.id === toolCallId) return r;
    }
  } catch {
    /* 沒有追蹤檔就用 description */
  }
  return null;
}

module.exports = { chat, ApprovalWatcher, parseDescription, readGatewayConfig };

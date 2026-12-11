/**
 * 最小的 MCP stdio client（newline-delimited JSON-RPC 2.0），只用來呼叫唯讀工具。
 *
 * 寵物的監控不經過 LLM：自己啟動一個 deviceon-mcp 子程序，只開 common,logs 兩個 toolset。
 * 這兩個 toolset 沒有 confirm_action，就算被誤用也改不了設備；啟動時還會再檢查一次。
 * CVE 巡檢（skills.js）另外開一個只有 security toolset 的子程序，同樣唯讀。
 *
 * 連線設定沿用 ~/.openclaw/openclaw.json 的 mcp.servers.deviceon（同一台、同一個使用者），
 * 避免在寵物這邊再存一份 DeviceOn 帳密。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const READ_ONLY_TOOLSETS = 'common,logs';
const FORBIDDEN_TOOLS = ['confirm_action'];
// 監控只需要這兩個。logs toolset 的 fetch_device_log / analyze_last_shutdown 會在設備上跑遠端查詢，不讓寵物直接呼叫
const ALLOWED_TOOLS = new Set(['list_devices', 'list_device_events']);

function loadServerConfig(serverName = 'deviceon') {
  const file = process.env.OPENCLAW_CONFIG_PATH || path.join(os.homedir(), '.openclaw', 'openclaw.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const srv = cfg?.mcp?.servers?.[serverName];
  if (!srv?.command) throw new Error(`找不到 OpenClaw MCP 設定 mcp.servers.${serverName}`);
  return srv;
}

class McpClient extends EventEmitter {
  /** envOverride：蓋掉 openclaw.json 裡的 env（設定頁「測試連線」用，值為 null 表示移除該變數） */
  /** readOnly=false：照 openclaw.json 原樣啟動（/mcp 列出 agent 實際看到的工具用；call() 仍受 allowedTools 限制） */
  /** toolsets／allowedTools：唯讀模式下要開的 toolset 與 call() 允許的工具（預設是監控用的 common,logs） */
  constructor({
    serverName = 'deviceon',
    callTimeoutMs = 120_000,
    envOverride = null,
    readOnly = true,
    toolsets = READ_ONLY_TOOLSETS,
    allowedTools = ALLOWED_TOOLS,
  } = {}) {
    super();
    this.serverName = serverName;
    this.readOnly = readOnly;
    this.toolsets = toolsets;
    this.allowedTools = new Set(allowedTools);
    this.envOverride = envOverride;
    this.callTimeoutMs = callTimeoutMs;
    this.proc = null;
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.ready = null;
  }

  /** 啟動並完成 initialize；重複呼叫會共用同一個 Promise */
  start() {
    if (this.ready) return this.ready;
    this.ready = this._start().catch((err) => {
      this.stop();
      throw err;
    });
    return this.ready;
  }

  async _start() {
    const srv = loadServerConfig(this.serverName);
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...srv.env, ...this.envOverride };
    if (this.readOnly) {
      env.DEVICEON_TOOLSETS = this.toolsets;
      delete env.DEVICEON_ALLOW_REMOTE_COMMAND;
    }
    for (const k of Object.keys(env)) if (env[k] == null) delete env[k];
    delete env.DEVICEON_AUTO_CONFIRM;

    this.proc = spawn(srv.command, srv.args || [], { cwd: srv.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this._onData(chunk));
    this.proc.stderr.on('data', () => {}); // server 的 log 走 stderr，這裡不需要
    this.proc.on('exit', (code, signal) => {
      const err = new Error(`deviceon-mcp 結束（code=${code} signal=${signal}）`);
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.pending.clear();
      this.proc = null;
      this.ready = null;
      this.emit('exit', err);
    });

    await this._request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'openclaw-desktop-pet', version: '0.2.0' },
    }, 30_000);
    this._notify('notifications/initialized', {});

    const { tools } = await this._request('tools/list', {}, 30_000);
    const names = tools.map((t) => t.name);
    this.toolDefs = tools.map((t) => ({ name: t.name, description: t.description || '' }));
    const bad = this.readOnly ? names.filter((n) => FORBIDDEN_TOOLS.includes(n)) : [];
    if (bad.length) throw new Error(`安全檢查失敗：唯讀 client 不該看到 ${bad.join(', ')}`);
    this.tools = names;
    return names;
  }

  stop() {
    if (this.proc) this.proc.kill();
    this.proc = null;
    this.ready = null;
  }

  /** 呼叫工具並回傳解析後的 JSON（工具錯誤會 throw） */
  async call(name, args = {}) {
    if (!this.allowedTools.has(name)) throw new Error(`寵物不允許直接呼叫 ${name}`);
    await this.start();
    const res = await this._request('tools/call', { name, arguments: args }, this.callTimeoutMs);
    const text = (res.content || []).find((c) => c.type === 'text')?.text ?? '';
    if (res.isError) throw new Error(text || `${name} 失敗`);
    if (res.structuredContent) return res.structuredContent;
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }

  _onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id == null || !this.pending.has(msg.id)) continue; // server 發來的通知或請求，忽略
      const { resolve, reject, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'MCP error'));
      else resolve(msg.result);
    }
  }

  _write(obj) {
    if (!this.proc) throw new Error('deviceon-mcp 沒有在執行');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  _notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params });
  }

  _request(method, params, timeoutMs) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 逾時（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }
}

/** openclaw.json 裡設定的所有 MCP server 名稱 */
function listServerNames() {
  const file = process.env.OPENCLAW_CONFIG_PATH || path.join(os.homedir(), '.openclaw', 'openclaw.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Object.keys(cfg?.mcp?.servers || {});
}

/**
 * 逐一啟動 openclaw.json 的 MCP server，只做 initialize + tools/list 就關掉（不呼叫任何工具）。
 * 回傳 [{ server, tools: [{name, description}] } | { server, error }]
 */
async function inspectServers(only) {
  const names = listServerNames().filter((n) => !only || n === only);
  return Promise.all(
    names.map(async (server) => {
      const c = new McpClient({ serverName: server, readOnly: false });
      try {
        await c.start();
        return { server, tools: c.toolDefs };
      } catch (err) {
        return { server, error: err.message };
      } finally {
        c.stop();
      }
    }),
  );
}

module.exports = { McpClient, READ_ONLY_TOOLSETS, loadServerConfig, listServerNames, inspectServers };

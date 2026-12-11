/**
 * OTA 進度追蹤（不經過 LLM）：修補精靈更新某台設備時，寵物自己每隔一段時間呼叫唯讀的 get_ota_status，
 * 把「下載中 35%」「設備安裝中」「成功／失敗」即時推給畫面。agent 等不到結果先回「進行中」也沒關係，
 * 這裡會繼續追到 DeviceOn 記下結果（或逾時）為止。
 *
 * 只開 common,ota 兩個唯讀 toolset、只允許 get_ota_status；沒有 confirm_action，改不了設備。
 */

const { EventEmitter } = require('events');
const { McpClient } = require('./mcp-client');

const POLL_MS = 15_000;
const MAX_WATCH_MS = 60 * 60_000;
const FINAL_OK = new Set(['success', 'already_installed']);
const FINAL_FAIL = new Set(['failed', 'not_started', 'refused', 'cancelled', 'canceled', 'aborted', 'rejected']);

const STATUS_ZH = {
  IN_DOWNLOAD_QUEUE: '等待下載',
  DOWNLOAD_START: '開始下載',
  DOWNLOADING: '下載中',
  IN_DEPLOY_QUEUE: '等待安裝',
  DEPLOY_START: '開始安裝',
  DEPLOYING: '安裝中',
};

/** 套件名稱是否屬於這個 app：完整名稱，或 app id 開頭（'Git' 對 'Git(win,x64,x86)-v2.56…'） */
function pkgMatches(name, pkg) {
  const n = String(name || '').toLowerCase();
  const p = String(pkg || '').toLowerCase();
  return !!p && (n === p || n.startsWith(`${p}(`) || n.startsWith(`${p}-`));
}

class OtaWatcher extends EventEmitter {
  constructor() {
    super();
    this.client = null;
    this.watches = new Map(); // key -> { did, pkg, since, timer, until, last }
  }

  _client() {
    if (!this.client) this.client = new McpClient({ toolsets: 'common,ota', allowedTools: ['get_ota_status'] });
    return this.client;
  }

  /** 開始追蹤；同一個 key 重複呼叫會重新開始（since 只算這次以後開始的工作） */
  watch({ key, did, pkg, since = Date.now() }) {
    this.unwatch(key);
    const w = { key, did: Number(did), pkg, since: since - 60_000, until: Date.now() + MAX_WATCH_MS, timer: null, lastText: '' };
    this.watches.set(key, w);
    const tick = async () => {
      if (!this.watches.has(key)) return;
      try {
        await this._poll(w);
      } catch (err) {
        this._emit(w, { phase: 'error', text: `讀不到 OTA 狀態：${err.message}` });
      }
      if (!this.watches.has(key)) return;
      if (Date.now() > w.until) {
        this._emit(w, { phase: 'timeout', final: true, text: '追蹤超過 60 分鐘，DeviceOn 仍沒有回報結果，請到 DeviceOn 查看' });
        return this.unwatch(key);
      }
      w.timer = setTimeout(tick, POLL_MS);
    };
    w.timer = setTimeout(tick, 3000);
    return true;
  }

  unwatch(key) {
    const w = this.watches.get(key);
    if (w) clearTimeout(w.timer);
    this.watches.delete(key);
  }

  stop() {
    for (const key of [...this.watches.keys()]) this.unwatch(key);
    this.client?.stop();
    this.client = null;
  }

  async _poll(w) {
    const s = await this._client().call('get_ota_status', { did: w.did, history_days: 1 });
    const lock = String(s.device?.locked_by || '');
    const running = (s.in_progress || []).find((x) => pkgMatches(x.package || x.pkg_name, w.pkg));
    const job = (s.history || []).find((h) => pkgMatches(h.package, w.pkg) && (Date.parse(h.time) || 0) >= w.since);

    if (job && FINAL_OK.has(job.result)) {
      this._emit(w, { phase: 'success', final: true, text: `DeviceOn 回報安裝成功${job.duration_sec ? `（${job.duration_sec} 秒）` : ''}`, job });
      return this.unwatch(w.key);
    }
    if (job && FINAL_FAIL.has(job.result)) {
      const err = job.error ? `${job.error.name || ''} ${job.error.message || ''}`.trim() : job.message || job.result;
      this._emit(w, { phase: 'fail', final: true, text: `DeviceOn 回報安裝失敗：${err}`, job });
      return this.unwatch(w.key);
    }
    if (running) {
      const st = STATUS_ZH[running.status] || running.status || '進行中';
      const pct = running.percent != null ? ` ${running.percent}%` : '';
      return this._emit(w, { phase: 'running', text: `${st}${pct}` });
    }
    if (/^ota/i.test(lock)) return this._emit(w, { phase: 'running', text: `設備安裝中（DeviceOn：${lock}）` });
    if (job) return this._emit(w, { phase: 'pending', text: `已送出工作 #${job.session_id}，等待 DeviceOn 回報結果（${job.message || job.result}）` });
    this._emit(w, { phase: 'waiting', text: '還沒有看到 OTA 工作（等待核准或送出）' });
  }

  _emit(w, info) {
    const payload = { key: w.key, did: w.did, at: Date.now(), ...info };
    w.lastText = info.text;
    this.emit('progress', payload);
  }
}

module.exports = { OtaWatcher, pkgMatches };

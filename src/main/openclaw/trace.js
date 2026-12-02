/**
 * 讀取 deviceon-confirm-gate plugin 寫的處理過程追蹤檔：
 *   ~/.openclaw/logs/deviceon-trace/<sessionKey>.jsonl
 * 每行一筆：{t:'start'|'end'|'approval-wait'|'approval'|'blocked', id, tool, ..., at}
 *
 * 從 start() 當下的檔案結尾開始讀，所以只會拿到這一輪對話的步驟。
 * 內容來自設備（不可信資料），畫面上只能用 textContent 顯示。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const TRACE_DIR = path.join(os.homedir(), '.openclaw', 'logs', 'deviceon-trace');

/** 與 plugin 的 traceFileFor() 一致 */
function traceFileFor(sessionKey) {
  return path.join(TRACE_DIR, `${String(sessionKey).toLowerCase().replace(/[^a-z0-9._-]/g, '_')}.jsonl`);
}

/** OpenAI 相容端點用 user 欄位當 session：agent:<agent>:openai-user:<user> */
function sessionKeyFor(agent, user) {
  return `agent:${agent}:openai-user:${user}`;
}

class TraceTail {
  constructor(sessionKey, onRecord, intervalMs = 400) {
    this.file = traceFileFor(sessionKey);
    this.onRecord = onRecord;
    this.intervalMs = intervalMs;
    this.records = [];
    this.partial = '';
    this.offset = 0;
    this.timer = null;
  }

  start() {
    try {
      this.offset = fs.statSync(this.file).size;
    } catch {
      this.offset = 0; // 檔案還不存在：第一個工具呼叫時才會建立
    }
    this.timer = setInterval(() => this._read(), this.intervalMs);
    return this;
  }

  /** 停止前再讀一次，確保拿到最後一筆；回傳這一輪的全部紀錄 */
  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this._read();
    return this.records;
  }

  _read() {
    let size;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size < this.offset) this.offset = 0; // 檔案被清掉重建
    if (size === this.offset) return;
    const fd = fs.openSync(this.file, 'r');
    try {
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      const lines = (this.partial + buf.toString('utf8')).split('\n');
      this.partial = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          this.records.push(rec);
          this.onRecord?.(rec);
        } catch {
          /* 壞掉的一行就略過 */
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
}

module.exports = { TraceTail, traceFileFor, sessionKeyFor, TRACE_DIR };

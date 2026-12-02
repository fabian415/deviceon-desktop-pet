/**
 * 任務歷史紀錄：每完成一次處理（deviceon 的 agent 回合、mock 的確認執行）就記一筆，
 * 存在 userData/history.jsonl（只有自己能讀寫），最多保留 MAX_ENTRIES 筆。
 *
 * 內容含設備端資料（不可信），畫面只能用 textContent 顯示。
 */

const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 500;
const TEXT_MAX = 4000;
const RESULT_MAX = 1500; // 處理過程每一步的結果只留前面一段，避免檔案變太大

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

class History {
  constructor(dir) {
    this.file = path.join(dir, 'history.jsonl');
    this.entries = this._load();
  }

  _load() {
    try {
      return fs
        .readFileSync(this.file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .slice(-MAX_ENTRIES);
    } catch {
      return [];
    }
  }

  /** 新增一筆；回傳整理後的紀錄 */
  add(entry) {
    const e = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      at: Date.now(),
      ...entry,
      input: clip(entry.input, 500),
      text: clip(entry.text, TEXT_MAX),
      trace: (entry.trace || []).map((r) => (r.result ? { ...r, result: clip(r.result, RESULT_MAX) } : r)),
    };
    this.entries.push(e);
    try {
      if (this.entries.length > MAX_ENTRIES * 1.2) {
        this.entries = this.entries.slice(-MAX_ENTRIES);
        fs.writeFileSync(this.file, this.entries.map((x) => JSON.stringify(x)).join('\n') + '\n', { mode: 0o600 });
      } else {
        fs.appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 });
      }
    } catch (err) {
      console.error('[history] 寫入失敗', err.message);
    }
    return e;
  }

  /** 最新的在前面 */
  list(limit = 200) {
    return this.entries.slice(-limit).reverse();
  }

  clear() {
    this.entries = [];
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      /* ignore */
    }
  }
}

module.exports = { History };

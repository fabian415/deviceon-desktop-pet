/**
 * DeviceOn 監控 provider（不經過 LLM）。提供 Monitor 需要的 summary() / detectIssues()。
 *
 * 異常來源：
 *  1. 設備離線：比對前後兩次 list_devices 的 connected
 *  2. DeviceOn 事件：在線設備 warning 以上的事件（告警規則觸發、agent 錯誤…），用 list_device_events 逐台查
 *
 * 第一次查詢只建立基準，不會把啟動前的舊事件全部跳出來。
 * 事件訊息與設備名稱都來自設備端，是不可信資料：只用 textContent 顯示，不拿來決定要做什麼。
 */

const { EventEmitter } = require('events');
const { McpClient } = require('./mcp-client');


const fmtTime = (ts) =>
  new Date(ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

const SENSOR_LABELS = { usagephysmem: '記憶體', 'cpu usage': 'CPU', temperature: '溫度' };
function sensorLabel(sensor) {
  const last = String(sensor || '').split('/').pop().trim();
  return SENSOR_LABELS[last.toLowerCase()] || last || '感測器';
}

const CATEGORY_TITLES = {
  threshold: '告警規則觸發',
  device: '設備事件',
  power: '電源事件',
  protection: '保護事件',
  recovery: '還原事件',
};

/** 事件：changed —— 每次 refresh 完成後發出，讓 Monitor 立刻同步紅點（不必等下一次定期輪詢） */
class DeviceOnProvider extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg.deviceon;
    this.mcp = new McpClient();
    this.devices = []; // 最近一次 list_devices 的結果
    this.lastRefresh = 0;
    this.issues = new Map(); // id -> issue（尚未處理）
    this.seenEvents = new Set();
    this.baselined = false;
    this.error = null;
  }

  get label() {
    return this.error ? 'DeviceOn（連線異常）' : 'DeviceOn';
  }

  /** 讀設備清單與事件，更新 issues。同一段時間內重複呼叫只查一次 */
  async refresh(force = false) {
    if (!force && Date.now() - this.lastRefresh < 5000) return;
    this.lastRefresh = Date.now();
    try {
      const data = await this.mcp.call('list_devices', { limit: this.cfg.maxDevices });
      const prev = new Map(this.devices.map((d) => [d.did, d]));
      this.devices = data.devices || [];
      this.error = null;

      for (const d of this.devices) {
        const before = prev.get(d.did);
        const offId = `off:${d.did}`;
        if (this.baselined && before?.connected && !d.connected) {
          this._addIssue({
            id: `${offId}:${Date.now()}`,
            key: offId,
            kind: 'offline',
            device: d,
            title: '設備離線',
            message: `${d.name} 離線了`,
          });
        }
        if (d.connected) this._clearByKey(offId); // 重新上線就自動解除離線提醒
      }

      for (const d of this.devices.filter((x) => x.connected)) await this._pollEvents(d);
      this.baselined = true;
    } catch (err) {
      this.error = err.message;
      console.error('[deviceon] refresh failed:', err.message);
    }
    this.emit('changed');
  }

  currentIssues() {
    return [...this.issues.values()];
  }

  /**
   * 依時間順序重播事件，維持「每台設備、每個感測器最多一個提醒」：
   *  - THRESHOLD_CHECK_ERROR：該感測器的提醒建立或更新（重複觸發只更新數值與次數）
   *  - THRESHOLD_CHECK_INFO（rule_removed / 恢復正常）：自動解除該感測器的提醒
   *  - DEVICE_CONNECTED：解除離線提醒
   *  - 其他 Error / Warning：每台設備、每種 subtype 一個提醒
   * 第一次查詢（基準）只保留「最後狀態仍是觸發中、而且是最近發生」的告警，不通知已經結束的舊事件。
   */
  async _pollEvents(d) {
    let data;
    try {
      data = await this.mcp.call('list_device_events', {
        did: d.did,
        since_minutes: this.cfg.eventLookbackMin,
        level: 'any',
        max_events: 50,
      });
    } catch (err) {
      console.warn(`[deviceon] events of ${d.name} failed:`, err.message);
      return;
    }
    const recentMs = 10 * 60_000;
    for (const ev of (data.events || []).slice().reverse()) {
      const evKey = `${d.did}:${ev.time}:${ev.subtype}:${JSON.stringify(ev.details ?? '')}`;
      if (this.seenEvents.has(evKey)) continue;
      this.seenEvents.add(evKey);
      const at = Date.parse(ev.time) || Date.now();
      const thresholds = Array.isArray(ev.details?.threshold) ? ev.details.threshold : [];

      if (ev.subtype === 'THRESHOLD_CHECK_ERROR' || ev.subtype === 'THRESHOLD_CHECK_INFO') {
        // 要看 status，不能只看 subtype：恢復正常時 DeviceOn 送的也是 THRESHOLD_CHECK_ERROR，
        // 只是 status 為 back_to_normal（2026-11-30 實測）。out_of_range 才是觸發中，其他狀態都代表解除。
        if (!thresholds.length) {
          if (ev.subtype === 'THRESHOLD_CHECK_INFO') this._clearByPrefix(`thr:${d.did}:`);
          continue;
        }
        for (const t of thresholds) {
          const key = `thr:${d.did}:${t.sensor}`;
          if (t.status && t.status !== 'out_of_range') {
            this._clearByKey(key);
            continue;
          }
          const limit = t.max != null ? `> ${t.max}` : t.min != null ? `< ${t.min}` : '';
          const value = t.value != null ? `${Math.round(t.value * 10) / 10}` : '';
          const message = `${d.name} 的${sensorLabel(t.sensor)}${value ? `現在 ${value}` : ''}${limit ? `，超出告警門檻（${limit}）` : '觸發告警'}`;
          if (!this.baselined && Date.now() - at > recentMs) {
            this._clearByKey(key); // 基準時太舊的觸發不算
            continue;
          }
          this._upsertIssue({
            key, kind: 'threshold', device: d, title: `${sensorLabel(t.sensor)}告警`, message, at,
            detail: { sensor: t.sensor, value: t.value, max: t.max, min: t.min },
          });
        }
      } else if (ev.subtype === 'DEVICE_CONNECTED') {
        this._clearByKey(`off:${d.did}`);
      } else if (/^(error|warning)$/i.test(String(ev.severity))) {
        if (!this.baselined) continue; // 一次性的舊事件不補通知
        this._upsertIssue({
          key: `ev:${d.did}:${ev.subtype}`,
          kind: 'event',
          device: d,
          title: CATEGORY_TITLES[String(ev.category || '').toLowerCase().split(' ')[0]] || ev.subtype || '設備事件',
          message: `${d.name}：${String(ev.message || ev.subtype || '').slice(0, 120)}`,
          at,
          detail: { subtype: ev.subtype, category: String(ev.category || '').toLowerCase().split(' ')[0] },
        });
      }
    }
  }

  /** 同一個 key 只有一個提醒；重複發生只更新訊息、時間與次數（id 不變，紅點不會一直加） */
  _upsertIssue({ key, kind, device, title, message, at = Date.now(), detail }) {
    const existing = [...this.issues.values()].find((i) => i.key === key);
    if (existing) {
      existing.message = message;
      if (detail) existing.detail = detail;
      existing.lastAt = at;
      existing.count += 1;
      return;
    }
    this._addIssue({ id: key, key, kind, device, title, message, createdAt: at, detail });
  }

  _addIssue({ id, key, kind, device, title, message, createdAt = Date.now(), detail = {} }) {
    this.issues.set(id, {
      id,
      key,
      kind,
      deviceId: device.did,
      deviceName: device.name,
      title,
      message,
      createdAt,
      lastAt: createdAt,
      count: 1,
      status: 'open',
      detail, // 結構化欄位（感測器、數值、subtype…），給 issuePrompt 產生處理指令
    });
  }

  _clearByPrefix(prefix) {
    for (const [id, i] of this.issues) if (i.key.startsWith(prefix)) this._remove(id, i);
  }

  _remove(id) {
    this.issues.delete(id);
  }

  /** 手動清除全部提醒；回傳被清掉的 id */
  dismissAll() {
    const ids = [...this.issues.keys()];
    this.issues.clear();
    return ids;
  }

  _clearByKey(key) {
    for (const [id, i] of this.issues) if (i.key === key) this._remove(id, i);
  }

  /** 使用者處理完某台設備（agent 回報已解決）後清掉它的提醒；回傳被清掉的 issue id */
  resolveDevice(deviceName) {
    const ids = [];
    for (const [id, i] of this.issues) {
      if (i.deviceName === deviceName) {
        ids.push(id);
        this.issues.delete(id);
      }
    }
    return ids;
  }

  dismiss(issueId) {
    this.issues.delete(issueId);
  }

  /** 從使用者輸入找出提到的設備（最長名稱優先，避免 AIR-020 / air-020 這類前綴誤判） */
  findDeviceInText(text) {
    const t = String(text || '').toLowerCase();
    const byName = [...this.devices].sort((a, b) => b.name.length - a.name.length);
    return byName.find((d) => t.includes(d.name.toLowerCase())) || null;
  }

  async listDevices() {
    await this.refresh();
    return this.devices;
  }

  async summary() {
    await this.refresh();
    return {
      total: this.devices.length,
      online: this.devices.filter((d) => d.connected).length,
      issues: [...this.issues.values()],
      error: this.error,
    };
  }

  /** Monitor 定期呼叫：回傳目前所有未處理的異常 */
  async detectIssues() {
    await this.refresh(true);
    return [...this.issues.values()];
  }

  stop() {
    this.mcp.stop();
  }
}

module.exports = { DeviceOnProvider, fmtTime };

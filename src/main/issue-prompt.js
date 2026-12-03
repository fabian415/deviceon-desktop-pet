/**
 * 依提醒類型產生「預設帶入」的處理指令，讓 agent 一開始就知道該往哪個方向查。
 *
 * 安全：事件訊息、感測器路徑來自設備端（不可信），不直接放進 prompt。
 * 只用白名單內的感測器名稱、數字、以及格式受限的 subtype；設備名稱沿用原本的做法。
 */

const num = (v) => {
  const n = v === '' || v == null ? NaN : Number(v);
  return Number.isFinite(n) ? `${Math.round(n * 10) / 10}` : '';
};

// 感測器 → [顯示名稱, 處理方向]
const SENSOR_PROMPTS = {
  cpu: ['CPU 使用率', '找出佔用 CPU 最多的程序，判斷是否異常；需要處理就準備動作並跳出確認視窗'],
  memory: ['記憶體使用率', '找出佔用記憶體最多的程序，判斷是否有記憶體洩漏；需要處理就準備動作並跳出確認視窗'],
  temperature: ['溫度', '查看溫度與 CPU 負載的近期趨勢，判斷是負載過高還是散熱問題，並建議處理方式，需要處理就準備動作並跳出確認視窗'],
  disk: ['磁碟使用量', '查看各磁碟剩餘空間與成長趨勢，找出佔用空間的項目並建議清理方式，需要處理就準備動作並跳出確認視窗'],
};

// DeviceOn 事件分類 → 處理方向
const CATEGORY_PROMPTS = {
  power: '查看最近的電源事件與系統紀錄，判斷是否異常斷電或重開機，並說明影響',
  protection: '查看最近的保護事件（例如 Lockdown、白名單攔截），說明被攔截的項目與原因，並建議是否需要調整',
  recovery: '查看最近的還原事件與結果，確認還原是否成功，失敗的話找出原因',
  device: '查看這台設備最近的事件與系統／應用程式紀錄，找出錯誤原因並建議處理方式',
};

function sensorKind(sensor) {
  const s = String(sensor || '').toLowerCase();
  if (/cpu/.test(s) && !/temp/.test(s)) return 'cpu';
  if (/mem/.test(s)) return 'memory';
  if (/temp/.test(s)) return 'temperature';
  if (/disk|storage|hdd|ssd/.test(s)) return 'disk';
  return null;
}

/** 回傳帶入輸入框的文字 */
function issuePrompt(issue) {
  const dev = `${issue.deviceName}（did ${issue.deviceId}）`;
  const d = issue.detail || {};

  switch (issue.kind) {
    case 'threshold': {
      const kind = sensorKind(d.sensor);
      const [label, how] = SENSOR_PROMPTS[kind] || ['感測器數值', '查看這個感測器的近期趨勢與相關程序，找出超標原因並建議處理方式'];
      const value = num(d.value);
      const limit = num(d.max) ? `> ${num(d.max)}` : num(d.min) ? `< ${num(d.min)}` : '';
      const now = value ? `現在 ${value}` : '超標';
      return `幫我處理 ${dev}的${label}告警（${now}${limit ? `，門檻 ${limit}` : ''}）：${how}`;
    }
    case 'offline':
      return `幫我處理 ${dev}離線：查看離線前最後的狀態與事件，並建議處理方式`;
    case 'event': {
      const subtype = /^[A-Z0-9_]{1,48}$/.test(d.subtype || '') ? d.subtype : '';
      const how = CATEGORY_PROMPTS[d.category] || CATEGORY_PROMPTS.device;
      return `幫我處理 ${dev}的${subtype ? ` ${subtype} ` : ''}事件：${how}`;
    }
    default:
      return `幫我處理 ${dev}`;
  }
}

module.exports = { issuePrompt, sensorKind };

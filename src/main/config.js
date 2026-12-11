const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  reportIntervalSec: 120,
  pollIntervalSec: 5,
  systemNotification: true,
  // Gateway 位址與 token 從 ~/.openclaw/openclaw.json 讀取（或環境變數 OPENCLAW_GATEWAY_TOKEN）
  openclaw: {
    agent: 'pet-deviceon', // 對話與處理任務
    timeoutSec: 900, // 單次請求上限：核准最多等 240 秒 + 診斷最長 600 秒
    sessionPrefix: 'desktop-pet',
  },
  // 對話框尺寸（px）。視窗會依此加大，並自動限制在螢幕可用範圍內
  ui: {
    chatWidth: 720,
    chatHeight: 920,
  },
  // DeviceOn 監控（寵物自己啟動唯讀的 deviceon-mcp，只開 common,logs；連線資訊沿用 OpenClaw 的 mcp.servers.deviceon，
  // 設定頁的「DeviceOn 連線」會直接改 openclaw.json，見 deviceon/connection.js）
  deviceon: {
    maxDevices: 200,
    eventLookbackMin: 30, // 每次查事件往回看幾分鐘（只會通知寵物啟動後的新事件）
  },
  // 技能巡檢（「🧩 技能」頁啟用；寵物直接呼叫唯讀的 MCP 工具，見 skills.js）
  skills: {
    cveIntervalMin: 60, // 應用程式 CVE 巡檢間隔
    cveMinCvss: 7, // CVSS 達到這個分數才通知；已被實際攻擊利用（CISA KEV）的一律通知
  },
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function merge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(base[k] || {}, v) : v;
  }
  return out;
}

/** 設定優先序：預設值 < 專案根目錄 config.json < userData/config.json */
function loadConfig(userDataDir) {
  const projectCfg = readJson(path.join(__dirname, '..', '..', 'config.json'));
  const userCfg = userDataDir ? readJson(path.join(userDataDir, 'config.json')) : {};
  return merge(merge(DEFAULTS, projectCfg), userCfg);
}

/**
 * 設定頁可以改的欄位（其他欄位只能手動編輯 config.json）。
 * 不包含任何 token／帳密：DeviceOn 連線資訊放在 ~/.openclaw/openclaw.json（設定頁另外處理，見 deviceon/connection.js）。
 */
const SETTINGS = [
  { key: 'pollIntervalSec', label: '監控輪詢間隔（秒）', type: 'int', min: 5, max: 3600 },
  { key: 'reportIntervalSec', label: '定時回報間隔（秒）', type: 'int', min: 30, max: 86400 },
  { key: 'systemNotification', label: '視窗不在前景時發系統通知', type: 'bool' },
  { key: 'ui.chatWidth', label: '對話框寬度（px）', type: 'int', min: 420, max: 1600 },
  { key: 'ui.chatHeight', label: '對話框高度（px）', type: 'int', min: 480, max: 1600 },
  { key: 'openclaw.agent', label: 'OpenClaw agent', type: 'text', pattern: '^[A-Za-z0-9_-]{1,64}$' },
  { key: 'openclaw.timeoutSec', label: '單次處理上限（秒）', type: 'int', min: 300, max: 3600 },
  { key: 'deviceon.eventLookbackMin', label: '每次查事件往回看（分鐘）', type: 'int', min: 5, max: 1440 },
  { key: 'deviceon.maxDevices', label: '監控的設備數上限', type: 'int', min: 1, max: 1000 },
  { key: 'skills.cveIntervalMin', label: 'CVE 巡檢間隔（分鐘）', type: 'int', min: 5, max: 1440 },
  { key: 'skills.cveMinCvss', label: 'CVE 通知門檻（CVSS，KEV 一律通知）', type: 'int', min: 0, max: 10 },
];

const getPath = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
function setPath(obj, key, value) {
  const ks = key.split('.');
  let o = obj;
  for (const k of ks.slice(0, -1)) o = o[k] && typeof o[k] === 'object' ? o[k] : (o[k] = {});
  o[ks[ks.length - 1]] = value;
}

/** 驗證設定頁送來的值；回傳 { values } 或 { errors: {key: 訊息} } */
function validateSettings(input) {
  const values = {};
  const errors = {};
  for (const f of SETTINGS) {
    if (!(f.key in (input || {}))) continue;
    const v = input[f.key];
    if (f.type === 'bool') values[f.key] = !!v;
    else if (f.type === 'enum') {
      if (f.options.some(([o]) => o === v)) values[f.key] = v;
      else errors[f.key] = '請選擇一個選項';
    } else if (f.type === 'int') {
      const n = Number(v);
      if (Number.isInteger(n) && n >= f.min && n <= f.max) values[f.key] = n;
      else errors[f.key] = `請輸入 ${f.min}～${f.max} 的整數`;
    } else if (f.type === 'text') {
      const t = String(v ?? '').trim();
      if (new RegExp(f.pattern).test(t)) values[f.key] = t;
      else errors[f.key] = '只能用英數字、底線、減號';
    }
  }
  return Object.keys(errors).length ? { errors } : { values };
}

/** 把設定頁的值寫進 userData/config.json（保留檔案裡其他欄位），權限 600 */
function saveUserSettings(userDataDir, values) {
  const file = path.join(userDataDir, 'config.json');
  const current = readJson(file);
  for (const [k, v] of Object.entries(values)) setPath(current, k, v);
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 });
  return file;
}

/** 設定頁要顯示的目前值 */
function currentSettings(cfg) {
  return Object.fromEntries(SETTINGS.map((f) => [f.key, getPath(cfg, f.key)]));
}

module.exports = { loadConfig, SETTINGS, validateSettings, saveUserSettings, currentSettings };

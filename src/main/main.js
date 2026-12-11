const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const { loadConfig, SETTINGS, validateSettings, saveUserSettings, currentSettings } = require('./config');
const { History } = require('./history');
const autostart = require('./autostart');
const { DeviceOnProvider, fmtTime } = require('./deviceon/provider');
const connection = require('./deviceon/connection');
const { Monitor } = require('./monitor');
const { issuePrompt } = require('./issue-prompt');
const { Assistant, DEFAULT_SUGGESTIONS } = require('./assistant');
const { ApprovalWatcher } = require('./openclaw/gateway');
const { SkillManager, findingText } = require('./skills');
const { OtaWatcher } = require('./deviceon/ota-watch');

const IS_LINUX = process.platform === 'linux';
// 視窗 = 對話框 + 右下角寵物／泡泡的空間（對應 styles.css 的 .panel right/bottom）
const PET_AREA_H = 180;
const SIDE_PAD = 30;

let win;
let tray;
let config;
let provider;
let monitor;
let assistant; // 對話：交給 OpenClaw pet-deviceon
let approvals; // 寵物當 OpenClaw 的核准端
let approverStatus = { online: null };
let dragOrigin = null;
let fullH = 0; // 對話框打開時的視窗高度
let chatOpen = false;
let anchorBottom = null; // 打開對話框前寵物（視窗底）的位置；空間不夠被往下推時，關閉後回到這裡
let history; // 任務歷史紀錄（userData/history.jsonl）
let skills; // 技能列表與巡檢排程（skills.js）
let otaWatch; // 修補精靈更新設備時的 OTA 進度追蹤（deviceon/ota-watch.js）

// setShape（點擊區域）在 X11 / XWayland 下才確定有效。開發時由 scripts/dev.js 帶參數，打包後在這裡補上
if (IS_LINUX) app.commandLine.appendSwitch('ozone-platform', 'x11');
// 開發版與打包版共用同一個資料夾（設定、歷史紀錄），不要因為 productName 不同而分開
app.setPath('userData', path.join(app.getPath('appData'), 'openclaw-desktop-pet'));

// `--quit`：停止正在執行的小幫手（例如 `npm run stop`、`openclaw-desktop-pet --quit`）。
// 已經有一個在執行時，它會在 second-instance 收到參數後自己結束；沒有在執行就直接離開
const QUIT_REQUEST = process.argv.includes('--quit');
if (!app.requestSingleInstanceLock()) {
  if (QUIT_REQUEST) console.log('已通知執行中的小幫手結束');
  app.exit(0);
} else if (QUIT_REQUEST) {
  console.log('小幫手沒有在執行');
  app.exit(0);
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function systemNotify(title, body) {
  if (!config.systemNotification || !Notification.isSupported()) return;
  if (win && win.isVisible() && win.isFocused()) return; // 視窗在前景就只用泡泡
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => {
    win.show();
    send('pet:open-latest');
  });
  n.show();
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  // 對話框關閉時視窗只有寵物那一塊（PET_AREA_H 高），才能拖到螢幕上方：
  // 視窗管理員不讓視窗頂端超過工作列，整個對話框高度的視窗會讓寵物幾乎無法往上移。
  const winW = Math.min(config.ui.chatWidth + SIDE_PAD, workArea.width - 24);
  fullH = Math.min(config.ui.chatHeight + PET_AREA_H, workArea.height);
  win = new BrowserWindow({
    width: winW,
    height: PET_AREA_H,
    x: workArea.x + workArea.width - winW - 12,
    y: workArea.y + workArea.height - PET_AREA_H,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  // 透明區域點擊穿透。Linux 不支援 { forward: true }，改由 renderer 回報互動區域並用 setShape 限制可點範圍
  if (!IS_LINUX) win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (process.argv.includes('--dev')) win.webContents.openDevTools({ mode: 'detach' });
}

/**
 * 對話框開／關時調整視窗高度，寵物（視窗底）盡量留在原地。
 * 上方空間不夠放對話框時把視窗往下推，關閉後回到原本的位置。
 */
function setChatOpen(open) {
  if (!win || win.isDestroyed() || open === chatOpen) return;
  chatOpen = open;
  const b = win.getBounds();
  const { workArea } = screen.getDisplayMatching(b);
  let bottom = b.y + b.height;
  if (open) anchorBottom = bottom;
  else if (anchorBottom != null) bottom = anchorBottom;
  const height = open ? Math.min(fullH, workArea.height) : PET_AREA_H;
  const y = Math.max(workArea.y, Math.min(bottom - height, workArea.y + workArea.height - height));
  win.setResizable(true); // Linux 上不可調整大小的視窗 setBounds 可能改不了尺寸
  win.setBounds({ x: b.x, y, width: b.width, height });
  win.setResizable(false);
  if (!open) anchorBottom = null;
}

/** 產生 32x32 紅色圓點當托盤圖示（免外部圖檔） */
function trayIcon() {
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - 15.5;
      const dy = y - 15.5;
      const inside = dx * dx + dy * dy <= 14 * 14;
      const i = (y * size + x) * 4;
      buf[i] = 0x2e; // B
      buf[i + 1] = 0x43; // G
      buf[i + 2] = 0xe8; // R
      buf[i + 3] = inside ? 255 : 0;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function approverLabel() {
  if (approverStatus.online === null) return '核准端：連線中…';
  return approverStatus.online ? '核准端：已連線 OpenClaw' : '⚠ 核准端：連不到 OpenClaw（確認動作會卡住）';
}

function buildMenu() {
  return Menu.buildFromTemplate([
    { label: `連線：${provider.label}`, enabled: false },
    { type: 'separator' },
    { label: '打開小幫手', click: () => { win.show(); send('chat:open'); } },
    { label: '立即回報狀態', click: () => monitor.report() },
    { label: '清除所有提醒', click: () => clearAllAlerts() },
    { label: '技能', click: () => { win.show(); send('view:open', 'skills'); } },
    { label: '歷史紀錄', click: () => { win.show(); send('view:open', 'history'); } },
    { label: '設定', click: () => { win.show(); send('view:open', 'settings'); } },
    { label: approverLabel(), enabled: false },
    { label: '開始新對話', click: () => { assistant.newSession(); send('chat:reset'); } },
    { type: 'separator' },
    { label: win && win.isVisible() ? '隱藏寵物' : '顯示寵物', click: () => (win.isVisible() ? win.hide() : win.show()) },
    { label: '重新載入', click: () => win.reload() },
    { label: '結束小幫手', click: () => app.quit() },
  ]);
}

/** 手動清除：清掉 provider 的提醒，並通知畫面消除紅點 */
function clearAllAlerts() {
  const ids = provider.dismissAll ? provider.dismissAll() : [];
  monitor.known = new Set();
  send('pet:notify', { kind: 'cleared', ids, all: true, time: Date.now() });
}

function reportText(r) {
  if (r.error && !r.total) return `讀不到 DeviceOn：${r.error}`;
  const base = r.greeting ? `嗨！我在幫你盯著 DeviceOn 上 ${r.total} 台設備 🦞` : `定時回報：DeviceOn ${r.total} 台設備`;
  const online = `${r.online} 台在線`;
  return r.issues.length ? `${base}，${online}，${r.issues.length} 個提醒待處理` : `${base}，${online}，沒有待處理的提醒`;
}

/**
 * 交給 assistant，依 agent 的結論發泡泡和系統通知。
 * opts.retry：失敗時「再處理一次」要帶入的指令（修補精靈用；預設是「幫我處理 <設備>」）
 */
async function handleDeviceOnChat(text, opts = {}) {
  let res;
  try {
    res = await assistant.handle(text, (step) => send('chat:step', step));
  } catch (err) {
    const text2 = `OpenClaw 沒有回應：${err.message}`;
    history.add({ kind: 'agent', input: text, outcome: 'error', text: text2, trace: err.trace });
    return { type: 'text', text: text2, error: true, trace: err.trace };
  }
  if (res.type !== 'agent') return res; // 快速查詢（數量、狀態）不記歷史
  history.add({
    kind: 'agent',
    input: text,
    deviceName: res.deviceName,
    outcome: res.outcome,
    text: res.text,
    elapsedMs: res.elapsedMs,
    trace: res.trace,
  });

  const head = res.text.split('\n')[0].replace(/[*#]/g, '').slice(0, 80);
  if (res.outcome === 'success') {
    const resolvedIssueIds = res.deviceName ? provider.resolveDevice(res.deviceName) : [];
    const toast = res.deviceName ? `${res.deviceName}：${head} 👍` : `${head} 👍`;
    send('pet:notify', { kind: 'success', text: toast, time: Date.now(), resolvedIssueIds });
    systemNotify('✅ 處理完成', toast);
  } else if (res.outcome === 'fail') {
    const toast = res.deviceName ? `${res.deviceName}：${head}` : head;
    const retry = typeof opts?.retry === 'string' ? opts.retry : res.deviceName ? `幫我處理 ${res.deviceName}` : undefined;
    send('pet:notify', { kind: 'fail', text: toast, time: Date.now(), retry });
    systemNotify('❌ 需要你看一下', toast);
  }
  return res;
}

function setupApprovals() {
  approvals = new ApprovalWatcher();
  approvals.on('request', (a) => {
    win.show();
    send('approval:request', a);
    systemNotify(`🦞 需要你確認：${a.action}`, '小幫手要執行會改變設備的動作，請到寵物的對話框按「允許」或「拒絕」。');
  });
  approvals.on('gone', (id, decision) => send('approval:gone', { id, decision }));
  approvals.on('status', (s) => {
    approverStatus = s;
    send('approval:status', s);
    if (s.online === false) console.warn('[approvals] 連不到 OpenClaw：', s.error);
  });
  approvals.start();
}

function setupIpc() {
  ipcMain.on('win:ignore-mouse', (_e, ignore) => {
    if (IS_LINUX) return;
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(!!ignore, { forward: true });
  });
  ipcMain.on('win:shape', (_e, rects) => {
    if (!IS_LINUX || !win || win.isDestroyed() || !Array.isArray(rects) || !rects.length) return;
    win.setShape(rects);
  });
  ipcMain.on('win:drag-start', () => {
    const [x, y] = win.getPosition();
    dragOrigin = { x, y };
  });
  ipcMain.on('win:drag', (_e, { dx, dy }) => {
    if (!dragOrigin) return;
    win.setPosition(Math.round(dragOrigin.x + dx), Math.round(dragOrigin.y + dy));
    anchorBottom = null; // 使用者自己移過，關閉對話框時就停在現在的位置
  });
  ipcMain.on('win:drag-end', () => {
    dragOrigin = null;
  });
  ipcMain.handle('win:chat-open', (_e, open) => setChatOpen(!!open));
  ipcMain.on('pet:context-menu', () => buildMenu().popup({ window: win }));

  ipcMain.handle('app:info', () => ({
    chips: DEFAULT_SUGGESTIONS,
    approver: approverStatus,
  }));
  ipcMain.handle('chat:send', (_e, text, opts) => handleDeviceOnChat(text, opts));
  ipcMain.handle('approval:resolve', async (_e, { id, decision }) => {
    try {
      return { ok: true, ...(await approvals.resolve(id, decision)) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // 技能：列表、啟用／停用定時巡檢、立即執行
  ipcMain.handle('skills:list', () => skills.list());
  ipcMain.handle('skills:toggle', (_e, { name, on }) => {
    try {
      return { ok: true, monitor: skills.setEnabled(name, on) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('skills:run', (_e, name) => skills.runNow(name, { manual: true }).catch((err) => ({ ok: false, error: err.message })));
  // 修補精靈更新完設備後的複掃：不算手動，不會額外跳提醒，只更新畫面
  ipcMain.handle('skills:rescan', (_e, name) => skills.runNow(name).catch((err) => ({ ok: false, error: err.message })));
  // OTA 進度：修補精靈按「更新這台」時開始追蹤，結果透過 'ota:progress' 推回畫面
  ipcMain.handle('ota:watch', (_e, w) => otaWatch.watch(w));
  ipcMain.handle('ota:unwatch', (_e, key) => otaWatch.unwatch(key));

  // 歷史紀錄
  ipcMain.handle('history:list', () => history.list());
  ipcMain.handle('history:clear', () => {
    history.clear();
    return true;
  });

  // 設定頁（改完要重新啟動才會套用；autostart 立即生效）
  ipcMain.handle('settings:get', () => ({
    fields: SETTINGS,
    values: currentSettings(config),
    autostart: autostart.isEnabled(),
    file: path.join(app.getPath('userData'), 'config.json'),
    connection: connection.getConnection(), // 不含密碼、token
    version: app.getVersion(),
  }));
  ipcMain.handle('settings:save', (_e, input) => {
    const r = validateSettings(input);
    if (r.errors) return { ok: false, errors: r.errors };
    try {
      const file = saveUserSettings(app.getPath('userData'), r.values);
      return { ok: true, file };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('settings:autostart', (_e, on) => {
    try {
      return { ok: true, enabled: autostart.setEnabled(!!on) };
    } catch (err) {
      return { ok: false, error: err.message, enabled: autostart.isEnabled() };
    }
  });
  ipcMain.handle('app:relaunch', () => relaunch());
  ipcMain.handle('app:quit', () => app.quit());

  // DeviceOn 連線（存在 ~/.openclaw/openclaw.json，寵物和 OpenClaw agent 共用）
  ipcMain.handle('connection:test', async (_e, input) => {
    const r = connection.validateConnection(input);
    if (r.errors) return { ok: false, errors: r.errors };
    return connection.testConnection(r.env);
  });
  ipcMain.handle('connection:save', async (_e, input) => {
    const r = connection.validateConnection(input);
    if (r.errors) return { ok: false, errors: r.errors };
    try {
      await connection.saveConnection(r.env);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  // 重新啟動服務：先重啟 OpenClaw Gateway（agent 用新的帳密），再重新啟動小幫手（監控用新的帳密）
  ipcMain.handle('services:restart', async () => {
    try {
      await connection.restartGateway();
    } catch (err) {
      return { ok: false, error: err.message };
    }
    setTimeout(relaunch, 300); // 先讓畫面收到結果
    return { ok: true };
  });
}

function relaunch() {
  app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--quit') });
  app.quit(); // 走 before-quit，正常關掉 MCP 子程序
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.openclaw.desktop-pet');
  config = loadConfig(app.getPath('userData'));
  history = new History(app.getPath('userData'));
  provider = new DeviceOnProvider(config);
  assistant = new Assistant(provider, config);
  monitor = new Monitor(provider, config);
  skills = new SkillManager(config, app.getPath('userData'));
  otaWatch = new OtaWatcher();
  otaWatch.on('progress', (p) => send('ota:progress', p));

  createWindow();
  setupIpc();

  tray = new Tray(trayIcon());
  tray.setToolTip('OpenClaw 小幫手');
  tray.on('click', () => (win.isVisible() ? win.hide() : win.show()));
  tray.on('right-click', () => tray.popUpContextMenu(buildMenu()));

  monitor.on('task', (issue) => {
    send('pet:notify', {
      kind: 'alert',
      text: issue.message,
      time: issue.createdAt,
      issue,
      fill: issuePrompt(issue),
    });
    systemNotify(`⚠ ${issue.deviceName} ${issue.title}`, `${issue.message}（${fmtTime(issue.createdAt)}）`);
  });
  monitor.on('cleared', (ids) => send('pet:notify', { kind: 'cleared', ids, time: Date.now() }));
  monitor.on('report', (r) => {
    send('pet:notify', { kind: 'report', text: reportText(r), time: Date.now(), summary: r });
  });

  // 技能巡檢發現風險：一次掃描只通知一則（skills.js 已限制定時掃描一個週期最多提醒一次）
  skills.on('findings', (_name, findings) => {
    const text =
      findings.length === 1
        ? findingText(findings[0])
        : `巡檢發現 ${findings.length} 個有漏洞的應用程式：${findings.map((f) => f.title).join('、')}`;
    send('pet:notify', { kind: 'cve', text, time: Date.now(), finding: findings[0], findings });
    systemNotify('🛡 發現有漏洞的應用程式', text);
  });
  skills.on('scanned', (name, findings) => send('skills:scanned', { name, findings, time: Date.now() }));
  skills.on('changed', (name, monitorInfo) => send('skills:changed', { name, monitor: monitorInfo }));
  skills.on('error', (name, err) => {
    const label = skills.monitorInfo(name)?.label || name;
    send('pet:notify', { kind: 'fail', text: `${label}失敗：${err.message}`, time: Date.now() });
  });

  win.webContents.once('did-finish-load', () => {
    monitor.start();
    setupApprovals();
    skills.start();
  });
});

app.on('second-instance', (_e, argv) => {
  if (argv.includes('--quit')) return app.quit();
  if (win) win.show();
});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  approvals?.stop();
  monitor?.stop();
  skills?.stop();
  otaWatch?.stop();
  provider?.stop?.();
});

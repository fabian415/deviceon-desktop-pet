const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('pet', {
  // 視窗
  platform: process.platform,
  setIgnoreMouse: (ignore) => ipcRenderer.send('win:ignore-mouse', ignore),
  setShape: (rects) => ipcRenderer.send('win:shape', rects),
  dragStart: () => ipcRenderer.send('win:drag-start'),
  drag: (dx, dy) => ipcRenderer.send('win:drag', { dx, dy }),
  dragEnd: () => ipcRenderer.send('win:drag-end'),
  setChatOpen: (open) => ipcRenderer.invoke('win:chat-open', open),
  contextMenu: () => ipcRenderer.send('pet:context-menu'),
  // 對話
  info: () => ipcRenderer.invoke('app:info'),
  send: (text, opts) => ipcRenderer.invoke('chat:send', text, opts),
  // 核准：decision = 'allow-once' | 'deny'
  resolveApproval: (id, decision) => ipcRenderer.invoke('approval:resolve', { id, decision }),
  // 技能：列表、啟用／停用定時巡檢、立即執行
  listSkills: () => ipcRenderer.invoke('skills:list'),
  toggleSkill: (name, on) => ipcRenderer.invoke('skills:toggle', { name, on }),
  runSkill: (name) => ipcRenderer.invoke('skills:run', name),
  onSkillChanged: on('skills:changed'),
  rescanSkill: (name) => ipcRenderer.invoke('skills:rescan', name),
  onSkillScanned: on('skills:scanned'),
  watchOta: (w) => ipcRenderer.invoke('ota:watch', w),
  unwatchOta: (key) => ipcRenderer.invoke('ota:unwatch', key),
  onOtaProgress: on('ota:progress'),
  // 歷史紀錄、設定
  listHistory: () => ipcRenderer.invoke('history:list'),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (values) => ipcRenderer.invoke('settings:save', values),
  setAutostart: (on) => ipcRenderer.invoke('settings:autostart', on),
  relaunch: () => ipcRenderer.invoke('app:relaunch'),
  quit: () => ipcRenderer.invoke('app:quit'),
  // DeviceOn 連線（寫入 ~/.openclaw/openclaw.json）與重新啟動服務（OpenClaw Gateway + 小幫手）
  testConnection: (values) => ipcRenderer.invoke('connection:test', values),
  saveConnection: (values) => ipcRenderer.invoke('connection:save', values),
  restartServices: () => ipcRenderer.invoke('services:restart'),
  // 事件
  onOpenView: on('view:open'),
  onNotify: on('pet:notify'),
  onStep: on('chat:step'), // MCP 工具呼叫的處理過程
  onOpenChat: on('chat:open'),
  onOpenLatest: on('pet:open-latest'),
  onChatReset: on('chat:reset'),
  onApproval: on('approval:request'),
  onApprovalGone: on('approval:gone'),
  onApprovalStatus: on('approval:status'),
});

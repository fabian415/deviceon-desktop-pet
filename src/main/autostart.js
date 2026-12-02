/**
 * 開機（登入）自動啟動。
 *  - Linux：寫 ~/.config/autostart/openclaw-desktop-pet.desktop（Electron 的 setLoginItemSettings 在 Linux 不支援）
 *  - Windows / macOS：app.setLoginItemSettings
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const DESKTOP_FILE = path.join(os.homedir(), '.config', 'autostart', 'openclaw-desktop-pet.desktop');

/** 啟動指令：AppImage 用 $APPIMAGE；安裝版用執行檔；開發中用 electron + 專案目錄 */
function linuxExec() {
  const q = (s) => (/[\s"'\\]/.test(s) ? `"${s.replace(/(["\\$`])/g, '\\$1')}"` : s);
  const flags = '--no-sandbox --ozone-platform=x11';
  if (process.env.APPIMAGE) return `${q(process.env.APPIMAGE)} ${flags}`;
  if (app.isPackaged) return `${q(process.execPath)} ${flags}`;
  return `${q(process.execPath)} ${q(app.getAppPath())} ${flags}`;
}

function isEnabled() {
  if (process.platform === 'linux') {
    try {
      const s = fs.readFileSync(DESKTOP_FILE, 'utf8');
      return !/^X-GNOME-Autostart-enabled=false/m.test(s) && !/^Hidden=true/m.test(s);
    } catch {
      return false;
    }
  }
  return app.getLoginItemSettings().openAtLogin;
}

function setEnabled(on) {
  if (process.platform === 'linux') {
    if (!on) {
      fs.rmSync(DESKTOP_FILE, { force: true });
      return false;
    }
    fs.mkdirSync(path.dirname(DESKTOP_FILE), { recursive: true });
    fs.writeFileSync(
      DESKTOP_FILE,
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=OpenClaw 小幫手',
        'Comment=DeviceOn 設備監控桌面寵物',
        `Exec=${linuxExec()}`,
        'Terminal=false',
        // 等桌面與 OpenClaw Gateway 先起來
        'X-GNOME-Autostart-Delay=15',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );
    return true;
  }
  app.setLoginItemSettings({ openAtLogin: !!on });
  return isEnabled();
}

module.exports = { isEnabled, setEnabled, DESKTOP_FILE };

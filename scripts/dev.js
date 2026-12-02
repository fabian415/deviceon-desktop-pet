// 跨平台啟動 Electron：Linux 自動補上必要參數，其他平台照原樣執行
const { spawn } = require('child_process');
const electron = require('electron'); // 在 Node 中 require 會回傳 Electron 執行檔路徑

const args = ['.', ...process.argv.slice(2)];
if (process.platform === 'linux') {
  // Ubuntu 23.10+ 的 AppArmor 擋掉 user namespace 沙箱，而 chrome-sandbox 未設 setuid
  args.push('--no-sandbox');
  // setShape（點擊區域）在 X11 / XWayland 下才確定有效
  args.push('--ozone-platform=x11');
}

const child = spawn(electron, args, { stdio: 'inherit' });
child.on('close', (code, signal) => process.exit(signal ? 1 : code ?? 0));
['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => child.kill(sig)));

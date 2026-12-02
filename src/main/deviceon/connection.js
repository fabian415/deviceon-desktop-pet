/**
 * DeviceOn 連線資訊（server 網址、帳號、密碼、TLS 驗證）的讀取、測試與修改。
 *
 * 連線資訊只存在 ~/.openclaw/openclaw.json 的 mcp.servers.deviceon.env，
 * 寵物的唯讀監控和 OpenClaw 的 pet-deviceon agent 共用同一份，所以這裡改的是 openclaw.json，
 * 不是寵物自己的 config.json。
 *
 *  - 讀：直接讀 openclaw.json，但密碼與 token 永遠不回傳給畫面，只回傳「有沒有設定」
 *  - 寫：透過 `openclaw config patch --stdin`（帳密走 stdin，不會出現在命令列參數裡；OpenClaw 會先做 schema 驗證）
 *  - 套用：`openclaw daemon restart` 重啟 Gateway，讓 agent 用新的帳密重新啟動 deviceon-mcp
 */

const { spawn } = require('child_process');
const { McpClient, loadServerConfig } = require('./mcp-client');

const SERVER = 'deviceon';
const IS_WIN = process.platform === 'win32';

/** 給設定頁顯示的目前值（不含密碼、token） */
function getConnection() {
  try {
    const env = loadServerConfig(SERVER).env || {};
    return {
      ok: true,
      baseUrl: env.DEVICEON_BASE_URL || '',
      username: env.DEVICEON_USERNAME || '',
      hasPassword: !!env.DEVICEON_PASSWORD,
      hasToken: !!env.DEVICEON_TOKEN,
      verifyTls: !/^(0|false|no|off)$/i.test(String(env.DEVICEON_VERIFY_TLS ?? 'true')),
    };
  } catch (err) {
    return { ok: false, error: err.message, baseUrl: '', username: '', hasPassword: false, hasToken: false, verifyTls: true };
  }
}

/**
 * 驗證設定頁送來的值。密碼留空 = 沿用目前的密碼。
 * 回傳 { env }（要寫進 openclaw.json 的變更，null 表示刪除）或 { errors }
 */
function validateConnection(input = {}) {
  const errors = {};
  const cur = getConnection();
  const baseUrl = String(input.baseUrl ?? '').trim().replace(/\/+$/, '');
  const username = String(input.username ?? '').trim();
  const password = String(input.password ?? '');

  try {
    const u = new URL(baseUrl);
    if (!/^https?:$/.test(u.protocol)) throw new Error();
  } catch {
    errors.baseUrl = '請輸入 http:// 或 https:// 開頭的網址，例如 https://deviceon.example.com/rmm';
  }
  if (!username || username.length > 256 || /\s/.test(username)) errors.username = '請輸入帳號（不能有空白）';
  if (password.length > 512 || /[\r\n]/.test(password)) errors.password = '密碼格式不正確';
  if (!password && !cur.hasPassword) errors.password = '目前沒有密碼，請輸入';
  if (Object.keys(errors).length) return { errors };

  const env = {
    DEVICEON_BASE_URL: baseUrl,
    DEVICEON_USERNAME: username,
    // 自簽憑證才需要關掉；開啟時直接移除變數（deviceon-mcp 預設就是驗證）
    DEVICEON_VERIFY_TLS: input.verifyTls === false ? 'false' : null,
  };
  if (password) {
    env.DEVICEON_PASSWORD = password;
    // deviceon-mcp 有 token 時會優先用 token；改用帳密登入就把舊 token 拿掉，免得新帳密沒有生效
    if (cur.hasToken) env.DEVICEON_TOKEN = null;
  }
  return { env };
}

/** 用指定的連線資訊啟動一個臨時的唯讀 deviceon-mcp，查一台設備確認帳密可用 */
async function testConnection(env, timeoutMs = 45_000) {
  const client = new McpClient({ serverName: SERVER, callTimeoutMs: timeoutMs, envOverride: env });
  const t0 = Date.now();
  try {
    const data = await Promise.race([
      client.call('list_devices', { limit: 1 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`超過 ${Math.round(timeoutMs / 1000)} 秒沒有回應`)), timeoutMs)),
    ]);
    return { ok: true, elapsedMs: Date.now() - t0, total: Number.isInteger(data?.total) ? data.total : undefined };
  } catch (err) {
    const msg = err.message || String(err);
    if (/API error 40[13]|unauthori[sz]ed|login failed/i.test(msg)) return { ok: false, error: `帳號或密碼錯誤，或帳號沒有權限（${msg.replace(/^Error executing tool \w+: /, '')}）` };
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|timed? ?out|Name or service not known|ConnectError|ConnectTimeout/i.test(msg)) return { ok: false, error: `連不到 DeviceOn server，請確認網址（${msg}）` };
    if (/CERTIFICATE|SSL/i.test(msg)) return { ok: false, error: `TLS 憑證驗證失敗；自簽憑證請關閉「驗證 TLS 憑證」（${msg}）` };
    return { ok: false, error: msg };
  } finally {
    client.stop();
  }
}

/** 執行 openclaw CLI。input 會寫進 stdin。回傳 { code, stdout, stderr } */
function runOpenclaw(args, { input, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    // Windows 的 openclaw 是 .cmd，要透過 shell 執行；參數都是固定字串，沒有使用者輸入
    const proc = spawn('openclaw', args, { shell: IS_WIN, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`openclaw ${args[0]} 超過 ${Math.round(timeoutMs / 1000)} 秒沒有完成`));
    }, timeoutMs);
    proc.stdout.on('data', (c) => (stdout += c));
    proc.stderr.on('data', (c) => (stderr += c));
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err.code === 'ENOENT' ? new Error('找不到 openclaw 指令（請確認已安裝並在 PATH 中）') : err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    proc.stdin.end(input ?? '');
  });
}

const tail = (r) => (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n');

/** 把變更寫進 openclaw.json（OpenClaw 會先驗證 schema，失敗就不會寫入） */
async function saveConnection(env) {
  const patch = { mcp: { servers: { [SERVER]: { env } } } };
  const r = await runOpenclaw(['config', 'patch', '--stdin'], { input: JSON.stringify(patch) });
  if (r.code !== 0) throw new Error(`寫入 openclaw.json 失敗：${tail(r) || `exit ${r.code}`}`);
}

/** 重啟 OpenClaw Gateway 服務，讓 agent 用新的連線資訊 */
async function restartGateway() {
  const r = await runOpenclaw(['daemon', 'restart']);
  if (r.code !== 0) throw new Error(`重啟 OpenClaw Gateway 失敗：${tail(r) || `exit ${r.code}`}`);
}

module.exports = { getConnection, validateConnection, testConnection, saveConnection, restartGateway };

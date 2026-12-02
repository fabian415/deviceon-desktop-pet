/**
 * 寵物的 OpenClaw 核准端（獨立程序，用系統的 Node ≥ 22.19 執行；Electron 33 內建 Node 20 無法載入官方 client）。
 *
 * 為什麼需要它：OpenClaw 2026.11 起，核准請求提出當下必須有「連線中的核准端」，否則立刻取消
 * （Plugin approval unavailable (no approval route)）。舊版的 CLI 輪詢不算核准端。
 *
 * 連線方式：本機 loopback、共用 Gateway token、backend 身分（不需裝置配對），宣告 plugin-approvals 能力。
 * 權限 operator.admin + operator.approvals + operator.read：HTTP 發起的回合，其核准請求只對 admin 連線可見
 * （見 docs/deviceon-openclaw-sop.md Phase 8）。寵物本來就持有同一把 token，沒有增加實際權力。
 *
 * 這個程序只做三件事：接收 plugin.approval.requested / resolved 事件、連線時用 plugin.approval.list 補抓、
 * 用 plugin.approval.resolve 回覆。只處理 deviceon-confirm-gate 的請求，只接受 allow-once / deny。
 *
 * 與寵物主程序的通訊：stdout 每行一個 JSON（status / request / gone / result / log），
 * stdin 每行一個 JSON（{ cmd: 'resolve', reqId, id, decision }）。stdin 關閉（寵物結束）就離開。
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { GatewayClient } from '@openclaw/gateway-client';

const PLUGIN_ID = 'deviceon-confirm-gate';
const TITLE_PREFIX = 'DeviceOn：';
const DECISIONS = new Set(['allow-once', 'deny']);

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const log = (level, message) => send({ type: 'log', level, message });

function readGatewayConfig() {
  const file = process.env.OPENCLAW_CONFIG_PATH || join(homedir(), '.openclaw', 'openclaw.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  return {
    port: cfg?.gateway?.port || 18789,
    token: process.env.OPENCLAW_GATEWAY_TOKEN || cfg?.gateway?.auth?.token,
  };
}

/** 只轉送 DeviceOn 核准關卡的請求；其他核准（exec、其他 plugin）一律不碰 */
function isDeviceOnApproval(a) {
  const r = a?.request || {};
  return r.pluginId === PLUGIN_ID && String(r.title || '').startsWith(TITLE_PREFIX);
}

function toItem(a) {
  const r = a.request;
  return {
    id: a.id,
    title: r.title,
    description: r.description || '',
    severity: r.severity,
    allowedDecisions: r.allowedDecisions,
    toolCallId: r.toolCallId,
    agentId: r.agentId,
    sessionKey: r.sessionKey,
    createdAtMs: a.createdAtMs,
    expiresAtMs: a.expiresAtMs,
  };
}

const pending = new Set(); // 目前轉送給寵物、尚未結束的核准 id
let client = null;
let online = null;

function setOnline(value, error) {
  if (online === value && !error) return;
  online = value;
  send({ type: 'status', online: value, error: error || undefined });
}

function announce(a) {
  if (!isDeviceOnApproval(a) || pending.has(a.id)) return;
  pending.add(a.id);
  send({ type: 'request', item: toItem(a) });
}

function retire(id, decision) {
  if (!pending.delete(id)) return;
  send({ type: 'gone', id, decision });
}

async function backfill() {
  try {
    const list = await client.request('plugin.approval.list', {});
    const items = Array.isArray(list) ? list : list?.approvals || [];
    const current = new Set(items.map((a) => a.id));
    for (const a of items) announce(a);
    for (const id of [...pending]) if (!current.has(id)) retire(id, null); // 斷線期間已結束的
  } catch (err) {
    log('warn', `plugin.approval.list 失敗：${err.message}`);
  }
}

function start() {
  let gw;
  try {
    gw = readGatewayConfig();
  } catch (err) {
    setOnline(false, `讀不到 ~/.openclaw/openclaw.json：${err.message}`);
    setTimeout(start, 10_000);
    return;
  }
  if (!gw.token) {
    setOnline(false, 'openclaw.json 沒有 gateway.auth.token');
    setTimeout(start, 10_000);
    return;
  }
  client = new GatewayClient({
    url: `ws://127.0.0.1:${gw.port}`, // 只連本機
    token: gw.token,
    clientName: 'gateway-client',
    mode: 'backend',
    clientDisplayName: 'Desktop Pet approver',
    clientVersion: process.env.PET_VERSION || '0.1.0',
    platform: process.platform,
    role: 'operator',
    scopes: ['operator.admin', 'operator.approvals', 'operator.read'],
    caps: ['plugin-approvals'],
    minProtocol: 4,
    maxProtocol: 4,
    onHelloOk: () => {
      setOnline(true);
      backfill();
    },
    onConnectError: (err) => setOnline(false, err.message),
    onClose: (code, reason) => setOnline(false, `連線中斷（${code}${reason ? ` ${reason}` : ''}）`),
    onEvent: (ev) => {
      if (ev.event === 'plugin.approval.requested') announce(ev.payload);
      else if (ev.event === 'plugin.approval.resolved') retire(ev.payload?.id, ev.payload?.decision ?? null);
    },
  });
  client.start(); // 斷線後由 client 自動重連（1 秒起、最長約 30 秒）
}

async function handleCommand(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.cmd !== 'resolve') return;
  const { reqId, id, decision } = msg;
  const reply = (ok, error) => send({ type: 'result', reqId, ok, error });
  if (!DECISIONS.has(decision)) return reply(false, `不支援的決定：${decision}`);
  if (!pending.has(id)) return reply(false, '這筆核准已結束或不是 DeviceOn 的請求');
  if (!client || online !== true) return reply(false, '核准端目前沒有連上 OpenClaw');
  try {
    await client.request('plugin.approval.resolve', { id, decision });
    reply(true);
  } catch (err) {
    reply(false, err.message);
  }
}

createInterface({ input: process.stdin }).on('line', handleCommand).on('close', () => {
  client?.stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  client?.stop();
  process.exit(0);
});

start();

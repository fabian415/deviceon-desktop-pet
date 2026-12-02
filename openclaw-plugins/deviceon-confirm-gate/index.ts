/**
 * deviceon-confirm-gate：每一次 DeviceOn confirm_action 都必須由人核准。
 *
 *  - after_tool_call：記下 request_* 回傳的 confirm_token → {action, summary, warnings}，只用於顯示
 *  - before_tool_call：攔下 confirm_action，一律 requireApproval（查不到摘要也照樣要求核准）
 *  - 處理過程追蹤：每次 deviceon__* 工具的開始／結束／核准結果，寫到
 *    ~/.openclaw/logs/deviceon-trace/<sessionKey>.jsonl，讓桌面寵物顯示「處理過程」（token 已遮蔽）
 *
 * 沒有核准端在線、逾時、取消、拒絕 → OpenClaw 一律擋下，confirm_action 不會送到 MCP server。
 * 詳見 docs/deviceon-openclaw-sop.md Phase 4。
 */
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

type Pending = { action: string; summary: unknown; warnings: string[]; at: number };

const pending = new Map<string, Pending>();
const TTL_MS = 5 * 60_000; // 對齊 DEVICEON_CONFIRM_TTL_SEC=300
const APPROVAL_TIMEOUT_MS = 240_000; // 比 token TTL 短，避免按了允許才發現 token 已失效
const DEBUG = false; // 除錯時改成 true：hook 觸發紀錄寫到 ~/.openclaw/logs/deviceon-gate-debug.log（token 已遮蔽）
// 用 homedir()，不要用 process.env.HOME：Windows 通常沒有 HOME
const DEBUG_FILE = join(homedir(), ".openclaw", "logs", "deviceon-gate-debug.log");
function trace(msg: string) {
  if (!DEBUG) return;
  try {
    appendFileSync(DEBUG_FILE, `${new Date().toISOString()} pid=${process.pid} ${msg}\n`);
  } catch { /* ignore */ }
}

// ---- 處理過程追蹤（給桌面寵物看；只記 deviceon__* 工具）----
const TRACE_DIR = join(homedir(), ".openclaw", "logs", "deviceon-trace");
const TRACE_KEEP_MS = 2 * 24 * 3600_000;
const PREVIEW_MAX = 6000;
const traceFileFor = (sessionKey: string) =>
  join(TRACE_DIR, `${sessionKey.toLowerCase().replace(/[^a-z0-9._-]/g, "_")}.jsonl`);

function initTraceDir() {
  try {
    mkdirSync(TRACE_DIR, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (const f of readdirSync(TRACE_DIR)) {
      const full = join(TRACE_DIR, f);
      if (now - statSync(full).mtimeMs > TRACE_KEEP_MS) unlinkSync(full);
    }
  } catch { /* ignore */ }
}

function emitStep(ctx: { sessionKey?: string } | undefined, rec: Record<string, unknown>) {
  if (!ctx?.sessionKey) return;
  try {
    appendFileSync(traceFileFor(ctx.sessionKey), JSON.stringify({ ...rec, at: Date.now() }) + "\n", { mode: 0o600 });
  } catch { /* 追蹤失敗不影響工具執行 */ }
}

/** 參數：遮蔽 confirm_token */
function safeParams(params: unknown): unknown {
  if (!params || typeof params !== "object") return params ?? {};
  const out: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  if ("confirm_token" in out) out.confirm_token = "***";
  return out;
}

/** 結果預覽：JSON 排版、遮蔽 token、拿掉圖片／超長二進位字串，最多 PREVIEW_MAX 字 */
function preview(result: unknown): string {
  const scrub = (_k: string, v: unknown) => {
    if (_k === "confirm_token") return "***";
    if (typeof v === "string" && v.length > 400 && /^[A-Za-z0-9+/=\s]+$/.test(v)) return `[二進位資料 ${Math.round(v.length / 1365)} KB，略]`;
    return v;
  };
  let text = "";
  const r: any = result;
  if (r && typeof r === "object" && Array.isArray(r.content)) {
    const parts: string[] = [];
    for (const c of r.content) {
      if (c?.type === "text" && typeof c.text === "string") {
        try { parts.push(JSON.stringify(JSON.parse(c.text), scrub, 2)); } catch { parts.push(c.text); }
      } else if (c?.type === "image") parts.push("[圖片]");
      else parts.push(`[${c?.type ?? "內容"}]`);
    }
    text = parts.join("\n");
  } else if (typeof r === "string") {
    try { text = JSON.stringify(JSON.parse(r), scrub, 2); } catch { text = r; }
  } else {
    text = JSON.stringify(r, scrub, 2) ?? String(r);
  }
  return clip(text, PREVIEW_MAX);
}

const toolIs = (name: string, tool: string) => name === tool || name.endsWith(`__${tool}`);
const isRequest = (name: string) => /(^|__)request_[a-z_]+$/.test(name);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** MCP 結果可能是 structuredContent、已解析的物件，或 content[].text 裡的 JSON 字串 */
function parseResult(result: any): any {
  if (!result) return null;
  if (typeof result === "string") {
    try { return JSON.parse(result); } catch { return null; }
  }
  if (result.structuredContent) return result.structuredContent;
  if (result.confirm_token) return result;
  for (const c of result.content ?? []) {
    if (c?.type === "text" && typeof c.text === "string") {
      try { return JSON.parse(c.text); } catch { /* not JSON */ }
    }
  }
  return null;
}

function describeShape(result: unknown): string {
  const s = typeof result === "string" ? result : JSON.stringify(result) ?? String(result);
  return `type=${typeof result} keys=${result && typeof result === "object" ? Object.keys(result as object).join(",") : "-"} ` +
    clip(s.replace(/"confirm_token\\?"\s*:\s*\\?"[^"\\]+/g, '"confirm_token":"***'), 300);
}

export default definePluginEntry({
  id: "deviceon-confirm-gate",
  name: "DeviceOn confirm gate",
  description: "Require explicit human approval for every DeviceOn confirm_action call",
  register(api) {
    trace("register()");
    initTraceDir();
    api.on("after_tool_call", (event, ctx) => {
      trace(`after_tool_call ${event.toolName}`);
      if (event.toolName.startsWith("deviceon__")) {
        emitStep(ctx, {
          t: "end",
          id: event.toolCallId,
          tool: event.toolName,
          ok: !event.error,
          error: event.error ? clip(String(event.error), 1000) : undefined,
          durationMs: event.durationMs,
          result: preview(event.result),
        });
      }
      if (!isRequest(event.toolName)) return;
      trace(`after ${event.toolName} result: ${describeShape(event.result)}`);
      if (DEBUG) api.logger.info(`[deviceon-gate] after ${event.toolName} result: ${describeShape(event.result)}`);
      const r = parseResult(event.result);
      if (!r?.confirm_token) {
        if (r && !r.auto_confirmed) api.logger.warn(`[deviceon-gate] ${event.toolName} 回傳沒有 confirm_token`);
        return; // YOLO（auto_confirmed）或錯誤時沒有 token
      }
      const now = Date.now();
      for (const [k, v] of pending) if (now - v.at > TTL_MS) pending.delete(k);
      pending.set(r.confirm_token, { action: String(r.action ?? event.toolName), summary: r.summary, warnings: r.warnings ?? [], at: now });
      api.logger.info(`[deviceon-gate] 記下 ${event.toolName} 的待確認動作：${r.action}`);
    });

    api.on("before_tool_call", (event, ctx) => {
      trace(`before_tool_call ${event.toolName}`);
      if (!event.toolName.startsWith("deviceon__")) return;
      const id = event.toolCallId ?? ctx?.toolCallId;
      if (!toolIs(event.toolName, "confirm_action")) {
        emitStep(ctx, { t: "start", id, tool: event.toolName, params: safeParams(event.params) });
        return;
      }
      const token = String((event.params as any)?.confirm_token ?? "");
      const info = pending.get(token);
      emitStep(ctx, {
        t: "start",
        id,
        tool: event.toolName,
        params: safeParams(event.params),
        action: info?.action,
        summary: info?.summary,
        warnings: info?.warnings,
      });
      if (!info) {
        // 這個 Gateway 生命週期內沒看過的 token：不是過期、打錯，就是上次 Gateway 留下的
        // （MCP server 也跟著重啟，token 已失效）。直接擋下並請 agent 重新 request，
        // 不拿一張看不出要做什麼的卡片去問使用者。擋下不會改變設備，是安全的失敗方式。
        api.logger.warn(`[deviceon-gate] 擋下未知的 confirm_token（沒有對應的 request_* 紀錄）`);
        emitStep(ctx, { t: "blocked", id, reason: "confirm_token 沒有對應的 request_* 紀錄，已擋下" });
        return {
          block: true,
          blockReason:
            "這個 confirm_token 沒有對應的 request_* 紀錄（可能已過期、抄錯或來自之前的工作階段），動作沒有執行。" +
            "請重新呼叫對應的 request_* 工具取得新的 confirm_token，再呼叫 confirm_action。",
        };
      }
      const action = info.action;
      const body = [
        `摘要：${JSON.stringify(info.summary)}`,
        info.warnings.length ? `⚠ ${info.warnings.join("；")}` : "",
      ].filter(Boolean).join("\n");
      api.logger.info(`[deviceon-gate] confirm_action 需要核准：${action}`);
      emitStep(ctx, { t: "approval-wait", id, action });
      return {
        requireApproval: {
          title: clip(`DeviceOn：${action}`, 80),
          description: clip(body, 512),
          severity: /power|recovery|protection|電源|還原|保護/i.test(action) ? "critical" : "warning",
          timeoutMs: APPROVAL_TIMEOUT_MS,
          timeoutReason: "使用者沒有在時間內確認，動作沒有執行。",
          allowedDecisions: ["allow-once", "deny"], // 不提供 allow-always：每個動作都要單獨確認
          onResolution: (d) => {
            api.logger.info(`[deviceon-gate] ${action} → ${d}`);
            emitStep(ctx, { t: "approval", id, decision: d });
            if (d !== "timeout") pending.delete(token);
          },
        },
      };
    });
  },
});

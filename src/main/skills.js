/**
 * 技能（OpenClaw skills）列表與「技能巡檢」排程。
 *
 * - 列表：`openclaw skills list --agent <agent> --json`，就是 pet-deviceon 實際看得到的技能。
 * - 巡檢：有些技能在寵物這邊登記了「定時偵測」（MONITORS）。使用者在「🧩 技能」頁啟用後，
 *   寵物每隔一段時間**自己直接呼叫唯讀的 MCP 工具**（不經過 LLM、不用 OpenClaw 排程），
 *   發現問題就 emit 'findings'（定時掃描一個週期最多一次），由 main.js 通知使用者；修補則交給 agent 依該技能的流程處理。
 * - 不去重：同一個風險每次巡檢都會再通知一次（使用者的要求）。
 *
 * 啟用狀態與最後一次結果存在 userData/skills.json（權限 600），重新啟動後會繼續排程。
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { McpClient } = require('./deviceon/mcp-client');

const CVE_SKILL = 'deviceon-cve-patrol';
const FIRST_RUN_DELAY_MS = 30_000; // 寵物剛啟動時先讓監控和核准端連上
const NOTIFY_SLACK_MS = 5 * 60_000; // 掃描時間會飄，週期內提醒判斷留一點餘裕
const MAX_CVES_PER_FINDING = 5;

/* ---------------- 版本比較（只比數字部分，跟 MCP 端的 vparts 一致） ---------------- */
function vparts(v) {
  const m = String(v ?? '').match(/\d+/g);
  return m ? m.map(Number) : null;
}
function vcmp(a, b) {
  const x = vparts(a) || [];
  const y = vparts(b) || [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

const SEVERITY_ZH = { CRITICAL: '嚴重', HIGH: '高風險', MEDIUM: '中風險', LOW: '低風險' };

/**
 * scan_app_vulnerabilities 的一個 vulnerable app → 寵物用的精簡 finding。
 * 設備名稱、app 名稱來自 DeviceOn，畫面上一律用 textContent。
 */
function toFinding(app, scannedAt) {
  const latest = app.latest_store_version || null;
  // 只看「還有設備在用」或「App Store 最新版」的版本：舊版留在 App Store 但沒人裝，不算還沒修
  const bad = (app.versions || []).filter((v) => v.cve_count > 0 && (v.device_count > 0 || v.version === latest));
  if (!bad.length) return null; // 已經修好
  const cves = new Map();
  for (const v of bad) for (const c of v.cves || []) if (!cves.has(c.cve)) cves.set(c.cve, c);
  const topCves = [...cves.values()]
    .sort((a, b) => (b.in_kev ? 1 : 0) - (a.in_kev ? 1 : 0) || (b.cvss || 0) - (a.cvss || 0))
    .slice(0, MAX_CVES_PER_FINDING)
    .map((c) => ({ cve: c.cve, cvss: c.cvss, severity: c.severity, inKev: !!c.in_kev, fixedIn: c.fixed_in, url: c.url }));

  const targets = bad.map((v) => v.upgrade_to_at_least).filter(Boolean);
  const upgradeTo = targets.sort(vcmp).pop() || null;
  const storeVulnerable = !!latest && bad.some((v) => v.version === latest);

  const devices = [];
  let truncated = false;
  for (const v of bad) {
    if ((v.devices || []).length < (v.device_count || 0)) truncated = true;
    for (const d of v.devices || []) devices.push({ did: d.did, name: d.name, online: !!d.online, version: v.version });
  }
  devices.sort((a, b) => Number(b.online) - Number(a.online) || String(a.name).localeCompare(String(b.name)));

  return {
    id: `cve:${app.app_id}`,
    skill: CVE_SKILL,
    scannedAt,
    appId: app.app_id,
    title: app.title || app.app_id,
    inStore: !!app.in_store,
    wingetId: app.winget_id || null,
    latestStoreVersion: latest,
    storeVulnerable,
    vulnerableVersions: bad.map((v) => v.version),
    upgradeTo,
    maxCvss: app.max_cvss ?? null,
    maxSeverity: app.max_severity || null,
    kevCves: app.kev_cves || [],
    cveCount: cves.size,
    cves: topCves,
    affectedDevices: app.affected_devices || 0, // 沒人裝的舊版本沒有設備，不影響這個數字
    devices,
    devicesTruncated: truncated,
  };
}

/** 泡泡／系統通知的一句話 */
function findingText(f) {
  const top = f.cves[0];
  const sev = SEVERITY_ZH[f.maxSeverity] || '高風險';
  const ver = f.vulnerableVersions.length === 1 ? ` ${f.vulnerableVersions[0]}` : '';
  const cve = top ? ` ${top.cve}（CVSS ${top.cvss ?? '?'}${top.inKev ? '，已被實際攻擊利用' : ''}）` : '';
  const more = f.cveCount > 1 ? ` 等 ${f.cveCount} 個漏洞` : '';
  const scope = f.affectedDevices ? `，${f.affectedDevices} 台設備受影響` : f.storeVulnerable ? '，App Store 版本也有漏洞' : '';
  return `${f.title}${ver} 有${sev}漏洞${cve}${more}${scope}`;
}

class SkillManager extends EventEmitter {
  constructor(cfg, userDataDir) {
    super();
    this.cfg = cfg;
    this.file = path.join(userDataDir, 'skills.json');
    this.state = this._load();
    this.timers = new Map(); // name -> { first, interval }
    this.running = new Map(); // name -> Promise
    this.manualPending = new Set(); // 這次掃描是使用者手動觸發的（結果一定要通知）
    this.nextRunAt = new Map();
    this.cveMcp = null;

    // 寵物這邊登記的定時偵測：key 是 SKILL.md 的 name
    this.monitors = {
      [CVE_SKILL]: {
        label: '應用程式 CVE 巡檢',
        intervalMin: () => this.cfg.skills.cveIntervalMin,
        describe: () =>
          `每 ${this.cfg.skills.cveIntervalMin} 分鐘掃描 App Store 與設備上的 app 版本，` +
          `CVSS ≥ ${this.cfg.skills.cveMinCvss} 或已被實際攻擊利用（CISA KEV）就通知你。`,
        run: () => this._runCve(),
      },
    };
  }

  _load() {
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { enabled: s.enabled || {}, last: s.last || {}, notifiedAt: s.notifiedAt || {} };
    } catch {
      return { enabled: {}, last: {}, notifiedAt: {} };
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2) + '\n', { mode: 0o600 });
    } catch (err) {
      console.error('[skills] save failed', err);
    }
  }

  /** 寵物啟動時恢復已啟用的巡檢：以開寵物的時間為起點，先掃一次，之後每個週期掃一次 */
  start() {
    for (const name of Object.keys(this.monitors)) {
      if (!this.state.enabled[name]) continue;
      this._schedule(name, FIRST_RUN_DELAY_MS);
      this.manualPending.add(name); // 開寵物後第一次的結果要通知
    }
  }

  stop() {
    for (const name of [...this.timers.keys()]) this._unschedule(name);
    this.cveMcp?.stop();
    this.cveMcp = null;
  }

  _schedule(name, firstDelayMs) {
    this._unschedule(name);
    const every = this.monitors[name].intervalMin() * 60_000;
    // 起點是排程的這一刻（開寵物／啟用時）：第一次稍等 firstDelayMs，之後固定在 起點 + N × 週期
    const anchor = Date.now();
    const t = { first: null, interval: null };
    t.first = setTimeout(() => {
      this.nextRunAt.set(name, anchor + every);
      this.runNow(name);
    }, firstDelayMs);
    t.interval = setInterval(() => {
      this.nextRunAt.set(name, Date.now() + every);
      this.runNow(name);
    }, every);
    this.timers.set(name, t);
    this.nextRunAt.set(name, anchor + firstDelayMs);
  }

  _unschedule(name) {
    const t = this.timers.get(name);
    if (t) {
      clearTimeout(t.first);
      clearInterval(t.interval);
    }
    this.timers.delete(name);
    this.nextRunAt.delete(name);
  }

  /** 啟用：立刻跑一次，之後定時；停用：取消排程（執行中的那次會跑完） */
  setEnabled(name, on) {
    if (!this.monitors[name]) throw new Error(`「${name}」沒有可以定時執行的偵測`);
    this.state.enabled[name] = !!on;
    this._save();
    if (on) {
      this._schedule(name, 500);
      this.manualPending.add(name); // 使用者剛打開，第一次結果要通知
    }
    else this._unschedule(name);
    this._changed(name);
    return this.monitorInfo(name);
  }

  /**
   * 立即執行一次（執行中就共用同一次）。
   * 發現風險時整次掃描只 emit 一次 'findings'；定時掃描在一個巡檢週期內最多提醒一次，
   * 使用者手動按「立即掃描」或剛啟用時則一定提醒。
   */
  runNow(name, { manual = false } = {}) {
    if (manual) this.manualPending.add(name);
    const m = this.monitors[name];
    if (!m) return Promise.reject(new Error(`「${name}」沒有可以執行的偵測`));
    if (this.running.has(name)) return this.running.get(name);
    const started = Date.now();
    const p = (async () => {
      this._changed(name);
      try {
        const r = await m.run();
        this.state.last[name] = { at: Date.now(), ok: true, elapsedMs: Date.now() - started, ...r.record };
        const every = m.intervalMin() * 60_000;
        const quietFor = started - (this.state.notifiedAt[name] || 0);
        const wantNotify = this.manualPending.has(name) || quietFor >= every - NOTIFY_SLACK_MS;
        if (r.findings.length && wantNotify) {
          this.state.notifiedAt[name] = started; // 用掃描開始時間，掃描花多久都不會擠掉下一次提醒
          this.emit('findings', name, r.findings);
        }
        // 每次掃描（含不提醒的）都把目前還沒修的清單送給畫面，已修好的 app／設備會被拿掉
        this.emit('scanned', name, r.findings);
        return { ok: true, ...r.record };
      } catch (err) {
        this.state.last[name] = { at: Date.now(), ok: false, elapsedMs: Date.now() - started, error: err.message };
        this.emit('error', name, err);
        return { ok: false, error: err.message };
      } finally {
        this.running.delete(name);
        this.manualPending.delete(name);
        this._save();
        this._changed(name);
      }
    })();
    this.running.set(name, p);
    return p;
  }

  _changed(name) {
    this.emit('changed', name, this.monitorInfo(name));
  }

  monitorInfo(name) {
    const m = this.monitors[name];
    if (!m) return null;
    return {
      label: m.label,
      description: m.describe(),
      enabled: !!this.state.enabled[name],
      running: this.running.has(name),
      nextRunAt: this.nextRunAt.get(name) || null,
      last: this.state.last[name] || null,
    };
  }

  /** OpenClaw 技能列表 + 寵物登記的巡檢狀態 */
  async list() {
    let skills = [];
    let error = null;
    let workspaceDir = null;
    try {
      const out = await openclawJson(['skills', 'list', '--agent', this.cfg.openclaw.agent, '--json']);
      workspaceDir = out.workspaceDir || null;
      skills = (out.skills || []).map((s) => ({
        name: s.name,
        description: s.description || '',
        emoji: s.emoji || '',
        source: s.source || '',
        eligible: !!s.eligible,
        disabled: !!s.disabled,
        modelVisible: !!s.modelVisible,
        workspace: !!workspaceDir && String(s.source || '').includes('workspace'),
      }));
    } catch (err) {
      error = err.message;
    }
    for (const name of Object.keys(this.monitors)) {
      if (!skills.some((s) => s.name === name)) {
        skills.push({ name, description: '', source: '', eligible: false, missing: true });
      }
    }
    for (const s of skills) if (this.monitors[s.name]) s.monitor = this.monitorInfo(s.name);
    const rank = (s) => (s.monitor ? 0 : s.workspace ? 1 : s.eligible ? 2 : 3);
    skills.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    return { agent: this.cfg.openclaw.agent, workspaceDir, skills, error };
  }

  /* ---------------- 應用程式 CVE 巡檢 ---------------- */
  async _runCve() {
    if (!this.cveMcp) {
      this.cveMcp = new McpClient({
        toolsets: 'security',
        allowedTools: ['scan_app_vulnerabilities'],
        // 第一次掃描沒有 NVD_API_KEY 時很慢（每 30 秒 5 次），之後有 24 小時快取
        callTimeoutMs: 20 * 60_000,
      });
    }
    const minCvss = this.cfg.skills.cveMinCvss;
    const res = await this.cveMcp.call('scan_app_vulnerabilities', {
      include_devices: true,
      min_cvss: minCvss, // 低於門檻的 CVE 不列；KEV（已被實際攻擊利用）的一律列出
      max_cves: 20,
      max_devices: this.cfg.deviceon.maxDevices,
    });
    const scannedAt = Date.parse(res.scanned_at) || Date.now();
    const findings = (res.apps || []).filter((a) => a.status === 'vulnerable').map((a) => toFinding(a, scannedAt)).filter(Boolean);
    const s = res.summary || {};
    return {
      findings,
      record: {
        summary: {
          appsChecked: s.apps_checked ?? 0,
          appsUnmapped: s.apps_unmapped ?? 0,
          vulnerableApps: findings.length,
          cves: s.cves ?? 0,
          kevCves: s.kev_cves ?? null,
          devicesScanned: s.devices_scanned ?? 0,
          affectedDevices: s.affected_devices ?? 0,
          minCvss,
        },
        findings,
        unmapped: (res.unmapped_apps || []).slice(0, 20).map((u) => u.title || u.app_id),
        errors: (res.apps || []).filter((a) => a.status === 'error').map((a) => `${a.title || a.app_id}：${a.error}`),
      },
    };
  }
}

function openclawJson(args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    execFile('openclaw', args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`openclaw ${args.slice(0, 2).join(' ')} 失敗：${(stderr || err.message).trim().split('\n').pop()}`));
      const start = stdout.indexOf('{');
      try {
        resolve(JSON.parse(stdout.slice(start)));
      } catch {
        reject(new Error(`openclaw ${args.slice(0, 2).join(' ')} 的輸出不是 JSON`));
      }
    });
  });
}

module.exports = { SkillManager, CVE_SKILL, toFinding, findingText, vcmp };

/**
 * CVE 修補精靈：技能巡檢發現有漏洞的 app 時，在對話框裡插入一張卡片，帶使用者走三步：
 *   ① 上架修補版本（App Store 已經有修補版就自動跳過）
 *   ② 試裝（可略過）
 *   ③ 一台一台詢問「要更新 <設備> 嗎？」→ 更新／略過
 * 每一步都是送一句話給 agent（依 deviceon-cve-patrol 技能處理），真正動到 DeviceOn 前仍會跳出核准卡片。
 * app 名稱、設備名稱來自 DeviceOn（不可信），一律用 textContent。
 */
/* global pet */
// eslint-disable-next-line no-unused-vars
const PetCve = (() => {
  const SKILL = '$deviceon-cve-patrol';
  const SEV = { CRITICAL: '嚴重', HIGH: '高', MEDIUM: '中', LOW: '低' };
  const DEVICE_STATUS = {
    pending: ['·', '等待中'],
    asking: ['?', '詢問中'],
    working: ['…', '更新中'],
    success: ['✅', '已更新'],
    fail: ['❌', '失敗'],
    running: ['⏳', '仍在安裝'],
    cancelled: ['⛔', '未執行'],
    skipped: ['↷', '已略過'],
  };

  let api = null; // { submit(text, opts) → Promise<res|null>, isBusy(), addCard(), openChat(), resolved(id), fixed(f) }
  const cards = new Map(); // finding.id → state

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const button = (label, cls, onClick) => {
    const b = el('button', `btn ${cls || ''}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

  function vparts(v) {
    const m = String(v ?? '').match(/\d+/g);
    return m ? m.map(Number) : [];
  }
  function vcmp(a, b) {
    const x = vparts(a);
    const y = vparts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d;
    }
    return 0;
  }

  const cveLabel = (c) => `${c.cve}（CVSS ${c.cvss ?? '?'} ${SEV[c.severity] || c.severity || ''}${c.inKev ? '，已被實際攻擊利用' : ''}）`;
  const cveList = (f) => f.cves.map((c) => c.cve).join('、') + (f.cveCount > f.cves.length ? ` 等 ${f.cveCount} 個` : '');

  /* ---------------- 送給 agent 的指令（格式對應 SKILL.md 的 B／C／D） ---------------- */
  const prompts = {
    publish: (f) =>
      `${SKILL} 上架修補版本：App Store 的 ${f.appId}（winget ${f.wingetId || '未知'}）目前最新版 ${f.latestStoreVersion || '無'}，` +
      `有 ${cveList(f)}，至少要升到 ${f.upgradeTo || '（NVD 沒有列出修補版本）'}。`,
    trial: (f) => `${SKILL} 試裝：App Store 的 ${f.appId} 最新版，找一台在線的測試設備試裝。`,
    update: (f, d) =>
      `${SKILL} 更新設備：${d.name}（did ${d.did}）的 ${f.appId} 目前 ${d.version}，請更新到 App Store 最新版，修補 ${cveList(f)}。`,
    check: (f, d) => `查一下 ${d.name}（did ${d.did}）的 ${f.appId} OTA 更新結果`,
  };

  /** agent 回覆的第一行 → 步驟結果 */
  function outcomeOf(res) {
    if (!res) return null;
    if (res.error) return 'fail';
    const first = String(res.text || '').trim().split('\n')[0].replace(/[*#>\s]/g, '');
    if (/^進行中/.test(first)) return 'running';
    if (res.outcome === 'info' && /^需要人工/.test(first)) return 'fail';
    return res.outcome || 'info';
  }

  /** 修補版本是否已經在 App Store（不用再上架） */
  function storeFixed(f) {
    if (!f.inStore || !f.latestStoreVersion || f.storeVulnerable) return false;
    return !f.upgradeTo || vcmp(f.latestStoreVersion, f.upgradeTo) >= 0;
  }

  /* ---------------- 卡片 ---------------- */
  function show(f) {
    const old = cards.get(f.id);
    if (old && old.started && !old.finished) {
      // 正在修補：不要打斷，只更新「最新掃描」時間
      old.scanEl.textContent = `最新掃描 ${fmtTime(f.scannedAt)}：仍有風險`;
      return old;
    }
    if (old) old.root.remove();

    const st = {
      f,
      started: false,
      finished: false,
      publish: storeFixed(f) ? 'done' : 'todo', // todo | working | done | fail
      trial: 'todo', // todo | working | done | fail | skipped
      devices: f.devices.map((d) => ({ ...d, status: 'pending' })),
    };
    st.root = api.addCard();
    st.root.dataset.cveId = f.id;
    cards.set(f.id, st);
    render(st);
    return st;
  }

  function render(st) {
    const { f } = st;
    const root = st.root;
    root.replaceChildren();

    const head = el('div', 'cve-head');
    head.append(el('span', 'cve-title', `🛡 ${f.title} 有漏洞`), el('span', `cve-sev sev-${String(f.maxSeverity || '').toLowerCase()}`, SEV[f.maxSeverity] ? `${SEV[f.maxSeverity]}風險` : '風險'));
    st.scanEl = el('span', 'cve-scan', `掃描於 ${fmtTime(f.scannedAt)}`);
    head.appendChild(st.scanEl);
    root.appendChild(head);

    const facts = el('ul', 'kv cve-facts');
    const fact = (k, v) => {
      const li = el('li');
      li.append(el('span', 'k', `${k}：`), document.createTextNode(v));
      facts.appendChild(li);
    };
    fact('有漏洞的版本', f.vulnerableVersions.join('、'));
    fact('App Store 最新版', f.inStore ? `${f.latestStoreVersion || '—'}${f.storeVulnerable ? '（也有漏洞）' : storeFixed(f) ? '（已修補）' : ''}` : '不在 App Store');
    fact('至少要升到', f.upgradeTo || 'NVD 沒有列出修補版本');
    fact('受影響設備', `${f.affectedDevices} 台`);
    root.appendChild(facts);

    const cves = el('ul', 'cve-list');
    for (const c of f.cves) cves.appendChild(el('li', c.inKev ? 'kev' : '', cveLabel(c)));
    if (f.cveCount > f.cves.length) cves.appendChild(el('li', 'more', `…另外 ${f.cveCount - f.cves.length} 個`));
    root.appendChild(cves);

    root.appendChild(stepPublish(st));
    root.appendChild(stepTrial(st));
    root.appendChild(stepDevices(st));
    if (st.finished) root.appendChild(summary(st));
  }

  function step(n, title, state) {
    const s = el('div', `cve-step ${state}`);
    const h = el('div', 'cve-step-head');
    const mark = { done: '✅', fail: '❌', working: '…', skipped: '↷', locked: '🔒' }[state] || n;
    h.append(el('span', 'cve-step-n', mark), el('span', 'cve-step-title', title));
    s.appendChild(h);
    return s;
  }

  function stepPublish(st) {
    const { f } = st;
    const s = step('①', '上架修補版本', st.publish);
    const body = el('div', 'cve-step-body');
    if (st.publish === 'done') {
      body.textContent = storeFixed(f) && !st.publishedNow ? `App Store 已有修補版本 ${f.latestStoreVersion}，不用再上架。` : '已上架修補版本。';
    } else if (!f.inStore) {
      body.textContent = `${f.title} 不在 App Store，無法用 OTA 更新；請先在 App Store 上架這個 app。`;
    } else if (st.publish === 'working') {
      body.textContent = '小幫手正在準備新版本（下載、檢查、打包），上傳前會跳出確認卡片…';
    } else {
      body.append(
        el('div', null, st.publish === 'fail' ? '上次沒有成功，可以再試一次。' : `從 winget 下載最新版，上架到 App Store（${f.wingetId || '未知 winget id'}）。`),
        actions([button(st.publish === 'fail' ? '再試一次' : '上架修補版本', 'primary', () => runPublish(st))]),
      );
    }
    s.appendChild(body);
    return s;
  }

  function stepTrial(st) {
    const locked = st.publish !== 'done';
    const s = step('②', '試裝（可略過）', locked ? 'locked' : st.trial);
    const body = el('div', 'cve-step-body');
    if (locked) body.textContent = '先完成上架。';
    else if (st.trial === 'done') body.textContent = '試裝通過。';
    else if (st.trial === 'skipped') body.textContent = '已略過試裝。';
    else if (st.trial === 'working') body.textContent = '試裝中：安裝 → 檢查 → 乾淨移除…';
    else {
      body.append(
        el('div', null, st.trial === 'fail' ? '試裝沒有通過，建議先看小幫手的說明再決定要不要更新設備。' : '先在一台測試設備上安裝、檢查後再移除，確認新版本能正常安裝。'),
        actions([
          button(st.trial === 'fail' ? '再試一次' : '開始試裝', 'ghost-green', () => runTrial(st)),
          button(st.trial === 'fail' ? '仍要繼續更新設備' : '略過', 'ghost', () => {
            st.trial = 'skipped';
            render(st);
          }),
        ]),
      );
    }
    s.appendChild(body);
    return s;
  }

  function stepDevices(st) {
    const locked = st.publish !== 'done' || !['done', 'skipped'].includes(st.trial);
    const done = st.devices.every((d) => !['pending', 'asking', 'working'].includes(d.status));
    const s = step('③', `更新設備（${st.devices.length} 台）`, locked ? 'locked' : done && st.devices.length ? 'done' : 'todo');
    const body = el('div', 'cve-step-body');
    if (!st.devices.length) {
      body.textContent = '目前沒有設備裝了有漏洞的版本。';
      s.appendChild(body);
      return s;
    }
    if (st.f.devicesTruncated) body.appendChild(el('div', 'cve-note', '設備太多，這裡只列出前面幾台；其餘請到 DeviceOn 或請小幫手列出。'));

    const next = locked ? null : st.devices.find((d) => d.status === 'pending' || d.status === 'asking');
    if (next) next.status = 'asking';
    const list = el('div', 'cve-devices');
    for (const d of st.devices) {
      const [icon, label] = DEVICE_STATUS[d.status];
      const row = el('div', `cve-dev ${d.status}`);
      row.append(el('span', 'cve-dev-icon', icon), el('span', 'cve-dev-name', d.name), el('span', 'cve-dev-ver', `${d.version}${d.online ? '' : '・離線'}`), el('span', 'cve-dev-status', label));
      if (d.status === 'running') row.appendChild(button('查結果', 'ghost', () => runCheck(st, d)));
      // 寵物自己追蹤的 DeviceOn OTA 進度（下載中 35%、設備安裝中、成功／失敗）
      if (d.live && ['working', 'running', 'fail', 'success'].includes(d.status)) {
        const live = el('div', `cve-dev-live ${d.liveFinal ? 'final' : ''}`, `${d.liveFinal ? '' : '⟳ '}${d.live}`);
        list.appendChild(row);
        list.appendChild(live);
        continue;
      }
      if (['fail', 'cancelled'].includes(d.status)) row.appendChild(button('再試一次', 'ghost', () => runUpdate(st, d)));
      list.appendChild(row);
      if (d === next) {
        const ask = el('div', 'cve-ask');
        ask.appendChild(el('div', 'cve-ask-q', `要更新 ${d.name} 嗎？（${st.f.title} ${d.version} → App Store 最新版）${d.online ? '' : '\n⚠ 這台目前離線，更新多半會失敗。'}`));
        ask.appendChild(actions([button('更新這台', 'primary', () => runUpdate(st, d)), button('略過', 'ghost', () => skip(st, d))]));
        list.appendChild(ask);
      }
    }
    body.appendChild(list);
    s.appendChild(body);
    return s;
  }

  function summary(st) {
    const n = (k) => st.devices.filter((d) => d.status === k).length;
    const box = el('div', 'cve-summary');
    box.appendChild(el('div', null, `處理完成：已更新 ${n('success')} 台、失敗 ${n('fail')} 台、仍在安裝 ${n('running')} 台、略過 ${n('skipped') + n('cancelled')} 台。下一次巡檢會再確認一次。`));
    return box;
  }

  function actions(btns) {
    const a = el('div', 'actions');
    btns.forEach((b) => a.appendChild(b));
    return a;
  }

  /* ---------------- 執行步驟 ---------------- */
  async function ask(st, text, retry) {
    if (api.isBusy()) {
      flash(st, '小幫手正在處理別的事，等它回覆後再按一次。');
      return null;
    }
    st.started = true;
    return api.submit(text, { retry });
  }

  function flash(st, msg) {
    const n = el('div', 'cve-flash', msg);
    st.root.appendChild(n);
    setTimeout(() => n.remove(), 5000);
  }

  async function runPublish(st) {
    st.publish = 'working';
    render(st);
    const text = prompts.publish(st.f);
    const r = outcomeOf(await ask(st, text, text));
    if (r === null) st.publish = 'todo';
    else if (r === 'success') {
      st.publish = 'done';
      st.publishedNow = true;
    } else st.publish = 'fail';
    render(st);
  }

  async function runTrial(st) {
    st.trial = 'working';
    render(st);
    const text = prompts.trial(st.f);
    const r = outcomeOf(await ask(st, text, text));
    st.trial = r === null ? 'todo' : r === 'success' ? 'done' : 'fail';
    render(st);
  }

  const watchKey = (st, d) => `${st.f.id}:${d.did}`;

  async function runUpdate(st, d) {
    if (api.isBusy()) return flash(st, '小幫手正在處理別的事，等它回覆後再按一次。');
    st.devices.forEach((x) => x !== d && x.status === 'asking' && (x.status = 'pending'));
    d.status = 'working';
    d.live = '等待核准與送出…';
    d.liveFinal = null;
    render(st);
    pet.watchOta({ key: watchKey(st, d), did: d.did, pkg: st.f.appId, since: Date.now() });
    const text = prompts.update(st.f, d);
    const r = outcomeOf(await ask(st, text, text));
    if (d.liveFinal) d.status = d.liveFinal; // DeviceOn 已經回報結果，以它為準
    else if (r === null || r === 'cancelled') {
      d.status = r === null ? 'pending' : 'cancelled';
      pet.unwatchOta(watchKey(st, d));
      d.live = null;
    } else if (r === 'success') d.status = 'success';
    else if (r === 'running' || r === 'fail') {
      // agent 等不到結果（或誤判失敗）時，只要 DeviceOn 還沒回報失敗，就繼續追蹤，由寵物更新結果
      d.status = 'running';
    } else d.status = 'fail';
    afterDevice(st);
  }

  /** main 推來的 OTA 進度 */
  function onProgress(p) {
    for (const st of cards.values()) {
      const d = st.devices.find((x) => watchKey(st, x) === p.key);
      if (!d) continue;
      d.live = p.text;
      if (p.final) {
        d.liveFinal = p.phase === 'success' ? 'success' : p.phase === 'fail' ? 'fail' : null;
        if (d.liveFinal && d.status !== 'working') d.status = d.liveFinal;
        if (d.liveFinal && d.status !== 'working') return afterDevice(st);
      }
      render(st);
      return;
    }
  }

  async function runCheck(st, d) {
    d.status = 'working';
    render(st);
    const res = await ask(st, prompts.check(st.f, d));
    const first = String(res?.text || '').split('\n')[0];
    if (!res) d.status = 'running';
    else if (/(成功|已更新|已完成|完成)/.test(first) && !/(失敗|未)/.test(first)) d.status = 'success';
    else if (/(失敗|未解決)/.test(first)) d.status = 'fail';
    else d.status = 'running';
    afterDevice(st);
  }

  function skip(st, d) {
    d.status = 'skipped';
    afterDevice(st);
  }

  function afterDevice(st) {
    st.finished = st.devices.every((x) => !['pending', 'asking', 'working'].includes(x.status));
    render(st);
    if (st.finished) api.resolved(st.f.id);
    st.root.scrollIntoView({ block: 'nearest' });
    if (st.devices.some((x) => x.status === 'success')) scheduleRescan(st.f.skill);
  }

  /* ---------------- 複掃：更新成功後重掃，畫面只留還沒修好的 ---------------- */
  let rescanTimer = null;
  const RESCAN_DELAY_MS = 20_000; // 讓 DeviceOn 的已安裝清單先更新；連續更新多台只掃一次
  function scheduleRescan(skill) {
    if (!skill) return;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => pet.rescanSkill(skill), RESCAN_DELAY_MS);
  }

  const BUSY = ['working', 'running']; // 正在送出／DeviceOn 還在安裝：不要動

  /** 用最新掃描結果更新一張卡片：已修好的設備拿掉，新出現的加進來 */
  function refresh(st, f) {
    const now = new Map(f.devices.map((d) => [d.did, d]));
    st.devices = st.devices.filter((d) => now.has(d.did) || BUSY.includes(d.status));
    for (const d of st.devices) if (now.has(d.did)) d.version = now.get(d.did).version;
    for (const d of f.devices) if (!st.devices.some((x) => x.did === d.did)) st.devices.push({ ...d, status: 'pending' });
    st.f = f;
    if (st.publish === 'todo' && storeFixed(f)) st.publish = 'done';
    if (st.started) st.finished = st.devices.every((x) => !['pending', 'asking', 'working'].includes(x.status));
    render(st);
  }

  /** 每次巡檢（含複掃）的完整結果：沒在清單上的 app 代表漏洞都修好了，卡片收掉 */
  function reconcile(findings) {
    const byId = new Map(findings.map((f) => [f.id, f]));
    for (const [id, st] of [...cards]) {
      const f = byId.get(id);
      if (f) {
        refresh(st, f);
        continue;
      }
      if (st.devices.some((d) => d.status === 'working')) continue; // agent 還在處理，等它回覆後下次再收
      for (const d of st.devices) pet.unwatchOta(watchKey(st, d));
      st.root.remove();
      cards.delete(id);
      api.fixed(st.f);
    }
  }

  return {
    init(a) {
      api = a;
      pet.onOtaProgress(onProgress);
    },
    show,
    reconcile,
    /** 捲到該 app 的修補卡片（從泡泡、技能頁進來） */
    focus(id) {
      const st = cards.get(id);
      if (st?.root.isConnected) st.root.scrollIntoView({ block: 'center' });
      return !!st;
    },
  };
})();

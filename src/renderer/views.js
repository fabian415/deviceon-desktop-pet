/**
 * 對話框裡的「歷史紀錄」與「設定」頁。開啟時蓋住對話內容，按「← 回到對話」或 Esc 回來。
 * 歷史內容含設備端資料（不可信），一律用 textContent。
 */
/* global pet, ProcessView, PetMarkdown */
// eslint-disable-next-line no-unused-vars
const PetViews = (() => {
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const btn = (label, cls, onClick) => {
    const b = el('button', `btn ${cls || ''}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };

  let current = null;
  let onFill = () => {};
  let onRemediate = () => {};
  const VIEWS = ['skills', 'history', 'settings'];
  const chatParts = () => [$('#messages'), $('#chips'), $('#composer')];

  function show(name) {
    current = name;
    chatParts().forEach((p) => p.classList.add('hidden'));
    for (const v of VIEWS) {
      $(`#${v}View`).classList.toggle('hidden', name !== v);
      $(`#${v}Btn`).classList.toggle('active', name === v);
    }
  }

  function close() {
    if (!current) return false;
    current = null;
    chatParts().forEach((p) => p.classList.remove('hidden'));
    for (const v of VIEWS) {
      $(`#${v}View`).classList.add('hidden');
      $(`#${v}Btn`).classList.remove('active');
    }
    return true;
  }

  function head(title, extra = []) {
    const h = el('div', 'view-head');
    h.appendChild(btn('← 回到對話', 'ghost', () => close()));
    h.appendChild(el('span', 'view-title', title));
    const right = el('div', 'view-head-right');
    extra.forEach((x) => right.appendChild(x));
    h.appendChild(right);
    return h;
  }

  /* ---------------- 技能 ---------------- */
  const SEV_ZH = { CRITICAL: '嚴重', HIGH: '高', MEDIUM: '中', LOW: '低' };
  const fmtAt = (ts) => (ts ? fmtWhen(ts) : '—');
  let skillsRefresh = null; // 技能頁開著時，巡檢狀態改變就重畫

  async function openSkills() {
    show('skills');
    const view = $('#skillsView');
    const reload = btn('重新整理', 'ghost', () => load());
    const list = el('div', 'view-body skill-list');
    view.replaceChildren(head('技能', [reload]), list);

    async function load() {
      list.replaceChildren(el('div', 'view-empty', '讀取中…'));
      const r = await pet.listSkills();
      if (current !== 'skills') return;
      render(r);
    }

    function render(r) {
      const intro = el('div', 'set-note', `${r.agent} 可以使用的 OpenClaw 技能。標示「🕐 定時偵測」的技能啟用後，小幫手會定時直接檢查 DeviceOn，發現問題就通知你；修補時再交給 agent 依技能的流程處理，動到設備前一樣會跳出確認卡片。`);
      const parts = [intro];
      if (r.error) parts.push(el('div', 'set-warn', `讀不到 OpenClaw 技能列表：${r.error}`));
      const main = r.skills.filter((s) => s.monitor || s.workspace);
      const builtin = r.skills.filter((s) => !main.includes(s) && s.eligible);
      const others = r.skills.filter((s) => !main.includes(s) && !s.eligible);
      parts.push(...main.map(skillCard));
      const fold = (title, list) => {
        if (!list.length) return;
        const d = el('details', 'skill-others');
        d.appendChild(el('summary', null, title));
        list.forEach((s) => d.appendChild(el('div', 'skill-mini', `${s.emoji || '•'} ${s.name}：${s.description}`)));
        parts.push(d);
      };
      fold(`OpenClaw 內建技能 ${builtin.length} 個（pet-deviceon 只開放 DeviceOn 工具，多數用不到）`, builtin);
      fold(`其他 ${others.length} 個技能（缺少需要的程式或設定，目前不能用）`, others);
      list.replaceChildren(...parts);
    }

    function skillCard(s) {
      const card = el('div', `skill${s.monitor ? ' monitorable' : ''}`);
      const top = el('div', 'skill-top');
      top.appendChild(el('span', 'skill-name', `${s.emoji || (s.monitor ? '🛡' : '🧩')} ${s.name}`));
      if (s.monitor) top.appendChild(el('span', 'skill-tag on', '🕐 定時偵測'));
      top.appendChild(el('span', 'skill-tag', s.workspace ? 'pet-deviceon 專用' : s.source || ''));
      card.appendChild(top);
      if (s.description) card.appendChild(el('div', 'skill-desc', s.description));
      if (s.missing) {
        card.appendChild(el('div', 'set-warn', 'OpenClaw 裡還沒有這個技能：執行 bash openclaw-setup/install-skills.sh（Windows：install-skills.ps1）安裝後按「重新整理」。'));
      } else if (s.monitor && !s.modelVisible) {
        card.appendChild(el('div', 'set-warn', 'agent 目前讀不到這個技能（修補時不會照技能流程走）：pet-deviceon 的 tools.alsoAllow 需要加上 skills_read，見 openclaw-setup/pet-deviceon.agent.json5。'));
      }
      if (s.monitor) card.appendChild(monitorBox(s));
      return card;
    }

    function monitorBox(s) {
      const box = el('div', 'skill-monitor');
      const draw = (m) => {
        const toggle = el('input');
        toggle.type = 'checkbox';
        toggle.checked = m.enabled;
        const msg = el('span', 'set-err');
        toggle.addEventListener('change', async () => {
          toggle.disabled = true;
          const r = await pet.toggleSkill(s.name, toggle.checked);
          toggle.disabled = false;
          if (!r.ok) {
            toggle.checked = !toggle.checked;
            msg.textContent = r.error;
          }
        });
        const sw = el('label', 'skill-switch');
        sw.append(toggle, el('span', null, `${m.label}：${m.enabled ? '已啟用' : '未啟用'}`), msg);
        const run = btn(m.running ? '掃描中…' : '立即掃描', 'ghost-green', async () => {
          run.disabled = true;
          run.textContent = '掃描中…';
          await pet.runSkill(s.name);
        });
        run.disabled = m.running;

        const status = el('div', 'skill-status');
        const last = m.last;
        const lines = [m.description];
        if (m.running) lines.push('⏳ 掃描中（第一次掃描要向 NVD 查資料，可能要幾分鐘）…');
        if (m.enabled && m.nextRunAt && !m.running) lines.push(`下次掃描：${fmtAt(m.nextRunAt)}`);
        if (last && !last.ok) lines.push(`❌ ${fmtAt(last.at)} 掃描失敗：${last.error}`);
        else if (last?.summary) {
          const x = last.summary;
          lines.push(
            `${x.vulnerableApps ? '⚠' : '✅'} ${fmtAt(last.at)} 掃描完成（${fmtSec(last.elapsedMs)}）：檢查 ${x.appsChecked} 個 app、${x.devicesScanned} 台設備，` +
              (x.vulnerableApps ? `${x.vulnerableApps} 個 app 有重大漏洞，影響 ${x.affectedDevices} 台設備。` : '沒有發現重大漏洞。'),
          );
          if (last.unmapped?.length) lines.push(`ℹ 沒有檢查（不在 CVE 對照表）：${last.unmapped.join('、')}`);
          (last.errors || []).forEach((e) => lines.push(`⚠ ${e}`));
        }
        status.textContent = lines.join('\n');

        const row = el('div', 'skill-monitor-row');
        row.append(sw, run);
        const parts = [row, status];
        if (last?.ok && last.findings?.length) parts.push(findingTable(last.findings));
        box.replaceChildren(...parts);
      };
      draw(s.monitor);
      skillsRefresh = (name, m) => name === s.name && current === 'skills' && box.isConnected && draw(m);
      return box;
    }

    function findingTable(findings) {
      const t = el('div', 'skill-findings');
      for (const f of findings) {
        const row = el('div', 'skill-finding');
        const top = f.cves[0];
        row.appendChild(el('span', `cve-sev sev-${String(f.maxSeverity || '').toLowerCase()}`, SEV_ZH[f.maxSeverity] || '?'));
        const main = el('div', 'skill-finding-main');
        main.appendChild(el('div', 'skill-finding-title', `${f.title} ${f.vulnerableVersions.join('、')}`));
        main.appendChild(el('div', 'skill-finding-sub', `${top ? `${top.cve}（CVSS ${top.cvss ?? '?'}${top.inKev ? '，已被實際攻擊利用' : ''}）` : ''}${f.cveCount > 1 ? ` 等 ${f.cveCount} 個` : ''}・${f.affectedDevices} 台設備・至少升到 ${f.upgradeTo || '—'}`));
        row.appendChild(main);
        row.appendChild(btn('開始修補', 'primary', () => onRemediate(f)));
        t.appendChild(row);
      }
      return t;
    }

    await load();
  }

  /* ---------------- 歷史紀錄 ---------------- */
  const OUTCOMES = {
    success: { icon: '✅', label: '已解決' },
    fail: { icon: '❌', label: '未解決' },
    cancelled: { icon: '⛔', label: '已取消' },
    info: { icon: '💬', label: '查詢' },
    error: { icon: '⚠️', label: '錯誤' },
  };
  const FILTERS = [['all', '全部'], ['success', '已解決'], ['fail', '未解決'], ['cancelled', '已取消'], ['info', '查詢'], ['error', '錯誤']];
  const fmtWhen = (ts) => {
    const d = new Date(ts);
    const today = new Date().toDateString() === d.toDateString();
    const hm = d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
    return today ? `今天 ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  };
  const fmtSec = (ms) => (ms == null ? '' : ms < 60000 ? `${Math.round(ms / 1000)} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`);

  async function openHistory() {
    show('history');
    const view = $('#historyView');
    let filter = 'all';
    let query = '';
    let entries = [];

    const clearBtn = btn('清除全部', 'ghost danger', async () => {
      if (!entries.length) return;
      if (clearBtn.dataset.armed !== '1') {
        clearBtn.dataset.armed = '1';
        clearBtn.textContent = '再按一次確認清除';
        setTimeout(() => {
          clearBtn.dataset.armed = '';
          clearBtn.textContent = '清除全部';
        }, 4000);
        return;
      }
      await pet.clearHistory();
      entries = [];
      render();
    });

    const search = el('input', 'view-search');
    search.type = 'search';
    search.placeholder = '搜尋設備、要求或回覆內容';
    search.addEventListener('input', () => {
      query = search.value.trim().toLowerCase();
      render();
    });
    const chips = el('div', 'view-filters');
    for (const [id, label] of FILTERS) {
      const c = btn(label, `chip${id === filter ? ' on' : ''}`, () => {
        filter = id;
        chips.querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === c));
        render();
      });
      chips.appendChild(c);
    }
    const toolbar = el('div', 'view-toolbar');
    toolbar.append(search, chips);
    const list = el('div', 'view-body hist-list');
    view.replaceChildren(head('歷史紀錄', [clearBtn]), toolbar, list);

    function render() {
      const shown = entries.filter(
        (e) =>
          (filter === 'all' || (e.outcome || 'info') === filter) &&
          (!query || [e.deviceName, e.input, e.text].some((t) => String(t || '').toLowerCase().includes(query))),
      );
      if (!shown.length) {
        list.replaceChildren(el('div', 'view-empty', entries.length ? '沒有符合條件的紀錄' : '還沒有任何處理紀錄。\n請小幫手查詢或處理設備後，紀錄會出現在這裡。'));
        return;
      }
      list.replaceChildren(...shown.map(renderEntry));
    }

    function renderEntry(e) {
      const o = OUTCOMES[e.outcome] || OUTCOMES.info;
      const d = el('details', `hist hist-${e.outcome || 'info'}`);
      const s = el('summary', 'hist-head');
      s.appendChild(el('span', 'hist-icon', o.icon));
      const main = el('div', 'hist-main');
      const top = el('div', 'hist-top');
      top.appendChild(el('span', 'hist-device', e.deviceName || (e.kind === 'mock' ? '模擬' : '—')));
      top.appendChild(el('span', 'hist-outcome', o.label));
      top.appendChild(el('span', 'hist-time', fmtWhen(e.at)));
      main.appendChild(top);
      const firstLine = String(e.text || '').split('\n').find((l) => l.trim()) || '';
      main.appendChild(el('div', 'hist-line', firstLine.replace(/^[\s#>*-]+/, '').replace(/\*\*/g, '').trim()));
      s.appendChild(main);
      d.appendChild(s);

      const body = el('div', 'hist-body');
      body.appendChild(el('div', 'hist-k', '你的要求'));
      body.appendChild(el('div', 'hist-v', e.input || '—'));
      body.appendChild(el('div', 'hist-k', '小幫手的回覆'));
      body.appendChild(e.text ? PetMarkdown.renderInto(el('div', 'hist-v reply'), e.text) : el('div', 'hist-v reply', '—'));
      if (Array.isArray(e.trace) && e.trace.length) {
        const pv = ProcessView.create();
        e.trace.forEach((r) => pv.add(r));
        pv.finish();
        if (pv.size) {
          const wrap = el('div', 'hist-proc');
          wrap.appendChild(pv.root);
          body.appendChild(wrap);
        }
      }
      const foot = el('div', 'hist-foot');
      foot.appendChild(el('span', 'hist-meta', [new Date(e.at).toLocaleString('zh-TW', { hour12: false }), e.elapsedMs ? `花了 ${fmtSec(e.elapsedMs)}` : ''].filter(Boolean).join(' · ')));
      if (e.input) foot.appendChild(btn('帶入再問一次', 'ghost-green', () => { close(); onFill(e.input); }));
      body.appendChild(foot);
      d.appendChild(body);
      return d;
    }

    list.replaceChildren(el('div', 'view-empty', '讀取中…'));
    entries = await pet.listHistory();
    render();
  }

  /* ---------------- 設定 ---------------- */
  const GROUPS = [
    { title: '一般', match: (k) => !k.includes('.') },
    { title: '對話框大小', match: (k) => k.startsWith('ui.') },
    { title: 'OpenClaw／監控', match: (k) => k.startsWith('openclaw.') || k.startsWith('deviceon.') },
    { title: '技能巡檢', match: (k) => k.startsWith('skills.') },
  ];

  /** 兩段式按鈕：第一次按變成「再按一次確認」，4 秒內再按才執行 */
  function armedBtn(label, armedLabel, cls, onConfirm) {
    const b = btn(label, cls, async () => {
      if (b.dataset.armed !== '1') {
        b.dataset.armed = '1';
        b.textContent = armedLabel;
        setTimeout(() => {
          b.dataset.armed = '';
          b.textContent = label;
        }, 4000);
        return;
      }
      b.dataset.armed = '';
      b.textContent = label;
      await onConfirm();
    });
    return b;
  }

  function setStatus(status, kind, text, extra = []) {
    status.className = `set-status ${kind || ''}`;
    status.replaceChildren(el('span', null, text), ...extra);
  }

  /** 通用的設定列：label + input + 錯誤訊息（+ 提示） */
  function row(label, input, hint) {
    const r = el('label', 'set-row');
    r.appendChild(el('span', 'set-label', label));
    const err = el('span', 'set-err');
    r.append(input, err);
    if (hint) r.appendChild(el('span', 'set-hint', hint));
    if (input.type === 'checkbox') r.classList.add('check');
    return { row: r, err };
  }

  /* DeviceOn 連線：寫入 ~/.openclaw/openclaw.json，套用要重啟 OpenClaw Gateway 與小幫手 */
  function connectionSection(c, onBusy) {
    const fs = el('fieldset', 'set-group');
    fs.appendChild(el('legend', null, 'DeviceOn 連線'));
    const form = el('form', 'set-subform');
    form.noValidate = true;

    const url = el('input');
    url.type = 'url';
    url.placeholder = 'https://deviceon.example.com/rmm';
    url.value = c.baseUrl;
    const user = el('input');
    user.type = 'text';
    user.autocomplete = 'off';
    user.value = c.username;
    const pass = el('input');
    pass.type = 'password';
    pass.autocomplete = 'new-password';
    pass.placeholder = c.hasPassword ? '已設定，留空表示不變更' : '請輸入密碼';
    const tls = el('input');
    tls.type = 'checkbox';
    tls.checked = c.verifyTls;

    const fields = {
      baseUrl: row('DeviceOn server 網址', url),
      username: row('帳號', user),
      password: row('密碼', pass, c.hasPassword ? '留空 = 沿用目前的密碼' : ''),
      verifyTls: row('驗證 TLS 憑證（自簽憑證才關閉）', tls),
    };
    Object.values(fields).forEach((f) => form.appendChild(f.row));

    if (!c.ok) form.appendChild(el('div', 'set-warn', `讀不到目前的連線設定：${c.error}`));
    if (c.hasToken) form.appendChild(el('div', 'set-warn', '目前用 DEVICEON_TOKEN 登入。輸入新密碼並儲存後，會改用帳號密碼登入（移除 token）。'));

    const status = el('div', 'set-status');
    const test = btn('測試連線', 'ghost-green', () => run('test'));
    const save = el('button', 'btn primary', '儲存並重新啟動服務');
    save.type = 'submit';
    const actions = el('div', 'set-actions');
    actions.append(save, test);
    form.append(actions, status);
    form.appendChild(el('div', 'set-note', '連線資訊存在 ~/.openclaw/openclaw.json（mcp.servers.deviceon），小幫手的監控和 OpenClaw agent 共用。\n密碼不會顯示在畫面上，也不會存進小幫手的 config.json。'));
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      run('save');
    });

    const controls = [url, user, pass, tls, test, save];
    async function run(kind) {
      Object.values(fields).forEach((f) => (f.err.textContent = ''));
      const values = { baseUrl: url.value, username: user.value, password: pass.value, verifyTls: tls.checked };
      controls.forEach((x) => (x.disabled = true));
      onBusy(true);
      let r;
      try {
        if (kind === 'test') {
          setStatus(status, '', '連線中…（會用上面的值啟動一個臨時的唯讀 deviceon-mcp）');
          r = await pet.testConnection(values);
          if (r.ok) setStatus(status, 'ok', `✓ 連線成功${r.total != null ? `，共 ${r.total} 台設備` : ''}（${(r.elapsedMs / 1000).toFixed(1)} 秒）`);
        } else {
          setStatus(status, '', '正在寫入 openclaw.json…');
          r = await pet.saveConnection(values);
          if (r.ok) {
            pass.value = '';
            setStatus(status, '', '已寫入。正在重新啟動 OpenClaw Gateway，完成後小幫手會自動重新啟動…');
            r = await pet.restartServices();
            if (r.ok) return; // 小幫手即將重新啟動，畫面維持鎖定
            r.error = `連線資訊已儲存，但${r.error}`;
          }
        }
      } catch (err) {
        r = { ok: false, error: err.message || String(err) };
      }
      controls.forEach((x) => (x.disabled = false));
      onBusy(false);
      if (r.ok) return;
      for (const [key, msg] of Object.entries(r.errors || {})) fields[key].err.textContent = msg;
      setStatus(status, 'bad', r.error ? `${kind === 'test' ? '連線失敗' : '失敗'}：${r.error}` : '有欄位需要修正');
    }

    fs.appendChild(form);
    return { root: fs, setDisabled: (v) => controls.forEach((x) => (x.disabled = v)) };
  }

  /* 服務：重新啟動（OpenClaw Gateway + 小幫手）、結束小幫手 */
  function serviceSection(onBusy) {
    const fs = el('fieldset', 'set-group');
    fs.appendChild(el('legend', null, '服務'));
    const status = el('div', 'set-status');

    const restartRow = el('div', 'set-row');
    restartRow.appendChild(el('span', 'set-label', '重新啟動 OpenClaw Gateway 與小幫手'));
    const restart = armedBtn('重新啟動服務', '再按一次確認重新啟動', 'ghost', async () => {
      onBusy(true);
      setStatus(status, '', '正在重新啟動 OpenClaw Gateway，完成後小幫手會自動重新啟動…');
      const r = await pet.restartServices().catch((err) => ({ ok: false, error: err.message }));
      if (r.ok) return;
      onBusy(false);
      setStatus(status, 'bad', r.error, [btn('只重新啟動小幫手', 'ghost-green', () => pet.relaunch())]);
    });
    restartRow.appendChild(restart);

    const quitRow = el('div', 'set-row');
    quitRow.appendChild(el('span', 'set-label', '結束小幫手（停止監控與核准端）'));
    const quit = armedBtn('結束小幫手', '再按一次確認結束', 'danger', () => pet.quit());
    quitRow.appendChild(quit);

    fs.append(restartRow, quitRow, status);
    fs.appendChild(el('div', 'set-note', '結束後就不會再收到告警，也沒有人可以核准 confirm_action（會一律被擋下）。\n要再開啟，從應用程式選單開「OpenClaw 小幫手」。命令列也可以用 npm run stop（開發版）或 openclaw-desktop-pet --quit（安裝版）停止。'));
    return { root: fs, setDisabled: (v) => [restart, quit].forEach((x) => (x.disabled = v)) };
  }

  async function openSettings() {
    show('settings');
    const view = $('#settingsView');
    view.replaceChildren(head('設定'), el('div', 'view-empty', '讀取中…'));
    const s = await pet.getSettings();

    const body = el('div', 'view-body settings');
    const form = el('form', 'set-subform');
    form.noValidate = true;
    const inputs = new Map(); // key -> { field, input, err, row }

    for (const g of GROUPS) {
      const fs = el('fieldset', 'set-group');
      fs.appendChild(el('legend', null, g.title));
      for (const f of s.fields.filter((x) => g.match(x.key))) {
        let input;
        if (f.type === 'enum') {
          input = el('select');
          for (const [v, label] of f.options) {
            const o = el('option', null, label);
            o.value = v;
            input.appendChild(o);
          }
          input.value = s.values[f.key];
        } else if (f.type === 'bool') {
          input = el('input');
          input.type = 'checkbox';
          input.checked = !!s.values[f.key];
        } else {
          input = el('input');
          input.type = f.type === 'int' ? 'number' : 'text';
          if (f.type === 'int') {
            input.min = f.min;
            input.max = f.max;
            input.step = 1;
          }
          input.value = s.values[f.key] ?? '';
        }
        input.name = f.key;
        const { row: r, err } = row(f.label, input, f.type === 'int' ? `${f.min}～${f.max}` : '');
        fs.appendChild(r);
        inputs.set(f.key, { field: f, input, err, row: r });
      }
      if (g.title === '一般') {
        // 開機自動啟動：立即生效，不用按儲存
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = s.autostart;
        const { row: r, err: msg } = row('登入桌面時自動啟動小幫手', cb);
        cb.addEventListener('change', async () => {
          const res = await pet.setAutostart(cb.checked);
          cb.checked = res.enabled;
          msg.textContent = res.ok ? '' : `設定失敗：${res.error}`;
          msg.classList.toggle('ok', res.ok);
          if (res.ok) msg.textContent = res.enabled ? '已開啟（立即生效）' : '已關閉';
        });
        fs.appendChild(r);
      }
      form.appendChild(fs);
    }

    const status = el('div', 'set-status');
    const actions = el('div', 'set-actions');
    const save = el('button', 'btn primary', '儲存');
    save.type = 'submit';
    actions.append(save, status);
    form.appendChild(actions);

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const values = {};
      for (const [key, { field, input, err }] of inputs) {
        err.textContent = '';
        values[key] = field.type === 'bool' ? input.checked : input.value;
      }
      save.disabled = true;
      const r = await pet.saveSettings(values);
      save.disabled = false;
      if (!r.ok) {
        for (const [key, msg] of Object.entries(r.errors || {})) inputs.get(key).err.textContent = msg;
        setStatus(status, 'bad', r.error ? `儲存失敗：${r.error}` : '有欄位需要修正');
        return;
      }
      setStatus(status, 'ok', '已儲存，重新啟動後套用。', [btn('立即重新啟動', 'ghost-green', () => pet.relaunch())]);
    });

    // 連線或服務在重新啟動時，鎖住其他按鈕，避免中途又送出別的操作
    const sections = [];
    const onBusy = (v) => {
      sections.forEach((x) => x.setDisabled(v));
      save.disabled = v;
    };
    const conn = connectionSection(s.connection, onBusy);
    const svc = serviceSection(onBusy);
    sections.push(conn, svc);

    const note = el('div', 'set-note');
    note.textContent = `設定檔：${s.file}\n版本：${s.version}\nOpenClaw Gateway token 不在這裡設定，沿用 ~/.openclaw/openclaw.json。`;

    body.append(conn.root, form, svc.root, note);
    view.replaceChildren(head('設定'), body);
  }

  return {
    init({ fill, remediate }) {
      onFill = fill;
      onRemediate = (f) => {
        close();
        remediate(f);
      };
      pet.onSkillChanged(({ name, monitor }) => skillsRefresh?.(name, monitor));
      $('#skillsBtn').addEventListener('click', () => (current === 'skills' ? close() : openSkills()));
      $('#historyBtn').addEventListener('click', () => (current === 'history' ? close() : openHistory()));
      $('#settingsBtn').addEventListener('click', () => (current === 'settings' ? close() : openSettings()));
    },
    open: (name) => (name === 'settings' ? openSettings() : name === 'skills' ? openSkills() : openHistory()),
    close,
    get current() {
      return current;
    },
  };
})();

/**
 * 「處理過程」面板：把 OpenClaw 呼叫 DeviceOn MCP 工具的每一步，依類別分組、預設摺疊。
 *
 *   ▸ 處理過程 · 5 個步驟 · 用時 42 秒          ← 外層：預設收合，處理中會顯示「正在：…」
 *       🩺 診斷分析（2）                         ← 類別：展開外層後可見
 *         ✓ #2 讀取即時指標           1.2 秒     ← 步驟：再點開才看到參數與結果
 *
 * 資料來自 plugin 追蹤檔（main 程序透過 chat:step 即時轉送），內容含設備端字串，一律用 textContent。
 */
/* exported ProcessView */
// eslint-disable-next-line no-unused-vars
const ProcessView = (() => {
  const CATS = [
    { id: 'query', icon: '🔎', label: '設備查詢' },
    { id: 'diagnose', icon: '🩺', label: '診斷分析' },
    { id: 'logs', icon: '📜', label: '日誌與事件' },
    { id: 'rules', icon: '📏', label: '告警規則' },
    { id: 'request', icon: '📝', label: '操作申請' },
    { id: 'confirm', icon: '🔐', label: '核准與執行' },
    { id: 'other', icon: '🧩', label: '其他' },
  ];

  const TOOLS = {
    list_devices: ['query', '列出設備'],
    get_device_capabilities: ['query', '查詢設備支援的功能'],
    wait_for_device_online: ['query', '等待設備上線'],
    find_wol_relay_candidates: ['query', '尋找網路喚醒中繼設備'],
    take_screenshot: ['query', '擷取設備畫面'],
    get_current_metrics: ['diagnose', '讀取即時指標'],
    capture_top_processes: ['diagnose', '擷取耗用最多資源的程式'],
    find_unresponsive_windows: ['diagnose', '尋找沒有回應的視窗'],
    find_process_autostart: ['diagnose', '查詢程式的開機自動啟動設定'],
    analyze_metric_periodicity: ['diagnose', '分析指標的週期變化'],
    measure_network_throughput: ['diagnose', '量測網路傳輸量'],
    list_device_events: ['logs', '查詢設備事件'],
    fetch_device_log: ['logs', '下載設備日誌'],
    analyze_last_shutdown: ['logs', '分析上次關機原因'],
    list_alert_rules: ['rules', '列出告警規則'],
    request_set_alert_rule: ['request', '申請設定告警規則'],
    request_delete_alert_rule: ['request', '申請刪除告警規則'],
    request_kill_process: ['request', '申請結束程式'],
    request_disable_autostart: ['request', '申請停用開機自動啟動'],
    request_power_action: ['request', '申請電源操作'],
    request_protection_action: ['request', '申請保護操作'],
    request_recovery_action: ['request', '申請還原操作'],
    request_set_data: ['request', '申請寫入設定值'],
    request_kvm_session: ['request', '申請遠端桌面'],
    request_configure_wol: ['request', '申請設定網路喚醒'],
    request_run_command: ['request', '申請執行遠端指令'],
    confirm_action: ['confirm', '執行已核准的動作'],
  };

  const STATUS = {
    running: { icon: '⏳', text: '執行中' },
    waiting: { icon: '✋', text: '等你確認' },
    ok: { icon: '✓', text: '完成' },
    error: { icon: '✗', text: '失敗' },
    denied: { icon: '⛔', text: '未核准，沒有執行' },
    blocked: { icon: '⛔', text: '已擋下' },
    unknown: { icon: '•', text: '沒有回報結果' },
  };

  const DECISIONS = { 'allow-once': '已允許', deny: '已拒絕', timeout: '逾時未確認', cancelled: '已取消' };

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const fmtDur = (ms) => (ms == null ? '' : ms < 1000 ? `${ms} 毫秒` : ms < 60000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒`);
  const short = (tool) => String(tool || '').replace(/^deviceon__/, '');
  const pretty = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

  class View {
    constructor() {
      this.steps = new Map(); // id -> step
      this.cats = new Map(); // catId -> { root, body, count }
      this.seq = 0;
      this.t0 = Date.now();
      this.finished = false;

      this.root = el('details', 'proc');
      this.summary = el('summary', 'proc-summary');
      this.root.appendChild(this.summary);
      this.body = el('div', 'proc-body');
      this.root.appendChild(this.body);
      this._renderSummary();
      // 處理中每秒更新「正在：… 1:23」，長時間的步驟（等 OTA 完成、抓程序）才看得出還在動
      this.ticker = setInterval(() => !this.finished && this._renderSummary(), 1000);
    }

    get size() {
      return this.steps.size;
    }

    add(rec) {
      if (!rec || !rec.t) return;
      const id = rec.id || `${rec.tool}:${rec.at}`;
      let s = this.steps.get(id);
      if (!s) {
        if (rec.t !== 'start' && !rec.tool) return; // 沒看到開始的零碎紀錄
        s = this._createStep(id, rec);
      }
      switch (rec.t) {
        case 'start':
          Object.assign(s, { params: rec.params, action: rec.action, summary: rec.summary, warnings: rec.warnings, startAt: rec.at });
          break;
        case 'approval-wait':
          s.status = 'waiting';
          break;
        case 'approval':
          s.decision = rec.decision;
          s.status = rec.decision === 'allow-once' ? 'running' : 'denied';
          break;
        case 'blocked':
          s.status = 'blocked';
          s.error = rec.reason;
          break;
        case 'end':
          s.durationMs = rec.durationMs ?? (s.startAt ? rec.at - s.startAt : undefined);
          s.result = rec.result;
          if (s.status !== 'denied' && s.status !== 'blocked') {
            s.status = rec.ok ? 'ok' : 'error';
            if (!rec.ok) s.error = rec.error;
          }
          break;
        default:
          return;
      }
      this._renderStep(s);
      this._renderSummary();
    }

    /** 這一輪結束：還在跑的標成「沒有回報結果」 */
    finish() {
      this.finished = true;
      clearInterval(this.ticker);
      this.elapsedMs = Date.now() - this.t0;
      for (const s of this.steps.values()) {
        if (s.status === 'running' || s.status === 'waiting') {
          s.status = 'unknown';
          this._renderStep(s);
        }
      }
      this._renderSummary();
    }

    _createStep(id, rec) {
      const name = short(rec.tool);
      const [catId, label] = TOOLS[name] || (name.startsWith('request_') ? ['request', name] : ['other', name]);
      const s = { id, n: ++this.seq, tool: name, catId, label, status: 'running', startAt: rec.at };
      const cat = this._cat(catId);

      s.node = el('details', 'proc-step');
      s.head = el('summary', 'proc-step-head');
      s.node.appendChild(s.head);
      s.detail = el('div', 'proc-step-detail');
      s.node.appendChild(s.detail);
      cat.body.appendChild(s.node);
      cat.count += 1;
      cat.countEl.textContent = `（${cat.count}）`;
      this.steps.set(id, s);
      return s;
    }

    _cat(catId) {
      if (this.cats.has(catId)) return this.cats.get(catId);
      const def = CATS.find((c) => c.id === catId) || CATS[CATS.length - 1];
      const root = el('details', `proc-cat cat-${def.id}`);
      root.open = true; // 展開外層就看得到每一類的步驟清單
      const sum = el('summary', 'proc-cat-head');
      sum.appendChild(el('span', 'proc-cat-icon', def.icon));
      sum.appendChild(el('span', 'proc-cat-label', def.label));
      const countEl = el('span', 'proc-cat-count');
      sum.appendChild(countEl);
      root.appendChild(sum);
      const body = el('div', 'proc-cat-body');
      root.appendChild(body);
      // 類別依固定順序排列（查詢 → 診斷 → … → 核准），不依出現先後
      const order = CATS.findIndex((c) => c.id === def.id);
      const next = [...this.cats.entries()]
        .filter(([id]) => CATS.findIndex((c) => c.id === id) > order)
        .sort((a, b) => CATS.findIndex((c) => c.id === a[0]) - CATS.findIndex((c) => c.id === b[0]))[0];
      this.body.insertBefore(root, next ? next[1].root : null);
      const cat = { root, body, count: 0, countEl };
      this.cats.set(catId, cat);
      return cat;
    }

    _renderStep(s) {
      const st = STATUS[s.status] || STATUS.unknown;
      s.node.className = `proc-step st-${s.status}`;
      s.head.replaceChildren(
        el('span', 'proc-st', st.icon),
        el('span', 'proc-n', `#${s.n}`),
        el('span', 'proc-label', s.action ? `${s.label}：${s.action}` : s.label),
        el('span', 'proc-dur', s.status === 'ok' || s.status === 'error' ? fmtDur(s.durationMs) : st.text),
      );

      const parts = [];
      const section = (title, text, cls) => {
        if (text == null || text === '') return;
        parts.push(el('div', 'proc-k', title));
        parts.push(el('pre', `proc-v${cls ? ' ' + cls : ''}`, text));
      };
      parts.push(el('div', 'proc-tool', `工具：${s.tool}　狀態：${st.text}${s.decision ? `（${DECISIONS[s.decision] || s.decision}）` : ''}`));
      if (s.summary != null) section('要執行的動作', pretty(s.summary));
      if (s.warnings?.length) section('注意', s.warnings.join('\n'), 'warn');
      const params = s.params && Object.keys(s.params).length ? pretty(s.params) : '';
      section('參數', params);
      if (s.error) section('錯誤', s.error, 'err');
      section('結果', s.result);
      s.detail.replaceChildren(...parts);
    }

    _renderSummary() {
      const all = [...this.steps.values()];
      const bits = [all.length ? `${all.length} 個步驟` : '準備中'];
      const failed = all.filter((s) => ['error', 'denied', 'blocked'].includes(s.status)).length;
      if (failed) bits.push(`${failed} 個未成功`);
      if (this.finished && this.elapsedMs > 3000) bits.push(`用時 ${fmtDur(this.elapsedMs)}`);

      const nodes = [el('span', 'proc-title', '處理過程'), el('span', 'proc-meta', ` · ${bits.join(' · ')}`)];
      const now = all.filter((s) => s.status === 'running' || s.status === 'waiting').pop();
      if (!this.finished && now) {
        const def = CATS.find((c) => c.id === now.catId);
        const sec = now.startAt ? Math.floor((Date.now() - now.startAt) / 1000) : 0;
        const dur = sec >= 3 ? ` ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : '';
        nodes.push(el('span', `proc-now${now.status === 'waiting' ? ' waiting' : ''}`, `正在：${def ? def.icon + ' ' : ''}${now.label}${now.status === 'waiting' ? '（等你確認）' : '…'}${dur}`));
      }
      this.summary.replaceChildren(...nodes);
    }
  }

  return { create: () => new View() };
})();

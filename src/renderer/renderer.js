/* global pet, ProcessView, PetViews, PetMarkdown */
(() => {
  const $ = (s) => document.querySelector(s);
  const chat = $('#chat');
  const messages = $('#messages');
  const chips = $('#chips');
  const input = $('#input');
  const sendBtn = $('#sendBtn');
  const bubble = $('#bubble');
  const petEl = $('#pet');
  const badge = $('#badge');

  const pendingAlerts = new Map(); // issueId -> notify payload（未處理的任務）
  const pendingApprovals = new Map(); // approvalId -> { el, timer, decided }
  let currentBubble = null;
  let bubbleTimer = null;
  let moodTimer = null;
  let busy = false;
  let typingEl = null; // 目前的「處理中」
  let defaultChips = [];
  let topSuggestion = '';
  const basePlaceholder = input.placeholder;

  const fmtTime = (ts) =>
    new Date(ts).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

  /* ---------------- 滑鼠穿透：只有互動元素可以接收點擊 ---------------- */
  let ignoring = true;
  let dragging = false;
  function setIgnore(v) {
    if (v === ignoring) return;
    ignoring = v;
    pet.setIgnoreMouse(v);
  }
  document.addEventListener('mousemove', (e) => {
    const hit = e.target instanceof Element && e.target.closest('.interactive');
    setIgnore(!hit && !dragging);
  });
  document.addEventListener('mouseleave', () => !dragging && setIgnore(true));
  // Linux：不支援穿透轉送 mousemove，改把視窗形狀限制在可見的互動元素上，其他區域自然穿透
  if (pet.platform === 'linux') {
    const PAD = 14; // 預留徽章、泡泡箭頭、動畫晃動的空間
    let lastShape = '';
    const updateShape = () => {
      const rects = [...document.querySelectorAll('.interactive')]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
        .map((r) => {
          const x = Math.max(0, Math.floor(r.left - PAD));
          const y = Math.max(0, Math.floor(r.top - PAD));
          return { x, y, width: Math.ceil(r.right + PAD) - x, height: Math.ceil(r.bottom + PAD) - y };
        });
      const key = JSON.stringify(rects);
      if (!rects.length || key === lastShape) return;
      lastShape = key;
      pet.setShape(rects);
    };
    setInterval(updateShape, 100);
    updateShape();
  }

  /* ---------------- 寵物：拖曳 / 點擊 / 右鍵 ---------------- */
  let start = null;
  let moved = false;
  petEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    start = { x: e.screenX, y: e.screenY };
    moved = false;
    dragging = true;
    petEl.setPointerCapture(e.pointerId);
    pet.dragStart();
  });
  petEl.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dx = e.screenX - start.x;
    const dy = e.screenY - start.y;
    if (!moved && Math.hypot(dx, dy) > 4) moved = true;
    if (moved) pet.drag(dx, dy);
  });
  petEl.addEventListener('pointerup', () => {
    if (!start) return;
    start = null;
    dragging = false;
    pet.dragEnd();
    if (!moved) onPetClick();
  });
  petEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    pet.contextMenu();
  });

  function onPetClick() {
    if (!chat.classList.contains('hidden')) return closeChat();
    const latest = latestAlert();
    openChat(latest ? latest.fill : undefined);
  }

  /* ---------------- 表情 ---------------- */
  function baseMood() {
    return pendingAlerts.size || openApprovals() ? 'alert' : 'idle';
  }
  function openApprovals() {
    return [...pendingApprovals.values()].filter((a) => !a.decided).length;
  }
  function setMood(mood, revertMs) {
    clearTimeout(moodTimer);
    petEl.className = `interactive mood-${mood}`;
    if (revertMs) moodTimer = setTimeout(() => setMood(baseMood()), revertMs);
  }
  function refreshBadge() {
    const n = pendingAlerts.size + openApprovals();
    badge.textContent = String(n);
    badge.classList.toggle('hidden', n === 0);
  }
  function latestAlert() {
    return [...pendingAlerts.values()].pop();
  }

  /* ---------------- 通知泡泡 ---------------- */
  const ICONS = { alert: '⚠️', confirm: '🖐️', success: '✅', fail: '❌', report: '📊' };
  const AUTO_HIDE = { report: 10000, success: 8000, fail: 20000 };

  function showBubble(n) {
    clearTimeout(bubbleTimer);
    currentBubble = n;
    bubble.className = `bubble interactive ${n.kind}`;
    bubble.querySelector('.bubble-icon').textContent = ICONS[n.kind] || '💬';
    bubble.querySelector('.bubble-text').textContent = n.text;
    bubble.querySelector('.bubble-time').textContent = fmtTime(n.time || Date.now());
    let action = '';
    if (n.kind === 'alert') action = '點我處理 →';
    else if (n.kind === 'confirm') action = '點我確認 →';
    else if (n.kind === 'fail' && n.retry) action = '點我再處理一次 →';
    bubble.querySelector('.bubble-action').textContent = action;
    if (AUTO_HIDE[n.kind]) bubbleTimer = setTimeout(hideBubble, AUTO_HIDE[n.kind]);
  }
  function hideBubble() {
    clearTimeout(bubbleTimer);
    bubble.classList.add('hidden');
    currentBubble = null;
    // 還有未處理任務就繼續提醒
    const next = latestAlert();
    if (next) setTimeout(() => !currentBubble && showBubble(next), 400);
  }
  bubble.addEventListener('click', (e) => {
    if (e.target.closest('.bubble-close')) {
      e.stopPropagation();
      clearTimeout(bubbleTimer);
      bubble.classList.add('hidden');
      currentBubble = null;
      return;
    }
    const n = currentBubble;
    if (!n) return;
    if (n.kind === 'alert') {
      openChat(n.fill);
      bubble.classList.add('hidden');
      currentBubble = null;
    } else if (n.kind === 'confirm') {
      openChat();
      pendingApprovals.get(n.approvalId)?.el.scrollIntoView({ block: 'center' });
      bubble.classList.add('hidden');
      currentBubble = null;
    } else if (n.kind === 'fail' && n.retry) {
      openChat(n.retry);
      bubble.classList.add('hidden');
      currentBubble = null;
    } else {
      openChat();
    }
  });

  /* ---------------- 對話框 ---------------- */
  /** 先請 main 把視窗長高，再顯示對話框（關閉時視窗縮回只剩寵物，才能拖到螢幕上方） */
  let chatWanted = false; // 最後一次要求的狀態（開到一半又關掉時以這個為準）
  function showChat() {
    chatWanted = true;
    if (!chat.classList.contains('hidden')) return Promise.resolve();
    return pet.setChatOpen(true).catch(() => {}).then(() => {
      if (chatWanted) chat.classList.remove('hidden');
    });
  }
  function openChat(fill) {
    PetViews.close(); // 從泡泡、通知、核准進來時回到對話
    showChat().then(() => {
      if (fill) prefill(fill);
      input.focus();
      scrollToEnd();
    });
  }
  function closeChat() {
    chatWanted = false;
    chat.classList.add('hidden');
    pet.setChatOpen(false);
  }
  /** 自動填入指令，等使用者自己按「送出」 */
  function prefill(text) {
    if (busy) return;
    input.value = text;
    input.classList.remove('prefilled');
    void input.offsetWidth; // 重新觸發動畫
    input.classList.add('prefilled');
    input.focus();
    input.setSelectionRange(text.length, text.length);
  }
  $('#closeChat').addEventListener('click', closeChat);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !PetViews.close()) closeChat();
  });

  function scrollToEnd() {
    requestAnimationFrame(() => (messages.scrollTop = messages.scrollHeight));
  }
  function addMsg(role, text, extraClass) {
    const el = document.createElement('div');
    el.className = `msg ${role}${extraClass ? ' ' + extraClass : ''}`;
    if (text != null) el.textContent = text;
    // 「處理中」要一直在最下方：處理期間進來的訊息（確認卡片、告警…）插在它上面
    const anchor = typingEl?.isConnected ? typingEl : null;
    messages.insertBefore(el, anchor);
    scrollToEnd();
    return el;
  }
  function addTyping() {
    const el = addMsg('bot', null, 'typing');
    typingEl = el;
    // 一次處理可能要好幾分鐘（診斷最長 10 分鐘），顯示經過時間
    el.innerHTML = '處理中 <span></span><span></span><span></span> <small class="elapsed"></small>';
    const t0 = Date.now();
    const tick = () => {
      const s = Math.floor((Date.now() - t0) / 1000);
      el.querySelector('.elapsed').textContent = s >= 5 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '';
    };
    const timer = setInterval(tick, 1000);
    const remove = el.remove.bind(el);
    el.remove = () => {
      clearInterval(timer);
      if (typingEl === el) typingEl = null;
      remove();
    };
    return el;
  }
  function setBusy(v) {
    busy = v;
    input.disabled = v;
    sendBtn.disabled = v;
    if (!v) input.focus();
  }

  /* ---------------- 下一步建議（快捷按鈕 + Tab 帶入第一個） ---------------- */
  function setSuggestions(list) {
    const items = Array.isArray(list) && list.length ? list : defaultChips;
    chips.replaceChildren();
    items.forEach((c, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = i === 0 ? 'chip top' : 'chip';
      b.textContent = c;
      if (i === 0) b.title = '在輸入框按 Tab 可直接帶入';
      b.addEventListener('click', () => submit(c));
      chips.appendChild(b);
    });
    topSuggestion = items[0] || '';
    input.placeholder = topSuggestion ? `按 Tab 輸入：${topSuggestion}` : basePlaceholder;
  }

  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey || e.isComposing || !topSuggestion) return;
    const v = input.value;
    // 空白，或已打的字是建議的開頭，才帶入；否則保留 Tab 原本的行為
    if (v.trim() && !topSuggestion.startsWith(v)) return;
    if (v === topSuggestion) return;
    e.preventDefault();
    prefill(topSuggestion);
  });

  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    submit(input.value);
  });

  async function submit(text) {
    text = String(text || '').trim();
    if (!text || busy) return;
    input.value = '';
    input.classList.remove('prefilled');
    addMsg('user', text);
    setBusy(true);
    setMood('working');
    const typing = addTyping();
    const proc = startProcess(typing);
    try {
      const res = await pet.send(text);
      typing.remove();
      proc.finish(res.trace);
      renderResponse(res);
      setSuggestions(res.suggestions);
    } catch (err) {
      typing.remove();
      proc.finish();
      addMsg('bot', `出錯了：${err.message || err}`);
      setSuggestions();
    } finally {
      setBusy(false);
      if (petEl.className.includes('mood-working')) setMood(baseMood());
    }
  }

  /**
   * 處理過程面板（分類、預設摺疊）。第一個 MCP 工具呼叫出現時才插到「處理中」上方；
   * 結束時以 main 回傳的完整紀錄為準（萬一即時事件有漏掉就重建）。沒有呼叫任何工具就不顯示。
   */
  function startProcess(typing) {
    let view = ProcessView.create();
    let host = null;
    let live = 0;
    const mount = () => {
      if (host) return;
      host = document.createElement('div');
      host.className = 'msg bot proc-msg';
      host.appendChild(view.root);
      messages.insertBefore(host, typing.isConnected ? typing : null);
      scrollToEnd();
    };
    const off = pet.onStep((rec) => {
      live += 1;
      view.add(rec);
      if (view.size) mount();
    });
    return {
      finish(trace) {
        off();
        if (Array.isArray(trace) && trace.length !== live) {
          const open = view.root.open;
          const fresh = ProcessView.create();
          trace.forEach((r) => fresh.add(r));
          fresh.root.open = open;
          if (host) host.replaceChildren(fresh.root);
          view = fresh;
        }
        view.finish();
        if (view.size) mount();
        else host?.remove();
      },
    };
  }

  function renderResponse(res) {
    if (res.type === 'agent') {
      const el = addMsg('bot', null, `agent ${res.outcome}`);
      PetMarkdown.renderInto(el, res.text);
      if (res.elapsedMs > 15000) {
        const meta = document.createElement('div');
        meta.className = 'msg-meta';
        meta.textContent = `花了 ${Math.round(res.elapsedMs / 1000)} 秒`;
        el.appendChild(meta);
      }
      if (res.pendingRequest) addConfirmNudge(el, res.pendingRequest);
      return;
    }
    const el = PetMarkdown.renderInto(addMsg('bot', null), res.text);
    if (res.suggest) {
      const actions = document.createElement('div');
      actions.className = 'actions';
      const b = button(`帶入「${res.suggest}」`, 'ghost-green', () => prefill(res.suggest));
      actions.appendChild(b);
      el.appendChild(actions);
    }
  }

  /**
   * agent 準備好動作（request_*）卻沒呼叫 confirm_action → 沒有確認卡片。
   * 給一顆按鈕請 agent 補呼叫；真正執行前仍會彈出卡片讓使用者按「允許」。
   */
  function addConfirmNudge(el, p) {
    const box = document.createElement('div');
    box.className = 'confirm-nudge';
    const note = document.createElement('div');
    note.className = 'confirm-nudge-note';
    note.textContent = '動作已準備好，但還沒跳出確認視窗。';
    const b = button('▶ 跳出確認視窗', 'go-green', () => {
      if (busy) return;
      b.disabled = true;
      submit(p.prompt);
    });
    box.append(note, b);
    el.appendChild(box);
    const left = (p.expiresAt || 0) - Date.now();
    if (left > 0) {
      setTimeout(() => {
        if (!b.disabled) note.textContent = '準備已過期；按下按鈕會重新準備，再跳出確認視窗。';
      }, left);
    }
  }

  function button(label, cls, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn ${cls || ''}`;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  /* ---------------- 確認卡片（agent 呼叫 confirm_action 時） ---------------- */
  const LABELS = {
    device: '設備', did: 'did', name: '名稱', online: '在線', sensor: '感測器', current_value: '目前值',
    new_rule: '新規則', condition: '條件', enabled: '啟用', notice_interval_sec: '通知間隔（秒）', message: '訊息',
    replaces: '取代規則', reason: '原因', delete: '刪除', rule_id: '規則 ID', scope: '範圍', updated_at: '更新時間',
    pid: 'PID', process: '程序', action: '動作', cpu: 'CPU', memory: '記憶體', owner: '擁有者', script: '腳本',
    run_as: '執行身分', values: '要寫入的值', plugin: 'Plugin', kind: '類型', mode: '模式', relay_did: '代理設備',
  };
  const fmtVal = (v) => (typeof v === 'boolean' ? (v ? '是' : '否') : typeof v === 'number' ? String(Math.round(v * 10) / 10) : String(v));

  /** 把 request_* 的摘要 JSON 轉成條列（只用 textContent，內容可能含設備端資料） */
  function summaryList(obj, depth = 0) {
    const ul = document.createElement('ul');
    ul.className = 'kv';
    for (const [k, v] of Object.entries(obj || {})) {
      if (v == null || v === '') continue;
      const li = document.createElement('li');
      const key = document.createElement('span');
      key.className = 'k';
      key.textContent = `${LABELS[k] || k}：`;
      li.appendChild(key);
      if (k === 'device' && v && typeof v === 'object' && v.name) {
        li.appendChild(document.createTextNode(`${v.name}（did ${v.did}${v.online === false ? '，離線' : '，在線'}）`));
      } else if (v && typeof v === 'object' && !Array.isArray(v) && depth < 2) {
        li.appendChild(summaryList(v, depth + 1));
      } else {
        li.appendChild(document.createTextNode(Array.isArray(v) ? v.map(fmtVal).join('、') : typeof v === 'object' ? JSON.stringify(v) : fmtVal(v)));
      }
      ul.appendChild(li);
    }
    return ul;
  }

  function renderApproval(a) {
    if (pendingApprovals.has(a.id)) return;
    openChat();
    const el = addMsg('bot', null, 'approval');
    const head = document.createElement('div');
    head.className = 'approval-head';
    head.textContent = `🖐 需要你確認：${a.action}`;
    el.appendChild(head);

    if (a.summary) el.appendChild(summaryList(a.summary));
    else {
      const raw = document.createElement('div');
      raw.className = 'approval-raw';
      raw.textContent = a.raw || '（沒有摘要，請參考上面的對話）';
      el.appendChild(raw);
    }
    if (a.warnings?.length) {
      const w = document.createElement('div');
      w.className = 'approval-warn';
      w.textContent = `⚠ ${a.warnings.join('\n⚠ ')}`;
      el.appendChild(w);
    }

    const foot = document.createElement('div');
    foot.className = 'approval-foot';
    const countdown = document.createElement('span');
    countdown.className = 'countdown';
    const actions = document.createElement('div');
    actions.className = 'actions';
    const allow = button('允許執行', 'primary', () => decide('allow-once'));
    const deny = button('拒絕', '', () => decide('deny'));
    actions.append(allow, deny);
    foot.append(actions, countdown);
    el.appendChild(foot);

    const state = { el, decided: false, timer: null };
    const tick = () => {
      const left = Math.max(0, Math.round((a.expiresAtMs - Date.now()) / 1000));
      countdown.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 後自動取消`;
      if (left <= 0) clearInterval(state.timer);
    };
    state.timer = setInterval(tick, 1000);
    tick();
    pendingApprovals.set(a.id, state);
    refreshBadge();
    setMood('alert');
    showBubble({ kind: 'confirm', text: `需要你確認：${a.action}`, time: Date.now(), approvalId: a.id });
    scrollToEnd();

    async function decide(decision) {
      if (state.decided) return;
      allow.disabled = deny.disabled = true;
      (decision === 'deny' ? deny : allow).classList.add('chosen');
      const r = await pet.resolveApproval(a.id, decision);
      if (!r.ok) {
        allow.disabled = deny.disabled = false;
        allow.classList.remove('chosen');
        deny.classList.remove('chosen');
        countdown.textContent = `送出失敗：${r.error}`;
        return;
      }
      if (decision === 'deny') closeApproval(a.id, '已拒絕，這個動作不會執行。', 'denied');
      else {
        closeApproval(a.id, '已允許，執行中…', 'allowed');
        setMood('working');
      }
    }
  }

  /** 卡片結束（決定、逾時、被別處處理） */
  function closeApproval(id, text, cls) {
    const state = pendingApprovals.get(id);
    if (!state || state.decided) return;
    state.decided = true;
    clearInterval(state.timer);
    state.el.classList.add(cls);
    state.el.querySelectorAll('button').forEach((b) => (b.disabled = true));
    state.el.querySelector('.countdown').textContent = text;
    refreshBadge();
    if (!petEl.className.includes('mood-working')) setMood(baseMood());
    if (currentBubble?.approvalId === id) hideBubble();
  }

  /* ---------------- 主程序事件 ---------------- */
  pet.onApproval((a) => renderApproval(a));
  pet.onApprovalGone((g) => {
    const { id, decision } = typeof g === 'object' && g ? g : { id: g, decision: null };
    if (decision === 'allow-once') closeApproval(id, '已在其他地方允許，執行中…', 'allowed');
    else if (decision === 'deny') closeApproval(id, '已在其他地方拒絕，這個動作不會執行。', 'denied');
    else closeApproval(id, '⌛ 已逾時或已取消，這個動作沒有執行。', 'expired');
  });
  pet.onApprovalStatus((s) => {
    $('#modeTag').classList.toggle('warn', s.online === false);
    if (s.online === false) addMsg('sys', '⚠ 連不到 OpenClaw：需要你確認的動作現在無法送達寵物。', 'alert');
  });
  pet.onChatReset(() => {
    addMsg('sys', '— 已開始新對話 —');
    setSuggestions();
  });

  pet.onNotify((n) => {
    switch (n.kind) {
      case 'alert': {
        pendingAlerts.set(n.issue.id, n);
        refreshBadge();
        addMsg('sys', `⚠ ${fmtTime(n.time)} ${n.text}`, 'alert');
        showBubble(n);
        if (!petEl.className.includes('mood-working')) setMood('alert');
        break;
      }
      case 'report': {
        addMsg('sys', `📊 ${fmtTime(n.time)} ${n.text}`);
        // 不蓋掉正在提醒的任務或失敗訊息
        if (!currentBubble || currentBubble.kind === 'report' || currentBubble.kind === 'success') showBubble(n);
        break;
      }
      case 'cleared': {
        // 告警已解除（規則恢復正常／被刪除、設備重新上線）或手動清除
        const ids = n.all ? [...pendingAlerts.keys()] : n.ids || [];
        const names = ids.map((id) => pendingAlerts.get(id)?.issue?.deviceName).filter(Boolean);
        ids.forEach((id) => pendingAlerts.delete(id));
        refreshBadge();
        if (currentBubble?.kind === 'alert' && !pendingAlerts.has(currentBubble.issue?.id)) hideBubble();
        if (names.length) addMsg('sys', `✓ ${fmtTime(n.time)} ${n.all ? '已清除所有提醒' : `${[...new Set(names)].join('、')} 的提醒已自動解除`}`);
        else if (n.all) addMsg('sys', `✓ ${fmtTime(n.time)} 已清除所有提醒`);
        if (!petEl.className.includes('mood-working')) setMood(baseMood());
        break;
      }
      case 'success': {
        if (n.resolvedIssueId) pendingAlerts.delete(n.resolvedIssueId);
        for (const id of n.resolvedIssueIds || []) pendingAlerts.delete(id);
        refreshBadge();
        showBubble(n);
        setMood('happy', 3500);
        break;
      }
      case 'fail': {
        showBubble(n);
        setMood('sad', 4000);
        break;
      }
      default:
        showBubble(n);
    }
  });

  pet.onOpenChat(() => openChat());
  PetViews.init({ fill: (text) => prefill(text) });
  pet.onOpenView((name) => {
    showChat();
    PetViews.open(name);
  });
  pet.onOpenLatest(() => {
    const latest = latestAlert();
    openChat(latest ? latest.fill : undefined);
  });

  /* ---------------- 初始化 ---------------- */
  pet.info().then((info) => {
    defaultChips = info.chips || [];
    setSuggestions();
    addMsg(
      'bot',
      '嗨，我是小幫手 🦞\n我在幫你盯著 DeviceOn 的設備，有狀況會馬上通知你。\n查詢和診斷我會直接做；要動到設備時，會跳出確認卡片，你按「允許」才會執行。',
    );
  });
  setMood('idle');
})();

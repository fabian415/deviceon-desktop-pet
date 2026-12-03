/**
 * 極簡 Markdown → DOM（給 agent 回覆用）。
 * 回覆可能夾帶設備端資料（不可信），所以只用 createElement / textContent，絕不碰 innerHTML。
 * 支援：標題、段落、粗體/斜體/刪除線/行內程式碼、無序/有序清單（可巢狀）、表格（含對齊）、
 *       程式碼區塊、引用、分隔線。連結只顯示文字，不可點。
 */
(function () {
  const RE_FENCE = /^\s*(```|~~~)\s*([\w-]*)\s*$/;
  const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  const RE_HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
  const RE_LIST = /^(\s*)([-*+•]|\d{1,3}[.)])\s+(.*)$/;
  const RE_QUOTE = /^\s{0,3}>\s?(.*)$/;
  const RE_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  function h(tag, cls) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  }

  /* ---------------- 行內 ---------------- */
  // 依序比對：`code`、**bold**、~~del~~、*em*、[text](url)
  const RE_INLINE = /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*([^*\s](?:[^*]*?[^*\s])?)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;

  function inline(parent, text) {
    const re = new RegExp(RE_INLINE.source, 'g'); // 遞迴呼叫，不能共用 lastIndex
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1] != null) {
        const c = h('code', 'md-code');
        c.textContent = m[1];
        parent.appendChild(c);
      } else if (m[2] != null || m[3] != null) {
        inline(parent.appendChild(h('strong')), m[2] ?? m[3]);
      } else if (m[4] != null) {
        inline(parent.appendChild(h('del')), m[4]);
      } else if (m[5] != null) {
        inline(parent.appendChild(h('em')), m[5]);
      } else if (m[6] != null) {
        const s = h('span', 'md-link');
        s.title = m[7];
        inline(s, m[6]);
        parent.appendChild(s);
      }
      last = re.lastIndex;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
    return parent;
  }

  /** 多行文字 → 行內節點，行與行之間用 <br>（中文回覆常靠換行分段） */
  function inlineLines(parent, lines) {
    lines.forEach((l, i) => {
      if (i) parent.appendChild(h('br'));
      inline(parent, l.trim());
    });
    return parent;
  }

  /* ---------------- 表格 ---------------- */
  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  }

  function table(head, sep, rows) {
    const aligns = splitRow(sep).map((c) =>
      c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : ''
    );
    const wrap = h('div', 'md-table-wrap');
    const t = wrap.appendChild(h('table', 'md-table'));
    const cols = Math.max(aligns.length, splitRow(head).length);
    const tr = t.appendChild(h('thead')).appendChild(h('tr'));
    const headCells = splitRow(head);
    for (let i = 0; i < cols; i++) {
      const th = tr.appendChild(h('th'));
      if (aligns[i]) th.style.textAlign = aligns[i];
      inline(th, headCells[i] || '');
    }
    const tb = t.appendChild(h('tbody'));
    rows.forEach((r) => {
      const cells = splitRow(r);
      const row = tb.appendChild(h('tr'));
      for (let i = 0; i < cols; i++) {
        const td = row.appendChild(h('td'));
        if (aligns[i]) td.style.textAlign = aligns[i];
        inline(td, cells[i] || '');
      }
    });
    return wrap;
  }

  /* ---------------- 清單 ---------------- */
  function list(lines, start) {
    // 回傳 [元素, 下一行 index]；用縮排決定巢狀
    const items = [];
    let i = start;
    while (i < lines.length) {
      const line = lines[i];
      const m = RE_LIST.exec(line);
      if (m) {
        const indent = m[1].replace(/\t/g, '    ').length;
        const ordered = /\d/.test(m[2]);
        // 最外層由「-」換成「1.」（或反過來）就是另一份清單
        if (items.length && indent <= items[0].indent && ordered !== items[0].ordered) break;
        items.push({ indent, ordered, num: parseInt(m[2], 10), lines: [m[3]] });
        i++;
      } else if (line.trim() && /^\s{2,}/.test(line) && items.length) {
        items[items.length - 1].lines.push(line.trim()); // 縮排的延續行
        i++;
      } else break;
    }

    const root = { indent: -1, children: [] };
    const stack = [root];
    for (const it of items) {
      while (stack.length > 1 && it.indent <= stack[stack.length - 1].indent) stack.pop();
      const node = { ...it, children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    }

    const build = (nodes) => {
      const ordered = nodes[0].ordered;
      const el = h(ordered ? 'ol' : 'ul', 'md-list');
      if (ordered && nodes[0].num > 1) el.start = nodes[0].num;
      nodes.forEach((n) => {
        const li = el.appendChild(h('li'));
        inlineLines(li, n.lines);
        if (n.children.length) li.appendChild(build(n.children));
      });
      return el;
    };
    return [build(root.children), i];
  }

  /* ---------------- 區塊 ---------------- */
  function render(text) {
    const frag = document.createDocumentFragment();
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    let para = [];
    const flush = () => {
      if (para.length) frag.appendChild(inlineLines(h('p', 'md-p'), para));
      para = [];
    };

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) { flush(); i++; continue; }

      let m;
      if ((m = RE_FENCE.exec(line))) {
        flush();
        const fence = m[1];
        const body = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
        i++; // 結尾 fence
        const pre = h('pre', 'md-pre');
        pre.appendChild(h('code')).textContent = body.join('\n');
        frag.appendChild(pre);
        continue;
      }
      if ((m = RE_HEADING.exec(line))) {
        flush();
        const lv = Math.min(m[1].length + 2, 6); // 泡泡裡標題不要太大：# → h3
        frag.appendChild(inline(h(`h${lv}`, 'md-h'), m[2]));
        i++;
        continue;
      }
      if (RE_HR.test(line) && !para.length) {
        flush();
        frag.appendChild(h('hr', 'md-hr'));
        i++;
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && RE_TABLE_SEP.test(lines[i + 1])) {
        flush();
        const head = line;
        const sep = lines[i + 1];
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(lines[i++]);
        frag.appendChild(table(head, sep, rows));
        continue;
      }
      if (RE_LIST.test(line)) {
        flush();
        const [el, next] = list(lines, i);
        frag.appendChild(el);
        i = next;
        continue;
      }
      if (RE_QUOTE.test(line)) {
        flush();
        const body = [];
        while (i < lines.length && (m = RE_QUOTE.exec(lines[i]))) { body.push(m[1]); i++; }
        const q = h('blockquote', 'md-quote');
        q.appendChild(render(body.join('\n')));
        frag.appendChild(q);
        continue;
      }
      para.push(line);
      i++;
    }
    flush();
    return frag;
  }

  /** 把 markdown 填進 el（取代原內容），並加上 md class 讓 CSS 切換排版 */
  function renderInto(el, text) {
    el.replaceChildren(render(text));
    el.classList.add('md');
    return el;
  }

  window.PetMarkdown = { render, renderInto };
})();

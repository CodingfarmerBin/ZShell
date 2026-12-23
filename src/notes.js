/* 笔记：侧栏视图（分组 + 全局搜索） + 编辑标签页 + 发送到终端 */
const collapsedNoteGroups = new Set();
let _noteGroupsCache = [];
let _noteQuery = '';

async function refreshNotes() {
  const el = document.getElementById('notes-list');
  el.innerHTML = '';

  // 搜索模式：标题+正文全文匹配，平铺结果（不分分组）
  if (_noteQuery) {
    const hits = await window.zshell.noteSearch(_noteQuery);
    if (!hits.length) {
      el.innerHTML = '<div class="empty-hint">没有匹配「' + esc(_noteQuery) + '」的笔记</div>';
      return;
    }
    const label = document.createElement('div');
    label.className = 'group-header plain';
    label.innerHTML = `<span class="g-name">搜索「${esc(_noteQuery)}」</span><span class="count">${hits.length}</span>`;
    el.appendChild(label);
    hits.forEach((n) => el.appendChild(noteItem(n)));
    return;
  }

  const [groups, notes] = await Promise.all([window.zshell.noteGroups(), window.zshell.noteList()]);
  _noteGroupsCache = groups;

  if (!groups.length && !notes.length) {
    el.innerHTML = '<div class="empty-hint">暂无笔记<br>右键新建分组 / 点上方 ＋ 新建笔记</div>';
    return;
  }
  const un = notes.filter((n) => !n.groupId || !groups.find((g) => g.id === n.groupId));
  const grouped = new Map();
  notes.forEach((n) => {
    if (!grouped.has(n.groupId)) grouped.set(n.groupId, []);
    grouped.get(n.groupId).push(n);
  });

  // 多层分组：按 parentId 建树，子分组渲染在父分组 body 内（父折叠时一并隐藏）
  const byParent = new Map();
  groups.forEach((g) => {
    const p = g.parentId && groups.find((x) => x.id === g.parentId) ? g.parentId : '';
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(g);
  });
  const renderGroupTree = (parentId, container, depth) => {
    (byParent.get(parentId) || []).forEach((g) => {
      const sec = buildFolderSection({
        folder: g,
        items: grouped.get(g.id) || [],
        collapsedSet: collapsedNoteGroups,
        makeNode: (n) => noteItem(n),
        menuItems: (grp) => [
          { label: '新建笔记', action: () => openNoteTab({ groupId: grp.id }) },
          { label: '新建子分组', action: async () => {
              const name = await zprompt(`新建子分组（在「${grp.name}」下）`, '');
              if (name && name.trim()) {
                await window.zshell.noteSaveGroup({ name: name.trim(), parentId: grp.id });
                refreshNotes();
              }
            } },
          { label: '重命名分组', action: async () => {
              const name = await zprompt('重命名分组', grp.name);
              if (name && name.trim()) { await window.zshell.noteSaveGroup({ id: grp.id, name: name.trim() }); refreshNotes(); }
            } },
          { label: '删除分组', danger: true, action: async () => {
              if (!(await zconfirm(`删除分组「${grp.name}」？子分组与笔记会上移一级。`, { danger: true, okText: '删除' }))) return;
              await window.zshell.noteDeleteGroup(grp.id);
              refreshNotes();
            } }
        ]
      });
      if (depth > 0) sec.style.marginLeft = '12px';
      container.appendChild(sec);
      renderGroupTree(g.id, sec.querySelector('.group-body'), depth + 1);
    });
  };
  renderGroupTree('', el, 0);
  appendUngroupedSection(el, {
    items: un, groups, makeNode: noteItem, always: false // 无未分组笔记时不显示空区块
  });
}

/* 侧栏全局搜索框（防抖 200ms；Esc 清空恢复列表） */
(function initNoteSearch() {
  const input = document.getElementById('note-search');
  if (!input) return;
  let timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      _noteQuery = input.value.trim();
      refreshNotes();
    }, 200);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      input.value = '';
      if (_noteQuery) { _noteQuery = ''; refreshNotes(); }
      input.blur();
    }
  });
})();

function noteItem(n) {
  const item = document.createElement('div');
  item.className = 'host-item note-item';
  item.title = n.title;
  item.innerHTML = `<div class="host-name">${esc(n.title)}</div>`;
  item.onclick = () => openNoteTab(n);
  item.oncontextmenu = (e) => {
    e.preventDefault(); e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, [
      { label: '打开', action: () => openNoteTab(n) },
      { label: '复制内容', action: async () => {
          const full = await window.zshell.noteGet(n.id);
          await navigator.clipboard.writeText(full ? full.content : '');
          toast('已复制到剪贴板');
        } },
      '-',
      { label: '删除', danger: true, action: async () => {
          if (!(await zconfirm(`删除笔记「${n.title}」？`, { danger: true, okText: '删除' }))) return;
          await window.zshell.noteDelete(n.id);
          refreshNotes();
        } }
    ]);
  };
  return item;
}

/* ---------- 笔记编辑标签页 ---------- */
const NOTE_MODE = { sh: 'shell', javascript: { name: 'javascript', json: true }, python: 'python', yaml: 'yaml', markdown: 'markdown' };

class NoteTab {
  constructor(note) {
    this.note = note || { id: '', title: '', content: '', groupId: '' };
    this.title = this.note.title || '新建笔记';
    this.dirty = false;

    this.el = document.createElement('div');
    this.el.className = 'tab-pane editor-pane';
    this.el.innerHTML = `
      <div class="editor-toolbar">
        <input class="note-title-input" value="${esc(this.note.title)}" placeholder="标题">
        <select class="note-group-sel"></select>
        <div class="note-view-mode">
          <button class="nvm-btn nvm-edit active" title="纯编辑">编辑</button>
          <button class="nvm-btn nvm-split" title="编辑 + 实时预览">分屏</button>
          <button class="nvm-btn nvm-preview" title="只看渲染结果">预览</button>
        </div>
        <button class="btn act-send" title="把内容（或选中部分）发送到当前终端输入行">发送到终端 ⏎</button>
        <span class="status"></span>
        <button class="btn primary act-save">保存 (Ctrl+S)</button>
      </div>
      <div class="term-search es-search hidden">
        <input placeholder="搜索… Enter↓ Shift+Enter↑" spellcheck="false">
        <span class="search-hits"></span>
        <button class="mini-btn ts-prev" title="上一个">↑</button>
        <button class="mini-btn ts-next" title="下一个">↓</button>
        <button class="mini-btn ts-close" title="关闭">✕</button>
      </div>
      <div class="note-body">
        <div class="editor-holder"></div>
        <div class="note-preview markdown-body hidden"><div class="mp-inner"></div></div>
      </div>`;
    this.statusEl = this.el.querySelector('.status');
    this.titleInput = this.el.querySelector('.note-title-input');
    this.titleInput.oninput = () => { this.title = this.titleInput.value; this.setDirty(true); };

    this.groupSel = this.el.querySelector('.note-group-sel');
    this._fillGroups();

    /* 文件内搜索（Ctrl+F）：全部高亮 + n/m 计数，与编辑器/终端一致 */
    this.searchBar = this.el.querySelector('.es-search');
    this.searchInput = this.searchBar.querySelector('input');
    this.searchHits = this.searchBar.querySelector('.search-hits');
    this._marks = [];
    this._activeMark = null;
    this._matches = [];
    this._idx = -1;
    this._lastQ = null;
    this._searchTimer = null;
    this.searchBar.querySelector('.ts-prev').onclick = () => this._doSearch('prev');
    this.searchBar.querySelector('.ts-next').onclick = () => this._doSearch('next');
    this.searchBar.querySelector('.ts-close').onclick = () => this.closeSearch();
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this._doSearch(e.shiftKey ? 'prev' : 'next'); }
      if (e.key === 'Escape') this.closeSearch();
    });
    this.searchInput.addEventListener('input', () => {
      clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this._doSearch(this._lastQ ? 'next' : 'init'), 150);
    });

    this.previewEl = this.el.querySelector('.note-preview .mp-inner');
    this.cm = CodeMirror(this.el.querySelector('.editor-holder'), {
      value: this.note.content || '',
      mode: 'markdown',
      theme: 'material-darker',
      lineNumbers: false,
      indentUnit: 4,
      tabSize: 4,
      lineWrapping: true
    });
    this.cm.on('change', () => {
      this.setDirty(true);
      // 搜索打开时内容变化 → 下次搜索重新计算命中
      if (!this.searchBar.classList.contains('hidden')) this._lastQ = null;
      this.renderPreviewSoon();
    });
    this.cm.setOption('extraKeys', {
      'Ctrl-S': () => this.save(), 'Cmd-S': () => this.save(),
      'Ctrl-F': () => this.openSearch(), 'Cmd-F': () => this.openSearch(),
      'Ctrl-B': () => this._mdWrap('**', '**', '粗体文本'),
      'Cmd-B': () => this._mdWrap('**', '**', '粗体文本'),
      'Ctrl-I': () => this._mdWrap('*', '*', '斜体文本'),
      'Cmd-I': () => this._mdWrap('*', '*', '斜体文本')
    });
    this.el.querySelector('.act-save').onclick = () => this.save();
    this.el.querySelector('.act-send').onclick = () => this.sendToTerminal();

    // 视图模式：编辑 / 分屏 / 预览
    this.viewMode = 'edit';
    const modeBtns = {
      edit: this.el.querySelector('.nvm-edit'),
      split: this.el.querySelector('.nvm-split'),
      preview: this.el.querySelector('.nvm-preview')
    };
    Object.entries(modeBtns).forEach(([m, btn]) => {
      btn.onclick = () => {
        this.viewMode = m;
        Object.values(modeBtns).forEach((b) => b.classList.toggle('active', b === btn));
        this._applyViewMode();
      };
    });

    // 编辑区右键：Markdown 格式菜单（标题/代码段/表格等）
    this.el.querySelector('.editor-holder').addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(e.clientX, e.clientY, this._mdMenuItems());
    });
    this.renderPreview();
  }

  _applyViewMode() {
    const holder = this.el.querySelector('.editor-holder');
    const preview = this.el.querySelector('.note-preview');
    holder.classList.toggle('hidden', this.viewMode === 'preview');
    preview.classList.toggle('hidden', this.viewMode === 'edit');
    this.renderPreview();
    setTimeout(() => this.cm.refresh(), 0);
  }

  renderPreviewSoon() {
    clearTimeout(this._pvTimer);
    this._pvTimer = setTimeout(() => this.renderPreview(), 300);
  }
  renderPreview() {
    if (this.viewMode === 'edit' || !this.previewEl) return;
    const md = window.marked;
    if (!md) {
      this.previewEl.innerHTML = '<p style="color:var(--danger)">marked 未加载</p>';
      return;
    }
    try {
      const text = this.cm.getValue();
      if (!text) { this.previewEl.innerHTML = '<p>（空）</p>'; return; }
      // marked 不过滤 HTML：粘贴进来的 <img onerror> 等会原样执行，必须先净化；
      // breaks：单换行即 <br>（笔记场景按回车就该换行）
      if (window.DOMPurify) {
        this.previewEl.innerHTML = DOMPurify.sanitize(md.parse(text, { gfm: true, breaks: true }));
      } else {
        this.previewEl.textContent = text; // 净化库缺失时宁可降级为纯文本
      }
    } catch (e) {
      this.previewEl.textContent = this.cm.getValue();
    }
  }

  /* ---------- Markdown 格式化（右键菜单 + Ctrl+B/I；CM6 引擎直转，CM5 本地实现） ---------- */

  /** 行内格式：包裹选中文字；无选中则插入占位符并选中，直接输入即替换 */
  _mdWrap(before, after, ph) {
    const cm = this.cm;
    const sel = cm.getSelection();
    const inner = sel || ph || '';
    cm.replaceSelection(before + inner + after);
    if (!sel) {
      const pos = cm.getCursor();
      const end = pos.ch - after.length;
      cm.setSelection({ line: pos.line, ch: end - inner.length }, { line: pos.line, ch: end });
    }
    cm.focus();
  }

  /** 行首前缀切换：标题/引用/列表；对同一前缀再次执行则移除 */
  _mdTogglePrefix(prefix) {
    const cm = this.cm;
    const pos = cm.getCursor();
    const line = cm.getLine(pos.line) || '';
    const cur = (line.match(/^\s*(?:#{1,6}|>|[-+]|\d+\.)\s+/) || [''])[0];
    const indent = cur ? cur.match(/^\s*/)[0] : (line.match(/^\s*/) || [''])[0];
    const next = cur.trim() === prefix ? '' : prefix + ' ';
    cm.replaceRange(indent + next + line.slice(cur.length),
      { line: pos.line, ch: 0 }, { line: pos.line, ch: line.length });
    cm.focus();
  }

  _mdInsertBlock(text) {
    this.cm.replaceSelection(text);
    this.cm.focus();
  }

  /** 代码段：有选中包裹之，无选中插入空块并把光标放进块内 */
  _mdCodeBlock() {
    const cm = this.cm;
    const sel = cm.getSelection();
    if (sel) {
      cm.replaceSelection('```\n' + sel + '\n```');
    } else {
      cm.replaceSelection('```\n\n```');
      const pos = cm.getCursor();
      cm.setCursor({ line: pos.line - 1, ch: 0 });
    }
    cm.focus();
  }

  _mdDatetime() {
    const d = new Date();
    const p = (n) => ('0' + n).slice(-2);
    this._mdInsertBlock(`${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`);
  }

  _mdMenuItems() {
    return [
      { label: '一级标题', action: () => this._mdTogglePrefix('#') },
      { label: '二级标题', action: () => this._mdTogglePrefix('##') },
      { label: '三级标题', action: () => this._mdTogglePrefix('###') },
      '-',
      { label: '粗体  Ctrl+B', action: () => this._mdWrap('**', '**', '粗体文本') },
      { label: '斜体  Ctrl+I', action: () => this._mdWrap('*', '*', '斜体文本') },
      { label: '删除线', action: () => this._mdWrap('~~', '~~', '删除文本') },
      { label: '行内代码', action: () => this._mdWrap('`', '`', 'code') },
      { label: '链接', action: () => this._mdWrap('[', '](http://)', '链接文字') },
      '-',
      { label: '代码段', action: () => this._mdCodeBlock() },
      { label: '引用', action: () => this._mdTogglePrefix('>') },
      { label: '无序列表', action: () => this._mdTogglePrefix('-') },
      { label: '有序列表', action: () => this._mdTogglePrefix('1.') },
      '-',
      { label: '表格', action: () => this._mdInsertBlock('\n| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n|  |  |  |\n') },
      { label: '分隔线', action: () => this._mdInsertBlock('\n---\n') },
      { label: '插入日期时间', action: () => this._mdDatetime() }
    ];
  }

  /* ---------- 文件内搜索（CM6 用其内置搜索面板；CM5 实现与 EditorTab 相同） ---------- */
  openSearch() {
    this.searchBar.classList.remove('hidden');
    this.searchInput.focus();
    this.searchInput.select();
  }
  closeSearch() {
    this.searchBar.classList.add('hidden');
    this._clearSearch();
    this.cm.focus();
  }

  _clearSearch() {
    this._marks.forEach((m) => m.clear());
    this._marks = [];
    this._matches = [];
    this._idx = -1;
    this._lastQ = null;
    if (this._activeMark) { this._activeMark.clear(); this._activeMark = null; }
    this.searchHits.textContent = '';
  }

  /** dir: init(从头) / next / prev */
  _doSearch(dir) {
    const q = this.searchInput.value;
    if (!q) { this._clearSearch(); return; }
    if (q !== this._lastQ) {
      // 查询词变化（或内容变化后强制刷新）：重新收集全部命中
      this._marks.forEach((m) => m.clear());
      this._marks = [];
      this._matches = [];
      this._idx = -1;
      this._lastQ = q;
      const cur = this.cm.getSearchCursor(q, { line: 0, ch: 0 }, { caseFold: true });
      while (cur.findNext() && this._matches.length < 2000) {
        this._matches.push({ from: cur.from(), to: cur.to() });
      }
      this._matches.forEach((m) => {
        this._marks.push(this.cm.markText(m.from, m.to, { className: 'ed-search-mark' }));
      });
      dir = 'init';
    }
    if (!this._matches.length) { this.searchHits.textContent = '无结果'; return; }
    if (dir === 'init') this._idx = 0;
    else if (dir === 'prev') this._idx = (this._idx <= 0 ? this._matches.length : this._idx) - 1;
    else this._idx = (this._idx + 1) % this._matches.length;
    if (this._activeMark) this._activeMark.clear();
    const m = this._matches[this._idx];
    this._activeMark = this.cm.markText(m.from, m.to, { className: 'ed-search-mark active' });
    this.cm.setSelection(m.from, m.to);
    this.cm.scrollIntoView(m.from, 60);
    this.searchHits.textContent = `${this._idx + 1} / ${this._matches.length}`;
  }

  async _fillGroups() {
    const groups = await window.zshell.noteGroups();
    // 多层分组：下拉按层级缩进平铺
    const byParent = new Map();
    groups.forEach((g) => {
      const p = g.parentId && groups.find((x) => x.id === g.parentId) ? g.parentId : '';
      if (!byParent.has(p)) byParent.set(p, []);
      byParent.get(p).push(g);
    });
    const flat = [];
    const walk = (pid, depth) => (byParent.get(pid) || []).forEach((g) => {
      flat.push({ g, depth });
      walk(g.id, depth + 1);
    });
    walk('', 0);
    this.groupSel.innerHTML = '<option value="">（不分组）</option>' +
      flat.map(({ g, depth }) => `<option value="${esc(g.id)}">${esc('　'.repeat(depth) + g.name)}</option>`).join('');
    this.groupSel.value = this.note.groupId || '';
    this.groupSel.onchange = () => { this.note.groupId = this.groupSel.value; this.setDirty(true); };
  }

  setDirty(d) {
    this.dirty = d;
    this.statusEl.textContent = d ? '未保存' : '已保存';
    this.statusEl.classList.toggle('unsaved', d);
    if (this.onDirty) this.onDirty(d);
  }

  activate() {
    setTimeout(() => { this.cm.refresh(); this.cm.focus(); }, 0);
    this.renderPreview();
  }

  async save() {
    this.note.title = this.titleInput.value.trim() || '未命名';
    this.note.content = this.cm.getValue();
    this.note.groupId = this.groupSel.value;
    const saved = await window.zshell.noteSave(this.note);
    this.note = { ...this.note, ...saved };
    this.title = this.note.title;
    this.setDirty(false);
    if (this.onRenamed) this.onRenamed(this.title);
    refreshNotes();
    toast('笔记已保存');
  }

  sendToTerminal() {
    const text = this.cm.getSelection() || this.cm.getValue();
    if (!text.trim()) return toast('笔记为空', true);
    const t = window.getActiveTerminal && window.getActiveTerminal();
    if (!t) return toast('没有可用的终端会话', true);
    const p = t.panes.find((x) => !x.closed);
    if (!p) return toast('终端已断开', true);
    p.term.paste(text); // 写入终端输入行，不自动回车
    p.term.focus();
    toast('已发送到终端（按回车执行）');
  }

  destroy() {
    this.el.remove();
  }
}

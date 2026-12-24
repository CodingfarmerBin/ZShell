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

/* ---------- 笔记编辑标签页（Vditor 即时渲染 / Typora 风格） ---------- */
let _vditorNoteSeq = 0;
const VDITOR_CDN = '../node_modules/vditor';

class NoteTab {
  constructor(note) {
    this.note = note || { id: '', title: '', content: '', groupId: '' };
    this.title = this.note.title || '新建笔记';
    this.dirty = false;
    this.ready = false;
    this.viewMode = 'ir';

    const vditorId = 'vditor-note-' + (++_vditorNoteSeq);
    this.el = document.createElement('div');
    this.el.className = 'tab-pane editor-pane note-tab-vditor';
    this.el.innerHTML = `
      <div class="editor-toolbar">
        <input class="note-title-input" value="${esc(this.note.title)}" placeholder="标题">
        <select class="note-group-sel"></select>
        <div class="note-view-mode">
          <button class="nvm-btn nvm-ir active" data-mode="ir" title="即时渲染（Typora 式）">即时渲染</button>
          <button class="nvm-btn nvm-sv" data-mode="sv" title="源码 + 预览分屏">分屏</button>
          <button class="nvm-btn nvm-wysiwyg" data-mode="wysiwyg" title="所见即所得">所见即所得</button>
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
        <div class="editor-holder vditor-holder"><div id="${vditorId}"></div></div>
      </div>`;
    this.statusEl = this.el.querySelector('.status');
    this.titleInput = this.el.querySelector('.note-title-input');
    this.titleInput.oninput = () => { this.title = this.titleInput.value; this.setDirty(true); };

    this.groupSel = this.el.querySelector('.note-group-sel');
    this._fillGroups();

    /* 文件内搜索（Ctrl+F）：Vditor 无内置搜索面板，用 Chromium window.find 定位 */
    this.searchBar = this.el.querySelector('.es-search');
    this.searchInput = this.searchBar.querySelector('input');
    this.searchHits = this.searchBar.querySelector('.search-hits');
    this.searchBar.querySelector('.ts-prev').onclick = () => this._doSearch('prev');
    this.searchBar.querySelector('.ts-next').onclick = () => this._doSearch('next');
    this.searchBar.querySelector('.ts-close').onclick = () => this.closeSearch();
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this._doSearch(e.shiftKey ? 'prev' : 'next'); }
      if (e.key === 'Escape') this.closeSearch();
    });
    this.searchInput.addEventListener('input', () => this._doSearch('init'));

    this.el.querySelector('.act-save').onclick = () => this.save();
    this.el.querySelector('.act-send').onclick = () => this.sendToTerminal();

    // 三模式按钮：即时渲染(ir) / 分屏(sv) / 所见即所得(wysiwyg)
    const modeBtns = this.el.querySelectorAll('.nvm-btn');
    modeBtns.forEach((btn) => {
      btn.onclick = () => this._setMode(btn.dataset.mode);
    });

    // Vditor 实例（离线：cdn 指向本地 + 预加载 lute/i18n/icons）
    this.vditor = new Vditor(vditorId, this._vditorOpts(vditorId, this.note.content || ''));
    // Ctrl+S 保存（Vditor 自身不绑定保存）
    this.el.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        this.save();
      }
    }, true);
  }

  /** 按当前主题生成 Vditor 配置（暗黑 / 明亮） */
  _vditorOpts(vditorId, value) {
    const light = window.getZTheme ? window.getZTheme() === 'light' : false;
    return {
      cdn: VDITOR_CDN,
      mode: 'ir',
      theme: light ? 'classic' : 'dark',
      height: '100%',
      lang: 'zh_CN',
      icon: 'ant',
      value: value || '',
      cache: { enable: false }, // 禁用 localStorage 缓存：避免多笔记串内容 + 累积
      outline: false,
      counter: { enable: true, type: 'text' },
      toolbar: [
        'headings', 'bold', 'italic', 'strike', 'link', '|',
        'list', 'ordered-list', 'check', 'outdent', 'indent', '|',
        'quote', 'line', 'code', 'inline-code', 'table', '|',
        'undo', 'redo', '|', 'edit-mode'
      ],
      toolbarConfig: { pin: true },
      preview: {
        theme: { current: light ? 'light' : 'dark' },
        hljs: { style: light ? 'atom-one-light' : 'atom-one-dark', lineNumber: false },
        markdown: { toc: false, mark: true }
      },
      input: () => {
        this.setDirty(true);
        this.scheduleAutoSave();
      },
      after: () => {
        this.ready = true;
        if (this._pendingMode) {
          const m = this._pendingMode;
          this._pendingMode = null;
          this._setMode(m);
        } else {
          this._syncModeBtns();
        }
      }
    };
  }

  /** 主题切换：重建 Vditor 实例（保留内容与当前编辑模式） */
  applyTheme() {
    if (!this.vditor || !this.el.isConnected) return;
    const value = this.ready ? this.vditor.getValue() : (this.note.content || '');
    const mode = this.vditor.getCurrentMode ? this.vditor.getCurrentMode() : this.viewMode;
    const holder = this.el.querySelector('.vditor-holder');
    const vditorId = 'vditor-note-' + (++_vditorNoteSeq);
    try { this.vditor.destroy(); } catch {}
    this.ready = false;
    this._pendingMode = mode;
    holder.innerHTML = `<div id="${vditorId}"></div>`;
    this.vditor = new Vditor(vditorId, this._vditorOpts(vditorId, value));
  }

  /** 通过 Vditor edit-mode 下拉内的按钮切换模式（Vditor 4 无公开 changeMode API） */
  _setMode(mode) {
    if (!this.ready || !this.vditor) return;
    const btn = this.el.querySelector(`.vditor-toolbar button[data-mode="${mode}"]`);
    if (btn) btn.click();
    this.viewMode = mode;
    this._syncModeBtns();
  }

  _syncModeBtns() {
    const cur = this.vditor && this.vditor.getCurrentMode ? this.vditor.getCurrentMode() : this.viewMode;
    this.viewMode = cur;
    this.el.querySelectorAll('.nvm-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === cur));
  }

  openSearch() {
    this.searchBar.classList.remove('hidden');
    this.searchInput.focus();
    this.searchInput.select();
  }
  closeSearch() {
    this.searchBar.classList.add('hidden');
    this.searchHits.textContent = '';
    if (this.vditor) this.vditor.focus();
  }

  _doSearch(dir) {
    const q = this.searchInput.value;
    if (!q) { this.searchHits.textContent = ''; return; }
    const text = this.vditor ? this.vditor.getValue() : '';
    const count = text.split(q).length - 1;
    if (!count) { this.searchHits.textContent = '无结果'; return; }
    const found = window.find(q, false, dir === 'prev', true, false, true, false);
    this.searchHits.textContent = found ? `共 ${count} 处` : `共 ${count} 处（已到末尾）`;
  }

  /** 静默自动保存：停止输入 1.5s 后落盘，不弹 toast，贴近 Typora 体验 */
  scheduleAutoSave() {
    clearTimeout(this._autoSaveTimer);
    this._autoSaveTimer = setTimeout(() => this.save(true), 1500);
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
    setTimeout(() => { if (this.vditor) this.vditor.focus(); }, 0);
  }

  async save(silent) {
    clearTimeout(this._autoSaveTimer);
    this.note.title = this.titleInput.value.trim() || '未命名';
    this.note.content = this.vditor && this.ready ? this.vditor.getValue() : (this.note.content || '');
    this.note.groupId = this.groupSel.value;
    const saved = await window.zshell.noteSave(this.note);
    this.note = { ...this.note, ...saved };
    this.title = this.note.title;
    this.setDirty(false);
    if (this.onRenamed) this.onRenamed(this.title);
    refreshNotes();
    if (!silent) toast('笔记已保存');
  }

  sendToTerminal() {
    const text = (this.vditor && (this.vditor.getSelection() || this.vditor.getValue())) || '';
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
    clearTimeout(this._autoSaveTimer);
    try { if (this.vditor) this.vditor.destroy(); } catch {}
    this.el.remove();
  }
}

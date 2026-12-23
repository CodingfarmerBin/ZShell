/* 远端文件编辑器标签页：CodeMirror + Ctrl+S 回传 */
const MODE_MAP = {
  js: 'javascript', json: { name: 'javascript', json: true }, mjs: 'javascript',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  py: 'python', yml: 'yaml', yaml: 'yaml',
  xml: 'xml', html: 'htmlmixed', htm: 'htmlmixed',
  md: 'markdown', sql: 'sql',
  c: 'clike', h: 'clike', cpp: 'clike', hpp: 'clike', cc: 'clike',
  java: 'clike', cs: 'clike', go: 'clike',
  conf: 'nginx', lua: 'lua', dockerfile: 'dockerfile',
  properties: 'properties', env: 'properties', ini: 'properties'
};

class EditorTab {
  constructor(sessionId, remotePath, content, mode) {
    this.sessionId = sessionId;
    this.remotePath = remotePath;
    this.mode = mode;
    this.title = remotePath.split('/').pop();
    this.dirty = false;

    this.el = document.createElement('div');
    this.el.className = 'tab-pane editor-pane';
    this.el.innerHTML = `
      <div class="editor-toolbar">
        <span class="file-path" title="${esc(remotePath)}">${esc(remotePath)}</span>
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
      <div class="editor-holder"></div>`;
    this.statusEl = this.el.querySelector('.status');
    this.saveBtn = this.el.querySelector('.act-save');

    /* ---------- 文件内搜索（Ctrl+F）：全部高亮 + n/m 计数，交互与终端搜索一致 ---------- */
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

    this.cm = CodeMirror(this.el.querySelector('.editor-holder'), {
      value: content,
      mode: this._modeFor(remotePath),
      theme: 'material-darker',
      lineNumbers: true,
      indentUnit: 4,
      tabSize: 4
    });
    this.cm.on('change', () => {
      this.setDirty(true);
      // 搜索打开时内容变化 → 重新计算命中
      if (!this.searchBar.classList.contains('hidden')) this._lastQ = null;
    });
    this.cm.setOption('extraKeys', {
      'Ctrl-S': () => this.save(),
      'Cmd-S': () => this.save(),
      'Ctrl-F': () => this.openSearch(),
      'Cmd-F': () => this.openSearch()
    });
    this.saveBtn.onclick = () => this.save();
  }

  _modeFor(p) {
    const name = p.split('/').pop().toLowerCase();
    if (name === 'dockerfile') return 'dockerfile';
    if (name.startsWith('.env')) return 'properties';
    const ext = name.includes('.') ? name.split('.').pop() : '';
    return MODE_MAP[ext] || 'shell';
  }

  setDirty(d) {
    this.dirty = d;
    this.statusEl.textContent = d ? '未保存' : '已保存';
    this.statusEl.classList.toggle('unsaved', d);
    if (this.onDirty) this.onDirty(d);
  }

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

  activate() {
    setTimeout(() => { this.cm.refresh(); this.cm.focus(); }, 0);
  }

  async save() {
    this.saveBtn.disabled = true;
    showLoading('正在保存 ' + this.remotePath + ' …');
    try {
      await window.zshell.sftpWriteFile(this.sessionId, this.remotePath, this.cm.getValue(), this.mode);
      this.setDirty(false);
      toast('已保存: ' + this.remotePath);
    } catch (err) {
      toast('保存失败: ' + err.message, true);
    } finally {
      hideLoading();
      this.saveBtn.disabled = false;
    }
  }

  destroy() {
    this.el.remove();
  }
}

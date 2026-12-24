/* SFTP 侧面板：树形分级浏览/上传/下载/编辑/删除/重命名/新建目录 */
class SftpPanel {
  constructor(termTab) {
    this.tab = termTab;
    this.sessionId = termTab.sessionId;
    this.rootPath = '';      // 树的根目录
    this.nodes = new Map();  // dirPath -> 子项列表（懒加载缓存）
    this.expanded = new Set(); // 展开中的目录路径
    this.el = termTab.el.querySelector('.sftp-panel');
    this.el.innerHTML = `
      <div class="sftp-toolbar">
        <button class="mini-btn nav-up" title="上一级（根目录上移）">${icon('arrowUp', 13)}</button>
        <button class="mini-btn nav-home" title="主目录">${icon('home', 13)}</button>
        <button class="mini-btn nav-refresh" title="刷新">${icon('refresh', 13)}</button>
        <button class="mini-btn nav-follow" title="跳转到终端当前目录">${icon('sync', 13)}</button>
        <input class="sftp-path" spellcheck="false">
        <button class="mini-btn btn-upload" title="上传文件到当前根目录">${icon('upload', 13)}</button>
        <button class="mini-btn btn-close" title="关闭文件面板">&#10005;</button>
      </div>
      <div class="sftp-list"></div>
      <div class="sftp-status"></div>`;
    this.listEl = this.el.querySelector('.sftp-list');
    this.pathEl = this.el.querySelector('.sftp-path');
    this.statusEl = this.el.querySelector('.sftp-status');
    this._lastProgress = 0;

    this.el.querySelector('.nav-up').onclick = () => {
      if (this.rootPath && this.rootPath !== '/') {
        this.loadRoot(this.rootPath.replace(/\/[^/]*\/?$/, '') || '/');
      }
    };
    this.el.querySelector('.nav-home').onclick = () => this.loadRoot('.');
    this.el.querySelector('.nav-refresh').onclick = () => this.refresh();
    this.el.querySelector('.nav-follow').onclick = () => this.followTerminal();
    this.el.querySelector('.btn-upload').onclick = () => this.uploadPick();
    this.el.querySelector('.btn-close').onclick = () => {
      this.el.classList.remove('open');
      this.tab.fitTerm();
      if (typeof updateSftpBtn === 'function') updateSftpBtn();
    };
    this.pathEl.onkeydown = (e) => {
      if (e.key === 'Enter') this.loadRoot(this.pathEl.value.trim());
    };

    // 空白处右键
    this.listEl.oncontextmenu = (e) => {
      if (e.target.closest('.sftp-item')) return;
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(e.clientX, e.clientY, [
        { label: '新建目录', action: () => this.mkdir() },
        { label: '上传文件', action: () => this.uploadPick() },
        '-',
        { label: '刷新', action: () => this.refresh() }
      ]);
    };

    // 拖拽上传（传到根目录）
    this.el.addEventListener('dragover', (e) => { e.preventDefault(); this.el.classList.add('drag-over'); });
    this.el.addEventListener('dragleave', () => this.el.classList.remove('drag-over'));
    this.el.addEventListener('drop', (e) => {
      e.preventDefault();
      this.el.classList.remove('drag-over');
      const files = [...(e.dataTransfer.files || [])];
      files.forEach((f) => sftpUploadQueued(this.sessionId, f.path, this.childPath(this.rootPath, f.name)));
    });

    this._offProgress = window.zshell.onSftpProgress(this.sessionId, (info) => {
      const now = Date.now();
      const pct = info.total ? Math.floor((info.transferred / info.total) * 100) : 0;
      tqUpdate(info.kind, info.name.split('/').pop(), pct);
      if (now - this._lastProgress > 200 || info.transferred >= info.total) {
        this._lastProgress = now;
        this.status(`${info.kind === 'upload' ? '上传' : '下载'} ${info.name}… ${pct}%`);
        if (info.transferred >= info.total) setTimeout(() => this.refresh(), 100);
      }
    });

    // 目录跟随：pwd / OSC 7 上报时把树根切到该目录；
    // 面板挂在当前激活标签上且侧栏正处于文件视图时，即使面板从未打开过也跟随
    this._cwdTimer = null;
    this._lastPwd = ''; // 最新一次 pwd/OSC7 目录（始终记录，供展开面板时与展示目录比对）
    this._offCwd = window.zshell.onCwd(this.sessionId, (path) => {
      this._lastPwd = path;
      const mounted = this.el.classList.contains('open') && !!this.el.parentElement;
      const filesViewActive = sideView === 'files';
      const isActiveTab = tabs.find((x) => x.id === activeTabId) === this.tab;
      if (!mounted && !(filesViewActive && isActiveTab)) return;
      clearTimeout(this._cwdTimer);
      this._cwdTimer = setTimeout(() => {
        // 判定基准 = 当前展示目录 rootPath，与最新 pwd 不一致才切换
        if (path !== this.rootPath) this.loadRoot(path);
      }, 300);
    });

    // 断线自动重连成功后：SFTP 通道已更换，清缓存刷新树
    this._offReconnect = window.zshell.onReconnected(this.sessionId, () => {
      this.nodes.clear();
      if (this.rootPath) this.loadRoot(this.rootPath);
      this.status('已重连，文件列表已刷新');
    });

    // 传输队列完成上传后刷新对应目录
    this._onUploaded = (e) => {
      const parent = e.detail.remote.slice(0, e.detail.remote.lastIndexOf('/')) || '/';
      this.nodes.delete(parent);
      if (this.rootPath && (parent === this.rootPath || this.expanded.has(parent))) {
        this._ensureLoaded(parent).then(() => this._renderTree());
      }
    };
    window.addEventListener('zshell:uploaded', this._onUploaded);
  }

  /** 向终端 shell 发送一条 OSC 7 上报命令，触发目录跟随（回显由主进程过滤，终端不可见） */
  followTerminal() {
    if (this.tab.closed) return;
    window.zshell.exec(
      this.sessionId,
      `printf '\\033]7;file://%s%s\\a' "$(hostname)" "$PWD"`
    );
    this.status('正在同步终端目录…');
  }

  status(msg) { this.statusEl.textContent = msg || ''; }

  destroy() {
    clearTimeout(this._cwdTimer);
    this._offCwd && this._offCwd();
    this._offReconnect && this._offReconnect();
    this._offProgress && this._offProgress();
    this._onUploaded && window.removeEventListener('zshell:uploaded', this._onUploaded);
  }

  toggle() {
    this.el.classList.toggle('open');
    if (this.el.classList.contains('open')) {
      // 展开时以「展示目录 vs 最新 pwd」比对：不一致则切到 pwd，否则沿用当前展示目录
      const target = this._lastPwd || this.rootPath || '.';
      if (target !== this.rootPath) this.loadRoot(target);
    }
    this.tab.fitTerm();
    if (this.onToggle) this.onToggle();
  }

  isOpen() { return this.el.classList.contains('open'); }

  childPath(dir, name) { return dir === '/' ? '/' + name : dir + '/' + name; }

  async _resolve(p) {
    if (p.startsWith('/')) return p.replace(/\/+$/, '') || '/';
    try {
      return await window.zshell.sftpRealpath(this.sessionId, p);
    } catch {
      return p;
    }
  }

  /** 加载树的根目录 */
  async loadRoot(p) {
    this.status('读取中…');
    try {
      const same = p === this.rootPath;
      this.rootPath = await this._resolve(p);
      this.pathEl.value = this.rootPath;
      if (!same) { this.expanded = new Set(); this.nodes = new Map(); }
      else this.nodes.delete(this.rootPath); // 强制刷新根
      const r = await this._ensureLoaded(this.rootPath);
      this._renderTree();
      this.status(`${r.total} 项${r.truncated ? `（仅显示前 ${r.items.length} 项）` : ''}`);
    } catch (err) {
      this.status('加载失败: ' + err.message);
      toast('SFTP: ' + err.message, true);
    }
  }

  refresh() { if (this.rootPath) this.loadRoot(this.rootPath); }

  async _ensureLoaded(dir) {
    if (!this.nodes.has(dir)) {
      this.nodes.set(dir, await window.zshell.sftpList(this.sessionId, dir));
      // 缓存上限：浏览过大量目录时 Map 无限增长，超限丢最早的未展开项
      if (this.nodes.size > 300) {
        for (const key of this.nodes.keys()) {
          if (key === this.rootPath || this.expanded.has(key)) continue;
          this.nodes.delete(key);
          if (this.nodes.size <= 300) break;
        }
      }
    }
    return this.nodes.get(dir);
  }

  async _toggle(full) {
    if (this.expanded.has(full)) {
      this.expanded.delete(full);
      this._renderTree();
      return;
    }
    this.status('读取中…');
    try {
      await this._ensureLoaded(full);
      this.expanded.add(full);
      this._renderTree();
      this.status('');
    } catch (err) {
      toast('读取目录失败: ' + err.message, true);
    }
  }

  _renderTree() {
    this.listEl.innerHTML = '';
    const frag = document.createDocumentFragment();

    // 目录数据结构：{ items: [...], total, truncated }（主进程对超大目录截断）
    const build = (obj, parentPath, depth) => {
      obj.items.forEach((it) => {
        const full = this.childPath(parentPath, it.name);
        const row = document.createElement('div');
        row.className = 'sftp-item tree-row';
        row.style.paddingLeft = (6 + depth * 14) + 'px';
        // 文件（非目录）可直接拖出到桌面/资源管理器：自动下载到临时目录后交给系统拖放
        if (!it.isDir) {
          row.draggable = true;
          row.addEventListener('dragstart', (e) => {
            e.preventDefault(); // 阻止页面内默认拖拽，改走系统拖出
            toast('正在准备拖出: ' + it.name);
            window.zshell.sftpDragout(this.sessionId, full)
              .then(() => this.status('已生成拖出副本: ' + it.name))
              .catch((err) => { toast('拖出失败: ' + (err.message || err), true); this.status(''); });
          });
        }
        const isOpen = this.expanded.has(full);
        const tw = it.isDir
          ? `<span class="f-tw">${icon(isOpen ? 'chevDown' : 'chevRight', 10)}</span>`
          : '<span class="f-tw"></span>';
        row.innerHTML = `
          ${tw}
          <span class="f-icon">${it.isDir ? icon('folder', 14) : icon(this._fileIcon(it.name), 14)}</span>
          <span class="f-name" title="${esc(it.name)}">${esc(it.name)}</span>
          <span class="f-size">${it.isDir ? '' : fmtSize(it.size)}</span>`;

        if (it.isDir) {
          row.querySelector('.f-tw').onclick = (e) => { e.stopPropagation(); this._toggle(full); };
          row.querySelector('.f-name').onclick = () => this._toggle(full);
          row.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            showContextMenu(e.clientX, e.clientY, [
              { label: isOpen ? '折叠' : '展开', action: () => this._toggle(full) },
              { label: '设为根目录', action: () => this.loadRoot(full) },
              '-',
              { label: '新建子目录', action: () => this.mkdir(full) },
              { label: '重命名', action: () => this.rename(full, it.name) },
              { label: '删除', danger: true, action: () => this.remove(full, it.name, true) },
              '-',
              { label: '刷新', action: async () => {
                  this.nodes.delete(full);
                  this.expanded.add(full);
                  try { await this._ensureLoaded(full); } catch (err) { toast('刷新失败: ' + err.message, true); }
                  this._renderTree();
                } }
            ]);
          };
        } else {
          row.querySelector('.f-name').ondblclick = () => this.edit(full);
          row.oncontextmenu = (e) => {
            e.preventDefault();
            e.stopPropagation();
            showContextMenu(e.clientX, e.clientY, [
              { label: '编辑', action: () => this.edit(full) },
              { label: '下载', action: () => this.download(full) },
              '-',
              { label: '重命名', action: () => this.rename(full, it.name) },
              { label: '删除', danger: true, action: () => this.remove(full, it.name, false) }
            ]);
          };
        }
        frag.appendChild(row);
        if (it.isDir && this.expanded.has(full)) {
          const kids = this.nodes.get(full);
          if (kids) build(kids, full, depth + 1);
        }
      });
      if (obj.truncated) {
        const t = document.createElement('div');
        t.className = 'sftp-trunc';
        t.textContent = `… 共 ${obj.total} 项，仅显示前 ${obj.items.length} 项`;
        frag.appendChild(t);
      }
    };

    build(this.nodes.get(this.rootPath) || { items: [], total: 0, truncated: false }, this.rootPath, 0);
    this.listEl.appendChild(frag);
  }

  _fileIcon(name) {
    const ext = name.split('.').pop().toLowerCase();
    const map = {
      js: 'code', json: 'code', sh: 'code', py: 'code', yml: 'code', yaml: 'code',
      conf: 'settings', ini: 'settings', cfg: 'settings', env: 'settings', service: 'settings',
      md: 'note', txt: 'file', log: 'file', html: 'code', xml: 'code',
      gz: 'box', tar: 'box', zip: 'box', xz: 'box', rar: 'box',
      png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', svg: 'image'
    };
    return map[ext] || 'file';
  }

  async edit(full) {
    showLoading('正在读取 ' + full.split('/').pop() + ' …');
    try {
      const { content, mode } = await window.zshell.sftpReadFile(this.sessionId, full);
      openEditor(this.tab, full, content, mode);
    } catch (err) {
      toast('读取失败: ' + err.message, true);
    } finally {
      hideLoading();
    }
  }

  async download(full) {
    // 走传输队列：onSftpProgress → tqUpdate 能匹配到"传输中"条目，右下角显示真实进度
    const name = full.split('/').pop();
    tqAdd('download', name, async () => {
      const saved = await window.zshell.sftpDownload(this.sessionId, full);
      if (saved) toast('已下载到: ' + saved);
    });
  }

  async rename(full, oldName) {
    const name = await zprompt('重命名', oldName);
    if (!name || name === oldName) return;
    const parent = full.slice(0, full.lastIndexOf('/')) || '/';
    try {
      await window.zshell.sftpRename(this.sessionId, full, this.childPath(parent, name));
      // 父目录缓存失效
      this.nodes.delete(parent);
      this._ensureLoaded(parent).then(() => this._renderTree());
    } catch (err) {
      toast('重命名失败: ' + err.message, true);
    }
  }

  async remove(full, name, isDir) {
    if (!(await zconfirm(`确认删除 ${name}${isDir ? '（含全部内容）' : ''}？`, { danger: true, okText: '删除' }))) return;
    const parent = full.slice(0, full.lastIndexOf('/')) || '/';
    try {
      await window.zshell.sftpDelete(this.sessionId, full);
      this.expanded.delete(full);
      this.nodes.delete(parent);
      this._ensureLoaded(parent).then(() => this._renderTree());
      toast('已删除: ' + name);
    } catch (err) {
      toast('删除失败: ' + err.message, true);
    }
  }

  async mkdir(dir) {
    const target = dir || this.rootPath;
    const name = await zprompt('新建目录名', '');
    if (!name) return;
    try {
      await window.zshell.sftpMkdir(this.sessionId, this.childPath(target, name));
      this.nodes.delete(target);
      this.expanded.add(target);
      this._ensureLoaded(target).then(() => this._renderTree());
    } catch (err) {
      toast('创建失败: ' + err.message, true);
    }
  }

  uploadPick() {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = () => {
      [...input.files].forEach((f) => sftpUploadQueued(this.sessionId, f.path, this.childPath(this.rootPath, f.name)));
    };
    input.click();
  }
}

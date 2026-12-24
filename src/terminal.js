/* 终端标签页：支持分屏（多 pane）、搜索、广播 */
class TerminalTab {
  constructor(sessionId, title) {
    this.sessionId = sessionId; // 主会话 id（SFTP/监控用）
    this.title = title;
    this.closed = false;
    this.panes = [];

    this.el = document.createElement('div');
    this.el.className = 'tab-pane term-pane';
    this.el.innerHTML = `<div class="pane-terminal"></div><div class="sftp-panel"></div>`;
    this.paneHost = this.el.querySelector('.pane-terminal');
    this.sftpPanel = new SftpPanel(this);

    this.addPane(sessionId, true);
  }

  /** 创建一个终端窗格（streamId 可为主会话或子 shell） */
  addPane(streamId, isMain) {
    const pane = { id: streamId, isMain, closed: false };
    pane.el = document.createElement('div');
    pane.el.className = 'term-split';
    pane.el.innerHTML = `
      <div class="term-search hidden">
        <input placeholder="搜索…" spellcheck="false">
        <span class="search-hits"></span>
        <button class="mini-btn ts-prev" title="上一个">↑</button>
        <button class="mini-btn ts-next" title="下一个">↓</button>
        <button class="mini-btn ts-close" title="关闭">✕</button>
      </div>
      <div class="term-holder"></div>`;
    const holder = pane.el.querySelector('.term-holder');
    this.paneHost.appendChild(pane.el);

    pane.term = new Terminal({
      fontFamily: 'Consolas, "Courier New", monospace',
      fontSize: window.getZSetting ? window.getZSetting('fontSize', 13) : 13,
      cursorBlink: true,
      allowProposedApi: true, // 搜索插件的 registerDecoration（全部命中高亮）需要
      // 回滚缓冲上限：无上限时 cat 大文件/刷日志会无限吃内存（每行一个 DOM 持久存在）
      scrollback: 10000,
      // selectionBackground 不设的话默认对比度低，选中状态不明显
      theme: {
        background: '#1a1a1a',
        foreground: '#d4d4d4',
        selectionBackground: '#2f6fdb',
        selectionForeground: '#ffffff'
      }
    });
    pane.fit = new FitAddon.FitAddon();
    pane.search = new SearchAddon.SearchAddon();
    pane.term.loadAddon(pane.fit);
    pane.term.loadAddon(pane.search);
    pane.term.open(holder);

    pane.term.onData((data) => {
      if (pane.closed) return;
      window.zshell.sendInput(pane.id, data);
    });
    pane.term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const ctrl = ev.ctrlKey || ev.metaKey;
      if (!ctrl || ev.shiftKey || ev.altKey) return true;
      // Ctrl+V 交给浏览器原生 paste 事件（xterm 自己监听它）：
      // 返回 false 只是阻止 xterm 把 Ctrl+V 当 ^V 发给 shell，浏览器默认的
      // 粘贴仍会触发且恰好一次；此处绝不能再手动 paste，否则内容翻倍
      const k = ev.key.toLowerCase();
      if (k === 'v') return false;
      if (k === 'c' && pane.term.hasSelection()) {
        navigator.clipboard.writeText(pane.term.getSelection());
        pane.term.clearSelection();
        return false;
      }
      return true;
    });

    // 输出背压：渲染层"收到即 ack"（每 64KB 一批，按 UTF-8 字节数与主进程对齐）。
    // 不能用 term.write 回调记账：回调依赖 xterm 渲染调度，窗格隐藏/渲染积压时
    // 迟迟不触发，主进程会误判"没消费"而暂停 SSH 流，表现为打字回显延迟。
    // 收到即 ack 依然有效：渲染层事件循环真拥塞时 onData 本身迟滞，ack 随之迟滞
    pane._recvBytes = 0;
    pane._ackBytes = 0;
    const _enc = new TextEncoder();
    pane.offData = window.zshell.onData(streamId, (data) => {
      if (pane.closed) return;
      pane.term.write(data);
      pane._recvBytes += _enc.encode(data).length;
      if (pane._recvBytes - pane._ackBytes >= 65536) {
        const n = pane._recvBytes - pane._ackBytes;
        pane._ackBytes = pane._recvBytes;
        window.zshell.ackData(streamId, n);
      }
    });
    pane.offClose = window.zshell.onClose(streamId, () => {
      pane.closed = true;
      pane.term.write('\r\n\x1b[31m── 连接已关闭 ──\x1b[0m\r\n');
      pane.el.classList.add('pane-closed');
      if (isMain) { this.closed = true; this.markClosed(); }
    });

    // 窗格右键菜单；有选中文字时菜单第一项是“复制”
    pane.el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const items = [];
      if (pane.term.hasSelection()) {
        items.push({
          label: '复制',
          action: () => {
            navigator.clipboard.writeText(pane.term.getSelection());
            pane.term.clearSelection();
            toast('已复制');
          }
        });
      }
      items.push(
        { label: '粘贴', action: () => navigator.clipboard.readText().then((t) => t && pane.term.paste(t)) },
        { label: '搜索 (Ctrl+F)', action: () => this.openSearch(pane) },
        '-',
        { label: '垂直分屏（新 shell）', action: () => this.split() },
        { label: '关闭此窗格', danger: true, action: () => this.closePane(pane) }
      );
      showContextMenu(e.clientX, e.clientY, items);
    });

    // 搜索栏
    const bar = pane.el.querySelector('.term-search');
    const input = bar.querySelector('input');
    const hits = bar.querySelector('.search-hits');
    // 全部命中高亮 + 当前项反色；onDidChangeResults 需 overviewRuler 配色才触发
    // 普通命中只有背景/边框可配（无前景色），用半透明蓝兼顾明暗两套终端主题；
    // 当前项橙红底+深色字
    const SEARCH_OPTS = {
      highlightAllMatches: true,
      decorations: {
        matchOverviewRuler: '#6ea8ff',
        matchBackground: 'rgba(79, 140, 255, .35)',
        matchBorder: '#6ea8ff',
        activeMatchColor: '#1a1a1a',
        activeMatchBackground: '#ff8a3d',
        activeMatchBorder: '#ffffff',
        activeMatchColorOverviewRuler: '#ff8a3d'
      }
    };
    if (pane.search.onDidChangeResults) {
      pane.search.onDidChangeResults((e) => {
        if (e && e.resultCount) hits.textContent = `${e.resultIndex + 1} / ${e.resultCount}`;
      });
    }
    const doSearch = (dir) => {
      const q = input.value;
      if (!q) return;
      const fn = pane.search[dir === 'prev' ? 'findPrevious' : 'findNext'];
      try {
        const r = fn.call(pane.search, q, SEARCH_OPTS);
        if (r && typeof r.then === 'function') {
          r.then((n) => { if (n === false) hits.textContent = '无结果'; })
            .catch((err) => window.zshell.reportError('search: ' + (err && err.message || err)));
        } else if (r === false) {
          hits.textContent = '无结果';
        } else if (r === true && !hits.textContent) {
          hits.textContent = '有结果';
        }
      } catch (err) {
        // 装饰参数异常时回退基础搜索，并把错误上报日志
        window.zshell.reportError('search-throw: ' + (err && err.stack || err));
        try { fn.call(pane.search, q); } catch {}
      }
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doSearch(e.shiftKey ? 'prev' : 'next'); }
      if (e.key === 'Escape') { this.closeSearch(pane); }
    });
    input.placeholder = '搜索… Enter↓ Shift+Enter↑';
    input.addEventListener('input', () => {
      hits.textContent = '';
      // 输入清空时清除残留高亮：逐字删除会经过每个前缀（如 root→r），
      // 不清理的话最后一次搜索的装饰会一直留在屏幕上
      if (!input.value) {
        pane.search.clearDecorations();
        return;
      }
      // 初始搜索用「向上」：从缓冲区底部（最新输出）开始，先命中最后一个匹配
      doSearch('prev');
    });
    bar.querySelector('.ts-prev').onclick = () => doSearch('prev');
    bar.querySelector('.ts-next').onclick = () => doSearch('next');
    bar.querySelector('.ts-close').onclick = () => this.closeSearch(pane);

    pane._ro = new ResizeObserver(() => this.fitPane(pane));
    pane._ro.observe(holder);
    this.panes.push(pane);
    this.fitPane(pane);
    return pane;
  }

  /** 分屏：在同一 SSH 连接上开新 shell */
  async split() {
    if (this.closed) return toast('连接已断开，无法分屏', true);
    try {
      const subId = await window.zshell.openSubShell(this.sessionId);
      const pane = this.addPane(subId, false);
      this.activate();
      pane.term.focus();
    } catch (err) {
      toast('分屏失败: ' + err.message, true);
    }
  }

  closePane(pane) {
    if (pane.isMain) return toast('主窗格随标签关闭', true);
    pane.closed = true;
    pane._ro.disconnect();
    pane.offData && pane.offData();
    pane.offClose && pane.offClose();
    window.zshell.disconnect(pane.id);
    pane.term.dispose();
    pane.el.remove();
    this.panes = this.panes.filter((p) => p !== pane);
  }

  openSearch(pane) {
    const p = pane || this.panes.find((x) => !x.closed);
    if (!p) return;
    p.el.querySelector('.term-search').classList.remove('hidden');
    const input = p.el.querySelector('.term-search input');
    input.focus();
    input.select();
    this.fitPane(p);
  }
  closeSearch(pane) {
    pane.el.querySelector('.term-search').classList.add('hidden');
    pane.search.clearDecorations();
    this.fitPane(pane);
    pane.term.focus();
  }

  fitPane(pane) {
    // 隐藏中（display:none → 宽高为 0）绝不能 fit：0 尺寸会把 xterm
    // 压成乱码行列，切回来后行元素错位，表现为文字碎片浮在错误位置
    if (pane.closed || !pane.el.offsetWidth || !pane.el.offsetHeight) return;
    try {
      pane.fit.fit();
      // 尺寸没变就不发 IPC，拖拽侧栏时避免每帧一次 setWindow 风暴
      if (pane.term.cols && pane.term.rows &&
        (pane.term.cols !== pane._lastCols || pane.term.rows !== pane._lastRows)) {
        pane._lastCols = pane.term.cols;
        pane._lastRows = pane.term.rows;
        window.zshell.resize(pane.id, pane.term.cols, pane.term.rows);
      }
    } catch { /* pane may be hidden */ }
  }
  fitTerm() { this.panes.forEach((p) => this.fitPane(p)); }

  activate() {
    setTimeout(() => {
      this.fitTerm();
      // 重新可见后全量重绘一遍，清理隐藏期间可能产生的行错位
      this.panes.forEach((p) => {
        if (!p.closed && p.term.rows > 0) p.term.refresh(0, p.term.rows - 1);
      });
    }, 0);
    const p = this.panes.find((x) => !x.closed);
    if (p) p.term.focus();
  }

  setTitle(t) { if (t) this.title = t; }
  markClosed() { if (this.onClosedMark) this.onClosedMark(); }

  destroy() {
    this.panes.forEach((p) => {
      p._ro.disconnect();
      p.offData && p.offData();
      p.offClose && p.offClose();
    });
    window.zshell.disconnect(this.sessionId);
    this.panes.forEach((p) => p.term.dispose());
    this.sftpPanel.destroy(); // 注销 onCwd/进度/上传事件监听，否则随标签关闭累积泄漏
    this.sftpPanel.el.remove();
    this.el.remove();
  }
}


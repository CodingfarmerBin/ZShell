/* 主逻辑：主机列表 + 标签页管理 */

const tabs = []; // {id, type:'terminal'|'editor', tab, instance}
let activeTabId = null;
let tabSeq = 0;

const contentEl = document.getElementById('content');
const tabbarEl = document.getElementById('tabbar');
const welcomeEl = document.getElementById('welcome');

/* ---------- toast / loading ---------- */
let toastTimer;
function toast(msg, isError) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.toggle('error', !!isError);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3000);
}

const loadingEl = document.getElementById('loading');
const loadingText = document.getElementById('loading-text');
function showLoading(msg) {
  loadingText.textContent = msg || '处理中…';
  loadingEl.classList.remove('hidden');
}
function hideLoading() {
  loadingEl.classList.add('hidden');
}

/* ---------- 通用输入弹窗（Electron 不支持 window.prompt） ---------- */
const promptModal = document.getElementById('prompt-modal');
const promptTitle = document.getElementById('prompt-title');
const promptInput = document.getElementById('prompt-input');
let _promptResolve = null;

function zprompt(title, def) {
  promptTitle.textContent = title || '输入';
  promptInput.value = def || '';
  promptModal.classList.remove('hidden');
  setTimeout(() => { promptInput.focus(); promptInput.select(); }, 0);
  return new Promise((resolve) => { _promptResolve = resolve; });
}
function _promptDone(val) {
  promptModal.classList.add('hidden');
  if (_promptResolve) { _promptResolve(val); _promptResolve = null; }
}
document.getElementById('prompt-ok').onclick = () => _promptDone(promptInput.value);
document.getElementById('prompt-cancel').onclick = () => _promptDone(null);
promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') _promptDone(promptInput.value);
  if (e.key === 'Escape') _promptDone(null);
});

/* ---------- 通用确认弹窗（替换原生 confirm，深色风格） ---------- */
const confirmModal = document.getElementById('confirm-modal');
const confirmMsg = document.getElementById('confirm-msg');
const confirmTitle = document.getElementById('confirm-title');
const confirmOkBtn = document.getElementById('confirm-ok');
const confirmCancelBtn = document.getElementById('confirm-cancel');
let _confirmResolve = null;

function zconfirm(msg, opts) {
  opts = opts || {};
  confirmTitle.textContent = opts.title || '确认操作';
  confirmMsg.textContent = msg;
  confirmOkBtn.textContent = opts.okText || '确定';
  confirmOkBtn.classList.toggle('danger', !!opts.danger);
  confirmModal.classList.remove('hidden');
  setTimeout(() => confirmOkBtn.focus(), 0);
  return new Promise((resolve) => { _confirmResolve = resolve; });
}
function _confirmDone(v) {
  confirmModal.classList.add('hidden');
  if (_confirmResolve) { _confirmResolve(v); _confirmResolve = null; }
}
confirmOkBtn.onclick = () => _confirmDone(true);
confirmCancelBtn.onclick = () => _confirmDone(false);
confirmModal.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') _confirmDone(false);
  if (e.key === 'Enter') _confirmDone(true);
});

/* ---------- 右键菜单（支持 children 二级菜单，悬停展开） ---------- */
function hideContextMenu() {
  document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
}

function buildCtxMenu(items) {
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  let sub = null;
  const closeSub = () => { if (sub) { sub.remove(); sub = null; } };
  items.forEach((it) => {
    if (it === '-') {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      menu.appendChild(sep);
      return;
    }
    const el = document.createElement('div');
    el.className = 'ctx-item' + (it.danger ? ' danger' : '') + (it.children ? ' has-sub' : '');
    if (it.children) {
      el.innerHTML = `${esc(it.label)}<span class="ctx-arrow">▸</span>`;
      el.onmouseenter = () => {
        closeSub();
        sub = buildCtxMenu(it.children);
        sub.classList.add('ctx-submenu');
        menu.appendChild(sub);
        // 展开在该项右侧；右边放不下翻到左侧；底端超出屏幕往上收
        const r = el.getBoundingClientRect();
        sub.style.left = (r.right + sub.offsetWidth + 6 > innerWidth
          ? -(sub.offsetWidth - 2) : r.width - 6) + 'px';
        let top = Math.max(-4, el.offsetTop - 4);
        const mr = sub.getBoundingClientRect();
        if (mr.bottom > innerHeight) top -= mr.bottom - innerHeight;
        sub.style.top = top + 'px';
      };
      // 点击父项本身不收起菜单（只展开子菜单）
      el.onclick = (e) => e.stopPropagation();
    } else {
      el.textContent = it.label;
      el.onclick = () => { hideContextMenu(); it.action(); };
      el.onmouseenter = closeSub;
    }
    menu.appendChild(el);
  });
  return menu;
}

function showContextMenu(x, y, items) {
  hideContextMenu();
  const menu = buildCtxMenu(items);
  document.body.appendChild(menu);
  // 定位到鼠标位置
  menu.style.left = Math.min(x, Math.max(0, innerWidth - menu.offsetWidth - 4)) + 'px';
  menu.style.top = Math.min(y, Math.max(0, innerHeight - menu.offsetHeight - 4)) + 'px';
}
// 捕获阶段监听：早于任何元素的 stopPropagation，确保任何点击都能关闭菜单
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.ctx-menu')) hideContextMenu();
}, true);
document.addEventListener('wheel', hideContextMenu, true);
document.addEventListener('contextmenu', (e) => {
  // 已被元素自身处理（preventDefault）则不关闭其菜单
  if (e.defaultPrevented) return;
  if (!e.target.closest('.ctx-menu')) hideContextMenu();
});
window.addEventListener('blur', hideContextMenu);

/* ---------- 标签页管理 ---------- */
function addTab(type, instance) {
  const id = 't' + (++tabSeq);
  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.innerHTML = `<span class="tab-label"></span><span class="dirty-dot" style="display:none">●</span><button class="tab-close">×</button>`;
  const entry = { id, type, tabEl, instance };
  tabEl.dataset.id = id;

  const closeBtn = tabEl.querySelector('.tab-close');
  closeBtn.onclick = (e) => { e.stopPropagation(); closeTab(id); };
  tabEl.onclick = () => activateTab(id);

  tabs.push(entry);
  tabbarEl.appendChild(tabEl);
  contentEl.appendChild(instance.el);
  updateTermStreams();
  updateTabLabel(entry);

  // 标签拖拽排序
  tabEl.draggable = true;
  tabEl.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('application/zshell-tab', id);
    e.dataTransfer.effectAllowed = 'move';
    tabEl.classList.add('dragging');
  });
  tabEl.addEventListener('dragend', () => tabEl.classList.remove('dragging'));
  tabEl.addEventListener('dragover', (e) => {
    if (e.dataTransfer.types.includes('application/zshell-tab')) e.preventDefault();
  });
  tabEl.addEventListener('drop', (e) => {
    e.preventDefault();
    const srcId = e.dataTransfer.getData('application/zshell-tab');
    if (!srcId || srcId === id) return;
    reorderTab(srcId, entry, e.clientX);
  });
  if (type === 'editor') {
    instance.onDirty = (d) => (tabEl.querySelector('.dirty-dot').style.display = d ? '' : 'none');
  }
  if (type === 'terminal') {
  instance.onClosedMark = () => {
    tabEl.style.opacity = 0.55;
    updateTabLabel(entry, ' (已断开)');
  };
  }
  activateTab(id);
  return entry;
}

function updateTabLabel(entry, suffix) {
  entry.tabEl.querySelector('.tab-label').textContent =
    (entry.instance.title || '') + (suffix || '');
}

function activateTab(id) {
  activeTabId = id;
  tabs.forEach((t) => {
    const active = t.id === id;
    t.tabEl.classList.toggle('active', active);
    t.instance.el.classList.toggle('active', active);
  });
  const t = tabs.find((x) => x.id === id);
  if (t && t.type === 'terminal') _lastTermTabId = id; // 记住最近使用的终端
  if (t) {
    t.instance.activate();
    welcomeEl.style.display = 'none';
  } else {
    welcomeEl.style.display = '';
  }
  refreshSideView();
}

/* 左侧活动栏：主机列表 / 文件面板 / 笔记 / 监控 视图切换 */
const abBtns = {
  resources: document.getElementById('ab-resources'),
  hosts: document.getElementById('ab-hosts'),
  db: document.getElementById('ab-db'),
  kafka: document.getElementById('ab-kafka'),
  files: document.getElementById('ab-files'),
  notes: document.getElementById('ab-notes'),
  monitor: document.getElementById('ab-monitor'),
  settings: document.getElementById('ab-settings')
};
const sideViews = {
  resources: document.getElementById('resources-view'),
  hosts: document.getElementById('host-list'),
  db: document.getElementById('db-view'),
  kafka: document.getElementById('kafka-view'),
  files: document.getElementById('sftp-view'),
  notes: document.getElementById('notes-view'),
  monitor: document.getElementById('monitor-view'),
  settings: document.getElementById('settings-view')
};
const sidebarCardEl = document.getElementById('sidebar');
let sideView = 'resources';
let sidebarHidden = false;

function setSidebarHidden(h) {
  sidebarHidden = h;
  sidebarCardEl.classList.toggle('collapsed', h); // 过渡动画收起（非 display 硬切）
  // 监控呼吸停采：侧栏收起暂停采样，展开回到监控视图时恢复
  if (h) monPauseIfHidden();
  else monResumeIfShown();
  // 收起时：活动栏顶部显示 Z 徽章
  document.getElementById('ab-logo').classList.toggle('hidden', !h);
  // 拖宽写入的是行内样式，优先级高于 .collapsed 类，必须显式清除/恢复，
  // 否则收起后宽度仍被行内值顶住（表现为位置还占着）
  if (h) {
    sidebarCardEl.style.width = '';
    sidebarCardEl.style.minWidth = '';
  } else {
    const w = window.getZSetting('sidebarW', 0);
    if (w >= 170 && w <= 560) {
      sidebarCardEl.style.width = w + 'px';
      sidebarCardEl.style.minWidth = w + 'px';
    }
  }
}

function showSideView(v) {
  if (v !== 'monitor' && sideView === 'monitor') monStop(); // 离开监控视图即停止采样
  if (sideView === 'monitor') _monWasActive = false; // 主动切走不算"暂停"，不自动恢复
  sideView = v;
  Object.entries(sideViews).forEach(([k, el]) => el.classList.toggle('hidden', k !== v));
  Object.entries(abBtns).forEach(([k, b]) => b.classList.toggle('active', k === v));
  // 卡片头部 ＋ 只在有"新建"语义的视图显示（主机/数据库/Kafka/资源总览）
  document.getElementById('btn-add').classList.toggle('hidden',
    !['hosts', 'db', 'kafka', 'resources'].includes(v));
  if (v === 'resources') refreshResources();
  if (v === 'files') mountActiveSftp();
  if (v === 'notes') refreshNotes();
  if (v === 'monitor') mountMonitor();
  if (v === 'settings') mountSettings();
  if (v === 'db') refreshDbs();
  if (v === 'kafka') refreshKafkas();
}

function abClick(v) {
  if (!sidebarHidden && sideView === v) {
    setSidebarHidden(true);
    if (v === 'monitor') monStop();
    Object.values(abBtns).forEach((b) => b.classList.remove('active'));
    return;
  }
  setSidebarHidden(false);
  showSideView(v);
}
abBtns.resources.onclick = () => abClick('resources');
abBtns.hosts.onclick = () => abClick('hosts');
abBtns.db.onclick = () => abClick('db');
abBtns.kafka.onclick = () => abClick('kafka');
abBtns.files.onclick = () => abClick('files');
abBtns.notes.onclick = () => abClick('notes');
abBtns.monitor.onclick = () => abClick('monitor');
abBtns.settings.onclick = () => abClick('settings');

/* ---------- 设置 ---------- */
const zsettings = JSON.parse(localStorage.getItem('zsettings') || '{}');
window.getZSetting = (k, def) => (zsettings[k] !== undefined ? zsettings[k] : def);
function saveZSetting(k, v) { zsettings[k] = v; localStorage.setItem('zsettings', JSON.stringify(zsettings)); }

/* ---------- 主题风格（暗黑 / 明亮） ---------- */
const TERM_THEMES = {
  dark: {
    background: '#1a1a1a', foreground: '#d4d4d4',
    selectionBackground: '#2f6fdb', selectionForeground: '#ffffff'
  },
  light: {
    background: '#ffffff', foreground: '#262a33',
    selectionBackground: '#bfdbfe', selectionForeground: '#111318'
  }
};
window.getZTheme = () => (zsettings.theme === 'light' ? 'light' : 'dark');

function applyTheme(theme, persist = true) {
  theme = theme === 'light' ? 'light' : 'dark';
  if (persist) saveZSetting('theme', theme);
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll('#theme-switch .ts-opt').forEach((b) => {
    b.classList.toggle('active', b.dataset.theme === theme);
  });
  const cmTheme = theme === 'light' ? 'eclipse' : 'material-darker';
  tabs.forEach((t) => {
    const inst = t.instance;
    if (!inst) return;
    if (t.type === 'terminal' && inst.panes) {
      inst.panes.forEach((p) => { if (p.term) p.term.options.theme = TERM_THEMES[theme]; });
    } else if ((t.type === 'editor' || t.type === 'db') && inst.cm) {
      inst.cm.setOption('theme', cmTheme);
    } else if (t.type === 'note' && inst.applyTheme) {
      inst.applyTheme(theme);
    }
  });
  window.dispatchEvent(new CustomEvent('zshell:theme', { detail: { theme } }));
}

function applyTerminalFontSize(size) {
  tabs.forEach((t) => {
    if (t.type === 'terminal') t.instance.panes.forEach((p) => {
      p.term.options.fontSize = size;
    });
  });
  tabs.forEach((t) => { if (t.type === 'terminal') t.instance.fitTerm(); });
}
function bindFontStepper() {
  const val = document.getElementById('font-size-val');
  const set = (n) => {
    n = Math.max(11, Math.min(20, n));
    val.textContent = n;
    saveZSetting('fontSize', n);
    applyTerminalFontSize(n);
  };
  document.getElementById('font-minus').onclick = () => set(parseInt(val.textContent, 10) - 1);
  document.getElementById('font-plus').onclick = () => set(parseInt(val.textContent, 10) + 1);
  val.textContent = window.getZSetting('fontSize', 13);
}

async function mountSettings() {
  bindFontStepper();
  document.querySelectorAll('#theme-switch .ts-opt').forEach((b) => {
    b.onclick = () => applyTheme(b.dataset.theme);
  });
  document.getElementById('set-open-data').onclick = async () => {
    const p = await window.zshell.openDataFolder();
    toast('已打开: ' + p);
  };
  document.getElementById('set-export').onclick = exportHosts;
  document.getElementById('set-import').onclick = importHosts;
  // 更改数据目录
  document.getElementById('set-datadir').onclick = async () => {
    const picked = await window.zshell.pickDirectory();
    if (!picked) return;
    const migrate = await zconfirm(`数据目录改为：\n${picked}\n\n是否把现有数据迁移过去？\n（确定=迁移并重启 / 取消=不更改）`, { okText: '迁移并重启' });
    let doMigrate = migrate;
    if (!migrate) {
      // 再给一次"仅指向空目录"的机会
      doMigrate = null;
      const only = await zconfirm(`仅指向新目录（不迁移数据，历史主机/笔记将看不到）？`, { okText: '仅更改目录', danger: false });
      if (!only) return;
    }
    try {
      showLoading('正在应用新数据目录…');
      await window.zshell.cfgSetDataDir(picked, doMigrate === true);
    } catch (err) {
      hideLoading();
      toast('更改失败: ' + (err.message || err), true);
    }
  };
  try {
    const info = await window.zshell.getAppInfo();
    document.getElementById('about-version').textContent = 'v' + info.version;
    document.getElementById('about-tech').textContent =
      `Electron ${info.electron} · Node ${info.node} · Chromium ${info.chrome}`;
  } catch {}
}

/** 标签切换后刷新侧栏视图内容 */
function refreshSideView() {
  if (sideView === 'files') mountActiveSftp();
  if (sideView === 'monitor') mountMonitor();
  updateSftpBtn();
}

/** 顶栏 SFTP 按钮状态同步：仅终端标签可用，内嵌面板展开时高亮 */
function updateSftpBtn() {
  const btn = document.getElementById('tb-sftp');
  if (!btn) return;
  const t = tabs.find((x) => x.id === activeTabId);
  const isTerm = !!(t && t.type === 'terminal' && t.instance.sftpPanel);
  btn.classList.toggle('disabled', !isTerm);
  const inlineOpen = isTerm &&
    t.instance.sftpPanel.el.classList.contains('open') &&
    t.instance.sftpPanel.el.parentElement === t.instance.el;
  btn.classList.toggle('active', inlineOpen);
  btn.title = isTerm ? 'SFTP 文件面板（终端内嵌，点击切换）' : '仅在 SSH 终端标签可用';
}

/** 切换当前终端标签内嵌的 SFTP 面板（U-05：SFTP 归位终端标签） */
function toggleActiveSftpPanel() {
  const t = tabs.find((x) => x.id === activeTabId);
  if (!t || t.type !== 'terminal' || !t.instance.sftpPanel) return;
  const p = t.instance.sftpPanel;
  // 若面板曾被挂到侧栏文件视图，先归还到终端标签内
  if (p.el.parentElement !== t.instance.el) {
    p.el.classList.remove('in-sidebar');
    t.instance.el.appendChild(p.el);
  }
  const open = p.el.classList.toggle('open');
  if (open && !p.rootPath) p.loadRoot('.');
  // 面板展开/收起改变终端可用宽度，显式重算（ResizeObserver 也会再兜一次）
  t.instance.fitTerm();
  updateSftpBtn();
}
document.getElementById('tb-sftp').onclick = toggleActiveSftpPanel;

/** 把当前激活会话的 SFTP 面板挂载到侧栏文件视图 */
function mountActiveSftp() {
  const box = document.getElementById('sftp-view');
  box.innerHTML = '';
  const t = tabs.find((x) => x.id === activeTabId);
  if (t && t.type === 'terminal' && t.instance.sftpPanel) {
    const p = t.instance.sftpPanel;
    p.el.classList.add('open', 'in-sidebar');
    box.appendChild(p.el);
    if (!p.rootPath) p.loadRoot('.');
    t.instance.fitTerm();
  } else {
    box.innerHTML = '<div class="empty-hint">当前标签没有 SSH 会话<br>连接后可浏览文件</div>';
  }
}

/* 当前激活终端（广播/笔记发送用）：取最近使用的终端标签，
   因为触发时激活的往往是笔记/编辑器标签 */
let _lastTermTabId = null;
window.getActiveTerminal = () => {
  let t = tabs.find((x) => x.id === _lastTermTabId && x.type === 'terminal');
  if (!t) t = tabs.find((x) => x.type === 'terminal');
  if (!t) return null;
  const inst = t.instance;
  if (!inst.panes || !inst.panes.find((p) => !p.closed)) return null;
  return inst;
};
function updateTermStreams() {
  window.termStreams = [];
  tabs.forEach((t) => {
    if (t.type === 'terminal') t.instance.panes.forEach((p) => { if (!p.closed) window.termStreams.push(p.id); });
  });
}

/* Ctrl+F：终端 → 终端搜索；编辑器/笔记 → 文件内搜索 */
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
    const t = tabs.find((x) => x.id === activeTabId);
    if (t && t.type === 'terminal') {
      e.preventDefault();
      t.instance.openSearch();
    } else if (t && (t.type === 'editor' || t.type === 'note')) {
      e.preventDefault();
      t.instance.openSearch();
    }
  }
}, true);

function closeTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const entry = tabs[i];
  tabs.splice(i, 1);
  entry.instance.destroy();
  entry.tabEl.remove();
  updateTermStreams();
  if (entry.type === 'note' && sideView === 'notes') refreshNotes();
  if (activeTabId === id) activateTab(tabs.length ? tabs[tabs.length - 1].id : null);
}

/** 拖拽排序：把 srcEntry 移动到 targetEntry 之前/之后（按鼠标位置判断） */
function reorderTab(srcId, targetEntry, clientX) {
  const srcIdx = tabs.findIndex((t) => t.id === srcId);
  if (srcIdx < 0) return;
  const [src] = tabs.splice(srcIdx, 1);
  const r = targetEntry.tabEl.getBoundingClientRect();
  const after = clientX > r.left + r.width / 2;
  let targetIdx = tabs.indexOf(targetEntry);
  if (after) targetIdx += 1;
  tabs.splice(targetIdx, 0, src);
  // 同步 DOM 顺序
  const refEl = tabs[targetIdx + 1] ? tabs[targetIdx + 1].tabEl : null;
  tabbarEl.insertBefore(src.tabEl, refEl);
  const refPane = tabs[targetIdx + 1] ? tabs[targetIdx + 1].instance.el : null;
  contentEl.insertBefore(src.instance.el, refPane);
}

window.zshell.onTitle((sessionId, title) => {
  const entry = tabs.find((t) => t.type === 'terminal' && t.instance.sessionId === sessionId);
  if (entry) {
    entry.instance.setTitle(title);
    if (!entry.instance.closed) updateTabLabel(entry);
  }
});

/* 编辑器入口（sftp.js 调用） */
function openEditor(termTab, remotePath, content, mode) {
  // 同一文件已打开则复用
  const exist = tabs.find(
    (t) => t.type === 'editor' && t.instance.sessionId === termTab.sessionId && t.instance.remotePath === remotePath
  );
  if (exist) {
    exist.instance.cm.setValue(content);
    exist.instance.setDirty(false);
    activateTab(exist.id);
    return;
  }
  const ed = new EditorTab(termTab.sessionId, remotePath, content, mode);
  addTab('editor', ed); // addTab 内已为 editor 类型接好 dirty 圆点
}

/* ---------- 主机列表 ---------- */
const collapsedFolders = new Set();
let _foldersCache = [];

/* 分组列表通用渲染（主机/数据库/笔记三处共用）：
   折叠/展开统一动画 + 分组头右键菜单 + 可选拖拽换组 */
function toggleGroupAnim(header, body, collapsedSet, id) {
  if (body.classList.contains('hidden')) {
    // 展开：滑入动画只播这一次（.enter 由 CSS 接管，播完移除以便下次重放）
    header.classList.remove('collapsed');
    body.classList.remove('hidden', 'closing');
    body.classList.remove('enter');
    void body.offsetWidth; // 强制 reflow，让移除又加回的 enter 能重放动画
    body.classList.add('enter');
    setTimeout(() => body.classList.remove('enter'), 250); // 动画 160ms，兜底清理
    collapsedSet.delete(id);
  } else {
    // 收起：先播上移动画再隐藏
    header.classList.add('collapsed');
    body.classList.add('closing');
    setTimeout(() => {
      // 140ms 内又被点开时 closing 已被移除，此时不能再隐藏
      if (!body.classList.contains('closing')) return;
      body.classList.add('hidden');
      body.classList.remove('closing');
    }, 140);
    collapsedSet.add(id);
  }
}

/** 构建一个分组区块。opts: { folder, items, collapsedSet, makeNode(item), menuItems(folder), bindDrop?(zone, id) } */
function buildFolderSection(opts) {
  const { folder: f, items, collapsedSet, makeNode, menuItems, bindDrop } = opts;
  const wrap = document.createElement('div');
  wrap.className = 'folder-zone';
  wrap.dataset.folderId = f.id;
  const header = document.createElement('div');
  header.className = 'group-header' + (collapsedSet.has(f.id) ? ' collapsed' : '');
  header.innerHTML = `
    <span class="arrow">${icon('chevDown', 10)}</span><span class="g-name">${esc(f.name)}</span>
    <span class="count">${items.length}</span>`;
  const body = document.createElement('div');
  body.className = 'group-body' + (collapsedSet.has(f.id) ? ' hidden' : '');
  header.onclick = () => toggleGroupAnim(header, body, collapsedSet, f.id);
  header.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, menuItems(f));
  };
  if (bindDrop) bindDrop(wrap, f.id);
  body.append(...items.map(makeNode));
  wrap.append(header, body);
  return wrap;
}

/** 未分组区块（主机/数据库/笔记共用）。opts: { items, groups, label, makeNode, bindDrop?, wrapZone?, always? }
 *  wrapZone: 包一层 folder-zone（主机/数据库需要空区域作为"拖到未分组"的落点）
 *  always:   有分组但未分组为空时是否显示 "未分组 0"（笔记不需要） */
function appendUngroupedSection(listEl, opts) {
  const { items, groups, label = '未分组', makeNode, bindDrop, wrapZone = false, always = true } = opts;
  if (!items.length && (!groups.length || !always)) return;
  if (groups.length) {
    const l = document.createElement('div');
    l.className = 'group-header plain';
    l.innerHTML = `<span class="g-name">${esc(label)}</span><span class="count">${items.length}</span>`;
    listEl.appendChild(l);
  }
  const nodes = items.map(makeNode);
  if (wrapZone) {
    const zone = document.createElement('div');
    zone.className = 'folder-zone';
    if (bindDrop) bindDrop(zone, ''); // 拖到未分组 → folderId 置空
    zone.append(...nodes);
    listEl.appendChild(zone);
  } else {
    nodes.forEach((n) => listEl.appendChild(n));
  }
}

async function refreshHosts() {
  const [hosts, folders] = await Promise.all([window.zshell.listHosts(), window.zshell.listFolders()]);
  _foldersCache = folders;
  const listEl = document.getElementById('host-list');
  listEl.innerHTML = '';

  if (!hosts.length && !folders.length) {
    listEl.innerHTML = '<div style="color:var(--fg-dim);padding:14px;font-size:12px;">暂无主机，点击右上角 ＋ 添加</div>';
    return;
  }

  // 未分组区域（也是拖出分组的目的地）
  const ungrouped = hosts.filter((h) => !h.folderId || !folders.find((f) => f.id === h.folderId));

  folders.forEach((f) => {
    listEl.appendChild(buildFolderSection({
      folder: f,
      items: hosts.filter((h) => h.folderId === f.id),
      collapsedSet: collapsedFolders,
      makeNode: (h) => hostItem(h),
      menuItems: (g) => [
        { label: '新增主机到此分组', action: () => openHostModal(null, g.id) },
        '-',
        { label: '重命名分组', action: async () => {
            const name = await zprompt('重命名分组', g.name);
            if (name && name.trim() && name !== g.name) {
              await window.zshell.saveFolder({ id: g.id, name: name.trim() });
              refreshHosts();
            }
          } },
        { label: '删除分组', danger: true, action: async () => {
            if (!(await zconfirm(`删除分组「${g.name}」？组内主机会移到未分组。`, { danger: true, okText: '删除' }))) return;
            await window.zshell.deleteFolder(g.id);
            refreshHosts();
          } }
      ],
      bindDrop: bindDropTarget
    }));
  });

  appendUngroupedSection(listEl, {
    items: ungrouped, groups: folders, makeNode: hostItem,
    bindDrop: bindDropTarget, wrapZone: true
  });
}

/** 让容器成为主机拖放目标 */
function bindDropTarget(zone, folderId) {
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    zone.classList.add('drop-hover');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drop-hover'));
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('drop-hover');
    const hostId = e.dataTransfer.getData('text/plain');
    if (!hostId.startsWith('h_')) return;
    const host = (await window.zshell.listHosts()).find((h) => h.id === hostId);
    if (!host || host.folderId === folderId) return;
    await window.zshell.saveHost({ ...host, folderId });
    refreshHosts();
  });
}

function hostItem(h) {
  const item = document.createElement('div');
  item.className = 'host-item';
  item.draggable = true;
  item.title = h.name;
  item.innerHTML = `
    <div style="min-width:0">
      <div class="host-name">${esc(h.name)}</div>
      <div class="host-sub">${esc(h.username)}@${esc(h.host)}:${h.port}</div>
    </div>`;
  item.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', h.id);
    e.dataTransfer.effectAllowed = 'move';
    item.classList.add('dragging');
  });
  item.addEventListener('dragend', () => item.classList.remove('dragging'));
  item.onclick = () => connectHost(h.id);
  item.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, [
      { label: '连接', action: () => connectHost(h.id) },
      '-',
      { label: '编辑', action: () => openHostModal(h) },
      { label: '删除', danger: true, action: async () => {
          if (!(await zconfirm(`删除主机 ${h.name}？`, { danger: true, okText: '删除' }))) return;
          await window.zshell.deleteHost(h.id);
          refreshHosts();
        } }
    ]);
  };
  return item;
}

const connecting = new Set(); // 防止双击主机重复连接

/* ---------- 认证失败修正弹窗 ---------- */
const authModal = document.getElementById('auth-modal');
let _authResolve = null;
let _authHostId = null;

setupPasswordToggles(authModal); // 复用明文/密文切换

function openAuthModal(hostId, reason) {
  _authHostId = hostId;
  return (async () => {
    const hosts = await window.zshell.listHosts();
    const host = hosts.find((h) => h.id === hostId);
    if (!host) return false;
    document.getElementById('auth-host-label').textContent =
      `${host.username}@${host.host} · ${reason || ''}`;
    const uEl = document.getElementById('auth-username');
    const pEl = document.getElementById('auth-password');
    const kEl = document.getElementById('auth-keypath');
    const ppEl = document.getElementById('auth-passphrase');
    uEl.value = host.username || '';
    pEl.value = '';
    kEl.value = host.privateKeyPath || '';
    ppEl.value = '';
    document.getElementById('auth-key-rows').classList.toggle('hidden', host.authType !== 'key');
    // 回填已保存密码，便于在原密码基础上修改
    try {
      const sec = await window.zshell.getHostSecret(hostId);
      if (sec) { pEl.value = sec.password || ''; ppEl.value = sec.passphrase || ''; }
    } catch {}
    authModal.classList.remove('hidden');
    setTimeout(() => { uEl.focus(); uEl.select(); }, 0);
    return new Promise((resolve) => { _authResolve = resolve; });
  })();
}

async function submitAuthModal() {
  const hosts = await window.zshell.listHosts();
  const host = hosts.find((h) => h.id === _authHostId);
  if (!host) { _authDone(false); return; }
  const username = document.getElementById('auth-username').value.trim();
  if (!username) { toast('用户名不能为空', true); return; }
  await window.zshell.saveHost({
    ...host,
    username,
    password: document.getElementById('auth-password').value,
    privateKeyPath: document.getElementById('auth-keypath').value.trim(),
    passphrase: document.getElementById('auth-passphrase').value
  });
  _authDone(true);
}
function _authDone(v) {
  authModal.classList.add('hidden');
  if (_authResolve) { _authResolve(v); _authResolve = null; }
}
document.getElementById('auth-retry').onclick = submitAuthModal;
document.getElementById('auth-cancel').onclick = () => _authDone(false);
authModal.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') _authDone(false);
  if (e.key === 'Enter') { e.preventDefault(); submitAuthModal(); }
});

async function connectHost(hostId) {
  if (connecting.has(hostId)) return;
  connecting.add(hostId);
  try {
    // 循环而非递归：认证失败弹窗期间 connecting 锁仍未释放，
    // 递归重入会被自己的守卫拦掉；循环则天然复用本次流程
    for (;;) {
      showLoading('正在连接…');
      try {
        const { sessionId, title } = await window.zshell.connect(hostId);
        const term = new TerminalTab(sessionId, title);
        addTab('terminal', term);
        toast('已连接: ' + title);

        return;
      } catch (err) {
        if (/认证失败/.test(err.message || '')) {
          hideLoading();
          const retry = await openAuthModal(hostId, err.message);
          if (!retry) return; // 用户取消
          continue;           // 已保存新凭证，重试
        }
        toast('连接失败: ' + err.message, true);
        return;
      }
    }
  } finally {
    connecting.delete(hostId);
    hideLoading();
  }
}

/* ---------- 主机编辑弹窗 ---------- */
const modal = document.getElementById('host-modal');
const form = document.getElementById('host-form');
const authTypeSel = document.getElementById('auth-type');

authTypeSel.onchange = () => {
  const key = authTypeSel.value === 'key';
  form.querySelector('.auth-password').classList.toggle('hidden', key);
  form.querySelector('.auth-key').classList.toggle('hidden', !key);
};

async function openHostModal(host, presetFolderId) {
  form.reset();
  document.getElementById('host-modal-title').textContent = host ? '编辑主机' : '新增主机';
  // 填充分组下拉
  const sel = form.folderId;
  sel.innerHTML = '<option value="">（不分组）</option>' +
    _foldersCache.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
  form.id.value = host ? host.id : '';
  if (host) {
    form.name.value = host.name || '';
    sel.value = host.folderId || '';
    form.host.value = host.host || '';
    form.port.value = host.port || 22;
    form.username.value = host.username || '';
    form.protocol.value = host.protocol || 'ssh';
    form.authType.value = host.authType || 'password';
    form.privateKeyPath.value = host.privateKeyPath || '';
    // 回填已保存的密码/口令（留空保存 = 保持原值）
    try {
      const sec = await window.zshell.getHostSecret(host.id);
      if (sec) {
        form.password.value = sec.password || '';
        form.passphrase.value = sec.passphrase || '';
      }
    } catch { /* 忽略 */ }
    form.password.placeholder = '留空保持原密码';
  } else {
    form.password.placeholder = '';
  }
  authTypeSel.onchange();
  if (presetFolderId) sel.value = presetFolderId;
  modal.classList.remove('hidden');
}

/* ＋ 按钮（侧边栏头部）：按当前视图给出对应的新建菜单 */
const addBtn = document.getElementById('btn-add');
addBtn.onclick = () => {
  const r = addBtn.getBoundingClientRect();
  // 菜单出现在按钮右下角：左缘对齐按钮右缘、顶部在按钮下方
  let items;
  if (sideView === 'db') items = dbAddMenuItems();
  else if (sideView === 'kafka') items = kafkaAddMenuItems();
  else if (sideView === 'resources') items = [
    { label: '新建 SSH 连接', action: () => openHostModal(null) },
    { label: '新建数据库连接', action: () => dbAddMenuItems()[0].action() },
    { label: '新建 Kafka 集群', action: () => openKafkaModal(null) }
  ];
  else items = [
    { label: '新建 SSH 连接', action: () => openHostModal(null) },
    { label: '新建分组', action: async () => {
        const name = await zprompt('新建分组', '');
        if (name && name.trim()) {
          await window.zshell.saveFolder({ name: name.trim() });
          refreshHosts();
        }
      } },
    '-',
    { label: '导入主机…', action: importHosts },
    { label: '导出主机…', action: exportHosts }
  ];
  showContextMenu(r.right + 4, r.bottom + 2, items);
};
document.getElementById('host-cancel').onclick = () => modal.classList.add('hidden');

/* 给所有密码输入框添加 明文/密文 切换按钮 */
function setupPasswordToggles(root) {
  const scope = root || document.getElementById('host-form');
  scope.querySelectorAll('input[type="password"]').forEach((input) => {
    if (input.closest('.pwd-wrap')) return; // 已处理
    const wrap = document.createElement('div');
    wrap.className = 'pwd-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pwd-toggle';
    btn.textContent = '👁';
    btn.title = '显示/隐藏';
    btn.onclick = () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? '🙈' : '👁';
      input.focus();
    };
    wrap.appendChild(btn);
  });
}
setupPasswordToggles();

form.onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(form);
  const host = {
    id: fd.get('id') || '',
    name: fd.get('name').trim(),
    folderId: fd.get('folderId') || '',
    protocol: fd.get('protocol') || 'ssh',
    host: fd.get('host').trim(),
    port: parseInt(fd.get('port'), 10) || (fd.get('protocol') === 'telnet' ? 23 : 22),
    username: fd.get('username').trim(),
    authType: fd.get('authType'),
    password: fd.get('password'),
    privateKeyPath: fd.get('privateKeyPath').trim(),
    passphrase: fd.get('passphrase')
  };
  if (!host.name) host.name = `${host.username}@${host.host}`;
  await window.zshell.saveHost(host);
  modal.classList.add('hidden');
  refreshHosts();
};

/* 侧栏宽度拖拽：右缘手柄拉宽/缩窄，主区域随 flex 自动对应缩放 */
(function initSidebarResize() {
  const sb = document.getElementById('sidebar');
  const rz = document.getElementById('sidebar-resizer');
  const MIN = 170, MAX = 560;
  let dragging = false;

  const applyW = (w) => {
    sb.style.width = w + 'px';
    sb.style.minWidth = w + 'px';
  };
  // 恢复上次宽度
  const saved = window.getZSetting('sidebarW', 0);
  if (saved >= MIN && saved <= MAX) applyW(saved);

  rz.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || sidebarHidden) return;
    dragging = true;
    sb.classList.add('resizing'); // 拖拽期间关闭宽度过渡动画
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    applyW(Math.round(Math.min(MAX, Math.max(MIN, e.clientX - sb.offsetLeft))));
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    sb.classList.remove('resizing');
    document.body.style.cursor = '';
    saveZSetting('sidebarW', parseInt(sb.style.width, 10) || 220);
    window.dispatchEvent(new Event('resize')); // 通知 xterm/CodeMirror 重新适配尺寸
  });
})();

/* ---------- 自定义标题栏 ---------- */
document.getElementById('tb-min').onclick = () => window.zshell.winCtl('min');
document.getElementById('tb-max').onclick = () => window.zshell.winCtl('max');
document.getElementById('tb-close').onclick = () => window.zshell.winCtl('close');
const maxBtn = document.getElementById('tb-max');
/* 窗口边缘缩放热区：mousedown→上报起点，mousemove 持续上报，mouseup 结束 */
(function initEdgeResize() {
  let active = false;
  const EDGE = 6;
  document.querySelectorAll('.win-edge').forEach((el) => {
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      active = true;
      e.preventDefault();
      window.zshell.winEdge('start', el.dataset.side, e.screenX, e.screenY);
    });
  });
  window.addEventListener('mousemove', (e) => {
    if (active) window.zshell.winEdge('move', null, e.screenX, e.screenY);
  });
  window.addEventListener('mouseup', () => {
    if (active) { active = false; window.zshell.winEdge('end', null, 0, 0); }
  });
})();

window.zshell.onWinMaximized((maxed) => {
  maxBtn.innerHTML = maxed ? '&#9724;' : '&#9723;'; // 还原/最大化
});
// 双击头部空白处切换最大化（按钮/标签除外）
document.querySelector('.sidebar-header').addEventListener('dblclick', (e) => {
  if (e.target.closest('.icon-btn')) return;
  window.zshell.winCtl('max');
});
document.getElementById('topbar').addEventListener('dblclick', (e) => {
  if (e.target.closest('.tb-btn') || e.target.closest('.tab')) return;
  window.zshell.winCtl('max');
});

// 头部区域手动拖拽窗口（IPC 方案，稳定可靠）
let _winDragging = false;
function bindWindowDrag(el, excludeSel) {
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest(excludeSel)) return;
    _winDragging = true;
    window.zshell.winDrag('start', e.screenX, e.screenY);
    e.preventDefault();
  });
}
bindWindowDrag(document.querySelector('.sidebar-header'), '.icon-btn');
bindWindowDrag(document.getElementById('topbar'), '.tb-btn, .tab');
window.addEventListener('mousemove', (e) => {
  if (_winDragging) window.zshell.winDrag('move', e.screenX, e.screenY);
});
window.addEventListener('mouseup', () => {
  if (_winDragging) { _winDragging = false; window.zshell.winDrag('end', 0, 0); }
});
// 防止拖拽中文字被选中
document.querySelector('.sidebar-header').style.userSelect = 'none';
document.getElementById('topbar').style.userSelect = 'none';

/* 笔记标签页入口（列表项只含目录信息，打开时按需读取正文） */
async function openNoteTab(note) {
  if (note.id) {
    const exist = tabs.find((t) => t.type === 'note' && t.instance.note.id === note.id);
    if (exist) { activateTab(exist.id); return; }
    const full = await window.zshell.noteGet(note.id);
    if (!full) { toast('笔记不存在或已删除', true); refreshNotes(); return; }
    note = full;
  }
  const tab = new NoteTab(note);
  const entry = addTab('note', tab);
  tab.onDirty = (d) => (entry.tabEl.querySelector('.dirty-dot').style.display = d ? '' : 'none');
  tab.onRenamed = (title) => updateTabLabel(entry, '');
  if (!note.id) updateTabLabel(entry, ' (新)');
}

/* 主机导入导出 */
async function exportHosts() {
  if (!(await zconfirm('导出文件将包含明文密码（便于迁移到其他设备），确认继续？', { okText: '导出' }))) return;
  try {
    const p = await window.zshell.hostsExport();
    if (p) toast('已导出到: ' + p);
  } catch (err) { toast('导出失败: ' + err.message, true); }
}
async function importHosts() {
  try {
    const n = await window.zshell.hostsImport();
    if (n != null) { toast(`已导入 ${n} 台主机`); refreshHosts(); }
  } catch (err) { toast(String(err.message || err), true); }
}

/* ---------- 初始化 ---------- */
// 渲染进程错误上报（主世界，可捕获页面 JS 异常）
window.addEventListener('error', (e) => {
  window.zshell.reportError('page-error: ' + e.message + ' @ ' + (e.filename || '') + ':' + e.lineno +
    (e.error && e.error.stack ? '\n' + e.error.stack : ''));
});
window.addEventListener('unhandledrejection', (e) => {
  window.zshell.reportError('promise-rejection: ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason));
});
/* ---------- 统一连接资源树（U-02） ---------- */
async function refreshResources() {
  const [hosts, dbs, kafkas, q] = await Promise.all([
    window.zshell.listHosts(), window.zshell.listDbs(), window.zshell.kfList(),
    Promise.resolve((document.getElementById('resource-search').value || '').trim().toLowerCase())
  ]);
  const listEl = document.getElementById('resource-list');
  listEl.innerHTML = '';
  const match = (s) => !q || String(s || '').toLowerCase().includes(q);
  const sections = [
    { label: 'SSH / Telnet', icon: 'hosts', open: (x) => connectHost(x.id),
      items: hosts.filter((h) => match(h.name) || match(h.host)).map((h) => ({ name: h.name, sub: `${h.username}@${h.host}:${h.port}`, data: h })) },
    { label: '数据库', icon: 'database', open: (x) => openDbTab(x.id),
      items: dbs.filter((d) => match(d.name) || match(d.host)).map((d) => ({ name: d.name, sub: `${d.type} · ${d.host}`, data: d })) },
    { label: 'Kafka', icon: 'kafka', open: (x) => connectKafka(x.id),
      items: kafkas.filter((c) => match(c.name) || match(c.brokers)).map((c) => ({ name: c.name, sub: c.brokers, data: c })) }
  ];
  const total = sections.reduce((a, s) => a + s.items.length, 0);
  if (!total) {
    listEl.innerHTML = `<div class="empty-hint">${q ? '没有匹配的连接' : '暂无连接，点击右上角 ＋ 添加'}</div>`;
    return;
  }
  sections.forEach((sec) => {
    if (!sec.items.length) return;
    const head = document.createElement('div');
    head.className = 'group-header plain';
    head.innerHTML = `<span class="g-name">${icon(sec.icon, 13)} ${esc(sec.label)}</span><span class="count">${sec.items.length}</span>`;
    listEl.appendChild(head);
    sec.items.forEach((it) => {
      const el = document.createElement('div');
      el.className = 'host-item resource-item';
      el.innerHTML = `<i class="status-dot"></i><div style="min-width:0">
        <div class="host-name">${esc(it.name)}</div>
        <div class="host-sub">${esc(it.sub)}</div></div>`;
      el.onclick = () => sec.open(it.data);
      listEl.appendChild(el);
    });
  });
}
document.getElementById('resource-search').addEventListener('input', () => refreshResources());

/* ---------- 欢迎页快捷入口与最近连接（U-04） ---------- */
document.getElementById('wc-ssh').onclick = () => openHostModal(null);
document.getElementById('wc-db').onclick = () => abClick('db');
document.getElementById('wc-kafka').onclick = () => abClick('kafka');
async function renderWelcomeRecent() {
  const box = document.getElementById('welcome-recent');
  if (!box) return;
  try {
    const hosts = await window.zshell.listHosts();
    const recent = hosts.slice(0, 4);
    if (!recent.length) { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="wr-title">最近主机</div>' + recent.map((h) =>
      `<button class="wr-item" data-id="${esc(h.id)}">${icon('terminal', 13)}<span>${esc(h.name)}</span></button>`).join('');
    box.querySelectorAll('.wr-item').forEach((b) => { b.onclick = () => connectHost(b.dataset.id); });
  } catch {}
}

/* ---------- 状态栏（U-01） ---------- */
async function initStatusBar() {
  const ver = document.getElementById('sb-version');
  try {
    const info = await window.zshell.getAppInfo();
    ver.textContent = 'ZShell v' + info.version;
    const sb = document.getElementById('sb-readonly');
    sb.style.cursor = 'pointer';
    sb.title = '点击切换 Kafka 全局只读模式';
    sb.onclick = () => {
      setKafkaReadOnlyGlobal(!kafkaReadOnlyGlobal);
      window.dispatchEvent(new Event('zshell:kafka-ro'));
      toast(kafkaReadOnlyGlobal ? '已开启 Kafka 只读模式' : '已关闭 Kafka 只读模式');
    };
  } catch {}
}

applyTheme(window.getZTheme(), false);
initKafkaUI();
updateSftpBtn();
showSideView('resources');
refreshHosts();
refreshNotes();
refreshKafkas();
renderWelcomeRecent();
initStatusBar();
document.getElementById('btn-add-note').onclick = () => openNoteTab({ groupId: '' });
document.getElementById('btn-add-notegroup').onclick = async () => {
  const name = await zprompt('新建笔记分组', '');
  if (name && name.trim()) { await window.zshell.noteSaveGroup({ name: name.trim() }); refreshNotes(); }
};

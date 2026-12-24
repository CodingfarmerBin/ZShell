const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');

// 硬件加速保持开启：此前"切窗回来出现残影"的真正原因已定位为 xterm 在
// 0 尺寸（display:none）下 fit 损坏行布局（terminal.js fitPane 已加守卫），
// 并非 GPU 合成问题；而软渲染会让整窗重绘开销大、动画/切换闪烁。
// 若残影/花屏再次出现：恢复下行注释，并考虑 xterm 换 canvas 渲染器。
// app.disableHardwareAcceleration();

const { SSHManager } = require('./lib/ssh');
const store = require('./lib/store');
const notes = require('./lib/notes');
const dbs = require('./lib/dbs');
const dbmgr = require('./lib/db');
const kafkas = require('./lib/kafkas');
const kmgr = require('./lib/kafka');
const knownhosts = require('./lib/knownhosts');

// 持久化错误日志；超过 1MB 轮转（error.log → error.log.1），避免无限增长
const errLog = path.join(app.getPath('userData'), 'error.log');
function logError(kind, err) {
  const line = `[${new Date().toISOString()}] ${kind}: ${err && (err.stack || err.message || String(err))}\n`;
  try {
    try {
      const st = fs.statSync(errLog);
      if (st.size > 1024 * 1024) fs.renameSync(errLog, errLog + '.1');
    } catch { /* 文件还不存在 */ }
    fs.appendFileSync(errLog, line);
  } catch { }
  console.error(line);
}
process.on('uncaughtException', (e) => logError('main-uncaught', e));
process.on('unhandledRejection', (e) => logError('main-rejection', e));
ipcMain.on('err:renderer', (_e, info) => logError('renderer', info));

// ---------- 自定义标题栏窗口控制 ----------
ipcMain.on('win:ctl', (_e, action) => {
  if (!win) return;
  if (action === 'min') win.minimize();
  else if (action === 'max') win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (action === 'close') win.close();
});

// 手动拖拽窗口（CSS app-region 在部分环境失效，IPC 方案兜底）
let dragState = null;
ipcMain.on('win:drag', (_e, p) => {
  if (!win) return;
  if (p.action === 'start') {
    if (win.isMaximized()) return; // 最大化时不拖动
    const [x, y] = win.getPosition();
    dragState = { winX: x, winY: y, mx: p.x, my: p.y };
  } else if (p.action === 'move' && dragState) {
    win.setPosition(dragState.winX + (p.x - dragState.mx), dragState.winY + (p.y - dragState.my), false);
  } else if (p.action === 'end') {
    dragState = null;
  }
});
function bindWinState() {
  if (!win) return;
  const send = () => {
    if (!win.isDestroyed()) win.webContents.send('win:maximized', win.isMaximized());
  };
  win.on('maximize', send);
  win.on('unmaximize', send);
}

/* 边缘缩放：无边框窗口默认没有系统缩放热区，渲染层在四边放了透明热区，
   mousedown/mousemove 上报 IPC，这里用 setBounds 手动计算新矩形。
   最大化状态下拖边缘 = 先还原到原尺寸，再以边缘为锚缩放 */
let resizeState = null;
ipcMain.on('win:edge', (_e, p) => {
  if (!win) return;
  const MIN_W = 800, MIN_H = 500;
  if (p.action === 'start') {
    if (win.isMaximized()) win.unmaximize();
    // unmaximize 后取真实矩形作为缩放基准（拖最大化边缘 = 先还原再从原尺寸缩放）
    const [wx, wy] = win.getPosition();
    const [ww, wh] = win.getSize();
    resizeState = { side: String(p.side || ''), base: { x: wx, y: wy, w: ww, h: wh }, start: { sx: p.screenX, sy: p.screenY } };
  } else if (p.action === 'move' && resizeState) {
    const dx = p.screenX - resizeState.start.sx;
    const dy = p.screenY - resizeState.start.sy;
    const b = resizeState.base;
    let { x, y, w, h } = b;
    const side = resizeState.side;
    if (side.includes('right')) w = Math.max(MIN_W, b.w + dx);
    if (side.includes('bottom')) h = Math.max(MIN_H, b.h + dy);
    if (side.includes('left')) {
      w = Math.max(MIN_W, b.w - dx);
      x = b.x + (b.w - w);
    }
    if (side.includes('top')) {
      h = Math.max(MIN_H, b.h - dy);
      y = b.y + (b.h - h);
    }
    win.setBounds({ x, y, width: w, height: h });
  } else if (p.action === 'end') {
    resizeState = null;
  }
});

let win;
const manager = new SSHManager();

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    title: 'ZShell',
    icon: path.join(__dirname, 'icon.png'),
    frame: false,               // VS Code 风格：去掉原生白色标题栏
    backgroundColor: '#1a1a1a', // 原生背景 = 内容区底色，缩放/还原时无色差闪烁
    show: false,                // 首帧渲染完成后再显示，避免启动白屏
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false  // 最小化时不暂停渲染，还原时不白闪
    }
  });
  win.once('ready-to-show', () => win.show());
  // 兜底：ready-to-show 因 GPU 等原因未触发时，也强制显示窗口
  win.once('did-finish-load', () => setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  }, 2500));
  // 硬兜底：进程以 SW_HIDE 启动（wscript Run 0）时页面加载事件可能都不触发，
  // 与加载无关的定时器保证窗口最终可见
  setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  }, 5000);
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  bindWinState();
  // 页面内绝不应发生导航/弹窗（笔记预览等动态内容是唯一入口）：
  // 一律拒绝，防止注入内容借 window.open/链接 跳转到任意网页
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// ---------- Folder CRUD ----------
ipcMain.handle('folders:list', () => store.listFolders());
ipcMain.handle('folders:save', (_e, folder) => store.saveFolder(folder));
ipcMain.handle('folders:delete', (_e, id) => store.deleteFolder(id));

// ---------- Host CRUD ----------
ipcMain.handle('hosts:list', () => store.list());
ipcMain.handle('hosts:getSecret', (_e, id) => {
  const h = store.get(id);
  return h ? { password: h.password || '', passphrase: h.passphrase || '' } : null;
});
ipcMain.handle('hosts:save', (_e, host) => store.save(host));
ipcMain.handle('hosts:delete', (_e, id) => store.remove(id));

// ---------- SSH session ----------
ipcMain.handle('ssh:connect', async (e, hostId) => {
  const host = store.get(hostId);
  if (!host) throw new Error('host not found');
  // sessionId 在 await 期间尚未解构（TDZ），banner 等早期数据可能先到：
  // 用可变变量持有 id，早期数据先缓冲，连接就绪后统一发送
  let sid = null;
  const earlyBuf = [];
  const flushEarly = () => {
    if (earlyBuf.length && !win.isDestroyed()) {
      for (const d of earlyBuf) win.webContents.send(`ssh:data:${sid}`, d);
      earlyBuf.length = 0;
    }
  };
  const { sessionId, title } = await manager.connect(host, (data) => {
    if (sid === null) { earlyBuf.push(data); return; }
    flushEarly();
    if (!win.isDestroyed()) win.webContents.send(`ssh:data:${sid}`, data);
  }, (info) => {
    if (sid !== null && !win.isDestroyed()) {
      win.webContents.send('ssh:title', sid, info.title);
    }
  });
  sid = sessionId;
  flushEarly();
  manager.onClose(sessionId, () => {
    if (!win.isDestroyed()) win.webContents.send(`ssh:close:${sessionId}`);
  });
  manager.onCwd(sessionId, (path) => {
    if (!win.isDestroyed()) win.webContents.send(`ssh:cwd:${sessionId}`, path);
  });
  manager.onReconnect(sessionId, () => {
    if (!win.isDestroyed()) win.webContents.send(`ssh:reconnected:${sessionId}`);
  });
  manager.onSftpProgress(sessionId, (info) => {
    if (!win.isDestroyed()) win.webContents.send(`sftp:progress:${sessionId}`, info);
  });
  return { sessionId, title };
});

ipcMain.on('ssh:input', (_e, sessionId, data) => manager.write(sessionId, data));
ipcMain.on('ssh:resize', (_e, sessionId, cols, rows) => manager.resize(sessionId, cols, rows));
ipcMain.on('ssh:disconnect', (_e, sessionId) => manager.close(sessionId));
ipcMain.on('ssh:exec', (_e, sessionId, cmd) => manager.exec(sessionId, cmd));
// 渲染层确认已消费的输出字节数（终端输出背压，见 lib/ssh.js）
ipcMain.on('ssh:ack', (_e, sessionId, n) => manager.ack(sessionId, n));

// ---------- SFTP ----------
function sftpCall(sessionId, fn, ...args) {
  return manager.sftp(sessionId, fn, ...args);
}
ipcMain.handle('sftp:list', (_e, sid, p) => sftpCall(sid, 'list', p));
ipcMain.handle('sftp:realpath', (_e, sid, p) => sftpCall(sid, 'realpath', p));
ipcMain.handle('sftp:mkdir', (_e, sid, p) => sftpCall(sid, 'mkdir', p));
ipcMain.handle('sftp:rename', (_e, sid, a, b) => sftpCall(sid, 'rename', a, b));
ipcMain.handle('sftp:delete', (_e, sid, p) => sftpCall(sid, 'delete', p));
ipcMain.handle('sftp:upload', (_e, sid, local, remote) => sftpCall(sid, 'upload', local, remote));
ipcMain.handle('sftp:readFile', (_e, sid, p) => sftpCall(sid, 'readFile', p));
ipcMain.handle('sftp:writeFile', (_e, sid, p, content, mode) => sftpCall(sid, 'writeFile', p, content, mode));

ipcMain.handle('sftp:download', async (e, sid, remote) => {
  const r = await dialog.showSaveDialog(win, {
    defaultPath: path.basename(remote)
  });
  if (r.canceled || !r.filePath) return null;
  await manager.sftp(sid, 'download', remote, r.filePath);
  return r.filePath;
});

/* 拖拽下载：文件面板里按住文件拖向桌面/资源管理器。
   先下载到临时目录，再用系统级 startDrag 交给 OS 拖放——
   拖到资源管理器即为"复制"一份（Electron 不支持流式拖出，这是官方机制） */
ipcMain.handle('sftp:dragout', async (e, sid, remote) => {
  const tmpDir = path.join(app.getPath('temp'), 'zshell-dragout');
  fs.mkdirSync(tmpDir, { recursive: true });
  let local = path.join(tmpDir, path.basename(remote));
  let i = 1;
  const ext = path.extname(local), stem = local.slice(0, local.length - ext.length);
  while (fs.existsSync(local)) local = `${stem} (${i++})${ext}`; // 重名不覆盖
  await manager.sftp(sid, 'download', remote, local);
  // startDrag 必须带 icon（Electron 31 起为必填），拖拽时显示文件图标
  e.sender.startDrag({ file: local, files: [local], icon: path.join(__dirname, 'icon.png') });
  return local;
});

// 单实例：重复启动时聚焦已有窗口。
// 锁获取失败先重试等待：应用刚关闭时旧实例释放锁需要几秒，
// 立刻重启（关闭后马上再启动）会撞上锁而静默退出，表现为“双击无反应”
app.setAppUserModelId('com.zshell.app'); // 任务栏/通知以 ZShell 分组显示
function acquireLock(retries) {
  if (app.requestSingleInstanceLock()) {
    app.on('second-instance', () => {
      if (win) {
        if (win.isMinimized()) win.restore();
        win.focus();
      }
    });
    app.whenReady().then(() => {
      store.init();
      notes.init();
      dbs.init();
      kafkas.init();
      knownhosts.init();
      createWindow();
    });
  } else if (retries > 0) {
    setTimeout(() => acquireLock(retries - 1), 500);
  } else {
    app.quit();
  }
}
acquireLock(10); // 最多等 5s 让旧实例退出

/* ---------- 应用信息 / 设置 ---------- */
const config = require('./lib/config');
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
  chrome: process.versions.chrome
}));
ipcMain.handle('app:openData', () => {
  const dir = config.getDataDir();
  require('electron').shell.openPath(dir);
  return dir;
});
ipcMain.handle('cfg:dataDir', () => ({ path: config.getDataDir(), custom: config.isCustom() }));
ipcMain.handle('dialog:pickDir', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择数据存储目录',
    properties: ['openDirectory', 'createDirectory']
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});
ipcMain.handle('cfg:setDataDir', async (_e, p, migrate) => {
  if (!p || !fs.existsSync(p)) throw new Error('目录不存在');
  // 可写性校验
  const probe = path.join(p, '.zshell-write-test');
  try { fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe); }
  catch { throw new Error('目录不可写'); }
  if (path.resolve(p) === path.resolve(config.getDataDir())) throw new Error('不能与当前目录相同');
  // 新目录在当前数据目录内部也不行：迁移时 cpSync 会把目录往自己肚子里拷，无限递归
  if (path.resolve(p).startsWith(path.resolve(config.getDataDir()) + path.sep)) {
    throw new Error('新目录不能位于当前数据目录内部');
  }
  if (migrate) {
    fs.cpSync(config.getDataDir(), p, { recursive: true });
  }
  config.setDataDir(p);
  app.relaunch();
  app.exit(0);
  return true;
});

/* ---------- 笔记 ---------- */
ipcMain.handle('notes:groups', () => notes.listGroups());
ipcMain.handle('notes:list', () => notes.listNotes());
ipcMain.handle('notes:get', (_e, id) => notes.getNote(id));
ipcMain.handle('notes:saveGroup', (_e, g) => notes.saveGroup(g));
ipcMain.handle('notes:deleteGroup', (_e, id) => notes.deleteGroup(id));
ipcMain.handle('notes:save', (_e, n) => notes.saveNote(n));
ipcMain.handle('notes:delete', (_e, id) => notes.deleteNote(id));
ipcMain.handle('notes:search', (_e, q) => notes.search(q));

/* ---------- 分屏子 shell ---------- */
ipcMain.handle('ssh:opensub', async (_e, sid) => {
  // 子 shell 的输出/关闭必须回传渲染层，否则分屏窗格收不到任何数据
  const subId = await manager.openSubShell(sid);
  const sub = manager.getSub(subId);
  if (sub) {
    sub.onData = (d) => {
      if (!win.isDestroyed()) win.webContents.send(`ssh:data:${subId}`, d);
    };
    sub.onClose = () => {
      if (!win.isDestroyed()) win.webContents.send(`ssh:close:${subId}`);
    };
  }
  return subId;
});

/* ---------- 数据库 ---------- */
ipcMain.handle('dbs:list', () => dbs.list());
ipcMain.handle('dbs:listFolders', () => dbs.listFolders());
ipcMain.handle('dbs:saveFolder', (_e, f) => dbs.saveFolder(f));
ipcMain.handle('dbs:deleteFolder', (_e, id) => dbs.deleteFolder(id));
ipcMain.handle('dbs:save', (_e, db) => dbs.save(db));
ipcMain.handle('dbs:delete', (_e, id) => { dbmgr.closeById(id); dbs.remove(id); return true; });
ipcMain.handle('dbs:getSecret', (_e, id) => {
  const d = dbs.get(id);
  return d ? { password: d.password } : null;
});
ipcMain.handle('db:connect', async (_e, dbId) => {
  const cfg = dbs.get(dbId);
  if (!cfg) throw new Error('数据库配置不存在');
  return dbmgr.connect(cfg);
});
ipcMain.handle('db:test', (_e, cfg) => dbmgr.test(cfg));
// db:run 的异常 Electron 只回传渲染层不落盘；这里记录完整堆栈便于定位
ipcMain.handle('db:run', async (_e, sessionId, payload) => {
  try {
    return await dbmgr.run(sessionId, payload);
  } catch (err) {
    logError('db:run', err);
    throw err;
  }
});
ipcMain.handle('db:browse', (_e, cfgId, what) => dbmgr.browse(cfgId, what));
ipcMain.handle('db:close', (_e, sessionId) => dbmgr.close(sessionId));
app.on('before-quit', () => { dbmgr.closeAll(); kmgr.closeAll(); });

/* ---------- Kafka ---------- */
ipcMain.handle('kf:list', () => kafkas.list());
ipcMain.handle('kf:listFolders', () => kafkas.listFolders());
ipcMain.handle('kf:saveFolder', (_e, f) => kafkas.saveFolder(f));
ipcMain.handle('kf:deleteFolder', (_e, id) => kafkas.deleteFolder(id));
ipcMain.handle('kf:save', (_e, c) => kafkas.save(c));
ipcMain.handle('kf:delete', (_e, id) => kafkas.remove(id));
ipcMain.handle('kf:getSecret', (_e, id) => {
  const c = kafkas.get(id);
  return c ? { password: c.password || '', oauthToken: c.oauthToken || '' } : null;
});
ipcMain.handle('kf:test', async (_e, cfg) => {
  try { return { ok: true, ...(await kmgr.test(cfg)) }; }
  catch (err) { return { ok: false, error: err.message || String(err) }; }
});
ipcMain.handle('kf:connect', async (_e, id) => {
  try { return { ok: true, ...(await kmgr.connect(id)) }; }
  catch (err) { return { ok: false, error: err.message || String(err) }; }
});
ipcMain.handle('kf:metadata', async (_e, sid) => {
  try { return await kmgr.metadata(sid); }
  catch (err) { throw new Error(err.message || String(err)); }
});
ipcMain.handle('kf:groups', async (_e, sid) => {
  try { return await kmgr.groups(sid); }
  catch { return { groups: [] }; }
});
ipcMain.handle('kf:consume', async (e, sid, opts) => {
  try {
    return { ok: true, consumerId: await kmgr.consume(sid, opts,
      (msg) => { if (!e.sender.isDestroyed()) e.sender.send(`kf:message:${sid}`, msg); },
      (info) => { if (!e.sender.isDestroyed()) e.sender.send(`kf:done:${sid}`, info); }
    ) };
  } catch (err) { return { ok: false, error: err.message || String(err) }; }
});
ipcMain.on('kf:pause', (_e, sid, cid, paused) => kmgr.pauseConsume(sid, cid, !!paused));
ipcMain.on('kf:stop', (_e, sid, cid) => kmgr.stopConsume(sid, cid));
ipcMain.handle('kf:produce', async (_e, sid, payload, readOnly) => {
  try { return { ok: true, ...(await kmgr.produce(sid, payload, !!readOnly)) }; }
  catch (err) { return { ok: false, error: err.message || String(err) }; }
});
ipcMain.on('kf:readOnly', (_e, sid, v) => kmgr.setReadOnly(sid, !!v));
ipcMain.on('kf:close', (_e, sid) => kmgr.close(sid));

/* ---------- 监控 ---------- */
ipcMain.on('monitor:start', (_e, sid) => {
  manager.startMonitor(sid, (sample) => {
    if (!win.isDestroyed()) win.webContents.send(`monitor:data:${sid}`, sample);
  });
});
ipcMain.on('monitor:stop', (_e, sid) => manager.stopMonitor(sid));

/* ---------- 主机导入导出 ---------- */
ipcMain.handle('hosts:export', async () => {
  const r = await dialog.showSaveDialog(win, {
    title: '导出主机配置',
    defaultPath: 'zshell-hosts.json',
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (r.canceled || !r.filePath) return null;
  const full = store.exportAll(true); // 明文导出（便于迁移）
  fs.writeFileSync(r.filePath, JSON.stringify(full, null, 2), 'utf8');
  return r.filePath;
});
ipcMain.handle('hosts:import', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '导入主机配置（支持 ZShell 导出的 JSON）',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (r.canceled || !r.filePaths.length) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
    const count = store.importAll(parsed);
    return count;
  } catch (err) {
    throw new Error('导入失败: ' + err.message);
  }
});

app.on('window-all-closed', () => {
  manager.closeAll();
  kmgr.closeAll();
  app.quit();
});

const { contextBridge, ipcRenderer } = require('electron');

// 渲染进程未捕获错误 → 主进程日志
window.addEventListener('error', (e) => {
  ipcRenderer.send('err:renderer', e.message + (e.error && e.error.stack ? '\n' + e.error.stack : ''));
});
window.addEventListener('unhandledrejection', (e) => {
  ipcRenderer.send('err:renderer', 'unhandledrejection: ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason));
});

contextBridge.exposeInMainWorld('zshell', {
  // 自定义标题栏
  winCtl: (action) => ipcRenderer.send('win:ctl', action),
  winDrag: (action, x, y) => ipcRenderer.send('win:drag', { action, x, y }),
  winEdge: (action, side, screenX, screenY) => ipcRenderer.send('win:edge', { action, side, screenX, screenY }),
  onWinMaximized: (cb) => {
    const listener = (_e, v) => cb(v);
    ipcRenderer.on('win:maximized', listener);
    return () => ipcRenderer.removeListener('win:maximized', listener);
  },

  // folders
  listFolders: () => ipcRenderer.invoke('folders:list'),
  saveFolder: (folder) => ipcRenderer.invoke('folders:save', folder),
  deleteFolder: (id) => ipcRenderer.invoke('folders:delete', id),

  // hosts
  listHosts: () => ipcRenderer.invoke('hosts:list'),
  getHostSecret: (id) => ipcRenderer.invoke('hosts:getSecret', id),
  saveHost: (host) => ipcRenderer.invoke('hosts:save', host),
  deleteHost: (id) => ipcRenderer.invoke('hosts:delete', id),

  // ssh session
  connect: (hostId) => ipcRenderer.invoke('ssh:connect', hostId),
  sendInput: (sessionId, data) => ipcRenderer.send('ssh:input', sessionId, data),
  ackData: (sessionId, n) => ipcRenderer.send('ssh:ack', sessionId, n),
  resize: (sessionId, cols, rows) => ipcRenderer.send('ssh:resize', sessionId, cols, rows),
  disconnect: (sessionId) => ipcRenderer.send('ssh:disconnect', sessionId),
  exec: (sessionId, cmd) => ipcRenderer.send('ssh:exec', sessionId, cmd),
  onCwd: (sessionId, cb) => {
    const listener = (_e, path) => cb(path);
    ipcRenderer.on(`ssh:cwd:${sessionId}`, listener);
    return () => ipcRenderer.removeListener(`ssh:cwd:${sessionId}`, listener);
  },
  onReconnected: (sessionId, cb) => {
    const listener = () => cb();
    ipcRenderer.on(`ssh:reconnected:${sessionId}`, listener);
    return () => ipcRenderer.removeListener(`ssh:reconnected:${sessionId}`, listener);
  },
  onData: (sessionId, cb) => {
    const listener = (_e, data) => cb(data);
    ipcRenderer.on(`ssh:data:${sessionId}`, listener);
    return () => ipcRenderer.removeListener(`ssh:data:${sessionId}`, listener);
  },
  onClose: (sessionId, cb) => {
    const listener = () => cb();
    ipcRenderer.on(`ssh:close:${sessionId}`, listener);
    return () => ipcRenderer.removeListener(`ssh:close:${sessionId}`, listener);
  },
  onTitle: (cb) => {
    const listener = (_e, sessionId, title) => cb(sessionId, title);
    ipcRenderer.on('ssh:title', listener);
    return () => ipcRenderer.removeListener('ssh:title', listener);
  },

  // sftp
  sftpList: (sid, p) => ipcRenderer.invoke('sftp:list', sid, p),
  sftpRealpath: (sid, p) => ipcRenderer.invoke('sftp:realpath', sid, p),
  sftpMkdir: (sid, p) => ipcRenderer.invoke('sftp:mkdir', sid, p),
  sftpRename: (sid, a, b) => ipcRenderer.invoke('sftp:rename', sid, a, b),
  sftpDelete: (sid, p) => ipcRenderer.invoke('sftp:delete', sid, p),
  sftpUpload: (sid, local, remote) => ipcRenderer.invoke('sftp:upload', sid, local, remote),
  sftpDownload: (sid, remote) => ipcRenderer.invoke('sftp:download', sid, remote),
  sftpDragout: (sid, remote) => ipcRenderer.invoke('sftp:dragout', sid, remote),
  sftpReadFile: (sid, p) => ipcRenderer.invoke('sftp:readFile', sid, p),
  sftpWriteFile: (sid, p, content, mode) => ipcRenderer.invoke('sftp:writeFile', sid, p, content, mode),
  onSftpProgress: (sid, cb) => {
    const listener = (_e, info) => cb(info);
    ipcRenderer.on(`sftp:progress:${sid}`, listener);
    return () => ipcRenderer.removeListener(`sftp:progress:${sid}`, listener);
  },

  // 分屏
  openSubShell: (sid) => ipcRenderer.invoke('ssh:opensub', sid),
  // 数据库
  listDbs: () => ipcRenderer.invoke('dbs:list'),
  dbListFolders: () => ipcRenderer.invoke('dbs:listFolders'),
  dbSaveFolder: (f) => ipcRenderer.invoke('dbs:saveFolder', f),
  dbDeleteFolder: (id) => ipcRenderer.invoke('dbs:deleteFolder', id),
  getDbSecret: (id) => ipcRenderer.invoke('dbs:getSecret', id),
  saveDb: (db) => ipcRenderer.invoke('dbs:save', db),
  deleteDb: (id) => ipcRenderer.invoke('dbs:delete', id),
  dbConnect: (dbId) => ipcRenderer.invoke('db:connect', dbId),
  dbTest: (cfg) => ipcRenderer.invoke('db:test', cfg),
  dbRun: (sessionId, payload) => ipcRenderer.invoke('db:run', sessionId, payload),
  dbBrowse: (cfgId, what) => ipcRenderer.invoke('db:browse', cfgId, what),
  dbClose: (sessionId) => ipcRenderer.invoke('db:close', sessionId),
  // 监控
  monitorStart: (sid) => ipcRenderer.send('monitor:start', sid),
  monitorStop: (sid) => ipcRenderer.send('monitor:stop', sid),
  onMonitorData: (sid, cb) => {
    const listener = (_e, sample) => cb(sample);
    ipcRenderer.on(`monitor:data:${sid}`, listener);
    return () => ipcRenderer.removeListener(`monitor:data:${sid}`, listener);
  },
  // 笔记
  noteGroups: () => ipcRenderer.invoke('notes:groups'),
  noteSaveGroup: (g) => ipcRenderer.invoke('notes:saveGroup', g),
  noteDeleteGroup: (id) => ipcRenderer.invoke('notes:deleteGroup', id),
  noteList: () => ipcRenderer.invoke('notes:list'),
  noteGet: (id) => ipcRenderer.invoke('notes:get', id),
  noteSave: (n) => ipcRenderer.invoke('notes:save', n),
  noteDelete: (id) => ipcRenderer.invoke('notes:delete', id),
  noteSearch: (q) => ipcRenderer.invoke('notes:search', q),
  // Kafka
  kfList: () => ipcRenderer.invoke('kf:list'),
  kfListFolders: () => ipcRenderer.invoke('kf:listFolders'),
  kfSaveFolder: (f) => ipcRenderer.invoke('kf:saveFolder', f),
  kfDeleteFolder: (id) => ipcRenderer.invoke('kf:deleteFolder', id),
  kfSave: (c) => ipcRenderer.invoke('kf:save', c),
  kfDelete: (id) => ipcRenderer.invoke('kf:delete', id),
  kfGetSecret: (id) => ipcRenderer.invoke('kf:getSecret', id),
  kfTest: (cfg) => ipcRenderer.invoke('kf:test', cfg),
  kfConnect: (id) => ipcRenderer.invoke('kf:connect', id),
  kfMetadata: (sid) => ipcRenderer.invoke('kf:metadata', sid),
  kfGroups: (sid) => ipcRenderer.invoke('kf:groups', sid),
  kfConsume: (sid, opts) => ipcRenderer.invoke('kf:consume', sid, opts),
  kfPause: (sid, cid, paused) => ipcRenderer.send('kf:pause', sid, cid, paused),
  kfStop: (sid, cid) => ipcRenderer.send('kf:stop', sid, cid),
  kfProduce: (sid, payload, readOnly) => ipcRenderer.invoke('kf:produce', sid, payload, readOnly),
  kfReadOnly: (sid, v) => ipcRenderer.send('kf:readOnly', sid, v),
  kfClose: (sid) => ipcRenderer.send('kf:close', sid),
  onKfMessage: (sid, cb) => {
    const listener = (_e, msg) => cb(msg);
    ipcRenderer.on(`kf:message:${sid}`, listener);
    return () => ipcRenderer.removeListener(`kf:message:${sid}`, listener);
  },
  onKfDone: (sid, cb) => {
    const listener = (_e, info) => cb(info);
    ipcRenderer.on(`kf:done:${sid}`, listener);
    return () => ipcRenderer.removeListener(`kf:done:${sid}`, listener);
  },
  // 导入导出
  hostsExport: () => ipcRenderer.invoke('hosts:export'),
  hostsImport: () => ipcRenderer.invoke('hosts:import'),
  // 错误上报（主世界调用）
  reportError: (msg) => ipcRenderer.send('err:renderer', String(msg).slice(0, 2000)),
  // 设置/关于
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  openDataFolder: () => ipcRenderer.invoke('app:openData'),
  cfgGetDataDir: () => ipcRenderer.invoke('cfg:dataDir'),
  cfgSetDataDir: (p, migrate) => ipcRenderer.invoke('cfg:setDataDir', p, migrate),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDir')
});

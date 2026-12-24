/* 数据库：侧栏连接列表 + 查询标签页（SQL / ES REST） */

const DB_TYPES = {
  mysql: { label: 'MySQL', port: 3306, dbLabel: '数据库', placeholder: '可选，如 biz_db' },
  oceanbase: { label: 'OceanBase', port: 2881, dbLabel: '数据库', placeholder: '可选（MySQL 租户）' },
  oracle: { label: 'Oracle', port: 1521, dbLabel: '服务名', placeholder: '必填，如 orcl / xepdb1' },
  elasticsearch: { label: 'Elasticsearch', port: 9200, dbLabel: null },
  aerospike: { label: 'Aerospike', port: 3000, dbLabel: null, unsupported: true }
};

/* ---------- 侧栏列表（分组：参考主机列表交互） ---------- */
const dbConnected = new Set(); // 已连接的配置 id（绿色圆点用）
const collapsedDbFolders = new Set();
let _dbFoldersCache = [];

async function refreshDbs() {
  const listEl = document.getElementById('db-list');
  if (!listEl) return;
  const [dbs, folders] = await Promise.all([window.zshell.listDbs(), window.zshell.dbListFolders()]);
  _dbFoldersCache = folders;
  listEl.innerHTML = '';

  if (!dbs.length && !folders.length) {
    listEl.innerHTML = '<div class="empty-hint">暂无数据库连接<br>点击上方 ＋ 新建</div>';
    _dbEnterKey = null;
    return;
  }

  const ungrouped = dbs.filter((d) => !d.folderId || !folders.find((f) => f.id === d.folderId));

  folders.forEach((f) => {
    listEl.appendChild(buildFolderSection({
      folder: f,
      items: dbs.filter((d) => d.folderId === f.id),
      collapsedSet: collapsedDbFolders,
      makeNode: (d) => dbNodeWrap(d),
      menuItems: (g) => [
        { label: '新增连接到此分组', action: () => openDbModal(null, g.id) },
        '-',
        { label: '重命名分组', action: async () => {
            const name = await zprompt('重命名分组', g.name);
            if (name && name.trim() && name !== g.name) {
              await window.zshell.dbSaveFolder({ id: g.id, name: name.trim() });
              refreshDbs();
            }
          } },
        { label: '删除分组', danger: true, action: async () => {
            if (!(await zconfirm(`删除分组「${g.name}」？组内连接会移到未分组。`, { danger: true, okText: '删除' }))) return;
            await window.zshell.dbDeleteFolder(g.id);
            refreshDbs();
          } }
      ],
      bindDrop: bindDbDropTarget
    }));
  });

  appendUngroupedSection(listEl, {
    items: ungrouped, groups: folders, makeNode: dbNodeWrap,
    bindDrop: bindDbDropTarget, wrapZone: true
  });
  _dbEnterKey = null; // 动画标记只对本次重建生效
}

/** 让容器成为连接拖放目标（拖拽换组，同主机列表） */
function bindDbDropTarget(zone, folderId) {
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    zone.classList.add('drop-hover');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drop-hover'));
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('drop-hover');
    const dbId = e.dataTransfer.getData('text/plain');
    if (!dbId.startsWith('db_')) return;
    const db = (await window.zshell.listDbs()).find((x) => x.id === dbId);
    if (!db || db.folderId === folderId) return;
    await window.zshell.saveDb({ ...db, folderId });
    refreshDbs();
  });
}

const BROWSABLE = ['mysql', 'oceanbase', 'oracle', 'elasticsearch'];

/* 树状态：展开的连接 / 展开的库 / 缓存（库名列表、表名列表） */
const dbExpanded = new Set();          // 已展开的连接 id
const dbDbExpanded = new Set();        // 已展开的 "cfgId|库名"
const dbDbs = new Map();              // cfgId -> [库名]
const dbTables = new Map();           // "cfgId|库名" -> [表名]
const dbColumns = new Map();          // "cfgId|库名|表名" -> [{name,type}]
const dbTblExpanded = new Set();      // 已展开的表 "cfgId|库名|表名"
let _dbEnterKey = null;               // 本次重建中要播入场动画的子树 key（其余不重放）

function dbItem(d) {
  const t = DB_TYPES[d.type] || { label: d.type };
  const browsable = BROWSABLE.includes(d.type);
  const item = document.createElement('div');
  item.className = 'host-item db-item';
  item.draggable = true;
  item.title = `${t.label} · ${d.username ? d.username + '@' : ''}${d.host}:${d.port}`;
  const expanded = dbExpanded.has(d.id);
  item.innerHTML = `
    ${browsable
      ? `<span class="db-chev">${icon(expanded ? 'chevDown' : 'chevRight', 10)}</span>`
      : '<span class="db-chev"></span>' /* 占位对齐 */}
    <span class="db-dot${dbConnected.has(d.id) ? ' on' : ''}"></span>
    <div style="min-width:0">
      <div class="host-name">${esc(d.name)}</div>
      <div class="host-sub">${esc(d.username ? d.username + '@' : '')}${esc(d.host)}:${d.port}</div>
    </div>`;
  item.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/plain', d.id);
    e.dataTransfer.effectAllowed = 'move';
    item.classList.add('dragging');
  });
  item.addEventListener('dragend', () => item.classList.remove('dragging'));
  item.onclick = () => openDbTab(d.id);
  if (browsable) {
    item.querySelector('.db-chev').onclick = (e) => {
      e.stopPropagation();
      toggleDbNode(d);
    };
  }
  item.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, [
      { label: '打开', action: () => openDbTab(d.id) },
      { label: '刷新表结构缓存', action: () => { toast('正在刷新…'); dbReloadExpanded(d.id); } },
      '-',
      { label: '编辑', action: () => openDbModal(d) },
      { label: '删除', danger: true, action: async () => {
          if (!(await zconfirm(`删除连接 ${d.name}？`, { danger: true, okText: '删除' }))) return;
          await window.zshell.deleteDb(d.id);
          dbConnected.delete(d.id);
          dbExpanded.delete(d.id);
          dbDbs.delete(d.id);
          // 清理以 cfgId| 开头的展开态与表/字段缓存，避免反复增删连接累积
          [dbDbExpanded, dbTblExpanded, dbTables, dbColumns].forEach((m) => {
            for (const k of [...m.keys()]) if (k.startsWith(d.id + '|')) m.delete(k);
          });
          refreshDbs();
        } }
    ]);
  };
  return item;
}

/** 连接节点容器：条目 + 展开的库/表层级 */
function dbNodeWrap(d) {
  const wrap = document.createElement('div');
  wrap.appendChild(dbItem(d));
  if (dbExpanded.has(d.id)) {
    const box = dbChildren(d);
    box.dataset.dbc = d.id;
    if (_dbEnterKey === d.id) box.classList.add('enter');
    wrap.appendChild(box);
  }
  return wrap;
}

/** 收起动画：先淡出已展开的子列表，再重渲染 */
function collapseThenRefresh(key) {
  const sel = '[data-dbc="' + String(key).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]';
  const el = document.querySelector(sel);
  if (el && !el.classList.contains('closing')) {
    el.classList.add('closing');
    setTimeout(refreshDbs, 150);
    return;
  }
  refreshDbs();
}

/** 刷新某连接的侧栏缓存：清掉该连接的库/表/字段缓存并重拉当前展开的层级。
 *  DDL（建表/加字段等）执行成功后自动调用；也可从连接右键"刷新"手动触发 */
async function dbReloadExpanded(dbId) {
  dbDbs.delete(dbId);
  [...dbTables.keys()].forEach((k) => { if (k.startsWith(dbId + '|')) dbTables.delete(k); });
  [...dbColumns.keys()].forEach((k) => { if (k.startsWith(dbId + '|')) dbColumns.delete(k); });
  const jobs = [];
  if (dbExpanded.has(dbId)) {
    jobs.push(window.zshell.dbBrowse(dbId, { level: 'databases' })
      .then((r) => dbDbs.set(dbId, r.items || []))
      .catch(() => dbDbs.set(dbId, [])));
  }
  for (const key of [...dbDbExpanded]) {
    if (!key.startsWith(dbId + '|')) continue;
    const name = key.slice(dbId.length + 1);
    jobs.push(window.zshell.dbBrowse(dbId, { level: 'tables', database: name })
      .then((r) => dbTables.set(key, r.items || []))
      .catch(() => dbTables.set(key, [])));
  }
  for (const key of [...dbTblExpanded]) {
    if (!key.startsWith(dbId + '|')) continue;
    const rest = key.slice(dbId.length + 1);
    const i = rest.lastIndexOf('|');
    jobs.push(window.zshell.dbBrowse(dbId, { level: 'columns', database: rest.slice(0, i), table: rest.slice(i + 1) })
      .then((r) => dbColumns.set(key, r.items || []))
      .catch(() => dbColumns.set(key, [])));
  }
  await Promise.all(jobs);
  refreshDbs();
}

/** 展开数据库列表（首次会静默建连并拉取）；失败不缓存，收起后可重试 */
async function toggleDbNode(d) {
  if (dbExpanded.has(d.id)) {
    dbExpanded.delete(d.id);
    collapseThenRefresh(d.id);
    return;
  }
  dbExpanded.add(d.id);
  if (!dbDbs.has(d.id)) {
    refreshDbs(); // 先显示"加载中"
    try {
      const r = await window.zshell.dbBrowse(d.id, { level: 'databases' });
      dbDbs.set(d.id, r.items || []);
    } catch (err) {
      dbExpanded.delete(d.id); // 失败回退展开状态，不缓存空列表
      toast('读取库列表失败: ' + (err.message || err), true);
    }
  }
  _dbEnterKey = d.id; // 只有这棵子树播入场动画
  refreshDbs();
}

/** 某连接下的库列表（ES 为索引列表） */
function dbChildren(d) {
  const box = document.createElement('div');
  box.className = 'db-children';
  const list = dbDbs.get(d.id);
  if (!list) {
    box.innerHTML = '<div class="db-node hint">加载中…</div>';
    return box;
  }
  if (!list.length) {
    box.innerHTML = '<div class="db-node hint">（空）</div>';
    return box;
  }
  const isES = d.type === 'elasticsearch';
  list.forEach((name) => {
    const key = d.id + '|' + name;
    const expanded = dbDbExpanded.has(key);
    const node = document.createElement('div');
    node.className = 'db-node db-db';
    node.innerHTML = `${isES ? '' : `<span class="db-chev">${icon(expanded ? 'chevDown' : 'chevRight', 9)}</span>`}
      <span class="db-node-name" title="${esc(name)}">${esc(name)}</span>`;
    node.onclick = async (e) => {
      e.stopPropagation();
      if (isES) {
        const tab = await openDbTab(d.id);
        if (tab) tab.setRest('GET', '/' + encodeURIComponent(name) + '/_search');
        return;
      }
      if (e.target.closest('.db-chev')) return; // chev 单独处理（只展开，不切库）
      // 点库名：切到该库（复用已开的标签页，不动已有内容）并展开表列表
      const tab = await openDbTab(d.id);
      if (tab) tab.useDatabase(name);
      toggleDbDatabase(d, name);
    };
    if (!isES) {
      node.querySelector('.db-chev').onclick = async (e) => {
        e.stopPropagation();
        toggleDbDatabase(d, name);
      };
      if (expanded) {
        const tables = dbTables.get(key);
        const tblBox = document.createElement('div');
        tblBox.className = 'db-children';
        tblBox.dataset.dbc = key;
        if (_dbEnterKey === key) tblBox.classList.add('enter');
        if (!tables) tblBox.innerHTML = '<div class="db-node hint">加载中…</div>';
        else tables.forEach((tb) => {
          const ckey = key + '|' + tb;
          const cexp = dbTblExpanded.has(ckey);
          const cols = dbColumns.get(ckey);
          const tn = document.createElement('div');
          tn.className = 'db-node db-table';
          tn.innerHTML = `<span class="db-chev">${icon(cexp ? 'chevDown' : 'chevRight', 9)}</span>
            <span class="db-node-name" title="${esc(tb)}">${esc(tb)}</span>`;
          tn.onclick = async (e2) => {
            e2.stopPropagation();
            if (e2.target.closest('.db-chev')) return; // chev 只展开字段
            // 点表名：切库 + 填入查询（不执行），并展开字段列表
            const tab = await openDbTab(d.id);
            if (tab) {
              if (tab.currentDb !== name) await tab.useDatabase(name);
              tab.setQuery(d.type === 'oracle'
                ? `SELECT * FROM "${tb}" WHERE ROWNUM <= 100;`
                : 'SELECT * FROM `' + tb.replace(/`/g, '``') + '` LIMIT 100;');
            }
            toggleDbTable(d, name, tb);
          };
          tn.querySelector('.db-chev').onclick = (e2) => {
            e2.stopPropagation();
            toggleDbTable(d, name, tb);
          };
          tblBox.appendChild(tn);
          if (cexp) tblBox.appendChild(dbColBox(d, ckey, cols));
        });
        box.append(node, tblBox);
        return; // 该库节点带表列表，跳过默认 append
      }
    }
    box.appendChild(node);
  });
  return box;
}

/** 展开某库的表列表 */
async function toggleDbDatabase(d, name) {
  const key = d.id + '|' + name;
  if (dbDbExpanded.has(key)) {
    dbDbExpanded.delete(key);
    collapseThenRefresh(key);
    return;
  }
  dbDbExpanded.add(key);
  if (!dbTables.has(key)) {
    refreshDbs();
    try {
      const r = await window.zshell.dbBrowse(d.id, { level: 'tables', database: name });
      dbTables.set(key, r.items || []);
    } catch (err) {
      dbDbExpanded.delete(key); // 失败回退，不缓存空列表
      toast('读取表列表失败: ' + (err.message || err), true);
    }
  }
  _dbEnterKey = key;
  refreshDbs();
}

/** 字段列表节点（字段名 + 括号类型长度；点击把字段名插入编辑器光标处） */
function dbColBox(d, ckey, cols) {
  const colBox = document.createElement('div');
  colBox.className = 'db-children db-cols';
  colBox.dataset.dbc = ckey;
  if (_dbEnterKey === ckey) colBox.classList.add('enter');
  if (!cols) {
    colBox.innerHTML = '<div class="db-node hint">加载中…</div>';
    return colBox;
  }
  if (!cols.length) {
    colBox.innerHTML = '<div class="db-node hint">（无字段）</div>';
    return colBox;
  }
  cols.forEach((c) => {
    const cn = document.createElement('div');
    cn.className = 'db-node db-col';
    cn.innerHTML = `<span class="db-node-name" title="${esc(c.name)}">${esc(c.name)}</span>
      <span class="db-col-type">(${esc(c.type || '')})</span>`;
    cn.onclick = async (e3) => {
      e3.stopPropagation();
      const tab = await openDbTab(d.id);
      if (tab) tab.insertAtCursor(c.name);
    };
    colBox.appendChild(cn);
  });
  return colBox;
}

/** 展开某表的字段列表 */
async function toggleDbTable(d, dbName, tb) {
  const ckey = d.id + '|' + dbName + '|' + tb;
  if (dbTblExpanded.has(ckey)) {
    dbTblExpanded.delete(ckey);
    collapseThenRefresh(ckey);
    return;
  }
  dbTblExpanded.add(ckey);
  if (!dbColumns.has(ckey)) {
    refreshDbs();
    try {
      const r = await window.zshell.dbBrowse(d.id, { level: 'columns', database: dbName, table: tb });
      dbColumns.set(ckey, r.items || []);
    } catch (err) {
      dbTblExpanded.delete(ckey); // 失败回退，不缓存空列表
      toast('读取字段失败: ' + (err.message || err), true);
    }
  }
  _dbEnterKey = ckey;
  refreshDbs();
}

/* ---------- 新建/编辑弹窗 ---------- */
const dbModal = document.getElementById('db-modal');
const dbForm = document.getElementById('db-form');
const dbTypeSel = document.getElementById('db-type');

function dbTypeChanged() {
  const t = DB_TYPES[dbTypeSel.value] || DB_TYPES.mysql;
  if (!dbForm.id.value) dbForm.port.value = t.port; // 新建时端口跟随类型
  const row = document.getElementById('db-dbname-row');
  if (t.dbLabel) {
    row.classList.remove('hidden');
    document.getElementById('db-dbname-label').textContent = t.dbLabel;
    dbForm.database.placeholder = t.placeholder || '可选';
  } else {
    row.classList.add('hidden');
  }
  document.getElementById('db-usessl-wrap').classList.toggle('hidden', dbTypeSel.value !== 'elasticsearch');
  if (t.unsupported) toast('Aerospike 客户端为原生模块，当前版本暂不支持连接');
}
dbTypeSel.onchange = dbTypeChanged;

async function openDbModal(db, presetFolderId) {
  dbForm.reset();
  _esPlainWarned = false;
  document.getElementById('db-modal-title').textContent = db ? '编辑数据库连接' : '新建数据库连接';
  // 填充分组下拉
  const sel = dbForm.folderId;
  sel.innerHTML = '<option value="">（不分组）</option>' +
    _dbFoldersCache.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
  dbForm.id.value = db ? db.id : '';
  if (db) {
    dbForm.name.value = db.name || '';
    dbTypeSel.value = db.type;
    dbForm.host.value = db.host || '';
    dbForm.port.value = db.port;
    dbForm.username.value = db.username || '';
    dbForm.database.value = db.database || '';
    dbForm.useSSL.checked = !!db.useSSL;
    sel.value = db.folderId || '';
    dbForm.password.placeholder = '留空保持原密码';
    try {
      const sec = await window.zshell.getDbSecret(db.id);
      if (sec) dbForm.password.value = sec.password || '';
    } catch { /* ignore */ }
  } else {
    dbForm.password.placeholder = '';
  }
  dbTypeChanged();
  if (presetFolderId) sel.value = presetFolderId;
  dbModal.classList.remove('hidden');
}
document.getElementById('db-cancel').onclick = () => dbModal.classList.add('hidden');

function dbFormValue() {
  return {
    id: dbForm.id.value || '',
    name: dbForm.name.value.trim(),
    type: dbTypeSel.value,
    host: dbForm.host.value.trim(),
    port: parseInt(dbForm.port.value, 10) || (DB_TYPES[dbTypeSel.value] || {}).port || 3306,
    username: dbForm.username.value.trim(),
    password: dbForm.password.value,
    database: dbForm.database.value.trim(),
    useSSL: dbForm.useSSL.checked,
    folderId: dbForm.folderId.value || ''
  };
}

let _esPlainWarned = false; // ES 未开 HTTPS 且填了账号密码：每次打开弹窗只提醒一次

function warnPlainEs(cfg) {
  if (cfg.type === 'elasticsearch' && !cfg.useSSL && (cfg.username || cfg.password) && !_esPlainWarned) {
    _esPlainWarned = true;
    toast('提示：未勾选 HTTPS，ES 账号密码将以明文过网络', true);
  }
}

document.getElementById('db-test').onclick = async () => {
  const cfg = dbFormValue();
  if (!cfg.host) { toast('请填写主机地址', true); return; }
  warnPlainEs(cfg);
  const btn = document.getElementById('db-test');
  btn.disabled = true; btn.textContent = '测试中…';
  try {
    const info = await window.zshell.dbTest(cfg);
    toast('连接成功' + (info && info.version ? ' · ' + info.version : ''));
  } catch (err) {
    toast('连接失败: ' + (err.message || err), true);
  } finally {
    btn.disabled = false; btn.textContent = '测试连接';
  }
};

dbForm.onsubmit = async (e) => {
  e.preventDefault();
  const cfg = dbFormValue();
  warnPlainEs(cfg);
  if (!cfg.name) cfg.name = `${(DB_TYPES[cfg.type] || {}).label || cfg.type} ${cfg.host}`;
  await window.zshell.saveDb(cfg);
  dbModal.classList.add('hidden');
  refreshDbs();
};

/** 数据库视图的 ＋ 下拉项（由 app.js 的卡片头部 ＋ 按钮调用） */
function dbAddMenuItems() {
  return [
    { label: '新建数据库连接', action: () => openDbModal(null) },
    { label: '新建分组', action: async () => {
        const name = await zprompt('新建分组', '');
        if (name && name.trim()) {
          await window.zshell.dbSaveFolder({ name: name.trim() });
          refreshDbs();
        }
      } }
  ];
}

/* ---------- 打开查询标签页 ---------- */
const dbConnecting = new Set(); // 连接建立期间的双击/多点直接忽略，防止开出重复标签

async function openDbTab(dbId) {
  const exist = tabs.find((t) => t.type === 'db' && t.instance.db.id === dbId);
  if (exist) { activateTab(exist.id); return exist.instance; }
  if (dbConnecting.has(dbId)) return null;
  dbConnecting.add(dbId);
  showLoading('正在连接数据库…');
  let r;
  try {
    r = await window.zshell.dbConnect(dbId);
  } catch (err) {
    hideLoading();
    toast('连接失败: ' + (err.message || err), true);
    return null;
  } finally {
    dbConnecting.delete(dbId);
  }
  hideLoading();
  const db = (await window.zshell.listDbs()).find((x) => x.id === dbId);
  dbConnected.add(dbId);
  refreshDbs();
  return new DbTab(db, r.sessionId, r.info); // 内部调用 addTab 并返回实例
}

/* ---------- 查询标签页 ---------- */

/** 把 SQL 文档按顶层分号切成语句（尊重引号/反引号/三种注释），供语句级执行定位 */
function splitSqlStatements(text) {
  const sts = [];
  let start = 0, i = 0;
  let inS = false, inD = false, inB = false; // ' " `
  let inLine = false, inBlock = false;       // -- # 注释 / /* */
  const n = text.length;
  while (i < n) {
    const c = text[i], next = i + 1 < n ? text[i + 1] : '';
    if (inLine) { if (c === '\n') inLine = false; i++; continue; }
    if (inBlock) { if (c === '*' && next === '/') { inBlock = false; i += 2; continue; } i++; continue; }
    if (inS) {
      if (c === '\\') { i += 2; continue; } // MySQL 反斜杠转义
      if (c === "'") { if (next === "'") { i += 2; continue; } inS = false; }
      i++; continue;
    }
    if (inD) { if (c === '"') { if (next === '"') { i += 2; continue; } inD = false; } i++; continue; }
    if (inB) { if (c === '`') { if (next === '`') { i += 2; continue; } inB = false; } i++; continue; }
    if (c === '-' && next === '-') { inLine = true; i += 2; continue; }
    if (c === '#') { inLine = true; i++; continue; }
    if (c === '/' && next === '*') { inBlock = true; i += 2; continue; }
    if (c === "'") { inS = true; i++; continue; }
    if (c === '"') { inD = true; i++; continue; }
    if (c === '`') { inB = true; i++; continue; }
    if (c === ';') {
      sts.push({ text: text.slice(start, i), from: start, to: i });
      start = i + 1;
    }
    i++;
  }
  if (start < n) sts.push({ text: text.slice(start), from: start, to: n });
  // 剥掉注释后为空的（纯注释片段）不算语句
  return sts.filter((s) => s.text.replace(/--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\//g, '').trim().length);
}

class DbTab {
  constructor(db, sessionId, info) {
    this.db = db;
    this.sessionId = sessionId;
    this.title = db.name;
    this.isES = db.type === 'elasticsearch';
    this.dead = false;

    this.el = document.createElement('div');
    this.el.className = 'tab-pane db-pane';
    this.el.innerHTML = this.isES ? `
      <div class="db-toolbar">
        <span class="db-conn" title="${esc(db.host)}:${db.port}">${esc((DB_TYPES[db.type] || {}).label || db.type)} ${esc(db.host)}:${db.port}</span>
        <span class="db-ver">${esc(info && info.version || '')}</span>
        <span class="db-status"></span>
        <button class="btn primary act-run">执行 (Ctrl+Enter)</button>
      </div>
      <div class="db-es-row">
        <select class="db-method">
          <option>GET</option><option>POST</option><option>PUT</option>
          <option>DELETE</option><option>HEAD</option>
        </select>
        <input class="db-path" value="/" placeholder="/_cat/indices?v" spellcheck="false">
      </div>
      <div class="db-editor es-body"></div>
      <div class="db-result"></div>`
    : `
      <div class="db-toolbar">
        <span class="db-conn" title="${esc(db.host)}:${db.port}">${esc((DB_TYPES[db.type] || {}).label || db.type)} ${esc(db.host)}:${db.port}</span>
        <span class="db-cur"></span>
        <span class="db-ver">${esc(info && info.version || '')}</span>
        <span class="db-status"></span>
        <button class="btn primary act-run" title="有选中时只执行选中；也可点语句前的 ▶ 单独执行；都没有则执行全部">执行 (Ctrl+Enter)</button>
      </div>
      <div class="db-editor"></div>
      <div class="db-result"></div>`;

    this.currentDb = null;

    this.statusEl = this.el.querySelector('.db-status');
    this.resultEl = this.el.querySelector('.db-result');
    this.runBtn = this.el.querySelector('.act-run');

    const sample = this.isES ? '{\n  "query": { "match_all": {} }\n}'
      : (db.type === 'oracle' ? 'SELECT 1 FROM DUAL;' : 'SELECT VERSION();');
    this.cm = CodeMirror(this.el.querySelector('.db-editor'), {
      value: sample,
      mode: this.isES ? { name: 'javascript', json: true } : 'text/x-sql',
      theme: 'material-darker',
      lineNumbers: true,
      indentUnit: 2,
      // SQL 模式多一个语句执行按钮列（每条语句首行放 ▶）
      gutters: this.isES ? ['CodeMirror-linenumbers'] : ['CodeMirror-linenumbers', 'db-run-gutter'],
      extraKeys: {
        'Ctrl-Enter': () => this.run(),
        'Cmd-Enter': () => this.run(),
        // 手动触发补全（自动触发见 keyup）
        'Ctrl-Space': (cm) => cm.showHint({ hint: CodeMirror.hint.sql, completeSingle: false })
      }
    });
    if (!this.isES) {
      // 输入单词字符时自动弹出 SQL 补全（关键词 + 当前库的表名）
      this.cm.on('keyup', (cm, e) => {
        if (cm.state.completionActive) return;
        if (!/^[a-zA-Z_]$/.test(e.key)) return;
        cm.showHint({ hint: CodeMirror.hint.sql, completeSingle: false });
      });
      this._updateHints();
      // 语句 ▶ 按钮：文档变化后重算语句边界（去抖，避免每次按键全量重画）
      this._mkTimer = null;
      this.cm.on('change', () => {
        clearTimeout(this._mkTimer);
        this._mkTimer = setTimeout(() => this._updateRunMarkers(), 150);
      });
      this._updateRunMarkers();
    }
    this.runBtn.onclick = () => this.run();
    addTab('db', this);
  }

  /** 每条语句首行的 gutter 里放一个 ▶，点击单独执行该语句 */
  _updateRunMarkers() {
    const cm = this.cm;
    cm.clearGutter('db-run-gutter');
    splitSqlStatements(cm.getValue()).forEach((s) => {
      const m = /\S/.exec(s.text);
      const pos = cm.posFromIndex(s.from + (m ? m.index : 0));
      const el = document.createElement('div');
      el.className = 'db-run-btn';
      el.textContent = '▶';
      el.title = '执行此语句';
      el.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.run(s.text.trim().replace(/;\s*$/, ''));
      };
      cm.setGutterMarker(pos.line, 'db-run-gutter', el);
    });
  }

  setStatus(text, isError) {
    this.statusEl.textContent = text || '';
    this.statusEl.classList.toggle('error', !!isError);
  }

  /** 侧栏点表时填入查询（只填不执行，由用户手动运行） */
  setQuery(sql) {
    if (this.isES) return;
    this.cm.setValue(sql);
    this.cm.focus();
    this.cm.setCursor({ line: this.cm.lineCount(), ch: 0 });
  }

  /** 侧栏点 ES 索引时填入 REST 请求 */
  setRest(method, path) {
    if (!this.isES) return;
    this.el.querySelector('.db-method').value = method;
    this.el.querySelector('.db-path').value = path;
    this.cm.focus();
  }

  /** 侧栏点字段名时，插入到编辑器光标处（自动补空格，避免粘连成 NOSELECT） */
  insertAtCursor(text) {
    if (this.isES) return;
    const cm = this.cm;
    const cur = cm.getCursor();
    const line = cm.getLine(cur.line) || '';
    const before = cur.ch > 0 ? line.charAt(cur.ch - 1) : '';
    const after = line.charAt(cur.ch) || '';
    const padL = before && /[\w`]/.test(before) ? ' ' : '';
    const padR = after && /[\w`]/.test(after) ? ' ' : '';
    cm.replaceSelection(padL + text + padR);
    cm.focus();
  }

  /** 切换当前库（mysql: USE / oracle: ALTER SESSION SET CURRENT_SCHEMA），不覆盖已有结果 */
  async useDatabase(name) {
    if (this.isES || this.dead) return;
    // Doris 多集群下库名可能带 default_cluster: 前缀，USE 只接受纯库名
    const dbName = this.db.type === 'oracle' ? String(name) : String(name).split(':').pop();
    const sql = this.db.type === 'oracle'
      ? `ALTER SESSION SET CURRENT_SCHEMA = "${dbName.replace(/"/g, '""')}"`
      : 'USE `' + dbName.replace(/`/g, '``') + '`';
    this.setStatus('切换到 ' + dbName + '…');
    try {
      await window.zshell.dbRun(this.sessionId, { sql });
      this.currentDb = dbName;
      const cur = this.el.querySelector('.db-cur');
      if (cur) cur.textContent = '▸ ' + name;
      this._updateHints();
      this.setStatus('已切换到 ' + name);
    } catch (err) {
      this.setStatus('切换失败', true);
      this.renderError(err.message || String(err));
    }
  }

  /** 把当前库的表名喂给 SQL 补全 */
  _updateHints() {
    if (this.isES) return;
    const tables = {};
    const key = this.db.id + '|' + this.currentDb;
    (dbTables.get(key) || []).forEach((t) => (tables[t] = []));
    this.cm.setOption('hintOptions', { tables, completeSingle: false });
  }

  /** 执行前的本地格式预检：括号/引号未闭合直接拦截提示，不打到服务器 */
  _precheck(sql) {
    let paren = 0, inS = false, inD = false, inB = false;
    for (let i = 0; i < sql.length; i++) {
      const c = sql[i];
      const prev = i > 0 ? sql[i - 1] : '';
      if (!inD && !inB && c === "'" && prev !== '\\') inS = !inS;
      else if (!inS && !inB && c === '"') inD = !inD;
      else if (!inS && !inD && c === '`') inB = !inB;
      else if (!inS && !inD && !inB) {
        if (c === '(') paren++;
        else if (c === ')') paren--;
      }
    }
    if (inS || inD || inB) return '引号未闭合';
    if (paren > 0) return '有 ' + paren + ' 个左括号未闭合';
    if (paren < 0) return '多出 ' + (-paren) + ' 个右括号';
    return null;
  }

  /** 执行。优先级：▶ 按钮传入的单条语句 > 编辑器选中内容 > 全部 */
  async run(sqlOverride) {
    if (this.dead) { toast('连接已断开，请重新打开', true); return; }
    let payload, scope = '';
    if (this.isES) {
      payload = {
        method: this.el.querySelector('.db-method').value,
        path: this.el.querySelector('.db-path').value.trim() || '/',
        body: this.cm.getValue().trim() || null
      };
    } else {
      let sql;
      if (typeof sqlOverride === 'string' && sqlOverride.trim()) {
        sql = sqlOverride;
        scope = '（单条）';
      } else {
        const sel = this.cm.getSelection().trim();
        if (sel) {
          sql = sel;
          scope = '（选中）';
        } else {
          sql = this.cm.getValue();
        }
      }
      const bad = this._precheck(sql);
      if (bad) {
        this.setStatus('格式有误', true);
        this.renderError('SQL 格式检查未通过：' + bad + '。请修正后再执行。');
        return;
      }
      payload = { sql };
    }
    this.runBtn.disabled = true;
    this.setStatus('执行中…' + scope);
    try {
      const res = await window.zshell.dbRun(this.sessionId, payload);
      this.setStatus(`${res.ms} ms${scope}`);
      this.isES ? this.renderRest(res) : this.renderSql(res);
      // DDL 执行成功 → 自动刷新侧栏树（新建表/加字段立即可见）
      if (!this.isES && /(^|\s)(CREATE|ALTER|DROP|RENAME|TRUNCATE|COMMENT)\b/i.test(payload.sql || '')) {
        dbReloadExpanded(this.db.id);
      }
    } catch (err) {
      const msg = err.message || String(err);
      this.setStatus('失败', true);
      if (/不存在或已断开/.test(msg)) { this.dead = true; dbConnected.delete(this.db.id); refreshDbs(); }
      this.renderError(msg);
    } finally {
      this.runBtn.disabled = false;
    }
  }

  renderError(msg) {
    this.resultEl.innerHTML = `<div class="db-error">${esc(msg)}</div>`;
  }

  /* SQL 结果：一个或多个结果集 */
  renderSql(res) {
    this.resultEl.innerHTML = '';
    res.results.forEach((set, i) => {
      const box = document.createElement('div');
      box.className = 'db-result-set';
      if (!set.columns || !set.columns.length) {
        box.innerHTML = `<div class="db-set-head">语句 ${i + 1} · 影响 ${set.affectedRows} 行${set.info ? ' · ' + esc(set.info) : ''}</div>`;
        this.resultEl.appendChild(box);
        return;
      }
      const head = document.createElement('div');
      head.className = 'db-set-head';
      head.textContent = `结果 ${i + 1} · ${set.rows.length} 行${set.truncated ? '（超过 1000 行已截断）' : ''}`;
      const wrap = document.createElement('div');
      wrap.className = 'db-grid-wrap';
      const table = document.createElement('table');
      table.className = 'db-grid';
      table.innerHTML = '<thead><tr>' +
        set.columns.map((c) => `<th>${esc(c)}</th>`).join('') +
        '</tr></thead><tbody>' +
        set.rows.map((r) => '<tr>' +
          r.map((v) => `<td>${v === null ? '<i class="null">NULL</i>' : esc(v)}</td>`).join('') +
          '</tr>').join('') +
        '</tbody>';
      wrap.appendChild(table);
      box.append(head, wrap);
      this.resultEl.appendChild(box);
    });
  }

  /* ES REST 结果：状态码 + JSON（超 20MB 主进程已截断） */
  renderRest(res) {
    const pretty = typeof res.body === 'string' ? res.body : JSON.stringify(res.body, null, 2);
    this.resultEl.innerHTML =
      `<div class="db-set-head">HTTP ${res.status}${res.truncated ? ' · 响应超过 20MB 已截断' : ''}</div><pre class="db-json">${esc(pretty)}</pre>`;
  }

  activate() {
    setTimeout(() => { this.cm.refresh(); this.cm.focus(); }, 0);
  }

  destroy() {
    this.dead = true;
    dbConnected.delete(this.db.id);
    window.zshell.dbClose(this.sessionId);
    refreshDbs();
    this.el.remove();
  }
}

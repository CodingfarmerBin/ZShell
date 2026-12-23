/* 数据库连接配置存储：data/dbs.json，密码 safeStorage 加密（同 hosts.json 模式） */
const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');
const config = require('./config');

let file;
let data = { folders: [], dbs: [] }; // folders:[{id,name}] dbs:[{...,folderId}]

function init() {
  const dir = config.getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'dbs.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) {
      // v1 格式（无分组）：直接迁移
      data = { folders: [], dbs: parsed };
      persist();
    } else if (parsed && Array.isArray(parsed.dbs)) {
      data = { folders: parsed.folders || [], dbs: parsed.dbs };
    }
  } catch {
    data = { folders: [], dbs: [] };
  }
}

function persist() {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function encrypt(plain) {
  if (!plain) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(plain).toString('base64');
    }
  } catch { /* fallthrough */ }
  return 'plain:' + plain;
}

function decrypt(stored) {
  if (!stored) return '';
  if (stored.startsWith('enc:')) {
    try { return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64')); }
    catch { return ''; }
  }
  if (stored.startsWith('plain:')) return stored.slice(6);
  return stored;
}

const DEFAULT_PORT = { mysql: 3306, oceanbase: 2881, oracle: 1521, elasticsearch: 9200, aerospike: 3000 };

function list() {
  return data.dbs.map(({ password, ...rest }) => rest);
}

/* ---------- 分组 ---------- */
function listFolders() { return data.folders; }

function saveFolder(folder) {
  if (folder.id) {
    const f = data.folders.find((x) => x.id === folder.id);
    if (f) { f.name = (folder.name || '').trim() || f.name; persist(); return f.id; }
    return null;
  }
  const id = 'df_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  data.folders.push({ id, name: (folder.name || '').trim() || '新建分组' });
  persist();
  return id;
}

function deleteFolder(id) {
  data.folders = data.folders.filter((f) => f.id !== id);
  data.dbs.forEach((d) => { if (d.folderId === id) d.folderId = ''; });
  persist();
}

/** 解密后的完整配置（仅主进程内部使用） */
function get(id) {
  const d = data.dbs.find((x) => x.id === id);
  if (!d) return null;
  return { ...d, password: decrypt(d.password) };
}

function save(db) {
  if (db.id) {
    const i = data.dbs.findIndex((x) => x.id === db.id);
    if (i >= 0) {
      const old = data.dbs[i];
      data.dbs[i] = {
        ...old,
        ...db,
        password: db.password ? encrypt(db.password) : old.password
      };
      persist();
      return data.dbs[i].id;
    }
  }
  const id = 'db_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  data.dbs.push({
    id,
    name: db.name || `${db.type} ${db.host}`,
    type: db.type || 'mysql',
    host: db.host,
    port: db.port || DEFAULT_PORT[db.type] || 3306,
    username: db.username || '',
    password: encrypt(db.password || ''),
    database: db.database || '',
    useSSL: !!db.useSSL,
    folderId: db.folderId || ''
  });
  persist();
  return id;
}

function remove(id) {
  data.dbs = data.dbs.filter((x) => x.id !== id);
  persist();
}

module.exports = { init, listFolders, saveFolder, deleteFolder, list, get, save, remove, DEFAULT_PORT };

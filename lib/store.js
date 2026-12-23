const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');
const config = require('./config');

let file;
let data = { folders: [], hosts: [] }; // folders: [{id,name}], hosts: [{...,folderId}]

function init() {
  const dir = config.getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'hosts.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) {
      // v1 格式（无文件夹）：按 group 字段迁移成文件夹
      data = migrateV1(parsed);
      persist();
    } else if (parsed && Array.isArray(parsed.hosts)) {
      data = { folders: parsed.folders || [], hosts: parsed.hosts };
    }
  } catch {
    data = { folders: [], hosts: [] };
  }
}

function migrateV1(hosts) {
  const folders = [];
  const map = new Map(); // groupName -> folderId
  hosts.forEach((h) => {
    const g = (h.group || '').trim();
    if (g && !map.has(g)) {
      const id = 'f_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      map.set(g, id);
      folders.push({ id, name: g });
    }
  });
  return {
    folders,
    hosts: hosts.map((h) => {
      const { group, ...rest } = h;
      return { ...rest, folderId: map.get((group || '').trim()) || '' };
    })
  };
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
    try {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
    } catch {
      return '';
    }
  }
  if (stored.startsWith('plain:')) return stored.slice(6);
  return stored;
}

/* ---------- 文件夹 ---------- */
function listFolders() { return data.folders; }

function saveFolder(folder) {
  if (folder.id) {
    const f = data.folders.find((x) => x.id === folder.id);
    if (f) { f.name = (folder.name || '').trim() || f.name; persist(); return f.id; }
    return null;
  }
  const id = 'f_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  data.folders.push({ id, name: (folder.name || '').trim() || '新建分组' });
  persist();
  return id;
}

function deleteFolder(id) {
  data.folders = data.folders.filter((f) => f.id !== id);
  // 组内主机移到未分组
  data.hosts.forEach((h) => { if (h.folderId === id) h.folderId = ''; });
  persist();
}

/* ---------- 主机 ---------- */
function get(id) {
  const h = data.hosts.find((x) => x.id === id);
  if (!h) return null;
  return { ...h, password: decrypt(h.password), passphrase: decrypt(h.passphrase) };
}

function list() {
  return data.hosts.map(({ password, passphrase, ...rest }) => rest);
}

function save(host) {
  if (host.id) {
    const i = data.hosts.findIndex((x) => x.id === host.id);
    if (i >= 0) {
      const old = data.hosts[i];
      data.hosts[i] = {
        ...host,
        password: host.password ? encrypt(host.password) : old.password,
        passphrase: host.passphrase ? encrypt(host.passphrase) : old.passphrase
      };
      persist();
      return data.hosts[i].id;
    }
  }
  const id = 'h_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const entry = {
    id,
    name: host.name || `${host.username}@${host.host}`,
    folderId: host.folderId || '',
    protocol: host.protocol || 'ssh',
    host: host.host,
    port: host.port || 22,
    username: host.username,
    authType: host.authType || 'password',
    password: encrypt(host.password || ''),
    privateKeyPath: host.privateKeyPath || '',
    passphrase: encrypt(host.passphrase || '')
  };
  data.hosts.push(entry);
  persist();
  return id;
}

function remove(id) {
  data.hosts = data.hosts.filter((x) => x.id !== id);
  persist();
}

/* ---------- 导入导出 ---------- */
function exportAll(plainPasswords) {
  return {
    folders: data.folders,
    hosts: data.hosts.map((h) => ({
      ...h,
      password: plainPasswords ? decrypt(h.password) : undefined,
      passphrase: plainPasswords ? decrypt(h.passphrase) : undefined
    }))
  };
}

function importAll(parsed) {
  // 支持：{folders, hosts} 或旧版 [hosts]
  let folders = [], hosts = [];
  if (Array.isArray(parsed)) hosts = parsed;
  else { folders = parsed.folders || []; hosts = parsed.hosts || []; }
  folders.forEach((f) => {
    if (f && f.name && !data.folders.find((x) => x.name === f.name)) {
      data.folders.push({ id: f.id && !data.folders.find((x) => x.id === f.id) ? f.id : 'f_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: f.name });
    }
  });
  let count = 0;
  hosts.forEach((h) => {
    if (!h || !h.host) return;
    // 同 host+port+username 视为重复，跳过（同一文件导两次主机不会翻倍）
    const dup = data.hosts.find((x) =>
      x.host === h.host
      && (h.port || (h.protocol === 'telnet' ? 23 : 22)) === (x.port || 22)
      && (h.username || 'root') === (x.username || 'root'));
    if (dup) return;
    const id = 'h_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    data.hosts.push({
      id,
      name: h.name || `${h.username || 'user'}@${h.host}`,
      folderId: h.folderId && data.folders.find((f) => f.id === h.folderId) ? h.folderId : '',
      protocol: h.protocol || 'ssh',
      host: h.host,
      port: h.port || (h.protocol === 'telnet' ? 23 : 22),
      username: h.username || 'root',
      authType: h.authType || 'password',
      password: encrypt(h.password || ''),
      privateKeyPath: h.privateKeyPath || '',
      passphrase: encrypt(h.passphrase || '')
    });
    count++;
  });
  persist();
  return count;
}

module.exports = { init, listFolders, saveFolder, deleteFolder, list, get, save, remove, exportAll, importAll };

/* Kafka 连接配置存储：data/kafkas.json，敏感字段 safeStorage 加密（同 dbs.js 模式） */
const fs = require('fs');
const path = require('path');
const config = require('./config');

let safeStorage = null;
try { safeStorage = require('electron').safeStorage; } catch { /* 非 Electron 环境（语法/单测） */ }

let file;
let data = { folders: [], clusters: [] }; // folders:[{id,name}] clusters:[{...,folderId}]

const SECRET_FIELDS = ['password', 'oauthToken'];
const AUTH_TYPES = ['none', 'sasl_plain', 'scram_sha_256', 'scram_sha_512', 'gssapi', 'oauthbearer'];

function init() {
  const dir = config.getDataDir();
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'kafkas.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) {
      data = { folders: [], clusters: parsed };
      persist();
    } else if (parsed && Array.isArray(parsed.clusters)) {
      data = { folders: parsed.folders || [], clusters: parsed.clusters };
    }
  } catch {
    data = { folders: [], clusters: [] };
  }
}

function persist() {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function encrypt(plain) {
  if (!plain) return '';
  try {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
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

function scrub(c) {
  const out = { ...c };
  SECRET_FIELDS.forEach((k) => delete out[k]);
  return out;
}

function list() { return data.clusters.map(scrub); }
function listFolders() { return data.folders; }

function saveFolder(folder) {
  if (folder.id) {
    const f = data.folders.find((x) => x.id === folder.id);
    if (f) { f.name = (folder.name || '').trim() || f.name; persist(); return f.id; }
    return null;
  }
  const id = 'kf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  data.folders.push({ id, name: (folder.name || '').trim() || '新建分组' });
  persist();
  return id;
}

function deleteFolder(id) {
  data.folders = data.folders.filter((f) => f.id !== id);
  data.clusters.forEach((c) => { if (c.folderId === id) c.folderId = ''; });
  persist();
}

/** 解密后的完整配置（仅主进程内部使用） */
function get(id) {
  const c = data.clusters.find((x) => x.id === id);
  if (!c) return null;
  const out = { ...c };
  SECRET_FIELDS.forEach((k) => { out[k] = decrypt(c[k]); });
  return out;
}

function save(cluster) {
  const clean = {
    name: (cluster.name || '').trim() || cluster.brokers || 'Kafka 集群',
    brokers: (cluster.brokers || '').trim(),
    authType: AUTH_TYPES.includes(cluster.authType) ? cluster.authType : 'none',
    username: cluster.username || '',
    password: cluster.password || '',
    oauthToken: cluster.oauthToken || '',
    ssl: !!cluster.ssl,
    caPath: cluster.caPath || '',
    certPath: cluster.certPath || '',
    keyPath: cluster.keyPath || '',
    saslMechanism: cluster.saslMechanism || '',
    gssapiServiceName: cluster.gssapiServiceName || 'kafka',
    clientId: cluster.clientId || 'zshell',
    folderId: cluster.folderId || '',
    readOnly: !!cluster.readOnly
  };
  if (cluster.id) {
    const i = data.clusters.findIndex((x) => x.id === cluster.id);
    if (i >= 0) {
      const old = data.clusters[i];
      const merged = { ...old, ...clean };
      // 留空 = 保持原密钥
      SECRET_FIELDS.forEach((k) => {
        merged[k] = clean[k] ? encrypt(clean[k]) : old[k] || '';
      });
      data.clusters[i] = merged;
      persist();
      return merged.id;
    }
  }
  const id = 'kf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  data.clusters.push({
    id, ...clean,
    password: encrypt(clean.password),
    oauthToken: encrypt(clean.oauthToken)
  });
  persist();
  return id;
}

function remove(id) {
  data.clusters = data.clusters.filter((x) => x.id !== id);
  persist();
}

module.exports = { init, listFolders, saveFolder, deleteFolder, list, get, save, remove, AUTH_TYPES };

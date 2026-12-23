/* SSH 主机密钥指纹库（TOFU：首次连接记录，之后校验）
 * data/known_hosts.json → { "host:port": { fp: "SHA256:xxxx...", at: 时间戳 } }
 * 指纹不匹配说明服务器换了密钥或存在中间人，拒绝连接并给出处理指引。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

let file;
let data = {};

function init() {
  fs.mkdirSync(config.getDataDir(), { recursive: true });
  file = path.join(config.getDataDir(), 'known_hosts.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch {
    data = {};
  }
}

function persist() {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch { /* 只读目录等场景不致命 */ }
}

const keyOf = (host, port) => `${host}:${port || 22}`;

function fingerprint(keyBuf) {
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '');
}

/** 已记录且匹配 → null；未记录 → 记录并返回 null；不匹配 → Error（含两个指纹） */
function verify(host, port, keyBuf) {
  const k = keyOf(host, port);
  const fp = fingerprint(keyBuf);
  const known = data[k];
  if (!known || !known.fp) {
    data[k] = { fp, at: Date.now() };
    persist();
    return null; // 首次连接：信任并记录
  }
  if (known.fp === fp) return null;
  return new Error(
    `主机 ${k} 的密钥指纹与上次记录不一致，已拒绝连接（可能存在中间人攻击，也可能服务器重装/换了密钥）。\n` +
    `  记录: ${known.fp}\n  本次: ${fp}\n` +
    `确认安全的话，删除数据目录下 known_hosts.json 中 "${k}" 这一行后重试。`
  );
}

module.exports = { init, verify };

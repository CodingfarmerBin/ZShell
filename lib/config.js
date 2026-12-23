const fs = require('fs');
const path = require('path');
const { app } = require('electron');

/**
 * 全局配置（自身必须独立于数据目录，否则改了路径就找不到配置）
 * userData/config.json → { dataDir: "自定义数据目录" }
 */
function cfgFile() {
  return path.join(app.getPath('userData'), 'config.json');
}
function readCfg() {
  try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')); } catch { return {}; }
}
function defaultDir() {
  return path.join(app.getPath('userData'), 'data');
}
/** 生效的数据目录（自定义路径失效时自动回退默认） */
function getDataDir() {
  const c = readCfg();
  if (c.dataDir && fs.existsSync(c.dataDir)) return c.dataDir;
  return defaultDir();
}
function isCustom() {
  return !!readCfg().dataDir;
}
function setDataDir(p) {
  fs.writeFileSync(cfgFile(), JSON.stringify({ dataDir: p }, null, 2), 'utf8');
}
module.exports = { getDataDir, setDataDir, isCustom, defaultDir };

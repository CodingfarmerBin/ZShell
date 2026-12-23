/* 在 Electron 主进程里实测 aerospike 原生模块能否加载 */
try {
  const as = require('aerospike');
  console.log('LOAD_OK', 'client=', typeof as.Client, 'version=', as.version || '?');
} catch (e) {
  console.log('LOAD_FAIL:', e.message);
} finally {
  process.exit(0);
}

/* 数据库连接管理器
 * - mysql / oceanbase：mysql2（OceanBase MySQL 租户兼容 MySQL 协议）
 * - oracle：oracledb 6.x 瘦模式（纯 JS，无需安装 Oracle Client）
 * - elasticsearch：原生 http/https 直连 REST（自签证书放行）
 * - aerospike：官方客户端为原生模块，未编译前明确报"暂不支持"
 */
const http = require('http');
const https = require('https');
const dbs = require('./dbs');

const sessions = new Map(); // sessionId -> {id, type, cfg, conn, es}
const browseCfg = new Map(); // cfgId -> sessionId（侧栏浏览共享的连接）
let seq = 0;

const ROW_CAP = 1000; // 返回给界面的最大行数

function lazy(name) {
  try { return require(name); } catch (e) { return { __loadError: e }; }
}

/** 剥离 Doris 集群前缀（default_cluster:ent19_dfp_mpp → ent19_dfp_mpp）。
 *  Doris 2.0+ 的 SHOW DATABASES / 连接配置里可能返回 "cluster:db" 形式，
 *  但 USE / SHOW TABLES FROM 只接受纯库名，带前缀会报 Unknown database。
 *  MySQL/Doris 库名不含冒号，按第一个 ':' 拆分是安全的。 */
function plainDb(name) {
  const s = String(name == null ? '' : name).trim();
  const i = s.indexOf(':');
  return (i > 0 ? s.slice(i + 1) : s).trim();
}

/** 带超时的 Promise。onLate：超时先到后，底层操作若最终仍成功，用其收尾（关闭连接）防泄漏 */
function withTimeout(promise, ms, label, onLate) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${label}超时（${ms / 1000}s）`)), ms);
  });
  const raced = Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  if (onLate) raced.catch(() => { promise.then(onLate, () => {}); });
  return raced;
}

/* ---------- 值序列化（BigInt/Buffer/Date → 可展示文本） ---------- */
function cell(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return '0x' + v.toString('hex').slice(0, 64);
  if (v instanceof Date) return v.toISOString().replace('T', ' ').slice(0, 19);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/* ---------- 连接 ---------- */
async function connect(cfg) {
  const sessionId = `dbs_${cfg.id}_${++seq}`;
  const entry = { id: cfg.id, type: cfg.type, cfg, conn: null, es: null };
  sessions.set(sessionId, entry);
  try {
    const info = await open(entry);
    return { sessionId, info };
  } catch (err) {
    sessions.delete(sessionId);
    throw err;
  }
}

async function open(entry) {
  const { type, cfg } = entry;
  if (type === 'mysql' || type === 'oceanbase') {
    const mysql = lazy('mysql2/promise');
    if (mysql.__loadError) throw new Error('mysql2 驱动未安装: ' + mysql.__loadError.message);
    entry.driver = mysql;
    const connP = mysql.createConnection({
      host: cfg.host,
      port: cfg.port,
      user: cfg.username,
      password: cfg.password,
      database: plainDb(cfg.database) || undefined,
      connectTimeout: 8000,
      multipleStatements: true,
      dateStrings: true
    });
    entry.conn = await withTimeout(connP, 12000, '连接数据库', (c) => c.end().catch(() => {}));
    const [rows] = await entry.conn.query('SELECT VERSION() AS v');
    return { version: rows[0] && rows[0].v };
  }
  if (type === 'oracle') {
    const oracledb = lazy('oracledb');
    if (oracledb.__loadError) throw new Error('oracledb 驱动未安装: ' + oracledb.__loadError.message);
    entry.driver = oracledb;
    const connP = oracledb.getConnection({
      user: cfg.username,
      password: cfg.password,
      connectString: `${cfg.host}:${cfg.port}/${cfg.database || ''}`
    });
    entry.conn = await withTimeout(connP, 12000, '连接数据库', (c) => c.close().catch(() => {}));
    try {
      const r = await entry.conn.execute('SELECT BANNER FROM V$VERSION WHERE ROWNUM = 1');
      return { version: r.rows[0] && r.rows[0][0] };
    } catch { return { version: 'connected' }; }
  }
  if (type === 'elasticsearch') {
    entry.es = {
      base: `${cfg.useSSL ? 'https' : 'http'}://${cfg.host}:${cfg.port}`,
      auth: cfg.username ? 'Basic ' + Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64') : ''
    };
    const r = await withTimeout(rest(entry.es, 'GET', '/', null), 12000, '连接');
    const v = r.body && r.body.version;
    return { version: (v && v.number) || `HTTP ${r.status}` };
  }
  if (type === 'aerospike') {
    const as = lazy('aerospike');
    if (as.__loadError) {
      throw new Error('Aerospike 客户端是原生模块，需针对 Electron 单独编译，当前环境暂不支持。可通过 SSH 终端使用 asinfo / aql 操作。');
    }
    throw new Error('Aerospike 已安装但尚未适配，当前版本暂不支持。');
  }
  throw new Error('未知的数据库类型: ' + type);
}

/** 模态框里的"测试连接"：不建立会话 */
async function test(cfg) {
  const tmp = { id: 'test', type: cfg.type, cfg, conn: null, es: null };
  try {
    const info = await open(tmp);
    return info;
  } finally {
    try { if (tmp.conn && tmp.conn.close) await tmp.conn.close(); } catch { /* ignore */ }
  }
}

/* ---------- 执行 ---------- */
async function run(sessionId, payload) {
  const entry = sessions.get(sessionId);
  if (!entry) throw new Error('连接不存在或已断开，请重新连接');
  const t0 = Date.now();
  try {
    const result = entry.type === 'elasticsearch'
      ? await runRest(entry, payload)
      : await runSql(entry, payload.sql || '');
    return { ...result, ms: Date.now() - t0 };
  } catch (err) {
    // 连接可能被服务端断开（空闲超时等）：重连一次再试
    if (isConnLost(err)) {
      await reopen(entry);
      const result = entry.type === 'elasticsearch'
        ? await runRest(entry, payload)
        : await runSql(entry, payload.sql || '');
      return { ...result, ms: Date.now() - t0 };
    }
    throw normalizeErr(err);
  }
}

function isConnLost(err) {
  const m = (err && (err.code || err.message || '')) + '';
  // mysql2 空闲断开报 "Can't add new command when connection is in closed state"（closed state）
  return /PROTOCOL_CONNECTION_LOST|ECONNRESET|EPIPE|CONNNECTION|DPI-1080|connection is closed|closed connection|closed state/i.test(m);
}

async function reopen(entry) {
  try { if (entry.conn && entry.conn.end) await entry.conn.end(); } catch { /* ignore */ }
  entry.conn = null;
  await open(entry);
}

function normalizeErr(err) {
  const msg = err && err.message ? err.message : String(err);
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT/.test(msg)) return new Error('无法连接到服务器（' + msg + '）');
  // Doris / OceanBase 报错形如 "errCode = 2, detailMessage = Unknown database 'xxx'"，
  // 剥掉协议外壳，只留可读的 detailMessage，避免界面出现一大串 errCode 堆栈
  const dm = /detailMessage\s*=\s*(.+)$/i.exec(msg);
  if (dm) {
    const detail = dm[1].trim();
    if (/Unknown database/i.test(detail)) {
      const db = /'([^']+)'/.exec(detail);
      return new Error('数据库不存在或无权限：' + (db ? plainDb(db[1]) : detail) +
        '（若为 Doris 多集群，请确认库名不含 default_cluster: 前缀，且已 CREATE DATABASE 并授权）');
    }
    return new Error(detail);
  }
  return err;
}

/* ---------- SQL（mysql / oceanbase / oracle） ---------- */
async function runSql(entry, sql) {
  sql = (sql || '').trim().replace(/;\s*$/, '');
  if (!sql) throw new Error('SQL 为空');
  if (entry.type === 'mysql' || entry.type === 'oceanbase') return runMysql(entry, sql);
  return runOracle(entry, sql);
}

async function runMysql(entry, sql) {
  const [raw, fields] = await entry.conn.query(sql);
  const sets = [];
  // multipleStatements 时 raw 的形态（mysql2）：
  //   纯非查询语句     → [OkPacket, OkPacket, ...]        （全是对象）
  //   纯查询语句       → [[rows, fields], [rows, fields]] （全是数组）
  //   混合             → 两种交错
  //   单条语句         → OkPacket 或 [rows, fields] 直接返回（不在数组里）
  if (Array.isArray(raw) && raw.some((x) => Array.isArray(x))) {
    // 多语句：逐个识别，OkPacket 与结果集互不干扰
    raw.forEach((pair) => {
      if (Array.isArray(pair)) sets.push(mkMysqlSet(pair[0], pair[1]));
      else sets.push(mkMysqlSet(pair, undefined));
    });
  } else if (Array.isArray(raw) && raw.length && raw[0] && typeof raw[0] === 'object' && !Array.isArray(raw[0]) && 'affectedRows' in raw[0]) {
    // 多条非查询语句：全部是 OkPacket
    raw.forEach((p) => sets.push(mkMysqlSet(p, undefined)));
  } else {
    sets.push(mkMysqlSet(raw, fields));
  }
  return { kind: 'sql', results: sets };
}

function mkMysqlSet(rowsOrHeader, fields) {
  if (Array.isArray(rowsOrHeader)) {
    // fields 防御：可能为 undefined、含 undefined 元素（mysql2 特定语句形态），
    // 列名取不到时回退用第一行数据的键名
    let columns = (fields || []).filter(Boolean).map((f) => f && f.name).filter(Boolean);
    if (!columns.length && rowsOrHeader.length) {
      columns = Object.keys(rowsOrHeader[0] || {});
    }
    return {
      columns,
      rows: rowsOrHeader.slice(0, ROW_CAP).map((r) => columns.map((c) => cell(r[c]))),
      affectedRows: rowsOrHeader.length,
      truncated: rowsOrHeader.length > ROW_CAP
    };
  }
  // OkPacket / ResultSetHeader 等对象：非查询语句的执行结果
  return {
    columns: [],
    rows: [],
    affectedRows: rowsOrHeader.affectedRows || 0,
    info: String(rowsOrHeader.info || '')
  };
}

async function runOracle(entry, sql) {
  const oracledb = entry.driver;
  const res = await entry.conn.execute(sql, [], {
    maxRows: ROW_CAP,
    outFormat: oracledb.OUT_FORMAT_OBJECT
  });
  if (res.metaData && res.metaData.length) {
    const columns = (res.metaData || []).filter(Boolean).map((m) => m && m.name);
    return {
      kind: 'sql',
      results: [{
        columns,
        rows: res.rows.slice(0, ROW_CAP).map((r) => columns.map((c) => cell(r[c]))),
        affectedRows: res.rows.length,
        truncated: res.rows.length >= ROW_CAP
      }]
    };
  }
  return { kind: 'sql', results: [{ columns: [], rows: [], affectedRows: res.rowsAffected || 0 }] };
}

/* ---------- Elasticsearch REST ---------- */
async function runRest(entry, payload) {
  const r = await rest(entry.es, payload.method || 'GET', payload.path || '/', payload.body || null);
  return { kind: 'rest', status: r.status, body: r.body };
}

/* ES REST 响应体上限：不带条件的大查询可能返回几百 MB，直接累积会撑爆内存 */
const REST_BODY_MAX = 20 * 1024 * 1024;

function rest(es, method, pathName, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(es.base + (pathName || '/'));
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        ...(es.auth ? { Authorization: es.auth } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      rejectUnauthorized: false, // 内网集群常用自签证书
      timeout: 15000
    }, (res) => {
      let buf = '';
      let bytes = 0;
      let truncated = false;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes <= REST_BODY_MAX) buf += c;
        else truncated = true; // 超限部分丢弃，只保留前 20MB
      });
      res.on('end', () => {
        let parsed = buf;
        try { parsed = JSON.parse(buf); } catch { /* 保留文本 */ }
        resolve({ status: res.statusCode, body: parsed, truncated });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/* ---------- 侧栏浏览：库列表 / 表列表（连接按需共享复用） ---------- */
async function browse(cfgId, what) {
  let sid = browseCfg.get(cfgId);
  if (!sid || !sessions.has(sid)) {
    const cfg = dbs.get(cfgId);
    if (!cfg) throw new Error('数据库配置不存在');
    const r = await connect(cfg);
    sid = r.sessionId;
    browseCfg.set(cfgId, sid);
  }
  const entry = sessions.get(sid);

  if (entry.type === 'elasticsearch') {
    const r = await runRest(entry, { method: 'GET', path: '/_cat/indices?format=json' });
    const items = Array.isArray(r.body)
      ? r.body.map((x) => x.index).filter(Boolean).sort()
      : [];
    return { kind: 'indices', items };
  }

  if (entry.type === 'oracle') {
    if (what.level === 'columns') {
      const res = await entry.conn.execute(
        `SELECT column_name, data_type, char_length, data_precision, data_scale
         FROM all_tab_columns WHERE owner = :o AND table_name = :t ORDER BY column_id`,
        [what.database, what.table]
      );
      return { kind: 'columns', items: res.rows.map((r) => ({ name: r.COLUMN_NAME, type: fmtOracleType(r) })) };
    }
    if (what.level === 'tables') {
      const res = await entry.conn.execute(
        'SELECT table_name AS name FROM all_tables WHERE owner = :o ORDER BY table_name',
        [what.database]
      );
      return { kind: 'tables', items: res.rows.map((r) => r.NAME || r.name) };
    }
    const res = await entry.conn.execute('SELECT username AS name FROM all_users ORDER BY username');
    return { kind: 'schemas', items: res.rows.map((r) => r.NAME || r.name) };
  }

  // mysql / oceanbase（含 Doris：库名统一剥掉 cluster: 前缀）
  if (what.level === 'columns') {
    const [rows] = await entry.conn.query('SHOW FULL COLUMNS FROM ??.??', [plainDb(what.database), what.table]);
    // Type 列自带长度信息，如 varchar(255) / decimal(10,2) / int unsigned
    return { kind: 'columns', items: rows.map((r) => ({ name: r.Field, type: r.Type })) };
  }
  if (what.level === 'tables') {
    const q = 'SHOW TABLES FROM `' + plainDb(what.database).replace(/`/g, '``') + '`';
    const [rows] = await entry.conn.query(q);
    return { kind: 'tables', items: rows.map((r) => r[Object.keys(r)[0]]) };
  }
  const [rows] = await entry.conn.query('SHOW DATABASES');
  // 剥掉 default_cluster: 等集群前缀，侧栏只展示纯库名，避免点击后 USE 时报错
  return { kind: 'databases', items: rows.map((r) => plainDb(r.Database)) };
}

/** Oracle 字段类型格式化：varchar2(50) / number(10,2) / date */
function fmtOracleType(r) {
  const t = String(r.DATA_TYPE || '').toLowerCase();
  const len = r.CHAR_LENGTH || 0;
  const p = r.DATA_PRECISION, s = r.DATA_SCALE || 0;
  if (/char/.test(t) && len) return t + '(' + len + ')';
  if (t === 'number' && p) return s > 0 ? `number(${p},${s})` : `number(${p})`;
  return t;
}

/* ---------- 关闭 ---------- */
async function close(sessionId) {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  sessions.delete(sessionId);
  try {
    if (entry.conn && entry.conn.end) await entry.conn.end();       // mysql
    else if (entry.conn && entry.conn.close) await entry.conn.close(); // oracle
  } catch { /* ignore */ }
}

/** 关闭某个数据库配置的所有会话（删除配置/关闭标签时调用） */
async function closeById(cfgId) {
  browseCfg.delete(cfgId);
  for (const [id, entry] of [...sessions]) {
    if (entry.id === cfgId) await close(id);
  }
}

async function closeAll() {
  for (const id of [...sessions.keys()]) await close(id);
}

module.exports = { connect, test, run, browse, close, closeById, closeAll };

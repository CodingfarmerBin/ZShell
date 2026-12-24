/* Kafka 连接管理器（kafkajs 纯 JS，免原生编译）
 * - 全认证：none / SASL-PLAIN / SCRAM-SHA-256/512 / GSSAPI(Kerberos) / OAuthBearer / SSL / mTLS
 * - 元数据：Topic → Partition → Offset 边界；消费：earliest/latest/offset/timestamp + 实时 tail
 * - 生产：单条/批量 + key/headers/partition + 只读保护（后端兜底校验）
 */
const fs = require('fs');
const kafkas = require('./kafkas');

const CONNECT_TIMEOUT = 12000;
const DEFAULT_LIMIT = 100; // 单次读取上限，防渲染层 OOM

function lazyKafka() {
  try { return require('kafkajs').Kafka; }
  catch (e) { throw new Error('kafkajs 依赖未安装: ' + e.message); }
}

function withTimeout(promise, ms, label, onLate) {
  let timer;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${label}超时（${ms / 1000}s）`)), ms);
  });
  const raced = Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  if (onLate) raced.catch(() => { promise.then(onLate, () => {}); });
  return raced;
}

function readFileOpt(p) {
  if (!p) return undefined;
  try { return fs.readFileSync(p); } catch (e) { throw new Error('证书文件读取失败: ' + p + ' (' + e.message + ')'); }
}

/** 根据配置构造 kafkajs 客户端参数 */
function buildOptions(cfg) {
  const brokers = String(cfg.brokers || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!brokers.length) throw new Error('Broker 地址不能为空');
  const opts = { brokers, clientId: cfg.clientId || 'zshell', retry: { retries: 2, initialRetryTime: 300 } };

  // SSL / mTLS：ca/cert/key 均为可选路径；自签证书放行 rejectUnauthorized:false
  if (cfg.ssl) {
    opts.ssl = {
      ca: readFileOpt(cfg.caPath),
      cert: readFileOpt(cfg.certPath),
      key: readFileOpt(cfg.keyPath),
      rejectUnauthorized: false
    };
  }

  const t = cfg.authType || 'none';
  if (t === 'sasl_plain' || t === 'scram_sha_256' || t === 'scram_sha_512' || t === 'gssapi') {
    const map = { sasl_plain: 'plain', scram_sha_256: 'scram-sha-256', scram_sha_512: 'scram-sha-512', gssapi: 'gssapi' };
    opts.sasl = {
      mechanism: map[t],
      username: cfg.username || '',
      password: cfg.password || ''
    };
    if (t === 'gssapi') {
      opts.sasl.options = { serviceName: cfg.gssapiServiceName || 'kafka' };
    }
  } else if (t === 'oauthbearer') {
    const token = cfg.oauthToken || '';
    if (!token) throw new Error('OAuthBearer 需要访问令牌');
    opts.sasl = {
      mechanism: 'oauthbearer',
      oauthBearerProvider: async () => ({ value: token })
    };
  }
  return opts;
}

function makeKafka(cfg) {
  const Kafka = lazyKafka();
  return new Kafka(buildOptions(cfg));
}

let seq = 0;
const sessions = new Map(); // sessionId -> { cfg, kafka, admin, consumers, producer, readOnly }

function sessionOf(id) {
  const s = sessions.get(id);
  if (!s) throw new Error('Kafka 会话不存在或已关闭');
  return s;
}

/** 测试连接：连上并列举 Topic，随后断开 */
async function test(cfg) {
  const kafka = makeKafka(cfg);
  const admin = kafka.admin();
  await withTimeout(admin.connect().then(async () => {
    const topics = await admin.listTopics();
    return { version: 'connected', topics: topics.length };
  }), CONNECT_TIMEOUT, '连接 Kafka', () => { try { admin.disconnect(); } catch {} });
  try { await admin.disconnect(); } catch {}
  return { version: 'connected' };
}

/** 建立会话（不常驻 admin，按需连接） */
async function connect(clusterId) {
  const cfg = kafkas.get(clusterId);
  if (!cfg) throw new Error('Kafka 配置不存在');
  // 连通性校验
  await test(cfg);
  const sessionId = 'kf_' + (++seq);
  sessions.set(sessionId, {
    cfg, kafka: makeKafka(cfg), admin: null, consumers: new Map(), producer: null,
    readOnly: !!cfg.readOnly
  });
  return { sessionId, name: cfg.name, readOnly: !!cfg.readOnly };
}

async function getAdmin(s) {
  if (s.admin) return s.admin;
  const admin = s.kafka.admin();
  await withTimeout(admin.connect(), CONNECT_TIMEOUT, '连接 Kafka 元数据');
  s.admin = admin;
  return admin;
}

/** 元数据：Topic 列表 + 分区 + offset 边界 */
async function metadata(sessionId) {
  const s = sessionOf(sessionId);
  const admin = await getAdmin(s);
  const names = await admin.listTopics();
  const topics = [];
  for (const name of names) {
    try {
      const [offsets, desc] = await Promise.all([
        admin.fetchTopicOffsets(name),
        admin.describeTopics({ topics: [name] }).catch(() => null)
      ]);
      const partitions = offsets.map((o) => ({
        partition: o.partition,
        low: o.low,
        high: o.high,
        offset: o.offset,
        messages: Math.max(0, Number(o.high) - Number(o.low))
      }));
      const replicas = desc && desc.topics && desc.topics[0] && desc.topics[0].partitions
        ? desc.topics[0].partitions.map((p) => ({ partition: p.partitionId, replicas: p.replicas.length, isr: p.isr.length }))
        : [];
      topics.push({
        name,
        partitions,
        replicas,
        totalMessages: partitions.reduce((a, p) => a + p.messages, 0)
      });
    } catch { topics.push({ name, partitions: [], replicas: [], totalMessages: 0 }); }
  }
  return { topics };
}

/** 消费者组列表（best-effort，无权限时返回空） */
async function groups(sessionId) {
  const s = sessionOf(sessionId);
  const admin = await getAdmin(s);
  try { return await admin.listGroups(); } catch { return { groups: [] }; }
}

/** 计算每个目标分区的起始 offset */
async function resolveOffsets(admin, topic, opts) {
  const all = await admin.fetchTopicOffsets(topic);
  const wanted = opts.partition != null && opts.partition !== ''
    ? all.filter((o) => String(o.partition) === String(opts.partition))
    : all;
  if (!wanted.length) throw new Error('Topic 无可用分区');
  const from = opts.from || 'latest';
  const result = [];
  for (const p of wanted) {
    let off;
    if (from === 'earliest') off = p.low;
    else if (from === 'latest') off = p.high;
    else if (from === 'offset') off = String(opts.offset != null ? opts.offset : p.high);
    else if (from === 'timestamp') {
      const ts = Number(opts.timestamp);
      if (!Number.isFinite(ts) || ts <= 0) throw new Error('时间戳无效');
      const byTs = await admin.fetchOffsetsByTimestamp({
        topic, timestamps: [{ partition: p.partition, timestamp: ts }]
      });
      const found = byTs && byTs.find((x) => x.partition === p.partition);
      off = found && found.offset != null ? found.offset : p.high;
    } else off = p.high;
    result.push({ topic, partition: p.partition, offset: String(off) });
  }
  return result;
}

/** 开始消费：返回 consumerId；数据通过 onMessage 回调推送 */
async function consume(sessionId, opts, onMessage, onDone) {
  const s = sessionOf(sessionId);
  const topic = opts && opts.topic;
  if (!topic) throw new Error('请先选择 Topic');
  const admin = await getAdmin(s);
  const assignments = await resolveOffsets(admin, topic, opts || {});
  const limit = opts.limit === 0 ? 0 : (Number(opts.limit) > 0 ? Number(opts.limit) : DEFAULT_LIMIT);

  const consumer = s.kafka.consumer({
    groupId: 'zshell-view-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    maxBytesPerPartition: 1024 * 1024,
    maxWaitTimeInMs: 250
  });
  const consumerId = 'c_' + (++seq);
  let got = 0;
  let stopped = false;
  const entry = { consumer, assignments, stop: null };

  const finish = async () => {
    if (stopped) return;
    stopped = true;
    s.consumers.delete(consumerId);
    try { await consumer.stop(); } catch {}
    try { await consumer.disconnect(); } catch {}
    if (onDone) onDone({ count: got });
  };
  entry.stop = finish;

  try {
    await withTimeout(consumer.connect(), CONNECT_TIMEOUT, '连接消费者');
    if (stopped) { try { await consumer.disconnect(); } catch {} return consumerId; }
    await consumer.assign(assignments);
    await consumer.run({
      eachMessage: async ({ topic: t, partition, message }) => {
        if (stopped) return;
        got++;
        const headers = {};
        if (message.headers) {
          for (const [k, v] of Object.entries(message.headers)) {
            headers[k] = v == null ? null : Buffer.from(v).toString('utf8');
          }
        }
        onMessage({
          topic: t, partition,
          offset: message.offset,
          timestamp: message.timestamp,
          key: message.key == null ? null : Buffer.from(message.key).toString('utf8'),
          value: message.value == null ? null : Buffer.from(message.value).toString('utf8'),
          headers
        });
        if (limit && got >= limit) finish().catch(() => {});
      }
    });
  } catch (err) {
    // 连接/分配/启动任一环节失败：consumer 尚未进 s.consumers，必须主动释放，否则泄漏连接与心跳
    stopped = true;
    try { await consumer.disconnect(); } catch {}
    throw err;
  }
  s.consumers.set(consumerId, entry);
  return consumerId;
}

/** 暂停/恢复消费 */
function pauseConsume(sessionId, consumerId, paused) {
  const s = sessionOf(sessionId);
  const entry = s.consumers.get(consumerId);
  if (!entry) return false;
  const tps = entry.assignments.map((a) => ({ topic: a.topic, partition: a.partition }));
  if (paused) entry.consumer.pause(tps);
  else entry.consumer.resume(tps);
  return true;
}

function stopConsume(sessionId, consumerId) {
  const s = sessionOf(sessionId);
  const entry = s.consumers.get(consumerId);
  if (entry) entry.stop().catch(() => {});
  return !!entry;
}

/** 生产消息（只读兜底校验） */
async function produce(sessionId, payload, forceReadOnly) {
  const s = sessionOf(sessionId);
  if (forceReadOnly || s.readOnly) throw new Error('只读模式下禁止写入消息');
  const topic = payload && payload.topic;
  if (!topic) throw new Error('目标 Topic 不能为空');
  const messages = Array.isArray(payload.messages) ? payload.messages : [payload];
  if (!messages.length || messages.length > 100) throw new Error('单次发送条数须在 1~100 之间');

  const formatted = messages.map((m) => {
    const msg = {};
    if (m.key != null && m.key !== '') msg.key = String(m.key);
    msg.value = m.value == null ? null : String(m.value);
    if (m.headers && typeof m.headers === 'object') msg.headers = m.headers;
    if (m.partition != null && m.partition !== '') msg.partition = Number(m.partition);
    return msg;
  });

  if (!s.producer) {
    s.producer = s.kafka.producer({ allowAutoTopicCreation: false, maxInFlightRequests: 5 });
    await withTimeout(s.producer.connect(), CONNECT_TIMEOUT, '连接生产者', () => {
      try { s.producer.disconnect(); } catch {}
      s.producer = null;
    });
  }
  const res = await s.producer.send({ topic, messages: formatted });
  return { topic, records: (res || []).map((r) => ({ partition: r.partition, offset: r.offset })) };
}

/** 设置会话只读状态 */
function setReadOnly(sessionId, readOnly) {
  const s = sessionOf(sessionId);
  s.readOnly = !!readOnly;
  return s.readOnly;
}

async function close(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  for (const entry of s.consumers.values()) {
    try { await entry.stop(); } catch {}
  }
  s.consumers.clear();
  if (s.producer) { try { await s.producer.disconnect(); } catch {} s.producer = null; }
  if (s.admin) { try { await s.admin.disconnect(); } catch {} s.admin = null; }
  sessions.delete(sessionId);
}

async function closeAll() {
  for (const id of [...sessions.keys()]) await close(id);
}

module.exports = {
  test, connect, metadata, groups, consume, pauseConsume, stopConsume,
  produce, setReadOnly, close, closeAll
};

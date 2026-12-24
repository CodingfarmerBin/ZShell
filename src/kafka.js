/* Kafka 工作区：连接配置、元数据树、消息消费/生产、详情与只读保护 */

const kafkaFoldersCollapsed = new Set();
const kafkaSessions = new Map(); // clusterId -> sessionId
let kafkaReadOnlyGlobal = false; // 由 initKafkaUI() 在 getZSetting 就绪后读取

function setKafkaReadOnlyGlobal(v) {
  kafkaReadOnlyGlobal = !!v;
  saveZSetting('kafkaReadOnly', kafkaReadOnlyGlobal);
  document.querySelectorAll('.kf-send-btn').forEach((b) => {
    b.disabled = kafkaReadOnlyGlobal;
    b.title = kafkaReadOnlyGlobal ? '全局只读模式已开启，禁止写入' : '发送消息';
  });
  const sb = document.getElementById('sb-readonly');
  if (sb) {
    sb.innerHTML = kafkaReadOnlyGlobal
      ? '<i class="sb-dot warn"></i><span>只读模式</span>'
      : '';
  }
  return kafkaReadOnlyGlobal;
}
window.setKafkaReadOnlyGlobal = setKafkaReadOnlyGlobal;

/* ---------- 侧栏连接列表 ---------- */
async function refreshKafkas() {
  const [clusters, folders] = await Promise.all([window.zshell.kfList(), window.zshell.kfListFolders()]);
  const listEl = document.getElementById('kafka-list');
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!clusters.length && !folders.length) {
    listEl.innerHTML = '<div class="empty-hint">暂无 Kafka 集群，点击右上角 ＋ 添加</div>';
    return;
  }
  folders.forEach((f) => {
    listEl.appendChild(buildFolderSection({
      folder: f,
      items: clusters.filter((c) => c.folderId === f.id),
      collapsedSet: kafkaFoldersCollapsed,
      makeNode: kafkaClusterItem,
      menuItems: (g) => [
        { label: '新增集群到此分组', action: () => openKafkaModal(null, g.id) },
        '-',
        { label: '重命名分组', action: async () => {
            const name = await zprompt('重命名分组', g.name);
            if (name && name.trim() && name !== g.name) {
              await window.zshell.kfSaveFolder({ id: g.id, name: name.trim() });
              refreshKafkas();
            }
          } },
        { label: '删除分组', danger: true, action: async () => {
            if (!(await zconfirm(`删除分组「${g.name}」？组内集群将移到未分组。`, { danger: true, okText: '删除' }))) return;
            await window.zshell.kfDeleteFolder(g.id);
            refreshKafkas();
          } }
      ]
    }));
  });
  const ungrouped = clusters.filter((c) => !c.folderId || !folders.find((f) => f.id === c.folderId));
  appendUngroupedSection(listEl, {
    items: ungrouped, groups: folders, makeNode: kafkaClusterItem, wrapZone: true
  });
}

function kafkaClusterItem(c) {
  const item = document.createElement('div');
  item.className = 'host-item kf-cluster-item';
  item.title = c.brokers;
  const online = kafkaSessions.has(c.id);
  item.innerHTML = `
    <i class="status-dot ${online ? 'online' : ''}"></i>
    <div style="min-width:0">
      <div class="host-name">${esc(c.name)}</div>
      <div class="host-sub">${esc(c.brokers)}${c.readOnly ? ' · 只读' : ''}</div>
    </div>`;
  item.onclick = () => connectKafka(c.id);
  item.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, [
      { label: '连接', action: () => connectKafka(c.id) },
      '-',
      { label: '编辑', action: () => openKafkaModal(c) },
      { label: '删除', danger: true, action: async () => {
          if (!(await zconfirm(`删除集群「${c.name}」？`, { danger: true, okText: '删除' }))) return;
          const sid = kafkaSessions.get(c.id);
          if (sid) { window.zshell.kfClose(sid); kafkaSessions.delete(c.id); }
          await window.zshell.kfDelete(c.id);
          refreshKafkas();
        } }
    ]);
  };
  return item;
}

/* ---------- 连接弹窗 ---------- */
const kafkaModal = document.getElementById('kafka-modal');
const kafkaForm = document.getElementById('kafka-form');
const kafkaAuthSel = document.getElementById('kafka-auth');
const kafkaSslChk = document.getElementById('kafka-ssl');

function syncKafkaFormFields() {
  const t = kafkaAuthSel.value;
  kafkaForm.querySelector('#kafka-auth-user').classList.toggle('hidden', t !== 'sasl_plain' && !t.startsWith('scram'));
  kafkaForm.querySelector('#kafka-auth-oauth').classList.toggle('hidden', t !== 'oauthbearer');
  kafkaForm.querySelector('#kafka-auth-gssapi').classList.toggle('hidden', t !== 'gssapi');
  kafkaForm.querySelector('#kafka-ssl-fields').classList.toggle('hidden', !kafkaSslChk.checked);
}
kafkaAuthSel.onchange = syncKafkaFormFields;
kafkaSslChk.onchange = syncKafkaFormFields;
document.getElementById('kafka-cancel').onclick = () => kafkaModal.classList.add('hidden');

let _kafkaEditingId = null;
async function openKafkaModal(cluster, presetFolderId) {
  kafkaForm.reset();
  _kafkaEditingId = cluster ? cluster.id : null;
  document.getElementById('kafka-modal-title').textContent = cluster ? '编辑 Kafka 集群' : '新建 Kafka 集群';
  const folders = await window.zshell.kfListFolders();
  kafkaForm.folderId.innerHTML = '<option value="">（不分组）</option>' +
    folders.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
  if (cluster) {
    kafkaForm.id.value = cluster.id;
    kafkaForm.name.value = cluster.name || '';
    kafkaForm.folderId.value = cluster.folderId || '';
    kafkaForm.brokers.value = cluster.brokers || '';
    kafkaForm.authType.value = cluster.authType || 'none';
    kafkaForm.username.value = cluster.username || '';
    kafkaForm.gssapiServiceName.value = cluster.gssapiServiceName || 'kafka';
    kafkaForm.ssl.checked = !!cluster.ssl;
    kafkaForm.readOnly.checked = !!cluster.readOnly;
    kafkaForm.caPath.value = cluster.caPath || '';
    kafkaForm.certPath.value = cluster.certPath || '';
    kafkaForm.keyPath.value = cluster.keyPath || '';
    try {
      const sec = await window.zshell.kfGetSecret(cluster.id);
      if (sec) { kafkaForm.password.value = sec.password || ''; kafkaForm.oauthToken.value = sec.oauthToken || ''; }
    } catch {}
    kafkaForm.password.placeholder = '留空保持原密码';
  } else {
    kafkaForm.password.placeholder = '';
    if (presetFolderId) kafkaForm.folderId.value = presetFolderId;
  }
  syncKafkaFormFields();
  kafkaModal.classList.remove('hidden');
}

function collectKafkaForm() {
  const fd = new FormData(kafkaForm);
  return {
    id: fd.get('id') || '',
    name: fd.get('name').trim(),
    folderId: fd.get('folderId') || '',
    brokers: fd.get('brokers').trim(),
    authType: fd.get('authType'),
    username: fd.get('username').trim(),
    password: fd.get('password'),
    oauthToken: fd.get('oauthToken'),
    gssapiServiceName: fd.get('gssapiServiceName').trim() || 'kafka',
    ssl: !!fd.get('ssl'),
    readOnly: !!fd.get('readOnly'),
    caPath: fd.get('caPath').trim(),
    certPath: fd.get('certPath').trim(),
    keyPath: fd.get('keyPath').trim()
  };
}

document.getElementById('kafka-test').onclick = async () => {
  const cfg = collectKafkaForm();
  if (!cfg.brokers) { toast('请填写 Broker 地址', true); return; }
  showLoading('正在测试 Kafka 连接…');
  try {
    const r = await window.zshell.kfTest(cfg);
    toast(r.ok ? '连接成功' : ('连接失败: ' + r.error), !r.ok);
  } catch (err) { toast('测试失败: ' + err.message, true); }
  finally { hideLoading(); }
};

kafkaForm.onsubmit = async (e) => {
  e.preventDefault();
  const cfg = collectKafkaForm();
  if (!cfg.brokers) { toast('请填写 Broker 地址', true); return; }
  await window.zshell.kfSave(cfg);
  kafkaModal.classList.add('hidden');
  refreshKafkas();
  toast('已保存集群: ' + cfg.name);
};

function kafkaAddMenuItems() {
  return [
    { label: '新建 Kafka 集群', action: () => openKafkaModal(null) },
    { label: '新建分组', action: async () => {
        const name = await zprompt('新建分组', '');
        if (name && name.trim()) { await window.zshell.kfSaveFolder({ name: name.trim() }); refreshKafkas(); }
      } }
  ];
}

/* ---------- 连接并建立工作区 ---------- */
async function connectKafka(id) {
  const clusters = await window.zshell.kfList();
  const c = clusters.find((x) => x.id === id);
  if (!c) return toast('集群不存在', true);
  const exist = tabs.find((t) => t.type === 'kafka' && t.instance.clusterId === id);
  if (exist) { activateTab(exist.id); return; }
  showLoading('正在连接 Kafka…');
  try {
    const r = await window.zshell.kfConnect(id);
    if (!r.ok) { toast('连接失败: ' + r.error, true); return; }
    kafkaSessions.set(id, r.sessionId);
    const tab = new KafkaTab(id, r.sessionId, c.name, r.readOnly);
    const entry = addTab('kafka', tab);
    entry.instance.onClosedMark = () => {
      entry.tabEl.style.opacity = 0.55;
      updateTabLabel(entry, ' (已断开)');
    };
    toast('已连接: ' + c.name);
    refreshKafkas();
  } catch (err) { toast('连接失败: ' + err.message, true); }
  finally { hideLoading(); }
}

/* ---------- Kafka 工作区标签 ---------- */
class KafkaTab {
  constructor(clusterId, sessionId, title, readOnly) {
    this.clusterId = clusterId;
    this.sessionId = sessionId;
    this.title = title;
    this.readOnly = !!readOnly;
    this.closed = false;
    this.consumerId = null;
    this.paused = false;
    this.topics = [];
    this.offMsg = null;
    this.offDone = null;
    this.rows = 0;

    this.el = document.createElement('div');
    this.el.className = 'tab-pane kafka-pane';
    this.el.innerHTML = `
      <div class="kf-side">
        <div class="kf-side-head"><span>Topics</span><button class="mini-btn kf-refresh" title="刷新元数据">${icon('refresh', 13)}</button></div>
        <div class="kf-topic-list"><div class="empty-hint">加载中…</div></div>
      </div>
      <div class="kf-main">
        <div class="kf-toolbar">
          <label>Topic <select class="kf-topic-sel"></select></label>
          <label>起点 <select class="kf-from">
            <option value="latest">最新</option>
            <option value="earliest">最早</option>
            <option value="offset">指定 offset</option>
            <option value="timestamp">指定时间</option>
          </select></label>
          <input class="kf-arg" placeholder="offset 或 时间戳" style="display:none">
          <label>分区 <input class="kf-part" type="number" placeholder="全部" style="width:64px"></label>
          <label>上限 <input class="kf-limit" type="number" value="100" style="width:64px" title="0=实时持续消费"></label>
          <button class="btn primary kf-start">${icon('play', 12)} 开始消费</button>
          <button class="btn kf-pause" disabled>${icon('pause', 12)} 暂停</button>
          <button class="btn kf-stop" disabled>${icon('square', 12)} 停止</button>
          <span class="kf-spacer"></span>
          <button class="btn kf-clear">清空</button>
          <label class="kf-ro-label"><input type="checkbox" class="kf-ro"> 只读</label>
        </div>
        <div class="kf-table-wrap">
          <table class="kf-table"><thead><tr>
            <th style="width:90px">offset</th><th style="width:56px">分区</th><th style="width:130px">key</th>
            <th>value</th><th style="width:150px">时间</th>
          </tr></thead><tbody class="kf-rows"></tbody></table>
          <div class="kf-empty empty-hint">选择 Topic 并点击「开始消费」查看消息</div>
        </div>
        <div class="kf-produce">
          <div class="kf-prod-head"><span>生产消息</span><span class="kf-prod-hint"></span></div>
          <div class="kf-prod-fields">
            <input class="kf-p-key" placeholder="key（可选）" style="width:150px">
            <input class="kf-p-val" placeholder='消息内容，如 {"id":1}'>
            <button class="btn primary kf-send-btn">${icon('send', 12)} 发送</button>
          </div>
        </div>
      </div>`;

    this.topicListEl = this.el.querySelector('.kf-topic-list');
    this.topicSel = this.el.querySelector('.kf-topic-sel');
    this.fromSel = this.el.querySelector('.kf-from');
    this.argEl = this.el.querySelector('.kf-arg');
    this.partEl = this.el.querySelector('.kf-part');
    this.limitEl = this.el.querySelector('.kf-limit');
    this.startBtn = this.el.querySelector('.kf-start');
    this.pauseBtn = this.el.querySelector('.kf-pause');
    this.stopBtn = this.el.querySelector('.kf-stop');
    this.rowsEl = this.el.querySelector('.kf-rows');
    this.emptyEl = this.el.querySelector('.kf-empty');
    this.roChk = this.el.querySelector('.kf-ro');
    this.sendBtn = this.el.querySelector('.kf-send-btn');
    this.pKey = this.el.querySelector('.kf-p-key');
    this.pVal = this.el.querySelector('.kf-p-val');

    this.roChk.checked = this.readOnly || kafkaReadOnlyGlobal;
    this.syncReadOnlyUI();
    this.bind();
    this.loadMetadata();
  }

  bind() {
    this.el.querySelector('.kf-refresh').onclick = () => this.loadMetadata();
    this.fromSel.onchange = () => { this.argEl.style.display = ['offset', 'timestamp'].includes(this.fromSel.value) ? '' : 'none'; };
    this.startBtn.onclick = () => this.startConsume();
    this.pauseBtn.onclick = () => {
      this.paused = !this.paused;
      window.zshell.kfPause(this.sessionId, this.consumerId, this.paused);
      this.pauseBtn.innerHTML = this.paused ? icon('play', 12) + ' 恢复' : icon('pause', 12) + ' 暂停';
    };
    this.stopBtn.onclick = () => this.stopConsume();
    this.el.querySelector('.kf-clear').onclick = () => { this.rowsEl.innerHTML = ''; this.rows = 0; this.emptyEl.classList.remove('hidden'); };
    this.roChk.onchange = () => {
      this.readOnly = this.roChk.checked;
      window.zshell.kfReadOnly(this.sessionId, this.readOnly);
      this.syncReadOnlyUI();
    };
    this.sendBtn.onclick = () => this.produce();
    this.topicSel.onchange = () => { this.pVal.placeholder = `发送到 ${this.topicSel.value} 的消息内容`; };

    this.offMsg = window.zshell.onKfMessage(this.sessionId, (msg) => this.appendRow(msg));
    this.offDone = window.zshell.onKfDone(this.sessionId, (info) => {
      this.consumerId = null;
      this.startBtn.disabled = false;
      this.pauseBtn.disabled = true;
      this.stopBtn.disabled = true;
      toast(`消费完成，共 ${info.count} 条`);
      this.updateStatusBar();
    });
    // 全局只读开关联动
    this._roSync = () => { if (kafkaReadOnlyGlobal && !this.roChk.checked) { this.roChk.checked = true; this.readOnly = true; window.zshell.kfReadOnly(this.sessionId, true); this.syncReadOnlyUI(); } };
    window.addEventListener('zshell:kafka-ro', this._roSync);
  }

  syncReadOnlyUI() {
    const locked = this.readOnly || kafkaReadOnlyGlobal;
    this.sendBtn.disabled = locked;
    this.sendBtn.title = locked ? '只读模式：禁止写入' : '发送消息';
    this.el.querySelector('.kf-prod-hint').textContent = locked ? '（只读模式，发送已禁用）' : '';
    this.updateStatusBar();
  }

  updateStatusBar() {
    const sb = document.getElementById('sb-conn');
    if (sb && activeTabId && tabs.find((t) => t.id === activeTabId)?.instance === this) {
      sb.innerHTML = `<i class="sb-dot online"></i><span>Kafka ${esc(this.title)}</span>`;
    }
  }

  async loadMetadata() {
    try {
      const r = await window.zshell.kfMetadata(this.sessionId);
      this.topics = r.topics || [];
      this.renderTopics();
      const cur = this.topicSel.value;
      this.topicSel.innerHTML = this.topics.map((t) =>
        `<option value="${esc(t.name)}">${esc(t.name)} (${t.totalMessages})</option>`).join('');
      if (cur && this.topics.some((t) => t.name === cur)) this.topicSel.value = cur;
      if (!this.pVal.placeholder.startsWith('发送到')) this.pVal.placeholder = '消息内容，如 {"id":1}';
    } catch (err) {
      this.topicListEl.innerHTML = '<div class="empty-hint">元数据加载失败: ' + esc(err.message) + '</div>';
      toast('元数据加载失败: ' + err.message, true);
    }
  }

  renderTopics() {
    if (!this.topics.length) { this.topicListEl.innerHTML = '<div class="empty-hint">无 Topic</div>'; return; }
    this.topicListEl.innerHTML = this.topics.map((t) => `
      <div class="kf-topic-item" data-topic="${esc(t.name)}">
        <div class="kf-topic-name"><span class="arrow">${icon('chevRight', 10)}</span>${esc(t.name)}<span class="kf-msg-count">${t.totalMessages}</span></div>
        <div class="kf-parts hidden">${t.partitions.map((p) =>
          `<div class="kf-part-row">P${p.partition} <span>${p.low} → ${p.high}</span></div>`).join('')}</div>
      </div>`).join('');
    this.topicListEl.querySelectorAll('.kf-topic-item').forEach((el) => {
      el.querySelector('.kf-topic-name').onclick = () => {
        const body = el.querySelector('.kf-parts');
        body.classList.toggle('hidden');
        el.querySelector('.arrow').innerHTML = icon(body.classList.contains('hidden') ? 'chevRight' : 'chevDown', 10);
        const name = el.dataset.topic;
        this.topicSel.value = name;
        this.pVal.placeholder = `发送到 ${name} 的消息内容`;
      };
    });
  }

  async startConsume() {
    const topic = this.topicSel.value;
    if (!topic) { toast('请先选择 Topic', true); return; }
    const opts = {
      topic,
      from: this.fromSel.value,
      offset: this.argEl.value.trim(),
      timestamp: this.argEl.value.trim(),
      partition: this.partEl.value.trim(),
      limit: parseInt(this.limitEl.value, 10) || 0
    };
    if (opts.from === 'offset' && !opts.offset) { toast('请填写起始 offset', true); return; }
    if (opts.from === 'timestamp') {
      const ts = /^\d+$/.test(opts.timestamp) ? Number(opts.timestamp) : Date.parse(opts.timestamp);
      if (!Number.isFinite(ts) || ts <= 0) { toast('时间戳格式无效（支持毫秒或 yyyy-MM-dd HH:mm:ss）', true); return; }
      opts.timestamp = ts;
    }
    this.rowsEl.innerHTML = '';
    this.rows = 0;
    this.emptyEl.classList.add('hidden');
    this.paused = false;
    this.pauseBtn.innerHTML = icon('pause', 12) + ' 暂停';
    showLoading('正在建立消费…');
    try {
      const r = await window.zshell.kfConsume(this.sessionId, opts);
      if (!r.ok) { toast('消费失败: ' + r.error, true); this.emptyEl.classList.remove('hidden'); return; }
      this.consumerId = r.consumerId;
      this.startBtn.disabled = true;
      this.pauseBtn.disabled = false;
      this.stopBtn.disabled = false;
      this.updateStatusBar();
    } catch (err) { toast('消费失败: ' + err.message, true); }
    finally { hideLoading(); }
  }

  stopConsume() {
    if (this.consumerId) window.zshell.kfStop(this.sessionId, this.consumerId);
    this.consumerId = null;
    this.startBtn.disabled = false;
    this.pauseBtn.disabled = true;
    this.stopBtn.disabled = true;
    this.updateStatusBar();
  }

  appendRow(msg) {
    const tr = document.createElement('tr');
    const val = msg.value == null ? '' : msg.value;
    tr.innerHTML = `
      <td class="mono">${esc(msg.offset)}</td>
      <td class="mono">${esc(msg.partition)}</td>
      <td class="mono kf-k">${esc(msg.key == null ? '' : msg.key)}</td>
      <td class="mono kf-v" title="点击查看完整消息">${esc(val.length > 200 ? val.slice(0, 200) + '…' : val)}</td>
      <td class="mono">${esc(msg.timestamp ? new Date(Number(msg.timestamp)).toLocaleString('zh-CN', { hour12: false }) : '')}</td>`;
    tr.onclick = () => this.showDetail(msg);
    this.rowsEl.appendChild(tr);
    this.rows++;
    // 表格 DOM 上限，防止长时间实时消费撑爆渲染进程
    if (this.rows > 500) { this.rowsEl.removeChild(this.rowsEl.firstChild); this.rows--; }
  }

  showDetail(msg) {
    let pretty = msg.value || '';
    try { pretty = JSON.stringify(JSON.parse(msg.value), null, 2); } catch {}
    const headers = Object.keys(msg.headers || {}).length
      ? Object.entries(msg.headers).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join('<br>')
      : '（无）';
    showContextMenuCenter(`消息详情 · ${esc(msg.topic)} [P${msg.partition} @ ${msg.offset}]`,
      `<div class="kf-detail-meta">key: ${esc(msg.key == null ? '（无）' : msg.key)}<br>时间: ${esc(new Date(Number(msg.timestamp)).toLocaleString('zh-CN', { hour12: false }))}<br>headers: ${headers}</div>
       <pre class="kf-detail-val">${esc(pretty)}</pre>`);
  }

  async produce() {
    const topic = this.topicSel.value;
    if (!topic) { toast('请先选择 Topic', true); return; }
    if (this.readOnly || kafkaReadOnlyGlobal) { toast('只读模式禁止写入', true); return; }
    const value = this.pVal.value;
    if (!value) { toast('消息内容不能为空', true); return; }
    const ok = await zconfirm(`即将向 Topic「${topic}」发送 1 条消息：\n\n${value.slice(0, 200)}\n\n此操作不可撤销，确认发送？`,
      { title: '确认生产消息', okText: '确认发送', danger: true });
    if (!ok) return;
    showLoading('正在发送…');
    try {
      const r = await window.zshell.kfProduce(this.sessionId, {
        topic, key: this.pKey.value.trim(), value
      }, kafkaReadOnlyGlobal);
      if (!r.ok) { toast('发送失败: ' + r.error, true); return; }
      const rec = r.records && r.records[0];
      toast(`已发送 → P${rec ? rec.partition : '?'} @ ${rec ? rec.offset : '?'}`);
      this.pVal.value = '';
    } catch (err) { toast('发送失败: ' + err.message, true); }
    finally { hideLoading(); }
  }

  activate() { this.updateStatusBar(); }
  destroy() {
    this.closed = true;
    this.stopConsume();
    if (this.offMsg) this.offMsg();
    if (this.offDone) this.offDone();
    if (this._roSync) window.removeEventListener('zshell:kafka-ro', this._roSync);
    window.zshell.kfClose(this.sessionId);
    kafkaSessions.delete(this.clusterId);
    const sb = document.getElementById('sb-conn');
    if (sb) sb.innerHTML = '<i class="sb-dot"></i><span>未连接</span>';
    refreshKafkas();
  }
}

/* 居中详情弹窗（复用 modal 容器风格） */
function showContextMenuCenter(title, html) {
  let box = document.getElementById('kf-detail-modal');
  if (!box) {
    box = document.createElement('div');
    box.id = 'kf-detail-modal';
    box.className = 'modal';
    document.body.appendChild(box);
  }
  box.innerHTML = `<div class="modal-box modal-wide"><h2>${title}</h2>${html}<div class="modal-actions"><button type="button" class="btn primary" id="kf-detail-close">关闭</button></div></div>`;
  box.classList.remove('hidden');
  document.getElementById('kf-detail-close').onclick = () => box.classList.add('hidden');
}

/* ---------- 初始化（由 app.js 在工具函数就绪后调用） ---------- */
function initKafkaUI() {
  kafkaReadOnlyGlobal = !!window.getZSetting('kafkaReadOnly', false);
  setupPasswordToggles(kafkaModal);
  setKafkaReadOnlyGlobal(kafkaReadOnlyGlobal);
}

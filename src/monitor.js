/* 服务器监控：系统信息 + CPU/内存/网络迷你图 + 磁盘 + 线程/IO
   DOM 骨架只建一次，采样时仅更新数值/折线点——软件渲染下每 3 秒
   innerHTML 整块重建会让整个侧栏卡重绘闪烁 */
const monState = {
  off: null, sid: null, info: null, last: null, lastError: null,
  warned: false, cpuHist: [], memHist: [], dom: null
};

function monStart(sid) {
  monStop();
  monState.sid = sid;
  monState.info = null;
  monState.last = null;
  monState.cpuHist = [];
  monState.memHist = [];
  monState.warned = false;
  monState.dom = null; // 换会话后重建骨架
  monState.off = window.zshell.onMonitorData(sid, (s) => monRender(s));
  window.zshell.monitorStart(sid);
}

function monStop() {
  if (monState.sid) window.zshell.monitorStop(monState.sid);
  if (monState.off) monState.off();
  monState.off = null;
  monState.sid = null;
}

function fmtRate(b) {
  if (b == null) return '--';
  if (b < 1024) return b.toFixed(0) + ' B/s';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB/s';
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB/s';
  return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB/s';
}

function fmtIops(n) {
  if (n == null) return '--';
  if (n < 10) return n.toFixed(1);
  return Math.round(n).toLocaleString();
}

/* ---------- 骨架：一次构建，持有各数据位引用 ---------- */
function monBuild(el) {
  el.innerHTML = `
    <div class="mon-err empty-hint hidden"></div>
    <div class="mon-info-holder"></div>
    <div class="mon-header"><span class="mon-pulse"></span><span class="mon-ts">实时</span></div>
    <div class="mon-section">
      <div class="mon-row"><span>CPU</span><b class="v-cpu">--</b></div>
      <svg class="mon-spark" viewBox="0 0 180 36" preserveAspectRatio="none"><polyline class="p-cpu" points="" fill="none" stroke="#4f8cff" stroke-width="1.5"/></svg>
    </div>
    <div class="mon-section">
      <div class="mon-row"><span>内存</span><b class="v-mem">--</b></div>
      <svg class="mon-spark" viewBox="0 0 180 36" preserveAspectRatio="none"><polyline class="p-mem" points="" fill="none" stroke="#5ec269" stroke-width="1.5"/></svg>
      <div class="mon-sub v-memsub"></div>
    </div>
    <div class="mon-section">
      <div class="mon-row"><span>网络</span></div>
      <div class="mon-net"><div class="v-rx">↓ --</div><div class="v-tx">↑ --</div></div>
    </div>
    <div class="mon-disks"></div>
    <div class="mon-section">
      <div class="mon-row"><span>磁盘 IO</span></div>
      <div class="mon-net"><div class="v-io">队列 -- · 阻塞 --</div></div>
    </div>
    <div class="mon-section">
      <div class="mon-row"><span>线程数</span><b class="v-threads">--</b></div>
    </div>
    <div class="mon-sub" style="text-align:center">每 3 秒采样</div>`;
  monState.dom = {
    err: el.querySelector('.mon-err'),
    info: el.querySelector('.mon-info-holder'),
    ts: el.querySelector('.mon-ts'),
    cpu: el.querySelector('.v-cpu'), cpuLine: el.querySelector('.p-cpu'),
    mem: el.querySelector('.v-mem'), memLine: el.querySelector('.p-mem'),
    memSub: el.querySelector('.v-memsub'),
    rx: el.querySelector('.v-rx'), tx: el.querySelector('.v-tx'),
    disks: el.querySelector('.mon-disks'), diskRows: new Map(), diskKeys: '',
    io: el.querySelector('.v-io'), threads: el.querySelector('.v-threads')
  };
}

function sparkPoints(hist) {
  const W = 180, H = 36;
  return hist.map((v, i) =>
    `${(i / Math.max(1, hist.length - 1)) * W},${H - (Math.min(v, 100) / 100) * (H - 2) - 1}`
  ).join(' ');
}

function monRender(s) {
  const el = document.getElementById('monitor-view');
  if (!el) return;
  if (!monState.dom) monBuild(el);
  const D = monState.dom;

  if (s && s.error) {
    if (monState.lastError !== s.error) {
      monState.lastError = s.error;
      D.err.textContent = '监控出错：' + s.error + '（3 秒后自动重试）';
      D.err.classList.remove('hidden');
    }
    return;
  }
  monState.lastError = null;
  D.err.classList.add('hidden');

  // 一次性系统信息（startMonitor 先发 {info}）
  if (s && s.info) {
    monState.info = s.info;
    D.info.innerHTML = monInfoCard(s.info);
    if (!monState.last) return; // 首个采样未到，先展示信息卡
    s = monState.last; // info 晚到：用最近一次采样刷新，不重复推历史
  } else if (s) {
    monState.last = s;
    if (s.cpu != null) monState.cpuHist.push(s.cpu);
    if (s.mem && s.mem.pct != null) monState.memHist.push(s.mem.pct);
    if (monState.cpuHist.length > 40) monState.cpuHist.shift();
    if (monState.memHist.length > 40) monState.memHist.shift();
  }

  // 空采样：系统不支持（非 Linux / 无 /proc）
  if (!s || (s.cpu == null && !s.mem && !s.disk && !s.net)) {
    if (!monState.warned) {
      monState.warned = true;
      D.err.textContent = '该系统暂不支持监控（需要 Linux /proc）';
      D.err.classList.remove('hidden');
    }
    return;
  }
  monState.warned = false;

  const now = new Date();
  D.ts.textContent = '实时 · ' +
    [('0' + now.getHours()).slice(-2), ('0' + now.getMinutes()).slice(-2), ('0' + now.getSeconds()).slice(-2)].join(':');
  D.cpu.textContent = s.cpu != null ? s.cpu + '%' : '采样中…';
  D.mem.textContent = s.mem ? s.mem.pct + '%' : '--';
  D.memSub.textContent = s.mem ? fmtSize(s.mem.used) + ' / ' + fmtSize(s.mem.total) : '';
  if (monState.cpuHist.length > 1) D.cpuLine.setAttribute('points', sparkPoints(monState.cpuHist));
  if (monState.memHist.length > 1) D.memLine.setAttribute('points', sparkPoints(monState.memHist));
  D.rx.textContent = '↓ ' + fmtRate(s.net && s.net.rx);
  D.tx.textContent = '↑ ' + fmtRate(s.net && s.net.tx);
  D.io.textContent = `队列 ${s.io ? fmtIops(s.io.q) : '--'} · 阻塞 ${s.blocked != null ? s.blocked : '--'}`;
  D.threads.textContent = s.threads != null ? s.threads.toLocaleString() : '--';

  // 磁盘：挂载点集合变化才重建行，其余只更新数值
  const disks = s.disks || (s.disk ? [{ mount: '/', total: s.disk.total, used: s.disk.used, pct: s.disk.pct }] : []);
  const keys = disks.map((d) => d.mount).join('|');
  if (keys !== D.diskKeys) {
    D.diskKeys = keys;
    D.disks.innerHTML = '';
    D.diskRows.clear();
    disks.forEach((d) => {
      const box = document.createElement('div');
      box.className = 'mon-section';
      box.innerHTML = `
        <div class="mon-row"><span>磁盘 ${esc(d.mount)}</span><b></b></div>
        <div class="mon-bar"><div class="mon-bar-fill"></div></div>
        <div class="mon-sub"></div>`;
      D.disks.appendChild(box);
      D.diskRows.set(d.mount, {
        pct: box.querySelector('.mon-row b'),
        bar: box.querySelector('.mon-bar-fill'),
        sub: box.querySelector('.mon-sub')
      });
    });
  }
  disks.forEach((d) => {
    const r = D.diskRows.get(d.mount);
    if (!r) return;
    r.pct.textContent = d.pct + '%';
    r.bar.style.width = Math.min(100, d.pct) + '%';
    r.sub.textContent = fmtSize(d.used) + ' / 共 ' + fmtSize(d.total);
  });
}

/** 顶部系统信息卡：发行版 / CPU 型号 / 核数 / 内存（info 到达时填充一次） */
function monInfoCard(info) {
  // 物理核 < 逻辑核说明开了超线程，标成 "4 核 · 8 线程" 更贴近真实规格
  const cores = info.physical && info.physical < info.cores
    ? info.physical + ' 核 · ' + info.cores + ' 线程'
    : (info.cores ? info.cores + ' 核' : '');
  const spec = [cores, info.memTotal ? fmtSize(info.memTotal) : '']
    .filter(Boolean).join(' · ');
  return `
    <div class="mon-info">
      <div class="mon-os" title="${esc(info.os)}">${esc(info.os || '未知系统')}</div>
      ${info.model ? `<div class="mon-model" title="${esc(info.model)}">${esc(info.model)}</div>` : ''}
      ${spec ? `<div class="mon-spec">${esc(spec)}</div>` : ''}
    </div>`;
}

/** 挂载监控视图（当前激活的 SSH 会话） */
function mountMonitor() {
  const el = document.getElementById('monitor-view');
  const t = tabs && tabs.find((x) => x.id === activeTabId);
  if (!t || t.type !== 'terminal') {
    el.innerHTML = '<div class="empty-hint">当前标签没有 SSH 会话<br>连接后自动开始监控</div>';
    monStop();
    return;
  }
  if (monState.sid === t.instance.sessionId) return;
  el.innerHTML = '<div class="empty-hint">正在开始监控…</div>';
  monStart(t.instance.sessionId);
}

/* 呼吸停采：侧栏收起 / 切走视图 / 窗口最小化或隐藏时暂停采样与渲染，
   恢复可见时自动重新挂载——监控每 3 秒更新一次 DOM + SVG，长期挂着是常驻开销 */
let _monWasActive = false; // 停采前是否正在监控（恢复用）

function monPauseIfHidden() {
  const viewVisible = sideView === 'monitor' && !sidebarHidden;
  if (monState.sid != null && (!viewVisible || document.hidden)) {
    _monWasActive = true;
    monStop();
  }
}

function monResumeIfShown() {
  if (_monWasActive && !document.hidden && sideView === 'monitor' && !sidebarHidden) {
    _monWasActive = false;
    mountMonitor();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) monPauseIfHidden();
  else monResumeIfShown();
});

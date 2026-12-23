/* SFTP 传输队列：并发 2，底部右下角浮层显示进度 */
const tq = { items: [], running: 0, max: 2 };

function tqAdd(kind, name, run) {
  const item = { kind, name, progress: 0, status: '排队中', el: null, run, cancelled: false };
  tq.items.push(item);
  tqRender();
  tqPump();
  return item;
}

function tqPump() {
  while (tq.running < tq.max) {
    const item = tq.items.find((i) => i.status === '排队中');
    if (!item) break;
    tq.running++;
    item.status = '传输中';
    tqRender();
    item.run(item)
      .then(() => { item.status = '完成'; item.progress = 100; })
      .catch((e) => { item.status = item.cancelled ? '已取消' : '失败: ' + (e.message || e); })
      .finally(() => {
        tq.running--;
        tqRender();
        setTimeout(() => {
          tq.items = tq.items.filter((i) => i !== item || i.status === '传输中' || i.status === '排队中');
          tqRender();
        }, 3000);
      });
  }
}

function tqCancel(item) {
  if (item.status === '排队中') { item.cancelled = true; item.status = '已取消'; tqRender(); }
}

/** 关闭浮层：排队项直接取消并清空列表；传输中的项后台跑完但不再显示。
 *  sftp.js 的 onSftpProgress 会继续 tqUpdate——把已关闭标记的条目直接跳过 */
function tqDismissAll() {
  tq.items.forEach((i) => {
    if (i.status === '排队中') { i.cancelled = true; i.status = '已取消'; }
    else if (i.status === '传输中') i.dismissed = true;
  });
  tq.items = tq.items.filter((i) => !i.dismissed);
  const panel = document.getElementById('tq-panel');
  if (panel) panel.remove();
}

/* 进度回填（SftpPanel 的 onSftpProgress 调用） */
function tqUpdate(kind, name, pct) {
  const item = [...tq.items].reverse().find((i) => i.kind === kind && i.name === name && i.status === '传输中');
  if (!item || item.dismissed) return; // 浮层已关闭：不再弹回
  item.progress = pct;
  if (item.el) tqRender();
}

function tqRender() {
  let panel = document.getElementById('tq-panel');
  const actives = tq.items.filter((i) => i.status !== '完成' && i.status !== '已取消');
  if (!actives.length) {
    if (panel) panel.remove();
    return;
  }
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'tq-panel';
    document.body.appendChild(panel);
  }
  panel.innerHTML = '';
  // 头部：标题 + 关闭按钮
  const head = document.createElement('div');
  head.className = 'tq-head';
  head.innerHTML = `<span>传输（${actives.length}）</span><button class="tq-close" title="关闭（传输继续，不再提示）">✕</button>`;
  head.querySelector('.tq-close').onclick = tqDismissAll;
  panel.appendChild(head);
  actives.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'tq-row';
    row.innerHTML = `
      <span class="tq-kind">${item.kind === 'upload' ? '↑' : '↓'}</span>
      <span class="tq-name" title="${esc(item.name)}">${esc(item.name)}</span>
      <div class="tq-bar"><div class="tq-bar-fill" style="width:${item.progress}%"></div></div>
      <span class="tq-status">${item.status}${item.status === '传输中' ? ' ' + item.progress + '%' : ''}</span>
      ${item.status === '排队中' ? '<button class="tq-cancel">✕</button>' : ''}`;
    const btn = row.querySelector('.tq-cancel');
    if (btn) btn.onclick = () => tqCancel(item);
    item.el = row;
    panel.appendChild(row);
  });
}

/* SFTP 上传走队列（sftp.js 调用）；下载队列见 SftpPanel.download（保存框需用户手势） */
async function sftpUploadQueued(sid, local, remote) {
  const name = remote.split('/').pop();
  tqAdd('upload', name, async (item) => {
    await window.zshell.sftpUpload(sid, local, remote);
    window.dispatchEvent(new CustomEvent('zshell:uploaded', { detail: { remote } }));
  });
}

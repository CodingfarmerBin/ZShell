const { Client } = require('ssh2');
const { dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const Zmodem = require('zmodem.js');
const { TelnetSession } = require('./telnet');
const knownhosts = require('./knownhosts');

let seq = 0;

/* 终端输出背压：未确认输出超 PAUSE 暂停 SSH 流，渲染层回 ack 降回 RESUME 以下恢复。
 * 防止 cat 大文件时主进程无限把数据推进渲染进程造成积压卡顿 */
const FLOW_PAUSE = 8 * 1024 * 1024;
const FLOW_RESUME = 2 * 1024 * 1024;

/* 在线编辑上限：编辑器把整个文件读进渲染进程内存且 CodeMirror 逐行建 DOM，
 * 超大文件会直接卡死界面 */
const EDIT_MAX = 20 * 1024 * 1024;
/* SFTP 目录返回条数上限：上万条目的目录一次性渲染会把侧栏卡住 */
const SFTP_LIST_CAP = 2000;

function makeFlow(stream) {
  // 滑动窗口：sent/acked 同口径（发给渲染层的字符串 UTF-8 字节数），
  // 每次 resume 时把基数归一归零，避免累计绝对值随使用时长单调漂移（跨天变卡）
  const f = { sent: 0, acked: 0, _t: null };
  const resume = () => {
    clearTimeout(f._t);
    f.sent = 0;
    f.acked = 0;
    stream.resume();
  };
  f.in = (n) => {
    f.sent += n;
    if (f.sent - f.acked > FLOW_PAUSE) {
      stream.pause();
      // 兜底：ack 因任何原因没有回来时 1s 后强制恢复，
      // 宁可放弃背压也不能把会话卡死（表现为输入/回显延迟）
      clearTimeout(f._t);
      f._t = setTimeout(resume, 1000);
    }
  };
  f.ack = (n) => {
    f.acked += n;
    if (f.sent - f.acked < FLOW_RESUME) resume();
  };
  return f;
}

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

class SSHSession {
  constructor(host) {
    this.id = 's' + (++seq);
    this.host = host;
    this.conn = null;
    this.stream = null;
    this.sftpChannel = null;
    this._sftpQueue = [];
    this._sftpReady = false;
    this._userClosed = false;
    this._reconnecting = false;
    this._retries = 0;
    this._cwd = null;        // 断线前所在目录（OSC7/pwd 跟踪）
    this._lastCols = 0;
    this._lastRows = 0;
    this.onData = null;
    this.onTitle = null;
    this.onCwd = null;
    this.onClose = null;
    this.onReconnect = null;
    this.onSftpProgress = null;
  }

  connect() {
    this._opts = this._buildOpts();
    return this._openShell();
  }

  _buildOpts() {
    const opts = {
      host: this.host.host,
      port: this.host.port || 22,
      username: this.host.username,
      readyTimeout: 15000,
      keepaliveInterval: 15000,   // SSH 层心跳：防 NAT/防火墙空闲断开
      keepaliveCountMax: 8,
      // 主机密钥 TOFU：首次记录指纹，之后不匹配直接拒绝（防中间人）
      hostVerifier: (key) => {
        const buf = Buffer.isBuffer(key) ? key : (key && key.data);
        if (!buf) return true; // 拿不到原始密钥（协议层异常），交给 ssh2 默认行为
        const err = knownhosts.verify(this.host.host, this.host.port, buf);
        if (err) { this._hostKeyError = err; return false; }
        return true;
      }
    };
    if (this.host.authType === 'key') {
      opts.privateKey = this._readKey(this.host.privateKeyPath);
      if (this.host.passphrase) opts.passphrase = this.host.passphrase;
    } else {
      opts.password = this.host.password;
    }
    return opts;
  }

  /** 建立 SSH 连接并打开 shell（首次连接与重连共用） */
  _openShell() {
    this._hostKeyError = null; // 清掉上一次失败残留，避免误报
    return new Promise((resolve, reject) => {
      const c = new Client();
      this.conn = c;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; try { c.end(); } catch {} reject(new Error('连接超时')); }
      }, 20000);
      c
        .on('ready', () => {
          c.shell({ term: 'xterm-256color', cols: this._lastCols || 80, rows: this._lastRows || 24 }, (err, stream) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
              try { c.end(); } catch {} // shell 打开失败也要释放整条连接，否则 TCP/SSH 挂着泄漏
              return reject(err);
            }
            this.stream = stream;
            this.sftpChannel = null; // 旧连接的 sftp 通道已随连接失效
            this.flow = makeFlow(stream); // 输出背压记账（重连后指向新流）
            if (this._lastCols) stream.setWindow(this._lastRows, this._lastCols, 0, 0);
            // ZMODEM 哨兵：拦截 rz/sz 握手，普通输出原样放行
            this._setupZmodemSentry();
            stream.on('data', (d) => {
              // 背压记账放到 _termOut 出口，按真正发给渲染层的字符串字节数记，
              // 与渲染层 ack 完全同口径（原始字节 vs 重编码字节的漂移会跨天累积）
              if (this._zsentry) this._zsentry.consume(d);
              else this._termOut(d.toString('utf8'));
            });
            // OSC title from remote (\033]0;title\007)
            let pend = '';
            stream.on('stdioerr', (d) => {
              pend += d.toString('utf8');
              const m = pend.match(/\x1b\]0;([^\x07\x1b]*)/);
              if (m && this.onTitle) this.onTitle({ title: m[1] });
              if (pend.length > 4096) pend = '';
            });
            stream.on('close', () => { if (this.conn === c) this._handleDisconnect(); });
            this._retries = 0;
            resolve();
          });
        })
        .on('error', (err) => {
          if (this.conn !== c) return;
          if (!settled) { settled = true; clearTimeout(timer); reject(this._friendlyError(err)); }
          // 已建立后的错误：随后的 close 事件会走重连流程
        })
        .on('close', () => { if (this.conn === c) this._handleDisconnect(); })
        .connect(this._opts);
    });
  }

  _readKey(p) {
    if (!p) throw new Error('未配置私钥路径');
    return fs.readFileSync(p);
  }

  _friendlyError(err) {
    if (this._hostKeyError) return this._hostKeyError; // 指纹不匹配：给出完整指引
    const msg = err.message || String(err);
    if (/All configured authentication methods failed|authentication/i.test(msg)) {
      return new Error('认证失败：请检查用户名/密码/私钥');
    }
    if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH/i.test(msg)) {
      return new Error(`无法连接到 ${this.host.host}:${this.host.port} (${msg})`);
    }
    return err;
  }

  /* ---------- ZMODEM (rz/sz) ---------- */

  /** 终端输出统一出口（含目录跟踪/回显过滤） */
  _termOut(s) {
    this._scanCwd(s);
    this._scanPwdOutput(s);
    const filtered = this._filterEcho(s);
    if (!filtered) return;
    // zmodem 二进制传输输出不进终端（渲染层无从 ack），跳过记账
    if (this.flow && !this._zmodemBusy) this.flow.in(Buffer.byteLength(filtered, 'utf8'));
    this.onData && this.onData(filtered);
  }

  _setupZmodemSentry() {
    this._zsentry = new Zmodem.Sentry({
      to_terminal: (octets) => this._termOut(Buffer.from(octets).toString('utf8')),
      sender: (octets) => {
        if (this.stream) this.stream.write(Buffer.from(octets));
      },
      on_detect: (detection) => this._onZmodemDetect(detection),
      on_retract: () => {}
    });
  }

  async _onZmodemDetect(detection) {
    let zsession;
    try {
      zsession = await Promise.resolve(detection.confirm());
    } catch {
      return;
    }
    if (!zsession) return;
    this._zmodemBusy = true; // 传输期间暂停输出背压记账（见 _openShell）
    try {
      if (zsession.type === 'send') {
        await this._zmodemUpload(zsession);
      } else {
        await this._zmodemDownload(zsession);
      }
    } catch (err) {
      this.onData && this.onData(`\r\n\x1b[31mZMODEM 传输出错: ${err.message}\x1b[0m\r\n`);
    } finally {
      this._zmodemBusy = false;
    }
  }

  /** 远端 rz：选择本地文件上传 */
  async _zmodemUpload(zsession) {
    const r = await dialog.showOpenDialog({
      title: 'ZMODEM 上传（rz）- 选择要发送的文件',
      properties: ['openFile', 'multiSelections']
    });
    if (r.canceled || !r.filePaths.length) {
      this.onData && this.onData('\r\n\x1b[33mZMODEM: 已取消上传\x1b[0m\r\n');
      await zsession.close();
      return;
    }
    for (const f of r.filePaths) {
      const st = fs.statSync(f);
      const base = path.basename(f);
      const xfer = await zsession.send_offer({
        name: base,
        size: st.size,
        mode: st.mode,
        mtime: Math.floor(st.mtimeMs / 1000)
      });
      if (!xfer) continue; // 对端跳过
      this.onData && this.onData(`\r\n\x1b[33mZMODEM 上传: ${base}（${fmtBytes(st.size)}）…\x1b[0m\r\n`);
      await new Promise((res, rej) => {
        const rs = fs.createReadStream(f);
        let sent = 0, last = 0;
        rs.on('data', (chunk) => {
          sent += chunk.length;
          xfer.send(chunk);
          const now = Date.now();
          if (now - last > 500) {
            last = now;
            const pct = st.size ? Math.floor((sent / st.size) * 100) : 0;
            this.onData && this.onData(`\x1b[33m  ${pct}%\r\x1b[0m`);
          }
        });
        rs.on('end', () => xfer.end(Buffer.alloc(0)).then(res, rej));
        rs.on('error', rej);
      });
      this.onData && this.onData(`\r\n\x1b[32mZMODEM 已上传: ${base}\x1b[0m\r\n`);
    }
    await zsession.close();
  }

  /** 远端 sz：接收文件 */
  async _zmodemDownload(zsession) {
    zsession.on('offer', async (offer) => {
      const d = offer.get_details();
      const base = path.basename(d.name || 'zmodem-file');
      const save = await dialog.showSaveDialog({
        title: 'ZMODEM 接收（sz）- 保存文件',
        defaultPath: base
      });
      if (save.canceled || !save.filePath) {
        offer.skip();
        this.onData && this.onData(`\r\n\x1b[33mZMODEM: 已跳过 ${base}\x1b[0m\r\n`);
        return;
      }
      const chunks = [];
      let got = 0, last = 0;
      offer.on('input', (octets) => {
        got += octets.length;
        chunks.push(Buffer.from(octets));
        const now = Date.now();
        if (now - last > 500) {
          last = now;
          const pct = d.size ? Math.floor((got / d.size) * 100) : 0;
          this.onData && this.onData(`\x1b[33m${base} ${pct}%\r\x1b[0m`);
        }
      });
      this.onData && this.onData(`\r\n\x1b[33mZMODEM 接收: ${base}（${fmtBytes(d.size)}）…\x1b[0m\r\n`);
      await offer.accept();
      fs.writeFileSync(save.filePath, Buffer.concat(chunks));
      this.onData && this.onData(`\r\n\x1b[32mZMODEM 已保存: ${save.filePath}\x1b[0m\r\n`);
    });
    zsession.on('session_end', () => {
      this.onData && this.onData('\r\n\x1b[32mZMODEM 接收完成\x1b[0m\r\n');
    });
    await zsession.start();
  }

  /* ---------- 监控（exec 通道读 /proc） ---------- */

  run(cmd) {
    return new Promise((resolve, reject) => {
      if (!this.conn) return reject(new Error('未连接'));
      let settled = false;
      let st = null; // 超时后销毁 exec 通道，避免挂死的命令泄漏通道
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { st && st.destroy(); } catch {}
          reject(new Error('命令执行超时'));
        }
      }, 8000);
      this.conn.exec(cmd, (err, stream) => {
        if (err) { clearTimeout(timer); if (!settled) { settled = true; reject(err); } return; }
        st = stream;
        let out = '';
        stream.on('data', (d) => (out += d.toString('utf8')));
        stream.on('error', (e2) => { clearTimeout(timer); if (!settled) { settled = true; reject(e2); } });
        stream.on('close', () => {
          clearTimeout(timer);
          if (!settled) { settled = true; resolve(out); }
        });
        stream.stderr.on('data', () => {});
      });
    });
  }

  /** 一次性采集系统信息：发行版 / CPU 型号 / 核数（物理+逻辑）/ 内存总量 */
  async monitorInfo() {
    const out = await this.run([
      'os=$(grep -m1 PRETTY_NAME /etc/os-release 2>/dev/null | cut -d\\" -f2)',
      '[ -n "$os" ] || os=$(head -1 /etc/redhat-release 2>/dev/null)',
      '[ -n "$os" ] || os=$(uname -sr)',
      'echo "$os"; echo ---',
      'model=$(grep -m1 -iE \'^model name\' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed \'s/^ *//\')',
      '[ -n "$model" ] || model=$(uname -m)',
      'echo "$model"; echo ---',
      // 逻辑核数：直接数 cpuinfo，不受 nproc 那种亲和性/容器配额影响
      'grep -c ^processor /proc/cpuinfo; echo ---',
      // 物理核数：lscpu 的 Core,Socket 去重计数；无 lscpu 时为 0（前端只显示逻辑核）
      'lscpu -p=Core,Socket 2>/dev/null | grep -v \'^#\' | sort -u | wc -l; echo ---',
      'awk \'/^MemTotal/{print $2*1024}\' /proc/meminfo'
    ].join('; '));
    const p = out.split(/---/).map((x) => x.trim());
    return {
      os: p[0] || '',
      model: p[1] || '',
      cores: parseInt(p[2], 10) || 0,        // 逻辑核
      physical: parseInt(p[3], 10) || 0,     // 物理核
      memTotal: parseInt(p[4], 10) || 0
    };
  }

  async monitorSample() {
    const out = await this.run(
      'cat /proc/stat /proc/meminfo /proc/net/dev /proc/loadavg /proc/diskstats 2>/dev/null; echo ---; df -B1 -P 2>/dev/null'
    );
    const prev = this._monPrev || {};
    const sample = {};

    // CPU：/proc/stat 首行
    const cpuM = out.match(/cpu\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/);
    if (cpuM) {
      const v = cpuM.slice(1).map(Number);
      const total = v.reduce((a, b) => a + b, 0);
      const idle = v[3] + v[4];
      if (prev.cpuTotal != null) {
        const dTotal = total - prev.cpuTotal, dIdle = idle - prev.cpuIdle;
        sample.cpu = dTotal > 0 ? Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)) : 0;
      }
      this._monPrev = { ...this._monPrev, cpuTotal: total, cpuIdle: idle };
    }
    // 内存：/proc/meminfo
    const mem = {};
    let m;
    const re = /(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)/g;
    while ((m = re.exec(out))) mem[m[1]] = +m[2] * 1024;
    if (mem.MemTotal) {
      const used = mem.MemTotal - mem.MemAvailable;
      sample.mem = { total: mem.MemTotal, used, pct: Math.round((used / mem.MemTotal) * 100) };
      if (mem.SwapTotal) {
        sample.swap = { total: mem.SwapTotal, used: mem.SwapTotal - mem.SwapFree,
          pct: Math.round(((mem.SwapTotal - mem.SwapFree) / mem.SwapTotal) * 100) };
      }
    }
    // 网络：/proc/net/dev 全网卡累计
    let rx = 0, tx = 0;
    const netRe = /:\s*(\d+)(?:\s+\d+){7}\s+(\d+)(?:\s+\d+){7}\s*$/gm;
    while (m = netRe.exec(out)) { rx += +m[1]; tx += +m[2]; }
    const dt = this._monTime ? (Date.now() - this._monTime) / 1000 : 0;
    if (prev.rx != null && dt > 0) {
      sample.net = { rx: Math.max(0, (rx - prev.rx) / dt), tx: Math.max(0, (tx - prev.tx) / dt) };
    }
    this._monPrev = { ...this._monPrev, rx, tx };

    // 线程数：/proc/loadavg 第 4 字段 running/total（total=内核调度实体总数）
    // procs_blocked：因等磁盘 IO 而挂起的任务数（持续偏高说明存储成瓶颈）
    const laM = out.match(/^[ \t]*[\d.]+[ \t]+[\d.]+[ \t]+[\d.]+[ \t]+(\d+)\/(\d+)/m);
    if (laM) sample.threads = +laM[2];
    const pbM = out.match(/procs_blocked (\d+)/);
    if (pbM) sample.blocked = +pbM[1];

    // 磁盘 IO：/proc/diskstats 整盘设备的读写完成数/扇区数，差分出 IOPS 与吞吐
    // in-flight：当前在磁盘队列中排队的 IO 请求数（正常接近 0，打满说明设备过载）
    const DEV_RE = /^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|dm-\d+|mmcblk\d+)$/;
    let dRead = 0, dWrite = 0, dSecR = 0, dSecW = 0, dFlight = 0;
    const dsRe = /^\s*\d+\s+\d+\s+(\S+)\s+(\d+)\s+\d+\s+(\d+)\s+\d+\s+(\d+)\s+\d+\s+(\d+)\s+\d+\s+(\d+)/gm;
    while (m = dsRe.exec(out)) {
      if (!DEV_RE.test(m[1])) continue; // 跳过分区（sda1 等），避免与整盘重复计数
      dRead += +m[2]; dSecR += +m[3]; dWrite += +m[4]; dSecW += +m[5]; dFlight += +m[6];
    }
    if (prev.dRead != null && dt > 0) {
      sample.io = {
        r: Math.max(0, (dRead - prev.dRead) / dt),
        w: Math.max(0, (dWrite - prev.dWrite) / dt),
        rBps: Math.max(0, (dSecR - prev.dSecR) / dt * 512),
        wBps: Math.max(0, (dSecW - prev.dSecW) / dt * 512),
        q: dFlight
      };
    }
    this._monPrev = { ...this._monPrev, dRead, dWrite, dSecR, dSecW };
    this._monTime = Date.now();
    // 磁盘：df 所有挂载点（过滤 tmpfs/overlay 等伪文件系统），根分区兜底字段保留
    const PSEUDO_FS = /^(tmpfs|devtmpfs|udev|shm|overlay|squashfs|none|cgroup|efivarfs|iso9660|loop)/i;
    const disks = [];
    const dfPart = out.split(/---/)[1] || '';
    const dfRe = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/gm;
    while (m = dfRe.exec(dfPart)) {
      if (PSEUDO_FS.test(m[1])) continue;
      const total = +m[2], used = +m[3];
      disks.push({
        mount: m[5].trim(),
        total,
        used,
        pct: total ? Math.round((used / total) * 100) : 0
      });
      if (disks.length >= 8) break;
    }
    if (disks.length) {
      sample.disks = disks;
      const root = disks.find((d) => d.mount === '/') || disks[0];
      sample.disk = { total: root.total, used: root.used, pct: root.pct };
    }
    return sample;
  }

  /* ---------- 断线重连 ---------- */

  _handleDisconnect() {
    if (this._userClosed || this._reconnecting) return;
    this._reconnecting = true;
    this.stream = null;
    if (this.sftpChannel) { try { this.sftpChannel.end(); } catch {} }
    this.sftpChannel = null;

    const attempt = this._retries + 1;
    const MAX_RETRY = 3;
    if (attempt > MAX_RETRY) {
      this.onData && this.onData('\r\n\x1b[31m── 自动重连失败，连接已关闭 ──\x1b[0m\r\n');
      this._finalClose();
      return;
    }
    this._retries = attempt;
    const delay = [2000, 5000, 10000][attempt - 1];
    this.onData && this.onData(`\r\n\x1b[33m── 连接断开，${delay / 1000} 秒后自动重连（${attempt}/${MAX_RETRY}）… ──\x1b[0m\r\n`);
    setTimeout(async () => {
      if (this._userClosed) { this._reconnecting = false; return; }
      try {
        await this._openShell();
        this._reconnecting = false;
        this.onData && this.onData('\r\n\x1b[32m── 重连成功 ──\x1b[0m\r\n');
        // 无感恢复：回到断线前的目录（隐藏执行，终端不显示命令）
        if (this._cwd) this.exec('cd ' + shQuote(this._cwd), { hidden: true });
        if (this.onReconnect) this.onReconnect();
      } catch (err) {
        this.onData && this.onData(`\r\n\x1b[31m── 重连失败: ${err.message} ──\x1b[0m\r\n`);
        this._reconnecting = false;
        this._handleDisconnect(); // 尝试下一次或放弃
      }
    }, delay);
  }

  _finalClose() {
    if (this._userClosed && this._finalClosed) return;
    this._finalClosed = true;
    if (this.sftpChannel) { try { this.sftpChannel.end(); } catch {} }
    if (this.conn) { try { this.conn.end(); } catch {} }
    if (this.onClose) this.onClose();
  }

  /* ---------- IO ---------- */

  write(data) {
    if (this.stream) {
      this._feedInputTracker(data);
      this.stream.write(data);
    }
  }

  resize(cols, rows) {
    this._lastCols = cols;
    this._lastRows = rows;
    if (this.stream) this.stream.setWindow(rows, cols, 0, 0);
  }

  /** 在交互 shell 中执行命令（作为键盘输入发送，作用于当前 shell 环境）。
   *  opts.hidden: 命令回显被过滤，终端不显示 */
  exec(cmd, opts) {
    if (!this.stream) return;
    if ((opts && opts.hidden) || cmd.includes(']7;file://')) {
      this._echoFilter = cmd;
      this._echoBuf = '';
      clearTimeout(this._echoTimer);
      this._echoTimer = setTimeout(() => this._flushEchoFilter(), 3000);
    }
    this.stream.write(cmd + '\n');
  }

  /** 从输出流中剥离隐藏命令自身的回显 */
  _filterEcho(s) {
    if (!this._echoFilter) return s;
    this._echoBuf += s;
    const i = this._echoBuf.indexOf(this._echoFilter);
    if (i === -1) {
      const keep = Math.max(0, this._echoBuf.length - this._echoFilter.length + 1);
      const out = this._echoBuf.slice(0, keep);
      this._echoBuf = this._echoBuf.slice(keep);
      return out;
    }
    let end = i + this._echoFilter.length;
    if (this._echoBuf[end] === '\r') end++;
    if (this._echoBuf[end] === '\n') end++;
    const out = this._echoBuf.slice(0, i) + this._echoBuf.slice(end);
    this._echoFilter = null;
    clearTimeout(this._echoTimer);
    this._echoBuf = '';
    return out;
  }

  _flushEchoFilter() {
    if (!this._echoFilter) return;
    const out = this._echoBuf;
    this._echoBuf = '';
    this._echoFilter = null;
    if (out && this.onData) this.onData(out);
  }

  /* ---------- 目录跟踪 ---------- */

  /** 扫描 OSC 7 (file://host/path) 以跟踪 shell 当前目录 */
  _scanCwd(s) {
    this._cwdBuf = (this._cwdBuf || '') + s;
    if (this._cwdBuf.length > 8192) this._cwdBuf = this._cwdBuf.slice(-4096);
    const re = /\x1b\]7;file:\/\/[^\/]*(\/[^\x07\x1b]*)[\x07\x1b]/g;
    let m, last = null;
    while ((m = re.exec(this._cwdBuf))) last = m[1];
    if (last !== null) {
      this._cwdBuf = '';
      // 不以上一次缓存 _cwd 去重：每次都如实上报最新 pwd，
      // 由持有「展示目录」的渲染层比对 rootPath，不一致才切换。
      // _cwd 仅记录最近目录供重连恢复使用。
      this._cwd = last;
      if (this.onCwd) this.onCwd(last);
    }
  }

  /** 跟踪用户键入的命令行；识别 `pwd` 后解析其输出自动上报目录 */
  _feedInputTracker(data) {
    for (const ch of data) {
      if (ch === '\r' || ch === '\n') {
        const line = (this._inLine || '').trim();
        if (/^pwd\s*;?\s*$/.test(line)) {
          this._expectPwd = true;
          this._pwdBuf = '';
        }
        this._inLine = '';
      } else if (ch === '\x7f' || ch === '\b') {
        this._inLine = (this._inLine || '').slice(0, -1);
      } else if (ch >= ' ') {
        this._inLine = (this._inLine || '') + ch;
        if (this._inLine.length > 256) this._inLine = this._inLine.slice(-256);
      }
    }
  }

  /** 解析 pwd 命令的输出（第一个形如绝对路径的 token） */
  _scanPwdOutput(s) {
    if (!this._expectPwd) return;
    this._pwdBuf = (this._pwdBuf || '') + s;
    if (this._pwdBuf.length > 4096) { this._expectPwd = false; this._pwdBuf = ''; return; }
    const clean = this._pwdBuf
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
      .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '');
    // 提示符行特征：xxx@xxx:~# / [root@host ~]# / C:\> 等，遇到就放弃本次解析
    const PROMPT_RE = /[@:]\s*[~\/][^\n]*[#\$%]\s*$|^\[[^\]]*[#\$%]\s*$|^[A-Za-z]:\\.*>\s*$/;
    const lines = clean.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!t) continue;
      if (/\bpwd\s*;?\s*$/.test(t)) continue; // 回显的命令行本身
      // 行内提取绝对路径 token（提示符与路径同行如 "~ $ pwd" 已被上一条跳过；
      // pwd 输出行可能带前后噪声，取第一个 / 开头到行尾的连续段）
      const m = t.match(/(\/[^\s]+)/);
      if (m && /^[~\/]/.test(m[1])) {
        this._expectPwd = false;
        this._pwdBuf = '';
        const p = m[1];
        // 同上：不以上一次缓存去重，每次 pwd 都上报，由渲染层与展示目录比对
        this._cwd = p;
        if (this.onCwd) this.onCwd(p);
        return;
      }
      if (PROMPT_RE.test(t)) { // 提示符先到而路径没出现：输出不是 pwd 的（放弃）
        this._expectPwd = false;
        this._pwdBuf = '';
        return;
      }
      // 其它行（标题栏输出等）：继续等下一行，不轻易放弃
    }
  }

  /* ---------- SFTP ---------- */

  /** lazily open & cache an sftp channel */
  sftp() {
    if (this._userClosed || this._finalClosed) return Promise.reject(new Error('会话已关闭'));
    if (this.sftpChannel) return Promise.resolve(this.sftpChannel);
    return new Promise((resolve, reject) => {
      if (!this.conn) return reject(new Error('未连接'));
      this.conn.sftp((err, sftp) => {
        if (err) return reject(err);
        this.sftpChannel = sftp;
        resolve(sftp);
      });
    });
  }

  _progress(kind, name, transferred, total) {
    if (this.onSftpProgress) {
      this.onSftpProgress({ kind, name, transferred, total });
    }
  }

  async sftpOp(fn, ...args) {
    const sftp = await this.sftp();
    switch (fn) {
      case 'list': {
        const items = await this._list(sftp, args[0]);
        return {
          items: items.slice(0, SFTP_LIST_CAP),
          total: items.length,
          truncated: items.length > SFTP_LIST_CAP
        };
      }
      case 'realpath':
        return new Promise((res, rej) => sftp.realpath(args[0], (e, r) => (e ? rej(e) : res(r))));
      case 'mkdir':
        return new Promise((res, rej) => sftp.mkdir(args[0], (e) => e ? rej(e) : res()));
      case 'rename':
        return new Promise((res, rej) => sftp.rename(args[0], args[1], (e) => e ? rej(e) : res()));
      case 'delete':
        return this._delete(sftp, args[0]);
      case 'upload':
        return this._upload(sftp, args[0], args[1]);
      case 'download':
        return this._download(sftp, args[0], args[1]);
      case 'readFile':
        return this._readFile(sftp, args[0]);
      case 'writeFile':
        return this._writeFile(sftp, args[0], args[1], args[2]);
      default:
        throw new Error('unknown sftp op: ' + fn);
    }
  }

  _list(sftp, dirPath) {
    return new Promise((resolve, reject) => {
      sftp.readdir(dirPath, (err, items) => {
        if (err) return reject(err);
        const list = items.map((it) => ({
          name: it.filename,
          isDir: it.attrs.isDirectory(),
          size: it.attrs.size,
          mtime: attrs_mtime(it.attrs),
          mode: it.attrs.mode
        }));
        list.sort((a, b) =>
          b.isDir - a.isDir || a.name.localeCompare(b.name, undefined, { numeric: true })
        );
        resolve(list);
      });
    });
  }

  _delete(sftp, target) {
    const self = this;
    return new Promise((resolve, reject) => {
      sftp.stat(target, (err, st) => {
        if (err) return reject(err);
        if (st.isDirectory()) {
          self._list(sftp, target)
            .then((items) =>
              Promise.all(items.map((it) => self._delete(sftp, target + '/' + it.name)))
            )
            .then(() => new Promise((res, rej) => sftp.rmdir(target, (e) => e ? rej(e) : res())))
            .then(resolve, reject);
        } else {
          sftp.unlink(target, (e) => (e ? reject(e) : resolve()));
        }
      });
    });
  }

  _upload(sftp, local, remote) {
    const self = this;
    const total = fs.statSync(local).size;
    let sent = 0;
    return new Promise((resolve, reject) => {
      const rs = fs.createReadStream(local);
      const ws = sftp.createWriteStream(remote);
      rs.on('data', (chunk) => {
        sent += chunk.length;
        self._progress('upload', remote, sent, total);
      });
      ws.on('close', () => resolve());
      ws.on('error', reject);
      rs.on('error', reject);
      rs.pipe(ws);
    });
  }

  _download(sftp, remote, local) {
    const self = this;
    return new Promise((resolve, reject) => {
      sftp.stat(remote, (err, st) => {
        if (err) return reject(err);
        const total = st.size;
        let got = 0;
        const rs = sftp.createReadStream(remote);
        const ws = fs.createWriteStream(local);
        rs.on('data', (chunk) => {
          got += chunk.length;
          self._progress('download', remote, got, total);
        });
        ws.on('close', () => resolve());
        ws.on('error', reject);
        rs.on('error', reject);
        rs.pipe(ws);
      });
    });
  }

  _readFile(sftp, p) {
    return new Promise((resolve, reject) => {
      let mode;
      sftp.stat(p, (err, st) => {
        if (err) return reject(err);
        if (st.size > EDIT_MAX) {
          return reject(new Error(`文件 ${fmtBytes(st.size)} 超过在线编辑上限 ${fmtBytes(EDIT_MAX)}，请下载后本地编辑`));
        }
        mode = st.mode;
        const chunks = [];
        const rs = sftp.createReadStream(p);
        rs.on('data', (c) => chunks.push(c));
        rs.on('end', () => resolve({ content: Buffer.concat(chunks).toString('utf8'), mode }));
        rs.on('error', reject);
      });
    });
  }

  _writeFile(sftp, p, content, mode) {
    return new Promise((resolve, reject) => {
      const ws = sftp.createWriteStream(p, { mode: mode || 0o644 });
      ws.on('close', () => resolve());
      ws.on('error', reject);
      ws.end(content, 'utf8');
    });
  }

  /* ---------- 生命周期 ---------- */

  /** 用户主动关闭 */
  close() {
    this._userClosed = true;
    this._finalClose();
  }
}

function attrs_mtime(attrs) {
  try { return attrs.mtime * 1000; } catch { return 0; }
}

class SSHManager {
  constructor() {
    this.sessions = new Map();
    this._monTimers = new Map();
  }

  async connect(host, onData, onTitle) {
    const Sess = host.protocol === 'telnet' ? TelnetSession : SSHSession;
    const s = new Sess(host);
    s.onData = onData;
    if (onTitle) s.onTitle = onTitle;
    await s.connect();
    this.sessions.set(s.id, s);
    return { sessionId: s.id, title: host.name };
  }

  /** id 可能是主会话 s1 或子 shell s1#2 */
  _owner(id) {
    const base = String(id).split('#')[0];
    return this.sessions.get(base);
  }

  write(id, data) {
    const s = this._owner(id);
    if (!s) return;
    if (String(id).includes('#')) s.subs?.get(id)?.stream.write(data);
    else s.write(data);
  }
  resize(id, cols, rows) {
    const s = this._owner(id);
    if (!s) return;
    if (String(id).includes('#')) s.subs?.get(id)?.stream.setWindow(rows, cols, 0, 0);
    else s.resize(cols, rows);
  }
  exec(id, cmd) { this._owner(id)?.exec?.(cmd); }

  /** 在已有 SSH 连接上开第二个 shell（分屏用），不重新登录 */
  openSubShell(id) {
    const s = this.sessions.get(id);
    if (!s || s.isTelnet) return Promise.reject(new Error('该会话不支持分屏'));
    return new Promise((resolve, reject) => {
      const subId = s.id + '#' + ((s._subSeq = (s._subSeq || 0) + 1));
      s.conn.shell({ term: 'xterm-256color', cols: s._lastCols || 80, rows: s._lastRows || 24 }, (err, stream) => {
        if (err) return reject(err);
        if (s._lastCols) stream.setWindow(s._lastRows, s._lastCols, 0, 0);
        const flow = makeFlow(stream); // 子 shell 同样做输出背压
        const sub = { stream, flow, onData: null, onClose: null };
        if (!s.subs) s.subs = new Map();
        s.subs.set(subId, sub);
        stream.on('data', (d) => {
          const str = d.toString('utf8');
          flow.in(Buffer.byteLength(str, 'utf8')); // 与渲染层 ack 同口径
          sub.onData && sub.onData(str);
        });
        stream.on('close', () => { s.subs.delete(subId); sub.onClose && sub.onClose(); });
        resolve(subId);
      });
    });
  }

  /** 取分屏子 shell 对象（main.js 接线 onData/onClose 用） */
  getSub(id) {
    if (!String(id).includes('#')) return null;
    const s = this._owner(id);
    return s && s.subs ? s.subs.get(id) : null;
  }

  /** 渲染层回 ack：主会话或子 shell 的输出背压 */
  ack(id, n) {
    if (!Number.isFinite(n) || n <= 0) return;
    if (String(id).includes('#')) {
      const sub = this.getSub(id);
      if (sub) sub.flow.ack(n);
      return;
    }
    const s = this.sessions.get(id);
    if (s && s.flow) s.flow.ack(n);
  }

  close(id) {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.subs) for (const sub of s.subs.values()) sub.stream.close();
    s.close();
    this.stopMonitor(id);
    this.sessions.delete(id);
  }
  onClose(id, cb) { const s = this._owner(id) || this.sessions.get(id); if (s) s.onClose = cb; }
  onCwd(id, cb) { const s = this.sessions.get(id); if (s) s.onCwd = cb; }
  onReconnect(id, cb) { const s = this.sessions.get(id); if (s) s.onReconnect = cb; }
  onSftpProgress(id, cb) { const s = this.sessions.get(id); if (s) s.onSftpProgress = cb; }

  /* 监控 */
  startMonitor(id, cb) {
    const s = this.sessions.get(id);
    if (!s || s.isTelnet || !s.monitorSample) return false;
    this.stopMonitor(id);
    s.monitorInfo().then((info) => cb({ info })).catch(() => {}); // 顶部系统信息，一次性
    s.monitorSample().catch((e) => cb({ error: e.message })); // 首采建基线
    this._monTimers.set(id, setInterval(async () => {
      try { cb(await s.monitorSample()); }
      catch (e) { cb({ error: e.message }); }
    }, 3000));
    return true;
  }
  stopMonitor(id) {
    const t = this._monTimers.get(id);
    if (t) { clearInterval(t); this._monTimers.delete(id); }
  }

  sftp(id, fn, ...args) {
    const s = this.sessions.get(id);
    if (!s) return Promise.reject(new Error('会话不存在'));
    return s.sftpOp(fn, ...args);
  }

  closeAll() {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
    for (const t of this._monTimers.values()) clearInterval(t);
    this._monTimers.clear();
  }
}

module.exports = { SSHManager };

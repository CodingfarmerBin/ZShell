const net = require('net');

let seq = 0;
const IAC = 255, DONT = 254, DO = 253, WONT = 252, WILL = 251, SB = 250, SE = 240;

/** Telnet 会话：实现与 SSHSession 相同的回调接口（onData/write/resize/close） */
class TelnetSession {
  constructor(host) {
    this.id = 't' + (++seq);
    this.host = host;
    this.isTelnet = true;
    this.socket = null;
    this.onData = null;
    this.onClose = null;
    this._buf = Buffer.alloc(0);
    this._userClosed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: this.host.host, port: this.host.port || 23 });
      this.socket = s;
      s.setTimeout(15000, () => { if (!this._opened) { s.destroy(); reject(new Error('连接超时')); } });
      s.on('connect', () => {
        this._opened = true;
        s.setTimeout(0);
        // 禁用所有协商选项，要求明文透传
        resolve();
      });
      s.on('data', (d) => {
        const out = this._negotiate(d);
        if (out.length && this.onData) this.onData(out.toString('binary'));
      });
      s.on('error', (err) => {
        if (!this._opened) reject(new Error(`无法连接到 ${this.host.host}:${this.host.port || 23} (${err.message})`));
        else this._finish();
      });
      s.on('close', () => this._finish());
    });
  }

  /** error 之后必然还会来 close，只上报一次 */
  _finish() {
    if (this._finished) return;
    this._finished = true;
    if (this.onClose) this.onClose();
  }

  /** 处理 IAC 协商：一律拒绝，输出透传其余字节 */
  _negotiate(d) {
    this._buf = Buffer.concat([this._buf, d]);
    const out = [];
    let i = 0;
    const b = this._buf;
    while (i < b.length) {
      if (b[i] !== IAC) { out.push(b[i]); i++; continue; }
      if (i + 1 >= b.length) break; // 不完整，等下个包
      const cmd = b[i + 1];
      if (cmd === IAC) { out.push(IAC); i += 2; continue; }
      if (cmd === DO || cmd === DONT || cmd === WILL || cmd === WONT) {
        if (i + 2 >= b.length) break;
        const opt = b[i + 2];
        const reply = cmd === DO ? WONT : DONT; // 你要我开→拒绝；你要开→不许
        this.socket && this.socket.write(Buffer.from([IAC, reply, opt]));
        i += 3;
        continue;
      }
      if (cmd === SB) { // 子协商整体跳过直到 SE
        let j = i + 2;
        while (j + 1 < b.length && !(b[j] === IAC && b[j + 1] === SE)) j++;
        if (j + 1 >= b.length) break;
        i = j + 2;
        continue;
      }
      i += 2; // 其他两字节命令
    }
    this._buf = b.slice(i);
    return Buffer.from(out);
  }

  write(data) { if (this.socket) this.socket.write(data); }
  resize() { /* telnet 无窗口协议（NAWS 已拒绝），忽略 */ }
  exec() { /* telnet 不支持隐藏命令 */ }
  close() { this._userClosed = true; this.socket && this.socket.destroy(); }

  get sftpChannel() { return null; }
  sftp() { return Promise.reject(new Error('Telnet 会话不支持文件面板')); }
  sftpOp() { return Promise.reject(new Error('Telnet 会话不支持文件操作')); }
}

module.exports = { TelnetSession };

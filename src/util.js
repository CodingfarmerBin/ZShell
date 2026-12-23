/* 全局工具函数：必须在其它模块之前加载（index.html 中排在最前） */

/** HTML 转义：所有把不可信文本写进 innerHTML 的地方必须先过这个 */
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

/** 字节数 → 人类可读（渲染进程统一用这份；主进程 lib/ssh.js 另有一份，进程隔离无法共享） */
function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

# ZShell

轻量级 SSH 客户端（Electron + xterm.js + ssh2，无打包器），Windows 桌面应用。

## 功能

- **多标签 SSH/Telnet 终端**：分屏、全匹配搜索高亮、ZMODEM（rz/sz）、断线自动重连、主机密钥指纹校验（TOFU）
- **SFTP 文件面板**：树形浏览、上传下载（拖拽出窗口直接下载）、在线编辑（Ctrl+S 回传）、目录跟随终端 pwd
- **内置编辑器**：远端文件直接编辑，按扩展名语法高亮，Ctrl+F 文件内搜索
- **服务器监控**：发行版/CPU/内存信息卡、CPU/内存迷你曲线、多磁盘、网络、磁盘 IO 队列/阻塞、线程数
- **数据库客户端**：MySQL / OceanBase / Oracle（瘦模式）/ Elasticsearch（REST），侧栏库-表-字段树、SQL 自动补全、多语句执行、格式预检、断连自动重连、DDL 后侧栏自动刷新
- **笔记**：Markdown 编辑/分屏/预览、多层分组、全局全文搜索、发送命令到终端
- **其它**：主机分组、数据目录可迁移、配置导入导出（safeStorage 加密存储）、便携版打包

## 运行

```bash
npm install
npm start
```

## 打包便携版

```bash
npm run dist   # 输出 dist/ZShell-Portable-<version>.exe
```

## 目录结构

```
main.js            主进程：窗口、IPC 路由、协议
preload.js         contextBridge 安全 API
lib/               主进程模块：ssh 会话、db 管理器、存储、监控采集
src/               渲染进程：终端、SFTP、编辑器、数据库、笔记、监控
scripts/           构建辅助脚本
```

## 安全说明

- 密码经 Electron safeStorage（Windows DPAPI）加密落盘，编辑回显为明文（产品需求）
- SSH 主机密钥首次连接记录指纹（`数据目录/known_hosts.json`），不匹配拒绝连接
- 笔记预览经 DOMPurify 净化；窗口禁止外部导航/弹窗

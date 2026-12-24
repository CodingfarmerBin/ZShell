# ZShell

面向 Windows 的轻量级多协议连接客户端，基于 Electron + xterm.js + ssh2 构建，无打包器、无前端构建链，开箱即用。

把 **SSH / Telnet 终端、SFTP 文件管理、数据库客户端、Kafka 读写、服务器监控、Markdown 笔记** 集成在一个窗口里，连接配置集中在侧栏「连接资源」统一管理。

## 快速开始

**方式一：双击启动（推荐）**

```bat
start.bat
```

脚本会优先使用项目内 `node_modules\electron\dist\electron.exe`，免全局依赖；若未安装依赖，会提示执行 `npm install`。

**方式二：命令行启动**

```bash
npm install
npm start
```

> 若 electron 二进制下载被网络拦截，可设置镜像后单独补装：
> `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ npm install electron@31`

**打包便携版**

```bash
npm run dist    # 输出 dist/ZShell-Portable-<version>.exe
```

## 功能一览

### 终端（SSH / Telnet）
- 多标签页，自定义分屏、断线自动重连、主机密钥指纹校验（TOFU）
- 全匹配搜索高亮、自适应字号、终端标题同步
- ZMODEM 文件传输（`rz` / `sz`）
- 通过 OSC7 / `pwd` 跟踪当前工作目录，联动 SFTP 面板与会话恢复

### SFTP 文件面板
- 顶栏文件夹按钮呼出内嵌面板，树形浏览、上传/下载、新建目录、重命名、删除
- 支持把文件直接拖出窗口下载，支持在线编辑并 `Ctrl+S` 回传
- 目录跟随终端 `pwd`：仅当展示目录与当前 `pwd` 不一致时才切换

### 数据库客户端
- 支持 **MySQL / OceanBase / Oracle（瘦模式）/ Elasticsearch（REST）**，兼容 Doris 等 MySQL 协议方言
- 侧栏「库 → 表 → 字段」树、SQL 补全、多语句执行、结果表格与 JSON 查看
- 断连自动重连、DDL 后侧栏自动刷新；自动剥离 `default_cluster:` 等集群前缀

### Kafka 读写
- 连接管理支持分组、测试连接、只读开关
- 认证全覆盖：无认证 / SASL-PLAIN / SCRAM-SHA-256 / SCRAM-SHA-512 / GSSAPI(Kerberos) / OAuthBearer，以及 SSL / TLS / mTLS
- Topic 与分区树、按分区/偏移量消费、暂停/停止、消息详情查看
- 生产消息前二次确认；只读模式下禁止写入

### Markdown 笔记
- Typora 风格即时渲染（Vditor `ir` 模式），所见即所得
- 多层分组、全局全文搜索、自动保存、一键发送内容到终端
- 支持 `Ctrl+F` 查找、`Ctrl+S` 保存

### 服务器监控
- 发行版 / CPU / 内存信息卡、CPU 与内存迷你曲线
- 多磁盘、网络、磁盘 IO 队列与阻塞、线程数

### 外观与设置
- 侧栏「设置」支持 **暗黑 / 明亮** 主题切换，联动终端、编辑器、笔记与 Kafka 工作区
- 数据目录可迁移（自定义路径失效自动回退默认）、配置导入导出
- 欢迎页快捷入口与最近连接

## 快捷键

| 场景 | 快捷键 | 说明 |
| --- | --- | --- |
| 终端 / 编辑器 / 笔记 | `Ctrl+F` | 查找 |
| 编辑器 / 笔记 / SFTP 在线编辑 | `Ctrl+S` | 保存 / 回传 |
| 终端 / 编辑器 | `Ctrl+E` | 快捷操作 |

## 数据目录与安全

- 默认数据目录为 `%APPDATA%\ZShell\data`，可在「设置 → 数据」中更改或打开
- 主机、数据库、Kafka 的密码与令牌经 Electron `safeStorage`（Windows DPAPI）加密落盘；编辑回显为明文以便修改
- SSH 主机密钥首次连接记录指纹（`known_hosts.json`），指纹不匹配时拒绝连接
- 笔记预览经 DOMPurify 净化；窗口禁止外部导航与弹窗
- 配置导入导出便于备份与迁移

## 目录结构

```
main.js             主进程：窗口、IPC 路由、生命周期与退出清理
preload.js          contextBridge 安全 API（zshell.*）
lib/
  ssh.js            SSH 会话、背压流控、目录跟踪、ZMODEM
  telnet.js         Telnet 会话
  db.js             数据库引擎（MySQL/OceanBase/Oracle/ES）
  kafka.js          Kafka 引擎（消费/生产/元数据/只读）
  store.js          通用 JSON 存储
  kafkas.js / dbs.js / notes.js / knownhosts.js / config.js  各模块持久化
src/
  index.html        页面骨架与弹窗
  app.js            资源树、标签、主题、欢迎页、状态栏
  terminal.js       xterm.js 终端与搜索
  sftp.js           SFTP 内嵌面板
  db.js / kafka.js  数据库与 Kafka 工作区
  notes.js          Vditor 笔记
  editor.js / monitor.js / queue.js / icons.js / util.js
  style.css         语义色主题与页面样式
scripts/            图标/快捷方式生成等构建辅助脚本
start.bat           Windows 双击启动脚本
```

## 技术栈

Electron 31 · Node.js · xterm.js · ssh2 · CodeMirror 5 · Vditor 4 · marked · DOMPurify · kafkajs · mysql2 · oracledb · zmodem.js

## License

见 [LICENSE](LICENSE)。

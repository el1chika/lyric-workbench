# Lyric Workbench（歌词工作台）

本地优先的日语偶像 / 声乐歌词制作工作台，覆盖 **导入注音 → 歌割编辑 → 录音提词 → 后期批阅 → A3/A4 排版导出** 全流程。支持 **Windows / macOS 独立桌面端（Electron）**、**本机浏览器服务** 与 **Linux 多用户协作服务器（适配手机/平板触屏操作）**。

## 核心功能

- **双模式运行（免登录单人 / 多用户 RBAC）**：
  - 默认本机与桌面端使用免登录单人模式（`AUTH_MODE=local`，可选 `ADMIN_TOKEN`）。
  - 服务器可启用多用户协作模式（`AUTH_MODE=users`），支持 **超级管理员 / 团体管理员 / 审阅 / 成员（只读）** 4 级角色、Cookie 会话鉴权与防爆破限流、按团体隔离权限；团体管理员可为本团单独配置加密 AI 密钥，留空时可回退使用全局共享配置（不向非超管暴露全局端点与密钥）。
- **导入与自动注音**：支持 RTF（Shift-JIS / GBK / Windows-1252 / UTF-8）、DOCX、TXT（含 UTF-8 / UTF-16 BOM）及粘贴导入；内置离线 `kuromoji` 分词注音与自定义常用词库，支持 AI 辅助或离线规则自动分段落、断句与日中对齐（应用前可预览差异）。
- **一歌多版歌割与词元编辑**：逐词元修改读音、罗马音、拆分/合并、存入词库；支持多成员斜条纹歌割涂色、`ALL` 合唱、声乐记号（`V` 换气、`/` 断句、`—` 拖音、`•` 重音、`°` 气声）与软换行。同一首歌支持维护多套 **歌割版本（`assignVersions`）**，共享歌词、注音、时间码与批注，独立保存各版本歌割与记号，改词/拆分/合并/结构重排时自动跨版本同步；顶部标题栏可快速切换预览与管理版本。
- **侧边栏排序与分组管理**：支持本地切换「自定义顺序 / 最近更新 / 歌名 A–Z」；在自定义顺序下提供 **「排序 / 完成」** 模式开关（日常浏览保持单行简洁），排序模式下支持桌面拖拽与手机/平板上下移按钮调整团体（超管）及团体内歌曲顺序（超管 / 本团管理员）并持久化同步。
- **录音提词（Booth）与多轨 Demo**：
  - **默认浅色主题**，工具栏可一键切换 `浅色 / 深色` 大字提词界面（深色模式下 `<rt>` 注音保持高对比度清晰可读），支持字号调节、双栏、时间码与 `打点模式`（键盘 `T` / `Shift+T` 或移动端触屏控制条自动前进打点）。
  - 服务器 **多轨 Demo 音轨管理**：每首歌最多 5 条音轨，支持上传 MP3（≤ 30 MiB）与 WAV（≤ 150 MiB，服务器自动经 `ffmpeg` 转码为 256kbps MP3 并保留原采样率与声道，完成后立即删除临时 WAV），提供登录鉴权与 HTTP Range 流式试听（无下载按钮），同时保留本机音频临时试听覆盖。
- **后期批阅、私密意见与访客分享**：
  - 支持行内并排 / 分栏双视图、状态/分类/成员筛选与「仅看有批注」；批注支持 **指定成员可见** 与 **全员可见**（新建行批注时自动预选该行歌割成员）。
  - 成员账号登录后默认进入批阅视图，服务端严格隔离仅返回写给本人绑定成员及全员可见的意见，并高亮「给我的意见」；审阅可进行读音、罗马音、记号、打点轻量修正及己方批注维护；公开只读访客分享链接（`/?share=<token>`）自动脱敏隐藏定向私密意见与服务器音频。
  - 支持批注 JSON 合并与 Markdown 汇总导出（含目标成员标签）。
- **排版与多格式导出**：A3 横向单页（自动适配字号与三栏均衡排布）与 A4 纵向分页打印/PDF、PNG 图片、单文件离线 HTML、LRC、多种 TXT 与单曲/完整/设置 JSON 备份（导出时自动剥离服务器 `audioTracks` 与团体 AI 凭据）；成员只读端保留打印/PDF 与 PNG 导出。
- **安全与数据保护**：
  - AI 模型 API Key 按作用域（全局与各团体）在后端独立加密保存（`.llm-secret.json`，Windows 使用当前用户 DPAPI，Linux/macOS 使用 `0o600` AES-256-GCM，支持兼容读取旧版 v1 并在多用户/分团写入时升级至 v2），不写入 `db.json`、备份文件或浏览器缓存，且严格绑定端点与作用域。
  - LLM 请求内置 SSRF 网段拦截、DNS 固定、禁止重定向与密钥脱敏日志。
  - 单写入进程互斥锁、原子落盘与上一版脱敏备份（`db.json.bak`），提供独立数据库恢复命令。

## 技术栈

- **前端**：React 19 + TypeScript + Vite 7
- **后端**：Node.js（建议 >= 22.18）+ Express 5 + `kuromoji` + `mammoth`（可选 `ffmpeg` 用于 WAV 自动转码 MP3）
- **桌面端**：Electron + `electron-builder`（Windows NSIS/Portable、macOS Universal DMG/ZIP）

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 桌面端运行与打包（Windows / macOS）

```bash
# 本机启动桌面应用
npm run desktop

# 打包 Windows 安装包与便携版（输出至 release/）
npm run desktop:win

# 在 macOS 上打包 Universal DMG 与 ZIP（适用 Apple Silicon 与 Intel Mac）
npm run desktop:mac
```

推送到 GitHub 后，可在仓库 **Actions → Desktop Release** 中手动触发构建（产物见 Artifacts），或推送 `v*` 标签自动构建并发布到 **Releases** 页面（见 [.github/workflows/desktop-release.yml](.github/workflows/desktop-release.yml)）：

```bash
git tag v1.0.0
git push origin v1.0.0
```

Releases 中 macOS 仅推荐下载通用安装包 `Lyric-Workbench-*-universal.dmg`（适用 Apple Silicon 与 Intel Mac，同名 `.zip` 备用）；Universal 仅合并架构，不解决签名或公证问题。

桌面端默认将歌词库保存在系统应用数据目录：
- Windows：`%APPDATA%\Lyric Workbench\data`
- macOS：`~/Library/Application Support/Lyric Workbench/data`

可在桌面菜单「文件」或「设置 → 桌面端数据目录」中打开目录，或一键迁移已有的 `data/db.json`。

### 3. 本机 Web 服务运行

```bash
# 开发模式（前端 Vite 5173 + 后端 Express 3210）
npm run dev

# 生产构建并启动（默认 http://127.0.0.1:3210，免登录单人模式）
npm run build
npm start
```

### 4. 部署至 Linux 服务器（多用户协作 / 手机与平板访问）

服务器端只需运行纯 Node.js Web 服务，无需下载 Electron 二进制：

```bash
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
npm run build
```

如需启用多用户协作模式，请配置环境变量：
- `AUTH_MODE=users`：开启账号密码登录与 4 级权限体系（不设置时默认 `local` 免登录单人模式）。
- `INIT_ADMIN_USER` / `INIT_ADMIN_PASS`：首次启动且 `users.json` 不存在时必填（密码至少 8 位），用于初始化首位超级管理员。
- `COOKIE_SECURE=auto`：按 HTTPS 或反代协议头自动设置 Cookie `Secure` 标记（生产 HTTPS 环境建议显式设为 `true`）。
- 如需支持服务器上传 WAV 自动转码 256kbps MP3，请预先安装系统包 `ffmpeg`（仅上传 MP3 时非必需）。

对外开放前建议通过 Caddy / Nginx 启用 HTTPS（同机反代时设置 `LYRIC_TRUST_PROXY=loopback`），通过 `systemd` 守护 `node server/index.js` 即可在手机 / 平板浏览器访问（支持「添加到主屏幕」）。

## 测试与运维

```bash
# 类型检查 + 生产构建 + 冒烟测试 + 全部单元/集成测试（隔离临时数据目录）
npm test

# 数据库损坏时从 db.json.bak 手动恢复
npm run restore-db
```

更多运行细节、环境变量、恢复步骤与反代配置见 [运行与恢复.md](运行与恢复.md)。

## 目录结构

```text
├── electron/          # Electron 主进程与安全 preload 桥接
├── server/            # Express API、RBAC 认证、多音轨流式服务、原子存储、分作用域加密密钥库与 LLM 代理
├── src/               # React 前端（编辑、多版歌割、提词、批阅、分享、多音轨播放器、排版导出与响应式样式）
├── scripts/           # 图标生成、数据库恢复、冒烟与单元/集成测试
├── .github/workflows/ # GitHub Actions Win/macOS 桌面端构建工作流
└── electron-builder.yml
```

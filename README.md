# Lyric Workbench（歌词工作台）

面向偶像团体与人声录制的日文、中文、英文歌词与歌割工作台，覆盖歌词导入分词、成员歌割、歌割历史追溯、录音提词、后期批阅及 A3/A4 歌纸排版导出。

支持两种运行模式：
- **本地单人桌面版（Windows / macOS Electron）**：开箱即用、免登录、数据保存在本机。
- **团队协作网页版（Node.js 多用户 RBAC）**：按团体与角色隔离权限，支持多人在线协作、成员受控分词与多轨 Demo 试听。

---

## 核心功能一览

- **多语言歌词与注音分词**
  - 支持自动识别与手动切换三种语言模式：**日文**（内置离线 `kuromoji` 分词与假名注音，支持自定义常用词库）、**中文**（含粤语，单字切分、不自动标日语假名，支持单字手动注音与中文字体优化）、**英文**（按词切分）。
  - 可逐词/逐字编辑读音、罗马音、行内软换行、拆词合并，或将高频词存入常用词库。

- **歌割分配与多版本管理**
  - 支持整行涂色、按词（中文按字）画笔涂色、多人合唱、全员齐唱（`ALL`）与橡皮擦。
  - 同一首歌可维护多套并行歌割方案（例如 6 人原版 / 5 人代役版），共享歌词、注音、时间码与批注，各版本独立保存成员分配与演唱记号（`V` 换气、`/` 断句、`—` 拖音、`•` 重音、`°` 气声）；改词或重新分词时自动重映射并保留所有版本的歌割与记号。
  - **歌割统计与体检**：编辑器右侧提供「歌割统计」与「体检」标签页，实时反映当前查看的歌割版本及成员未提交草稿；按日文假名拍数 / 中文字数 / 英文词数区分独唱、多人合唱、全员齐唱与未分配，附分段落分布与有效相邻时间估算时长；自动检查行内局部漏涂、连续未分配、连续独唱无换气、单行高频切人、分配失衡、时间码倒挂/缺失及异常成员引用，点击条目可直接跳转定位。

- **歌割历史版本管理**
  - 历史快照独立持久化存储于 `assign-history/`（单曲最多保留 120 条，优先保留手动快照），与主库解耦。
  - 支持自动留痕（首次变更自动补录基准快照，3 分钟内同一用户的连续编辑自动合并）与手动命名快照。
  - 支持逐行逐词 Diff 对比（对比当前 / 对比上一条 / 仅看快照）；仅管理员可执行防丢失回滚（回滚前自动生成备份快照）与清理快照。

- **成员歌割分词授权（网页多用户模式）**
  - 内置 4 级角色：超级管理员（`super_admin`）、团体管理员（`group_admin`）、审阅（`reviewer`）、成员（`member`）。
  - 超级管理员或团体管理员可为指定 `member` 开启「允许编辑歌割（`canAssignLyrics`）」权限：仅允许修改成员分配，严禁任何删除与非分配改动；编辑过程本地自动保存草稿，手动保存直通生效，并带并发冲突检测（他人同期更新时提示冲突而非静默覆盖）。

- **智能导入与段落整理**
  - 支持导入 LRC、TXT（UTF-8 / UTF-16 BOM）、DOCX、RTF（Shift-JIS / GBK / Windows-1252 / UTF-8）及直接粘贴。
  - LRC：直接导入或点「智能整理」均会保留逐行打点，支持 `[00:12.34]`、`[00:12.345]`、一行多个时间和 `[offset:毫秒]`（正值提前）。歌名、歌手和 BPM 可从标签读取，手填歌名优先。歌手写入副标题，不改变所属团体。
  - 中文对照留空时，同一时间连续出现的明确日中或英中两行会配成原文和译文；无法判断则保留原行。可在整理预览核对时间、修改文字。AI 拆行、合并或改序导致无法逐行对应时，自动退回规则方案，避免丢失或错配时间。
  - [双语 LRC 试用文件](examples/lrc-bilingual-demo.lrc)：上传后点「智能整理」，应显示 7 行歌词、7 行中文、7 个时间码，重复句分别出现在 `00:09.75` 和 `00:18.25`。
  - 支持离线规则或 OpenAI 兼容 LLM 自动整理段落、分行与中译对齐（识别 `[1A-1]`、`[2C']` 等子编号段落头，应用前可预览差异），并提供日语歌词 AI 读音复核（自动过滤无差异条目）。

- **提词·练习与多轨 Demo 音频**
  - 支持服务端多轨 Demo 音轨管理（每曲最多 5 轨；MP3 ≤ 30 MiB，WAV ≤ 150 MiB 自动经 `ffmpeg` 转码为 256 kbps MP3 后删除临时文件，经 HTTP Range 鉴权流式播放且不提供下载），同时支持浏览器本地临时加载音频。
  - 提词视图支持浅色/深色模式、单/双栏、A-B 循环、变速播放、自动滚动与快捷键打点（`T` / `Shift+T`）。
  - **个人练习模式**：支持按成员聚焦高亮并淡化他人部分、切换「仅看我的词」（自动保留每处前一句接唱引子）、播放中「准备进唱」提示、上一处/下一处个人唱段导航（提前 2 秒起播）、段/句一键写入播放器 A–B 循环及本人待处理批注提示；开启打点模式时自动恢复全曲显示并保护不可见行。

- **后期批阅与定向私密意见**
  - 支持行内与全曲批注、按状态/类别/成员筛选，以及「全员可见」或指定成员可见的定向录音意见（成员登录后仅可见全员意见及发给本人绑定成员的意见）。
  - 支持生成免登录只读分享批阅链接（96-bit 随机令牌，支持创建、重置与撤销），分享页自动隐藏定向私密意见与服务器音轨，访客可提交限流保护的审阅意见。

- **A3/A4 歌纸排版与导出**
  - 支持 A3 横向三栏单页自动适配与 A4 纵向分页预览，可按需开关中文对照、歌割色块、演唱记号、批注清单与成员图例。
  - 支持打印 / 导出 PDF、PNG 图片、单文件离线 HTML、LRC、纯文本 / 括号注音 / 纯假名 TXT，以及单曲 / 整库 / 设置 JSON 备份与恢复（导出备份自动剥离服务器音轨、分享令牌与 AI 密钥）。

- **桌面端与移动端 / PWA 体验**
  - 适配桌面浏览器、iOS / Android 手机与折叠屏 WebApp（支持添加到主屏幕的 standalone PWA 安全区与横竖屏布局）。

---

## 快速开始

### 环境要求

- **源码运行 / 网页部署**：Node.js `>= 22.18.0`（见 `package.json` `engines`）。
- **多轨 WAV 自动转码（可选）**：仅在网页版需要上传 WAV 并自动转为 256 kbps MP3 时需安装 `ffmpeg` 和 `ffprobe`；仅上传 MP3 时无需安装。
- **桌面安装包**：直接从仓库 [Releases 页面](https://github.com/el1chika/lyric-workbench/releases) 下载对应平台安装包即可，无需安装 Node.js。

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| Windows (x64) 安装版 | `Lyric-Workbench-Setup-*-x64.exe` | 支持自选安装目录与快捷方式 |
| Windows (x64) 便携版 | `Lyric-Workbench-Portable-*-x64.exe` | 单文件免安装，直接运行 |
| macOS 通用版（推荐） | `Lyric-Workbench-*-universal.dmg` | 同时支持 Apple Silicon 与 Intel Mac |
| macOS 通用版（备用） | `Lyric-Workbench-*-universal.zip` | 解压运行，适合不便挂载 DMG 的环境 |

> **未签名提示**：当前桌面构建未进行商业代码签名或 Apple 公证。Windows 如弹出 SmartScreen 提示，确认来源为官方 Releases 后可点击「更多信息 → 仍要运行」；macOS 如提示无法验证开发者，请核验下载来源与文件完整性后再放行。

### 本地开发启动

```bash
npm install
npm run dev
```

`npm run dev` 会同时启动前端 Vite（默认 `5173`）和后端 Express（默认 `3210`），浏览器访问 `http://localhost:5173`（`/api` 自动代理到 `3210`）。

### 生产构建与启动（Web 服务）

```bash
# 仅部署纯 Node.js Web 服务时可跳过 Electron 二进制下载
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
npm run build
npm start
```

默认监听 `http://127.0.0.1:3210`（单人免登录模式）。

### 桌面版打包与自动发版

```bash
# 构建前端并启动桌面窗口（已构建前端时可用 npm run desktop:run）
npm run desktop

# 打包 Windows x64 安装包与便携版（产物输出至 release/）
npm run desktop:win

# 在 macOS 上打包 Universal DMG 与 ZIP（产物输出至 release/）
npm run desktop:mac

# 仅输出未打包目录用于本地排查
npm run desktop:pack
```

仓库已配置 GitHub Actions 工作流 [.github/workflows/desktop-release.yml](.github/workflows/desktop-release.yml)（基于 Node 24）：
- **推送 `v*` 标签**（如 `v1.1.1`）：自动运行 `npm test`，构建 Windows（x64）与 macOS Universal 安装包并创建/更新对应的 GitHub Release。
- **手动触发**：可在 **Actions → Desktop Release** 手动选择构建目标（`all` / `macos` / `windows`）及 `mac_runner`，构建完成后从 Artifacts 下载产物。

---

## 运行模式与环境变量配置

### 1. 本地模式（默认，`AUTH_MODE=local`）

适用于个人桌面端或本机单人 Web 使用，默认无需登录。如本机 Web 服务需要额外接口保护，可设置 `ADMIN_TOKEN`（调用 `/api` 需携带 `X-Admin-Token` 或 `Authorization: Bearer <token>`）。

### 2. 团队多用户网页模式（`AUTH_MODE=users`）

开启账号密码登录、HttpOnly Cookie 会话（14 天有效期）与登录防爆破限流。首次启动且数据目录不存在 `users.json` 时，必须提供 `INIT_ADMIN_USER` 与 `INIT_ADMIN_PASS` 以创建首位超级管理员。

### 环境变量一览

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AUTH_MODE` | `local` | 运行模式：`local`（单人免登录）或 `users`（团队多用户登录与 RBAC） |
| `ADMIN_TOKEN` | 空 | 仅 `AUTH_MODE=local` 生效；设置后需通过请求头验证后访问管理 API |
| `INIT_ADMIN_USER` | 空 | `AUTH_MODE=users` 首次启动必填，首位超级管理员用户名（2–32 位字母/数字/`._-`） |
| `INIT_ADMIN_PASS` | 空 | `AUTH_MODE=users` 首次启动必填，首位超级管理员密码（至少 8 位） |
| `COOKIE_SECURE` | `auto` | 会话 Cookie 的 `Secure` 标记：`auto`（按 HTTPS/反代头自动判断）、`true` 或 `false`；生产 HTTPS 建议设为 `true` |
| `LYRIC_TRUST_PROXY` | 未启用 | 设为 `loopback` 时信任本机回环反向代理（如 Caddy / Nginx）传入的 `X-Forwarded-*` 头 |
| `PORT` | `3210` | HTTP 服务监听端口 |
| `LYRIC_HOST` | `127.0.0.1` | HTTP 服务监听地址 |
| `LYRIC_DATA_DIR` | `./data` | 数据持久化目录路径（桌面版默认使用系统应用数据目录） |
| `ALLOW_LOCAL_LLM` | 自动 | 是否允许 LLM 请求访问本机/内网地址（`true` / `false`）；未设置时仅在绑定回环地址且未设 `ADMIN_TOKEN` 时允许 |
| `LLM_ENDPOINT` | 空 | 默认 OpenAI 兼容 LLM 接口地址（未在界面配置时作为回退） |
| `LLM_MODEL` | `gpt-4o-mini` | 默认 LLM 模型名称 |
| `LLM_API_KEY` | 空 | 搭配 `LLM_ENDPOINT` 使用的默认 API Key |

> 服务端对外部署、反向代理、HTTPS 与 `systemd` 守护配置详见 [运行与恢复.md](运行与恢复.md)。

### 角色权限对照表（`AUTH_MODE=users`）

| 能力 / 操作 | 超级管理员 (`super_admin`) | 团体管理员 (`group_admin`) | 审阅 (`reviewer`) | 授权分词成员 (`member` + `canAssignLyrics`) | 普通只读成员 (`member`) |
| --- | :---: | :---: | :---: | :---: | :---: |
| 访问范围 | 全部团体 | 所属团体 | 所属团体（未限团时全团） | 所属团体 | 所属团体 |
| 歌词编辑、多版本歌割、导入与删除 | 全部 | 本团 | — | — | — |
| 轻量修正（读音/罗马音/演唱记号/打点） | 全部 | 本团 | 本团 | — | — |
| 修改成员歌割分配（仅分配、不可删改歌词） | 全部 | 本团 | — | 本团（草稿+冲突检测） | — |
| 查看歌割历史与 Diff 对比 | 全部 | 本团 | 本团 | 本团 | 本团 |
| 手动快照、回滚与删除歌割历史 | 全部 | 本团 | — | — | — |
| 上传/管理服务器 Demo 音轨 | 全部 | 本团 | 仅试听 | 仅试听 | 仅试听 |
| 批注（含定向私密意见） | 全部 | 本团全部 | 本团可见，维护本人批注 | 仅见全员与发给本人的意见 | 仅见全员与发给本人的意见 |
| 公开分享链接（创建/重置/撤销） | 全部 | 本团 | — | — | — |
| 用户与权限管理 | 全部角色 | 本团 `reviewer` / `member` | — | — | — |
| AI 端点与密钥配置 | 全局 + 各团 | 本团（留空可回退全局） | — | — | — |
| 打印 / 导出 PDF / PNG | 支持 | 支持 | 支持 | 支持 | 支持 |

---

## 数据存储、备份与恢复

所有业务数据默认保存在 `LYRIC_DATA_DIR`（源码运行默认 `./data`；桌面版默认 Windows 为 `%APPDATA%\Lyric Workbench\data`，macOS 为 `~/Library/Application Support/Lyric Workbench/data`）：

```text
<LYRIC_DATA_DIR>/
├── db.json             # 主歌词库（团体、歌曲、词元、多版本歌割、批注、常用词库、设置）
├── db.json.bak         # 每次写入主库前自动生成的上一版脱敏备份（不含密钥与分享令牌）
├── users.json          # 多用户模式下的账号与权限数据（AUTH_MODE=users）
├── sessions.json       # 多用户模式下的会话记录（AUTH_MODE=users）
├── .llm-secret.json    # 按作用域加密保存的 LLM API Key（Windows 优先 DPAPI，其他环境 AES-256-GCM + .llm-secret.key）
├── audio/              # 服务器托管的多轨 Demo MP3 音轨（按歌曲 ID 分目录）
└── assign-history/     # 独立的歌割历史快照文件（按歌曲 ID 分文件）
```

### 协作保存与升级提醒

- **升级前**，请让仍打开旧网页的团体管理员先保存或导出修改，再更新服务和刷新网页。新版服务会拒绝没有版本号的团管歌曲保存、删除及词库写入（HTTP 428）。旧页面可能只显示保存失败，此时不要直接刷新。
- **退出登录**时，工作台会先等管理员的修改保存成功。断网或保存失败时请保留当前页面，恢复连接后点击保存状态重试。成员已存入本机的歌割草稿不会因为退出而自动发布。
- **版本冲突**时，若只是其他歌曲发生变化，团体管理员的保存会在核对后自动重试一次。同一首歌或词库有冲突时暂停保存。请先下载脱敏草稿，再决定是否放弃全部未保存的修改并打开服务器版本。下载内容仍包含可见歌词和批注，请妥善保管。
- **登录过期**时，网页管理员未提交的草稿仅暂存在当前页面内存中。不要刷新或关闭页面；请用原账号重新登录。权限不再满足或切换账号时不能恢复原草稿。

### 安全与恢复说明

- **单进程写入保护**：同一数据目录同时仅允许一个服务端写入进程持有锁，避免多进程并发写坏数据。
- **密钥隔离**：LLM API Key 单独加密保存在 `.llm-secret.json`，不会写入 `db.json`、`db.json.bak`、导出备份或浏览器缓存；LLM 请求内置 SSRF 内网拦截、DNS 固定、禁止重定向与密钥脱敏日志。
- **从备份恢复主库**：若 `db.json` 损坏，请先停止服务并完整备份整个数据目录，再执行恢复脚本（使用自定义 `LYRIC_DATA_DIR` 时请保持环境变量一致）：

```bash
npm run restore-db
```

更完整的定期备份策略、跨机迁移、会话清理与故障排查步骤见 [运行与恢复.md](运行与恢复.md)。

---

## 测试与开发命令

| 命令 | 说明 |
| --- | --- |
| `npm run typecheck` | TypeScript 类型检查（`tsc --noEmit`） |
| `npm run build` | 构建前端生产包至 `dist/` |
| `npm run test:smoke` | 运行端到端冒烟测试（使用隔离临时数据目录） |
| `npm test` | 依次执行 `typecheck`、`build`、`test:smoke` 以及 `scripts/*-test.mjs` 全部单元与集成测试 |

### 项目目录概览

```text
├── electron/          # Electron 主进程与 preload 桥接
├── server/            # Express 5 API、RBAC 认证、歌割历史、多音轨流式服务、原子存储、密钥库与 LLM 代理
├── src/               # React 19 + TypeScript + Vite 7 前端
├── scripts/           # 开发启动、图标生成、数据库恢复、冒烟与回归测试
├── deploy/            # 服务器初始化与部署辅助脚本
├── .github/workflows/ # GitHub Actions Windows / macOS 桌面端构建与发布工作流
└── electron-builder.yml
```

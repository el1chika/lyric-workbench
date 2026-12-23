# Lyric Workbench（歌词工作台）

本地优先的日语偶像 / 声乐歌词制作工作台，覆盖 **导入注音 → 歌割编辑 → 录音提词 → 后期批阅 → A3/A4 排版导出** 全流程。支持 **Windows / macOS 独立桌面端（Electron）**、**本机浏览器服务** 与 **Linux 服务器部署（适配手机/平板触屏操作）**。

## 核心功能

- **导入与自动注音**：支持 RTF（Shift-JIS / GBK / Windows-1252 / UTF-8）、DOCX、TXT（含 UTF-8 / UTF-16 BOM）及粘贴导入；内置离线 `kuromoji` 分词注音与自定义常用词库，支持 AI 辅助或离线规则自动分段落、断句与日中对齐（应用前可预览差异）。
- **歌割与词元编辑**：逐词元修改读音、罗马音、拆分/合并、存入词库；支持多成员斜条纹歌割涂色、`ALL` 合唱、声乐记号（`V` 换气、`/` 断句、`—` 拖音、`•` 重音、`°` 气声）与软换行。
- **录音提词（Booth）**：深色大字提词界面，加载本地 Demo 音频播放（变速、静音/音量、A–B 循环），支持 `打点模式`（键盘 `T` / `Shift+T` 或移动端触屏控制条自动前进打点）。
- **后期批阅与访客分享**：支持行内并排 / 分栏双视图、状态/分类筛选与「仅看有批注」；可生成、轮换或关闭只读访客分享链接（`/?share=<token>`），支持批注 JSON 合并与 Markdown 汇总导出。
- **排版与多格式导出**：A3 横向单页（自动适配字号与三栏均衡排布）与 A4 纵向分页打印/PDF、PNG 图片、单文件离线 HTML、LRC、多种 TXT 与单曲/完整/设置 JSON 备份。
- **安全与数据保护**：
  - AI 模型 API Key 默认在本机后端独立加密保存（`.llm-secret.json`，Windows 使用当前用户 DPAPI，Linux/macOS 使用 `0o600` AES-256-GCM），不写入 `db.json`、备份文件或浏览器缓存，且严格绑定端点。
  - LLM 请求内置 SSRF 网段拦截、DNS 固定、禁止重定向与密钥脱敏日志。
  - 单写入进程互斥锁、原子落盘与上一版脱敏备份（`db.json.bak`），提供独立数据库恢复命令。

## 技术栈

- **前端**：React 19 + TypeScript + Vite 7
- **后端**：Node.js（建议 >= 22.18）+ Express 5 + `kuromoji` + `mammoth`
- **桌面端**：Electron + `electron-builder`（Windows NSIS/Portable、macOS `arm64`/`x64` DMG/ZIP）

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

# 在 macOS 上打包 DMG 与 ZIP（arm64 / x64）
npm run desktop:mac
```

推送到 GitHub 后，可在仓库 **Actions → Desktop Release** 中手动触发构建（产物见 Artifacts），或推送 `v*` 标签自动构建并发布到 **Releases** 页面（见 [.github/workflows/desktop-release.yml](.github/workflows/desktop-release.yml)）：

```bash
git tag v1.0.0
git push origin v1.0.0
```

桌面端默认将歌词库保存在系统应用数据目录：
- Windows：`%APPDATA%\Lyric Workbench\data`
- macOS：`~/Library/Application Support/Lyric Workbench/data`

可在桌面菜单「文件」或「设置 → 桌面端数据目录」中打开目录，或一键迁移已有的 `data/db.json`。

### 3. 本机 Web 服务运行

```bash
# 开发模式（前端 Vite 5173 + 后端 Express 3210）
npm run dev

# 生产构建并启动（默认 http://127.0.0.1:3210）
npm run build
npm start
```

### 4. 部署至 Linux 服务器（手机 / 平板访问）

服务器端只需运行纯 Node.js Web 服务，无需下载 Electron 二进制：

```bash
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
npm run build
```

对外开放前请务必配置环境变量 `ADMIN_TOKEN`，并建议通过 Caddy / Nginx 启用 HTTPS（同机反代时设置 `LYRIC_TRUST_PROXY=loopback`），通过 `systemd` 守护 `node server/index.js` 即可在手机 / 平板浏览器访问（支持「添加到主屏幕」）。

## 测试与运维

```bash
# 类型检查 + 生产构建 + 冒烟测试 + 全部单元测试（隔离临时数据目录）
npm test

# 数据库损坏时从 db.json.bak 手动恢复
npm run restore-db
```

更多运行细节、恢复步骤与反代配置见 [运行与恢复.md](运行与恢复.md)。

## 目录结构

```text
├── electron/          # Electron 主进程与安全 preload 桥接
├── server/            # Express API、原子存储、加密密钥库、RTF/结构解析与 LLM 代理
├── src/               # React 前端（编辑、提词、批阅、分享、排版导出与响应式样式）
├── scripts/           # 图标生成、数据库恢复、冒烟与单元/集成测试
├── .github/workflows/ # GitHub Actions Win/macOS 桌面端构建工作流
└── electron-builder.yml
```

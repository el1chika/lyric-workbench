# 保存保护与画笔性能 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 退出前不丢稿，团体管理员不会静默覆盖同曲修改，连续涂色不再按整库词元数做深拷贝。

**Architecture:** 复用服务端 `x-library-rev` 原子校验；客户端把已确认的基线与本地工作副本分开，版本不一致时只比较目标资源。退出和登录恢复共用保存队列。仅画笔走单曲更新路径，通用整库操作不变。

**Tech Stack:** Node ≥22.18、Express 5、React 19、TypeScript、Vite、node:test；不新增运行时依赖。

**Spec:** [已确认设计](../specs/2026-12-26-save-and-paint-design.md)

## Global Constraints

- 沿用 JSON、既有权限和成员手动发布语义。仅用隔离临时目录及合成数据；不迁移、不发布、不部署，不接触真实库。
- Astra High 开发与回归，Neon High 独立终审。服务端与画笔辅助模块可独立开发；由一人整合 `src/lib/useLibrary.ts`，不并行改同一文件。
- 每项先运行新用例确认预期失败再改实现，完成后单独复测。下列路径均相对仓库根目录。

## Review Focus

1. 同一首歌被删后旧页面保存，不得复活；新建同 ID 不得覆盖。
2. 批注等局部操作返回的版本号不能使旧整库获得覆盖资格。
3. 保存期间继续编辑、歌曲已保存但词库失败时，新修改不能丢，也不能重复写已经确认的内容。
4. 登录过期后不同账号、权限缩小、迟到响应均不得看到或提交旧草稿。
5. 同一拖动只撤销一次，本地缓存既能恢复最新笔画又不泄漏给其他标签页。

---

### Task 1: 服务端写入条件

**Files:** `server/index.js`、`scripts/auth-test.mjs`、`scripts/assign-permission-history-test.mjs`、`scripts/smoke.mjs`。

**Interfaces:** `checkSongRevision(req, res, rev): boolean`；歌曲 PUT/DELETE、词库 PUT 复用 `x-library-rev` 或已有请求体 `rev`。

- [ ] 在隔离服务中增加 `group_admin requires a write baseline`：断言无条件团管写入返回 428，错误格式 400，旧版本 409，越权 403，合法版本成功；验证拒绝后内容与版本不变。保留旧整库客户端和成员协议用例。
- [ ] 运行 `node --test scripts/auth-test.mjs`，确认缺少条件时旧实现仍接受请求。
- [ ] 在权限校验之后、写入之前对团管要求条件；使用现有版本比较和访客批注合并。将既有成功场景改为提供读取时的版本，不能删掉原断言。
- [ ] 运行 `node --test scripts/auth-test.mjs scripts/assign-permission-history-test.mjs` 和 `npm run test:smoke`，确认全部通过，独立提交服务端与测试。

### Task 2: 保存队列和冲突恢复

**Files:** `src/lib/api.ts`、`src/lib/useLibrary.ts`、`src/lib/saveBaseline.ts`、`src/App.tsx`、`scripts/library-harness.mjs`、`scripts/library-save-test.mjs`。

**Interfaces:** `saveSongScoped(song: Song, knownComments: string[], rev: number)`、`deleteSongScoped(songId: string, rev: number)`、`saveCustomDictApi(customDict: CustomDictEntry[], rev: number)` 保持原响应类型；`flush(): Promise<boolean>`；`sameSongBase(base: Song | undefined, remote: Song | undefined): boolean`。

- [ ] 用现有 esbuild 和 React 服务端渲染驱动真实 hook，模拟 fetch、存储及可控的迟到响应。`scoped writes use original baseline` 断言首次请求携带原 rev、同曲或词库冲突停止、不同歌曲可继续、新建撞 ID 和被删后的旧写入均不重试；`partial save` 断言歌曲成功后重试只发词库；`partial revision` 断言批注成功不会给旧整库签发新基线。
- [ ] `node --test scripts/library-save-test.mjs` 确认上述旧行为失败。
- [ ] 以完整读取的不可变快照及成功写入的资源作为基线；将局部响应版本与已确认整库版本区分，只有连续且完整应用的已知改动才能推进整库基线。409 时按当前权限取最新库，对比目标是否存在及其可编辑数据；排除服务端管理字段，允许仅追加的访客批注由原合并逻辑保留。目标未变才带最新版本重试一次，仍冲突则暂停。428 明确要求更新页面并先保留草稿。删除失败不能先清空待存内容。
- [ ] 按实际成功项出队，保留在途期间的新编辑及失败项。多人冲突页支持脱敏下载、确认后打开服务器版本，提示尚未保存的歌曲及词库；不走本地版整库持久化恢复。同步团体成员前先等待保存成功，失败不替换内容。
- [ ] 重跑该测试和 `npm run typecheck`，确认通过，独立提交队列和冲突恢复。

### Task 3: 退出与过期登录

**Files:** `src/lib/useLibrary.ts`、`src/lib/api.ts`、`src/App.tsx`、`src/components/TopBar.tsx`、`src/components/ui.tsx`、`scripts/library-session-test.mjs`。

**Interfaces:** `logout(): Promise<void>`、`logoutUser(): Promise<void>`、`loginWithPassword(username: string, password: string): Promise<void>`，沿用 `authEpoch`，新增 `loggingOut: boolean`。

- [ ] `logout drains outstanding saves` 断言两种管理员立即退出时 PUT 先于退出、双击只退出一次、在途编辑仍被保存；离线、409 或退出请求失败不清空页面。`expired account draft isolation` 覆盖同账号恢复与版本变化、异账号、降权、旧响应、未落盘及已落盘成员草稿。
- [ ] `node --test scripts/library-session-test.mjs` 确认旧逻辑清队列或吞掉退出异常导致失败。
- [ ] 两个入口共用退出锁，等待队列排空，实际注销期间禁止新编辑；失败解锁并提示，只有确认注销成功才清状态。成员已落盘草稿不发布；未落盘或提交中则拦截并说明原因。
- [ ] 401 不转成普通离线重试。关停同步，隐藏工作区，在当前页面内存隔离原用户修改并添加离开提醒。重新认证后先读权限与服务器基线，同账号且权限仍满足才恢复并重校验；换号前提示放弃，拒绝旧会话回写。多人模式不得写整库浏览器缓存。
- [ ] 重跑两套前端保存测试和类型检查，独立提交退出和会话恢复。

### Task 4: 画笔单曲路径与性能复测

**Files:** `src/lib/useLibrary.ts`、`src/lib/api.ts`、`src/lib/paint.ts`、`src/components/EditorView.tsx`、`src/components/ui.tsx`、`src/App.tsx`、`scripts/paint-test.mjs`、`scripts/paint-bench.mjs`。

**Interfaces:** `paintSong(fn: (song: Song) => void, group: string): void`；复用原来的选区计算、`syncActiveVersionFromTokens`、历史分组与 400ms 保存队列。

- [ ] `paint touches only active song` 断言其他歌曲引用不变、旧快照不变、跨词即时可见、拖动单步撤销/重做、橡皮擦、Shift、多人及非当前版本正确。`pending paint survives reload` 断言同标签恢复、多曲连续涂色、缓存失败提示、其他标签隔离、完成后不回放旧笔画。
- [ ] `node --test scripts/paint-test.mjs` 验证旧实现全库复制；用 `node scripts/paint-bench.mjs` 记录原路径结果。相同环境、相同选区及相同版本同步逻辑，1/15/50/100 首，每首 400 词元，预热后取中位数。
- [ ] 画笔只复制目标歌曲和歌曲数组，直接标记改动，沿用成员草稿路径和触屏行为；本地版使用与完整快照版本绑定的同标签单曲增量，恢复时叠加到匹配基线，旧基线进入冲突处理，成功保存后再清理。通用编辑、导入与重排仍走原路径。
- [ ] 重跑画笔测试及同场景基准，报告同步耗时而非帧率；确认跨词操作不深拷贝或序列化无关歌曲。独立提交画笔优化与基准。

### Task 5: 端到端回归和独立审查

**Files:** 以上改动及 `README.md` 的保存与升级说明。**Interfaces:** 既有 `npm test` 和 `node scripts/paint-bench.mjs`。

- [ ] 补充旧网页升级前保留草稿、登录过期恢复边界和冲突处理说明。运行 `npm test`、`git diff --check`，核对类型检查、生产构建、冒烟、所有测试及变更范围。
- [ ] 由 Neon High 只读审查最终差异、五类风险和性能证据。对确证问题先补回归，再修复并重跑；记录未验证的真实浏览器场景，不将模拟测试表述为实机验证。

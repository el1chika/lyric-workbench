# LRC and rehearsal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 保留双语 LRC 的逐行时间，并将其用于歌割检查与个人练习。

**Architecture:** 共享无运行时依赖的解析器，时间只取自输入；整理结果沿现有提案和歌曲模型落地。统计与练习读取当前展示歌曲，复用播放器和跳转接口。

**Tech Stack:** Node ≥22.18、TypeScript、React 19、Express 5、Vite 7、node:test。

**Spec:** [已确认设计](../specs/2026-12-26-lrc-and-rehearsal-design.md)

## Global Constraints

不新增运行依赖、不迁移库、不访问真实库、不推送、不发布。使用合成文本和模拟 AI，先红后绿。Neon High 统筹，Astra High 实施，独立 Neon High 审阅。

## Review Focus

- 0 秒和三位小数不能因真值判断或展示舍入丢失。
- 重复副歌、同秒非译文和手填译文不能被错误合并。
- AI 改序、拆并、截断不能错绑时间。
- 预览版与成员草稿的统计不得读取错误的默认版或改变权限。
- 切歌、换轨、缺少下一打点时不能沿用错误循环。

---

### 1. LRC 解析与整理

- [ ] 在 `scripts/lrc-test.mjs` 用 `node --test scripts/lrc-test.mjs` 复现：`[00:00.000]Hello` 与同秒 `你好` 得到 `{jp:'Hello',cn:'你好',timestamp:0}`；两句中文、三行同秒、手填译文不折叠；重复词 `[00:12.345][00:45.67]` 对应两个时间。覆盖 offset、元数据、时间空行、超量和语言检测。
- [ ] `server/lrc.js` 和类型声明提供环境无关的 `parseLrc(source, translation)`，供 `server/structure.js` 与 `src/lib/structure.ts` 共用。先识别标签再识别段落，限制展开量，保留输入顺序信息；`src/lib/language.ts` 只检测正文。
- [ ] `server/index.js` 与 `server/structure.js` 校验 AI 输出和源行数量、次序、正文；模拟合并、乱序和伪造时间，断言退回原行或采用输入时间。普通文本不受影响。
- [ ] `src/components/Modals.tsx`、`StructureModal.tsx`、`src/lib/song.ts`、`src/lib/structure.ts` 传递 `ProposedLine.timestamp?: number`，展示准确时间，支持文件选择、元数据及直接导入。用模拟分词验证持久化对象、重复歌词及旧歌重整保留原打点。
- [ ] 运行 `node --test scripts/lrc-test.mjs scripts/core-test.mjs` 与 `npm.cmd run test:smoke`；通过后提交 `feat: retain LRC timing through import and structuring`。

### 2. 统计和体检

- [ ] `scripts/assign-insights-test.mjs` 先断言独唱、双人、ALL、未分配四类各一个等权单位时各占 25%；纯标点不报漏分，逆序不产生负时长；验证草稿和预览版隔离。运行 `node --test scripts/assign-insights-test.mjs` 确认红灯。
- [ ] `src/lib/assignStats.ts`、`src/lib/assignAudit.ts` 分别提供 `computeAssignStats(song: Song)`、`auditAssignments(song: Song)`；按有效字词统计并说明合唱口径，时长仅估算有可靠边界部分。连续独唱无换气 ≥4 行、单行切人 ≥4 次作提示，输出含 lineId 的检查结果。
- [ ] `src/components/EditorView.tsx` 与 `AssignInsights.tsx`、独立样式使用当前 `song` 和 `jump(lineId)`；按需挂载，移动端跳转收起遮罩，保留只读权限。复测上述测试及 `node scripts/paint-bench.mjs`，通过后提交 `feat: inspect current assignment distribution and issues`。

### 3. 个人练习

- [ ] 在 `scripts/practice-test.mjs` 验证成员独唱、多人、ALL、前一句去重、下一唱段、无有效边界、切歌换轨和预滚：`Math.max(0, 1.25 - 2) === 0`。先运行 `node --test scripts/practice-test.mjs` 观察失败。
- [ ] `src/lib/practice.ts` 从展示歌词计算个人行和前后唱段；`src/components/BoothView.tsx`、`RubyLine.tsx` 实现聚焦、上下文及进唱提示。选择与播放状态不写回歌曲。
- [ ] `src/components/AudioBar.tsx`、`ui.tsx` 和 `src/App.tsx` 连接现有 A–B 控制，检查有限时间与音轨时长；无音频只定位。验证取消、换轨、打点互斥和个人行循环。
- [ ] 运行 `node --test scripts/practice-test.mjs scripts/audio-test.mjs`，通过后提交 `feat: add focused vocal practice to the booth`。

### 4. 集成验收

- [ ] 更新 `README.md`；由独立 Neon High 检查完整差异，补失败场景后修复。
- [ ] `npm.cmd test` 通过类型检查、构建、冒烟和全部回归，`git diff --check` 无错误；汇报未实测边界，保留本地开发分支。

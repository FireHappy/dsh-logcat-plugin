## [DOCS-003] 文档统一整理：现行文档去任务号/日期流水 + 历史报告归档

| 字段 | 内容 |
|------|------|
| 优先级 | P1 |
| 路由 | full |
| 状态 | review |
| Owner | lead |
| 协作模式 | single |
| 来源任务 | 用户指令（2026-12-31）：统一整理本项目全部文档，现行文档只写当前有效内容，历史过程文档迁入历史归档 |
| 修改范围 | docs/、README.md、lib 注释、test 注释、src 注释、agent-workflow 旧生成骨架；不改业务逻辑；不改 tasks/**（任务账本）、既有 memory/history/**、CHANGELOG.md；不 push |
| 分支/工作区 | docs/DOCS-003-doc-cleanup @ /Users/chenlin/Documents/GitHub/dsh-logcat-plugin.worktrees/DOCS-003 |
| 依赖 | 无 |
| 最近更新 | 2026-12-31：独立复核 PASS（非阻塞文档一致性问题已修） |
| 验证 | ./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs |

### 目标

按统一文档规范整理全部现行文档与注释（只写当前状态与契约/设计/用法/决策，去任务编号、日期流水与过程对比），把日期型任务报告迁入 `agent-workflow/memory/history/`，并同步清理 agent-workflow 旧生成骨架。

### 验收标准

- [ ] 现行文档（docs/**、README.md、agent-workflow/README.md、memory/README.md 等）无真实任务编号（DEV-/DOCS-/SP- 等）、无日期型任务流水/验收/复核/进度记录、无改造前后对比。
- [ ] `docs/m0-spike-report.md` 迁入 `agent-workflow/memory/history/`（保留原标题），其中仍有效结论/契约并入对应现行文档。
- [ ] 代码/测试注释去掉任务号、日期与用户反馈流水，保留当前行为说明。
- [ ] agent-workflow 生成骨架与当前 kit 模板同步（README / templates / check_workflow.sh / project.yaml 注释）。
- [ ] `./agent-workflow/check_workflow.sh`、`npm test`、`node test/m0-harness.mjs` 通过；独立复核 PASS。

### 结论

- 现行文档 `docs/requirements.md`、`docs/data-source-decision.md`、`docs/log-cache-design.md`、`docs/sidecar-contract.md`、`README.md` 已改写为当前有效状态：去任务号/日期/过程对比，保留设计、架构、需求、契约、用法与决策；m0 spike 的宿主接入与 HMR 结论并入 `docs/sidecar-contract.md` §4.1，鉴权模型保留在 `docs/data-source-decision.md` §5。
- `docs/m0-spike-report.md` 已迁入 `agent-workflow/memory/history/m0-spike-report.md`（保留原标题，内容未改）。
- 代码/测试注释清理：`lib/client.js`、`lib/index.js`、`src/features/logcat/adb-server.js`、`crates/logcat-core/src/main.rs`、`test/adb-server.test.js`、`test/m0-harness.mjs`、`test/real-device-sim.mjs`（去 DEV 编号、日期流水、用户反馈/任务来源）。
- agent-workflow 骨架同步 kit 当前模板：`agent-workflow/README.md`、`templates/AGENTS.md.tmpl`、`templates/pre-commit` 与 kit 一致；`check_workflow.sh` 注释去任务号；`project.yaml` 注释去任务号；`memory/README.md` 示例去任务号；`awf bootstrap` 刷新 `AGENTS.md` 受控区块。
- 未触碰既有 `tasks/**`（仅新增/归档本任务与 `awf status` 生成索引/摘要）、既有 `memory/history/**`（仅新增迁移报告）、`CHANGELOG.md`。

### 复核

- 独立只读 child reviewer（session `ses_d364bd55bffeY9PWd4BpWCF2S1`）复核 commit `ab403d8`：**PASS**。独立重跑 `./agent-workflow/check_workflow.sh`（通过）、`npm test`（94 pass / 5 skip）、`node test/m0-harness.mjs`（66 pass）；确认 m0 报告 R100 迁移内容未改、kit 模板一致、未改 CHANGELOG 与既有任务/history。
- 非阻塞 findings 已处理：`docs/requirements.md` 清空语义改为只清本地+宿主尾缓冲（不执行 `adb logcat -c`）、生命周期改为页签缓存+共享 WS 按订阅者管理；`docs/data-source-decision.md` §5 补桌面 Origin 例外；`docs/sidecar-contract.md` §4 补 `500 file_read_failed`、§4.1 补「禁止 default 导出」；随后复审确认。

### 下一步

复审确认后 `awf merge` 合入并自动归档。

### Verification
- 2026-12-31 09:24 · FAIL · exit=127 · 命令：`./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs`；文档任务号/日期流水扫描
  - 摘要：bash: ok: command not found

- 2026-12-31 09:24 · FAIL · exit=1 · 命令：./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs
  - 摘要： 发现 1 处问题 提示：如已沉淀过可复用流程/脚本，建议收敛为项目本地技能 agent-workflow/skills/<name>/SKILL.md（统一技能目录，不再新建 tools/）
- 2026-12-31 09:25 · PASS · exit=0 · 命令：./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs
  - 摘要： RESULT: 66 passed, 0 failed WARN: dsh-logcat-plugin: connection 服务不可用，回退 Host 回环白名单（回退鉴权，非等价鉴权）
### Execution Log
- 2026-12-31 09:19 · claim · @dsh-logcat-plugin · 认领：梳理并清理现行文档/注释，迁移 m0 spike 报告到 memory/history，同步 agent-workflow 骨架
- 2026-12-31 09:24 · implement · @dsh-logcat-plugin · 实现完成：清理 docs/README/注释任务号与日期流水，m0 spike 报告迁 memory/history 并并入有效契约，同步 agent-workflow 骨架；提交复核
- 2026-12-31 09:24 · FAIL · exit=127 · 命令：`./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs`；文档任务号/日期流水扫描
  - 摘要：bash: ok: command not found
- 2026-12-31 09:24 · verify · @dsh-logcat-plugin · 校验 FAIL（exit=127）：`./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs`；文档任务号/日期流水扫描
- 2026-12-31 09:24 · implement · @dsh-logcat-plugin · 修正任务块验证字段为纯命令（去反引号/中文描述），避免 awf verify shell 解析失败
- 2026-12-31 09:24 · verify · @dsh-logcat-plugin · 校验 FAIL（exit=1）：./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs
- 2026-12-31 09:25 · verify · @dsh-logcat-plugin · 校验 PASS（exit=0）：./agent-workflow/check_workflow.sh && npm test && node test/m0-harness.mjs
- 2026-12-31 09:28 · review · @dsh-logcat-plugin · 独立复核 PASS（reviewer child，重跑 check/npm test/harness 均通过）；已按非阻塞 findings 修正 requirements 清空/生命周期、data-source Origin 例外、sidecar file 错误码与具名导出约束

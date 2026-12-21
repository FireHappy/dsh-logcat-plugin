## [DOCS-002] README 补充：右侧栏依赖 dsh-better-sidebar

| 字段 | 内容 |
|------|------|
| 优先级 | P2 |
| 路由 | direct |
| 路由理由 | 纯文案：README 增加 better-sidebar 前置依赖说明，不改代码、不改行为 |
| 状态 | done |
| Owner | lead |
| 创建 | 2026-12-21 |
| 最近更新 | 2026-12-21 |
| 完成日期 | 2026-12-21 |
| 来源 | 用户 m10168「问题是没这玩意 我侧边栏看不到我们的插件。。。」＋ m10176「你readme 中添加一下说明吧」 |
| 修改范围 | README.md；账本 |
| 验证 | ./agent-workflow/check_workflow.sh |

### 目标

- README「环境与版本」增加一条：右侧栏 `Logcat` 页签通过 [DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) 的 `betterSidebar.registerTab` 注册，**没装它时侧栏里看不到 Logcat**（DSH 原生 `sidebar.right.pane.tab` 槽位在无 better-sidebar 时不渲染）。
- README「安装」改为两步：先前置安装 `dsh-better-sidebar`（`dsh plugin --profile <profile> add dsh-better-sidebar`），再装 `dsh-logcat-plugin`。

### 验收

- README 环境与版本 / 安装两处都能看出 better-sidebar 是侧栏可见的前置依赖；check_workflow 通过；commit。

## 结论

- README「环境与版本」新增：右侧栏依赖 dsh-better-sidebar（betterSidebar.registerTab 注册；没装它时侧栏看不到 Logcat，原生 sidebar.right.pane.tab 槽位无 better-sidebar 时不渲染）。
- README「安装」改为两步：先 `dsh plugin --profile <profile> add dsh-better-sidebar`，再 `dsh plugin --profile <profile> add dsh-logcat-plugin`。
- 确认本机 profile 的 dsh-better-sidebar 0.35.1（npm 有同版本包），对应仓库 https://github.com/omdsh-dev/DSH-better-sidebar。
- check_workflow 通过；commit。

### 下一步

- 无（已归档；README 改动未 push，等老板确认）。

### Verification
- 2026-12-21 15:22 · FAIL · exit=1 · 命令：./agent-workflow/check_workflow.sh
  - 摘要：发现 1 处问题 提示：已有 12 条归档任务但 memory/history/ 无沉淀——建议补 <主题>_<日期>.md 沉淀可复用结论（根因/修法/决策/坑，标准见 memory/README.md） 提示：如已沉淀过可复用流程/脚本，建议收敛为项目本地技能 agent-workflow/skills/<name>/SKILL.md（统一技能目录，不再新建 tools/）

- 2026-12-21 15:22 · FAIL · exit=1 · 命令：./agent-workflow/check_workflow.sh
  - 摘要：发现 1 处问题 提示：已有 12 条归档任务但 memory/history/ 无沉淀——建议补 <主题>_<日期>.md 沉淀可复用结论（根因/修法/决策/坑，标准见 memory/README.md） 提示：如已沉淀过可复用流程/脚本，建议收敛为项目本地技能 agent-workflow/skills/<name>/SKILL.md（统一技能目录，不再新建 tools/）
- 2026-12-21 15:22 · FAIL · exit=1 · 命令：./agent-workflow/check_workflow.sh
  - 摘要：发现 1 处问题 提示：已有 12 条归档任务但 memory/history/ 无沉淀——建议补 <主题>_<日期>.md 沉淀可复用结论（根因/修法/决策/坑，标准见 memory/README.md） 提示：如已沉淀过可复用流程/脚本，建议收敛为项目本地技能 agent-workflow/skills/<name>/SKILL.md（统一技能目录，不再新建 tools/）
- 2026-12-21 15:22 · PASS · exit=0 · 命令：./agent-workflow/check_workflow.sh
  - 摘要：全部检查通过 提示：已有 12 条归档任务但 memory/history/ 无沉淀——建议补 <主题>_<日期>.md 沉淀可复用结论（根因/修法/决策/坑，标准见 memory/README.md） 提示：如已沉淀过可复用流程/脚本，建议收敛为项目本地技能 agent-workflow/skills/<name>/SKILL.md（统一技能目录，不再新建 tools/）
### Execution Log
- 2026-12-21 15:21 · log · @dsh-logcat-plugin · 认领 DOCS-002：README 补充 better-sidebar 前置依赖
- 2026-12-21 15:22 · log · @dsh-logcat-plugin · README 增加 better-sidebar 前置依赖（环境与版本 + 安装两步）；check_workflow 通过
- 2026-12-21 15:22 · FAIL · exit=1 · 命令：./agent-workflow/check_workflow.sh
  - 摘要：发现 1 处问题 提示：已有 12 条归档任务但 memory/history/ 无沉淀——建议补 <主题>_<日期>.md 沉淀可复用结论（根因/修法/决策/坑，标准见 memory/README.md） 提示：如已沉淀过可复用流程/脚本，建议收敛为项目本地技能 agent-workflow/skills/<name>/SKILL.md（统一技能目录，不再新建 tools/）
- 2026-12-21 15:22 · verify · @dsh-logcat-plugin · 校验 FAIL（exit=1）：./agent-workflow/check_workflow.sh
- 2026-12-21 15:22 · verify · @dsh-logcat-plugin · 校验 FAIL（exit=1）：./agent-workflow/check_workflow.sh
- 2026-12-21 15:22 · verify · @dsh-logcat-plugin · 校验 FAIL（exit=1）：./agent-workflow/check_workflow.sh
- 2026-12-21 15:22 · verify · @dsh-logcat-plugin · 校验 PASS（exit=0）：./agent-workflow/check_workflow.sh
- 2026-12-21 15:23 · log · @dsh-logcat-plugin · 归档 DOCS-002（done，2026-12-21）

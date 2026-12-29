# Agent Workflow 工作流规范

> AI agent 与人类协作者共用。目标：任务可恢复、可审计、可并行，且不绑定某个 harness。
> **契约优先级**：本文件是目标项目的入口摘要；共享生命周期/工作树/复核/合入以 `~/.agents/skills/agent-workflow-scaffold/references/workflow-contract.md` 为准，角色与请求确认卡以 `role-protocol.md` 为准，派发以 `agent-dispatch/SKILL.md` 为准；本文件与合同冲突时以合同为准。

## 核心原则

1. **单一事实来源**：持久化状态只写 `tasks/`；`tasks/status.md` 是摘要，由 `awf status` 生成。
2. **任务先于流程**：先识别任务，再选择唯一匹配的工作流技能。
3. **状态可恢复**：中断后读 `tasks/status.md` 和对应 `tasks/<type>/current/<ID>.md` 即可接手。
4. **并行显式协调**：必须有 Owner、修改范围、下一步；共享写点不允许并行。
5. **验证优先于结论**：未验证的判断写“待确认”。
6. **流程不绑工具**：构建/测试命令来自 `project.yaml`，不写死技术栈。

## 目录职责

| 目录 | 用途 | 是否生成 |
|------|------|----------|
| `tasks/` | 持久化任务状态（唯一事实来源）；`<type>/{todo,current,done}/<ID>.md` 单任务单文件 | 部分生成 |
| `memory/cache/` | 临时证据与中间结论 | 手工 |
| `memory/history/` | 长期归档（可复用结论） | 手工 |
| `docs/` | 架构与设计文档（按需创建） | 手工 |
| `skills/` | 项目本地技能（同名覆盖全局流程；可选） | 手工 |
| `project.yaml` | 项目事实（唯一输入） | 手工 |
| `../AGENTS.md` | 仓库根入口 | `awf bootstrap` 生成 |

## 启动流程

每次对话开始：1. 读 `tasks/status.md`；2. 首次副作用前按共享契约完成 `direct`/`light`/`full` 路由判断并记录 `awf route`；3. 完整任务按 `whenToUse` 加载一个匹配技能；4. 有进行中任务读对应 `tasks/<type>/current/<ID>.md`；5. 判断下一动作（恢复自己的任务 → 认领无 Owner 的高优先级任务 → 提议最优先待办）。**不要**在启动时同时加载所有流程文件。

## 任务模型

工作流类型：`dev`、`debug`、`docs`（`review` 是 dev 的审查子流程）。跨项目任务仍落在目标项目对应类型；发版任务按 `dev` 认领并加载 `release/SKILL.md`。

状态：`active`（执行中）、`blocked`（阻塞）、`review`（待审）、`verify`（待构建/测试/人工验证）、`handoff`（等待接手）。

任务 ID：`DEV-001`、`DEBUG-001`、`DOCS-001`，创建后不复用；新号一律 `awf task-id <type>` 原子分配。

优先级只写 `P0`/`P1`/`P2`/`P3`；排序 `P0 > P1 > P2 > P3`；同优先级 `debug > dev > docs`；用户指令高于默认排序。

## 任务文件模板

写入 `tasks/<type>/current/<ID>.md`（目录式单任务文件，一个文件一个任务块；`todo/current/done` 各带 `README.md` 检索索引，由 `awf status` 生成）：

```markdown
## [DEV-001] 任务标题

| 字段 | 内容 |
|------|------|
| 优先级 | P1 |
| 状态 | active |
| Owner | agent-name / human / unassigned |
| 协作模式 | single / parallel |
| 来源任务 | 无 / DEBUG-003 / 用户直接触发 |
| 修改范围 | 模块 / 目录 / 关键文件 |
| 分支/工作区 | 分支名 / worktree 标识 / N/A |
| 依赖 | 无 |
| 最近更新 | YYYY-MM-DD |

### 目标
一句话说明交付什么。

### 实现方案 / 排查方案
2-6 行核心思路，详细设计放 `docs/`。

### 验收标准
- [ ] 校验命令通过
- [ ] 目标行为符合预期
- [ ] 没有已知回归

### 下一步
下一位 agent 可直接接手的最小动作。

### Execution Log
- 2026-11-08 14:00 · created · @agent-name · 任务建档
```

`awf check` 校验每个进行中任务文件是否包含 `状态`、`Owner`、`### 下一步` 等字段。执行记录只写 `### Execution Log` 节，行格式固定为 `- 时间 · 类型 · @谁 · 说明`，由 `awf log <ID> --note "说明"` 追加（只增不改，无该节自动补）；不要手改该节。

### Verification（Script 节点，DEV-239）

`awf verify <ID>` 取任务块 `验证` 字段（未声明回退 `project.yaml` 的 `compile` + `test`），在项目根执行，追加 `### Verification` 记录（`- 时间 · PASS|FAIL · exit 码 · 命令` + 摘要）并同步一条 `verify` 类型 Execution Log。它只记录实际命令结果。

### 复核（v2 轻量）

**唯一完整定义见 `workflow-contract.md`**：Worker 自选独立 child reviewer 给 PASS/FAIL + 简短理由并重跑验证；`awf review-baseline` / `awf review-record` / 结构化 review JSON / delta 为历史兼容可选，不是 `awf check` 门禁。

### 审批收件箱（Needs review，DEV-239）

`awf inbox` 汇总 `tasks/*/current/` 中等人拍板的 gate（`review` 待复核/审批、`verify` 待验收、`handoff` 待接手、`blocked` 待解阻），只读不改账本；`--json` 输出 `{count, items:[...]}`；`tasks/status.md` 同步生成「等人拍板」区块。审批动作仍由人触发：通过 → 归档（done）；退回 → 状态改 `active` 并写明理由。

## 状态流转

唯一主路径：`tasks/<type>/todo/<ID>.md -> current/<ID>.md -> done/<ID>.md`（每任务一个文件，DEV-127）。

规则：验收/完成后必须归档（Worker 目标项目任务与 Manager 锚点都要归档：Manager 锚点由 awf-watchdog done 终态自动归档；目标项目任务由 `awf merge --task <ID>` 成功后自动 `awf done <ID>`（幂等；缺任务仅 warning 不阻断合入），无 merge 的任务（只读/docs 等）由 Worker 在收尾前 `awf done <ID>`；不得把已完成留在 `current/`；current 中状态 done 或带完成日期会被 `awf check` 拒绝）；1. 禁止跳过 `current/`（状态与目录一致；移动文件同步改 `| 状态 |`）；2. 一个任务块只能有一个 Owner；3. 并行多个任务文件可同时存在，同一任务不能多人修改；4. 子流程必须保留来源任务；5. 完成时由 `awf status` 刷新 `tasks/status.md`；6. 归档前必须通过 `./agent-workflow/check_workflow.sh`；7. 新任务号一律 `awf task-id <type>`（锁与计数在 git common dir，扫描所有 worktree/分支/主账本，禁手数最大号 +1），`awf check`/`awf validate` 检重号。

## 并行协作

适合并行：按目录/模块清晰拆分；一部分实现、一部分验证或文档；主任务需长时间等待。不要并行：频繁改同一文件/函数；根因不明；验收依赖大量共享上下文。

规则：1. 先拆任务再并行，每个子任务有独立修改范围；2. 每个子任务写 Owner 和下一步；3. `project.yaml` 的 `serialized` 文件只能由主线改；4. 账本只由主线写，子任务返回结果；5. 子任务先 `verify/review`，再由主任务 Owner 合流归档；6. 复核者由实现 Worker 自己指定独立 child reviewer（非实现者、只读、独立重跑）；Manager 不指派复核者、只验收（仅 Worker 请求/跨任务对照时协调交叉复核）；独立重跑验证命令，不接受只读自述。

### 工作树隔离（一任务一 worktree，写任务默认）

涉及仓库写入的任务默认**一任务一 worktree**：

1. 在目标项目基于最新主分支建独立 worktree + 任务分支：`feat/<任务ID>-<slug>`（缺陷可 `fix/<任务ID>-<slug>`），路径 `<repo>.worktrees/<任务ID>` 或项目约定目录（仓库外，主树 `git status` 干净）；基线 kit 是 `dev`、多数项目 `main`，不要硬编码。
2. 实现、验证（check/smoke/test）与独立复核都在 worktree 内完成；只本地 commit 到任务分支，**不 push**；按下方「提交策略」收敛为一个有意义 commit。
3. **Worker 会话 cwd 保持目标项目主目录**，不把 worktree 注册成新项目/新工作区；上述默认规则由技能/契约覆盖，Manager 任务包极简模板（目标项目 / 目标 / 任务；不分析目标项目、不写 scope/验收清单，不重复抄写默认规则，不预写目标项目任务号/路径/分支名），Worker 用 `awf task-id` 取号后自建 worktree/分支并在任务账本/回报给出实际路径。
4. **验证 + 独立复核 PASS 后自动合入，无需老板 / Manager 再次确认**：用 `awf merge <分支> --task <ID> --worktree <path> --json` 串行合入 —— merge 锁 → 普通 `git merge --no-ff` → 自动 `awf done <ID>` 归档目标任务（已 done 幂等；缺任务仅 warning 不阻断）→ 轻量 `awf check` → 清理 worktree 与临时分支；check 失败自动回滚（`--gate` 仅兼容解析）。**禁止多会话并发改主分支指针**。无 merge 的任务（只读/docs 等）由 Worker 在收尾前 `awf done <ID>`。
5. 例外：纯查询 / 只读、不涉及仓库写入的任务不建 worktree。

> 任务路由先判目标仓库：目标仓库 == 当前工作区时，小任务单会话直接完成；目标仓库 ≠ 当前工作区时由 `agent-dispatch` 技能派到目标项目自己的会话（无 Worker 时一次性 CLI）。本模板不绑定具体 harness。

### 提交策略（DEV-366）

> 提交/合入前按 `~/.agents/skills/git-workflow/SKILL.md` 的检查清单、message 规范与冲突/并发规则执行。

- **一任务一个有意义 commit**：代码 + 必要测试/文档 + 任务账本；`awf log` / `awf verify` / 状态推进等账本变动用 `git commit --amend` 收进同一个 commit，不每步 commit、不纯账本刷屏。commit message 用 `<type>(<任务ID>): <目的>`，正文写验证结果。
- **账本/状态不单独 commit**：`agent-workflow/tasks/**`、`agent-workflow/memory/cache/**` 不能单独成为 commit（可与代码/测试/文档同 commit）；`awf install-hooks` 的 pre-commit 在 `check_workflow.sh` 通过后会拒绝 ledger-only 暂存，显式例外 `AWF_ALLOW_LEDGER_COMMIT=1` 或 `--no-verify`。存量项目先 `awf upgrade` 刷新模板再 `awf install-hooks`。
- **合入折叠**：`awf merge --task <ID>` 把自动 `awf done <ID>` 归档与 `awf status` 投影直接折入 merge commit（不再追加 `chore: archive …` / `chore: regenerate workflow ledger`）。

## 角色与权限（worker_role，DEV-263）

`project.yaml` 的 `worker_role: manager|worker|trigger`（未填 = worker）决定角色；当前角色职责/禁止项/需求上报唯一 owner 见 `~/.agents/skills/agent-workflow-scaffold/references/roles/<role>.md`。

共享协议（`worker_role`、协调分级/升级门槛、`项目级 lead`、请求确认/需求上报卡、Trigger 提案、权限校验）见 `~/.agents/skills/agent-workflow-scaffold/references/role-protocol.md`；正常完成靠 awf-watchdog 自动终态通知（默认 actionable 下所有终态只落本地 inbox 可拉取、不注入会话；唯一默认推送=needs_decision 请求确认/需求上报；`--notify all` 才推送六态终态卡；不手写回执），仅阻塞/需确认用固定标题「⚙️ AWF 工作流 · 请求确认 ！」短卡；**完成前自评**：Worker 完成前按角色卡判断是否需确认（普通实现无未决风险 → 正常完成；属需确认情景 → 同一固定标题短卡、`[待确认]` 前缀，确认前不收尾、不归档；程序守卫（DEV-354）：未 ack 的 `[待确认]` 卡期间 awf-watchdog 不自动置 done / 不发终态卡 / 不自动归档锚点（`blocked` + `pending_confirm`），ack 后恢复）；`awf-watchdog send` 按发起方角色强制门禁（非 manager 拒绝派发，Worker/Trigger 仅可用 `--report` 向 Manager 项目回报，细节见 `agent-dispatch/SKILL.md`）。

### 自动通知过滤与状态查询（DEV-115）

- 自动通知（DEV-115 / DEV-145）：awf-watchdog 默认不向会话注入任何终态通知（done/error/等待超时/取消/取代/过期只落本地 inbox/可拉取；`--notify all` 才显式推送六态终态卡；唯一默认推送=请求确认/需求上报 needs_decision，目标 busy 时不打断、落 inbox）；Agent Bridge 继续过滤旧消息/历史中的非行动通知兜底（`任务完成 ✅`/`已取消 🚫`/`已被取代 ♻️`/`已过期 ⌛`）；唯一默认推送=请求确认/需求上报 needs_decision（busy 时落 inbox）；`任务失败 ❌`/`等待超时 ⏳` 默认只落 inbox。**没收到完成卡 ≠ 任务仍在运行/未完成**；状态主动查 `awf-watchdog status <task_id> --json`、`awf-watchdog inbox --json`/`--digest`（含摘要/`result_path`/ack）、`awf overview`、目标项目/Manager 账本 `agent-workflow/tasks/*/{current,done}/`（事实源）、WorkerOffice/任务 JSON。
- 任务完成后需要自动验收/继续下一步/汇报：派发显式 `--notify all`；默认 `actionable` 所有终态落 inbox 不注入会话；`--notify none` 不发终态消息（`reply.state=skipped`，仍归档/记录）。详见 `workflow-contract.md`。

## 跨项目派发

目标在另一个仓库时先过四道前置门：1. 目标有完整 `agent-workflow/` 与 `AGENTS.md`；2. 目标已登记为当前 harness 工作区；3. 目标无未提交改动/其他 active 任务；4. 工作区可创建会话。全过时优先在目标工作区会话执行；详细流程见 `agent-dispatch/SKILL.md`。用 `~/.agents/skills/agent-dispatch/scripts/awf-watchdog list --project <目标目录>` 找 Worker 会话，再 `send --worker <名称>`；无常驻 Worker 时用同目录 `claude-run` / `codex-run -C <目标目录>` 一次性执行。跨仓库写入一律经派发完成。

## 生成与校验

```sh
~/.agents/skills/agent-workflow-scaffold/bin/awf done <ID>    # 完成归档（状态 done + 完成日期 + done/ + status）
~/.agents/skills/agent-workflow-scaffold/bin/awf status       # 从 tasks/ 生成 status.md
~/.agents/skills/agent-workflow-scaffold/bin/awf check        # 校验框架、入口新鲜度、任务字段/重号、复核轻量提示
~/.agents/skills/agent-workflow-scaffold/bin/awf verify [<ID>] # 执行校验并落 Verification 记录（PASS 退出 0）
~/.agents/skills/agent-workflow-scaffold/bin/awf inbox [--json] # 审批收件箱：review/verify/handoff/blocked
~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap    # 按 project.yaml 重建 AGENTS.md 区块
./agent-workflow/check_workflow.sh    # 等价于 awf check
```

`awf check` 退出码等于失败项数量，可直接用于 pre-commit 或 CI。

## 缓存与归档

- `memory/cache/`：日志片段、假设与证伪结果、待确认问题；超过 7 天清理或转存。
- `memory/history/`：完整修复过程、技术决策、可复用结论；命名 `<主题>_<YYYY-MM-DD>.md`，长期任务可写 `<!-- long-term: true -->`。
- 任务归档链接：`[查看归档](../../memory/history/<文件名>.md)`。

## 安全边界

1. 按「提交策略」以**一个有意义的本地 commit** 收尾（账本 amend 进去），**不自动 push**；写任务的 worktree 分支按「工作树隔离」在验证 + 独立复核 PASS 后自动合入主分支（无需二次确认；`awf merge --task <ID>` 成功后自动 `awf done <ID>`，归档/`awf status` 折入 merge commit），其余合并由用户明确触发。无 merge 的任务（只读/docs 等）由 Worker 收尾前 `awf done <ID>`；Manager 锚点由 awf-watchdog done 终态自动归档；不得把已完成留在 `current/`。
2. 严重回归先记录影响范围并停下，与用户确认回滚/修复策略。
3. 未知字段/协议/外部依赖必须查证，查不到标记阻塞并询问。
4. 验证命令不可用必须显式记录（环境缺失、设备不可用、权限不足）。

## 入库策略（本机私有 ≠ 不启用）

工作流是否纳入 git 由项目决定，不影响启用。默认随项目入库；本机私有项目用 `awf init ... --gitignore` 或 `awf gitignore` 把 `/agent-workflow/`、`/AGENTS.md`、`/CLAUDE.md` 写进 `.gitignore`。此时仅不入库/上传，任务账本、状态机、`check/status/bootstrap/log/verify` 与跨项目派发照常可用；不得据此绕过任务账本。

## 新项目接入与升级

```sh
~/.agents/skills/agent-workflow-scaffold/bin/awf init <项目目录> --name "项目名" --purpose "一句话定位"
~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap
~/.agents/skills/agent-workflow-scaffold/bin/awf upgrade <项目目录> --dry-run  # 只预览变更/保留
~/.agents/skills/agent-workflow-scaffold/bin/awf upgrade <项目目录>            # 复制骨架 → bootstrap → check
```

`awf upgrade` 按 `FRAMEWORK_VERSION` 骨架差量执行：只更新骨架契约文件（`templates/AGENTS.md.tmpl`、`templates/pre-commit`、`README.md`、骨架版本登记与标准门禁入口），保留 `project.yaml`、`tasks/**`、`memory/**`、`agent-workflow/skills/**` 与 `AGENTS.md` 区块外内容；技能源通过 `~/.agents/skills/*` 软链生效，不随 upgrade 变化。步骤与验收见 `upgrade/SKILL.md`。

## Workflow v2 核对

复核与合入以 `workflow-contract.md` 为唯一语义：实现 → Worker 自测 → 独立 child reviewer 给 PASS/FAIL + 简短理由 → `awf merge` 普通 `git merge --no-ff` + 轻量 `awf check` 自动合入并清理；`review-record`/评审基线/delta 仅历史兼容，不是门禁。

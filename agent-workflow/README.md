# Agent Workflow 工作流规范

> AI agent 与人类协作者共用。目标：任务可恢复、可审计、可并行，且不绑定某个 harness。

---

## 核心原则

1. **单一事实来源**：持久化状态只写 `tasks/`；`tasks/status.md` 是摘要，由 `awf status` 生成。
2. **任务先于流程**：先识别任务，再选择唯一一个匹配的工作流文件。
3. **状态可恢复**：中断后，读 `tasks/status.md` 和对应 `current.md` 即可接手。
4. **并行显式协调**：必须有 Owner、修改范围、下一步；共享写点不允许并行。
5. **验证优先于结论**：未验证的判断写“待确认”。
6. **流程不绑工具**：构建/测试命令来自 `project.yaml`，不写死技术栈。

---

## 目录职责

| 目录 | 用途 | 是否生成 |
|------|------|----------|
| `skills/` | 如何执行某类任务与项目本地覆盖 | 全局技能库或项目本地维护 |
| `tasks/` | 持久化任务状态（唯一事实来源） | 部分生成 |
| `memory/cache/` | 临时证据与中间结论 | 手工 |
| `memory/history/` | 长期归档 | 手工 |
| `docs/` | 架构与设计文档（按需创建） | 手工 |
| `skills/` | 项目本地技能（同名覆盖全局流程；可选） | 手工 |
| `project.yaml` | 项目事实（唯一输入） | 手工 |
| `bin/awf` | 生成与校验工具 | 工具 |
| `../AGENTS.md` | 仓库根入口 | `awf bootstrap` 生成 |

---

## 启动流程

每次对话开始：

1. 读 `tasks/status.md`
2. 在第一次修改文件、运行有副作用的命令或创建外部产物前，按共享契约完成 `direct`、`light`、`full` 路由判断，并记录 `awf route`
3. 完整任务按 `whenToUse` 加载一个匹配技能，流程细节以技能和 `agent-workflow-scaffold/references/workflow-contract.md` 为准
4. 有进行中任务则读对应 `tasks/<type>/current/` 文件
5. 判断下一动作：恢复自己的任务 → 认领无 Owner 的高优先级任务 → 提议开始最优先待办

**不要**在启动时同时加载所有流程文件。

---

## 任务模型

工作流类型：`dev`（功能/重构/优化）、`debug`（异常排查）、`docs`（文档/分析）、`review`（dev 的审查子流程）。`cross-project` 与 `release` 不新增任务类型。跨项目任务仍落在目标项目的 `dev` / `debug` / `docs`，发版任务按 `dev` 认领并加载 `release/SKILL.md`。

状态：`active`（执行中）、`blocked`（阻塞）、`review`（待审）、`verify`（待构建/测试/人工验证）、`handoff`（等待接手）。

任务 ID：`DEV-001`、`DEBUG-001`、`DOCS-001`、`REVIEW-001`，创建后不复用。

优先级只写 `P0` / `P1` / `P2` / `P3`，排序 `P0 > P1 > P2 > P3`；同优先级 `debug > dev > docs`。用户指令高于默认排序。

---

## 任务块模板

写入 `tasks/<type>/current.md`，一个文件可以有多个任务块：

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

### 假设（debug 必填）
- 假设：...
- 证伪方法：...

### 下一步
下一位 agent 可直接接手的最小动作。

### Execution Log
- 2026-11-08 14:00 · created · @agent-name · 任务建档
```

`awf check` 会校验每个任务块是否包含 `状态`、`Owner`、`### 下一步`。

执行记录只写 `### Execution Log` 节，行格式固定为
`- 时间 · 类型 · @谁 · 说明`，由 `awf log <ID> --note "说明"` 追加（只增不改，
无该节自动补）；不要手改该节，避免脚本追加与人工编辑互相覆盖。

### Verification（Script 节点，DEV-239）

确定性校验不是"记得就跑"，而是流程里固定的一步。`awf verify <ID>` 会：

1. 取命令：任务块 `| 验证 | <命令> |` 字段优先，未声明则回退 `project.yaml` 的 `compile` + `test`；
2. 在项目根执行，捕获退出码与输出摘要；
3. 追加 `### Verification` 记录（只增不改）：
   `- 时间 · PASS|FAIL · exit 码 · 命令：<命令>` + 摘要行；
4. 同步一条 `verify` 类型的 Execution Log。

**门禁**：状态为 `review` 的任务必须已有最近一条 `PASS` 记录，否则 `awf check` 失败。
这样复核建立在可重放的证据上，而不是"应该跑过了"的推测。

### 评审冻结快照（DEV-264）

进入 `review` 前必须 **commit**（WIP commit 可）并记录冻结基线：

```sh
awf review-baseline <ID>   # 要求工作区干净；写任务字段「评审基线」= 当前 HEAD SHA
```

`awf check` 对 `状态=review` 的任务校验：`评审基线` 存在且可解析、是 HEAD 祖先、工作区干净、基线之后只有 `agent-workflow/` 账本改动——否则 FAIL（不允许带脏工作区进 review）。

- **reviewer 只读该 SHA**：`git show <sha>:<path>` / `git diff <sha>~1 <sha>`，不看未提交工作区与实现者自述；复核结论写清所审基线 SHA。
- **复核者由实现 Worker 自己指定（Manager 不指派）**：Worker 自己发起并指定独立复核子 agent / 会话（非实现者、只读、独立重跑）；Manager 只验收、不指派复核者，仅在 Worker 请求或跨任务对照时协调交叉复核；复核记录必须写明复核者（子 agent 名称 / 会话 ID）与所审 `评审基线` SHA。
- **修复后 old→new delta 复审**：修复 commit → `awf review-baseline <ID>` 记新基线 → `git diff <旧基线>..<新基线> -- . ':!agent-workflow'` 只审增量 + 重跑 `awf verify`，结论写 `复审 delta`。

### 审批收件箱（Needs review，DEV-239）

`awf inbox` 汇总 `tasks/*/current/` 中所有等人拍板的 gate，只读、不改账本：

| 状态 | 含义 |
|------|------|
| `review` | 待复核 / 待审批 |
| `verify` | 待验收 |
| `handoff` | 待接手 |
| `blocked` | 待解阻（需人决策解除） |

`--json` 输出 `{count, items:[{type,id,status,priority,owner,updated,next,title}]}`，
供看板、跨项目派发或外部编排平台消费。`tasks/status.md` 同步生成「等人拍板」区块。

审批动作仍由人触发：**通过 → 归档（done）**；**退回 → 状态改 `active` 并写明理由**。

---

## 状态流转

唯一主路径：`tasks/<type>/todo/<ID>.md -> current/<ID>.md -> done/<ID>.md`（目录式，DEV-127：每任务一个文件；`todo/current/done` 各有一个 `README.md` 检索索引，由 `awf status` 生成）。

规则：

1. 禁止跳过 `current/`（状态与所在目录一致；移动文件时同步改 `| 状态 |` 字段）
2. 一个任务块只能有一个 Owner
3. 并行时可以有多个任务块，但同一任务块不能多人修改
4. 子流程必须保留来源任务
5. 任务完成时由 `awf status` 刷新 `tasks/status.md`
6. 归档前必须通过 `./check_workflow.sh`
7. 进入 `review` 前必须 `awf verify <ID>` 至少一次 PASS（Script 节点门禁）
8. 任务号跨 worktree 原子分配：新任务号一律 `awf task-id <type>`（锁与计数在 git common dir，扫描所有 worktree / 分支 / 主账本已有号，按类型单调递增、永不复用）；**禁止手数自己分支账本「最大号 +1」**。`awf check` / `awf validate` 会检 current/done/todo 重复任务 ID（撞号）并报错与给改号指引

---

## 并行协作

适合并行：可按目录/模块清晰拆分；一部分实现、一部分验证或文档；主任务需要长时间等待。

不要并行：频繁改同一文件或同一函数；根因仍不明；验收依赖大量共享上下文。

规则：

1. 先拆任务，再并行，每个子任务有独立修改范围
2. 每个子任务写 Owner 和下一步，没有 Owner 视为未开始
3. `project.yaml` 的 `serialized` 列出的文件只能由主线修改
4. 账本（`current.md` / `status.md`）只由主线写，子任务返回结构化结果
5. 子任务先 `verify/review`，再由主任务 Owner 合流归档
6. **复核者由实现 Worker 自己指定**（独立复核子 agent / 会话，非实现者、只读、独立重跑）；Manager 不指派复核者、只验收（仅 Worker 请求 / 跨任务对照时协调交叉复核）；复核必须独立重跑验证命令，不接受只读自述；复核记录写明复核者（子 agent 名称 / 会话 ID）与 `评审基线` SHA

### 工作树隔离（一任务一 worktree，写任务默认）

涉及仓库写入的任务默认**一任务一 worktree**：

1. 在目标项目基于最新主分支建独立 worktree + 任务分支：分支 `feat/<任务ID>-<slug>`（缺陷可 `fix/<任务ID>-<slug>`），路径 `<repo>.worktrees/<任务ID>` 或项目约定目录（仓库外，主树 `git status` 保持干净）；基线 kit 是 `dev`、多数项目 `main`，不要硬编码
2. 实现、验证（check / smoke / test）与独立复核都在 worktree 内完成；只本地 commit 到任务分支，**不 push**
3. **Worker 会话 cwd 保持目标项目主目录**，不把 worktree 注册成新项目 / 新工作区（工会、`[awf]` 会话池与 DSH 工作区分组按主目录匹配）；任务包写 worktree 路径，Worker 在 worktree 内操作
4. **验证 + 独立复核 PASS 后自动合入，无需老板 / Manager 再次确认**：用 `awf merge <分支> --task <ID> --worktree <path> --json` 串行合入 —— git common dir 的 `awf-merge.lock` lease 锁 → rebase 最新主分支 → `merge --ff-only` → 主分支复跑 gate（`--gate` / 任务 `验证` 字段 / `check_workflow.sh` + `test/smoke.sh`）→ 清理 worktree 与临时分支；gate 失败自动回滚到合并前并保留 worktree/分支。**禁止多会话并发改主分支指针**（`awf merge-lock status --json` 看锁；`acquire|renew|release` 手动持锁）
5. 例外：纯查询 / 只读、不涉及仓库写入的任务不建 worktree
6. 复核冻结：进 review 前 commit + `awf review-baseline <ID>`，reviewer 只读 `评审基线` SHA，修复后 old→new delta 复审（见上「评审冻结快照」）；复核记录写明复核者（子 agent 名称 / 会话 ID）与 `评审基线` SHA

> 任务路由先判目标仓库：目标仓库 == 当前工作区时，小任务单会话、**可并行拆分才用团队**（三轨流程见 kit 的 `skills/team-flow/SKILL.md`）；目标仓库 ≠ 当前工作区时由 `agent-dispatch` 技能派到目标项目自己的 Worker 会话（无 Worker 时用一次性 CLI），**团队不承载跨仓库任务**。本模板不绑定具体 harness。

---

## 角色与权限（worker_role，DEV-263）

`agent-workflow/project.yaml` 的 `worker_role: manager|worker|trigger`（未填 = worker）决定角色，可选 `reports_to: manager`；`awf init --worker-role ...` 可直接写。`awf projects` / `awf find` / 工会索引展示「角色类型」并保留 `role` 描述；`awf check` 校验非法值。完整协议、示例（agent-manager / default-worker / trigger）与模板：`~/.agents/skills/agent-workflow-scaffold/references/role-protocol.md`。

| 角色 | 职责 | 禁止 |
|---|---|---|
| **Manager**（`manager`） | 分析需求 / 拆分 / 归属判断 / 派发 / **接收升级事项**并协调冲突阻塞 / 跟踪验收汇报（**唯一**跨项目派发、改派、改优先级、拍板） | 不做具体开发（自执行需审批）；不接非升级的日常进展 / 普通协调 |
| **Worker**（`worker`） | 只接单开发、验证、按回执格式反馈结果；同项目内实现 / 测试 / 文档 / 修复自决，任务号 / 合并 / rebase / 文件范围冲突走项目级 lead / 整合 owner / 分配器 / merge 锁或 Worker 间直接沟通 | 不跨项目派活、不改范围 / 优先级、不绕过 Manager 拍板；升级门槛外不回报 Manager |
| **Trigger Worker**（`trigger`） | 监听 cron / IM / 告警 / webhook / CI / PR / 文件 / 巡检等触发源，校验 / 去重 / 幂等 / 防抖 / 限流，按触发源 / 目标项目 / 优先级聚合 digest 后向 Manager 提交标准任务提案，维护触发配置与日志；仅 `risk: low` 且命中 Manager 预配置路由规则可自动开低风险任务票 | 不做开发、不直接派活、不改优先级 / 范围；不确定 / 高风险 / 跨项目 / 需老板拍板才升级 Manager |

- **协调分级（role-protocol §2.1）**：Manager 不是所有问题的默认协调者。同项目冲突先走项目级 lead / 整合 owner / 分配器 / merge 锁或 Worker 间直接沟通；**仅**需求不清 / 范围 / 优先级 / 验收需拍板、跨项目冲突、外部资源 / 权限阻塞、方案取舍需业务决策、违背流程 / 风险、项目内已无法解决 → 升级 Manager。
- **Worker 遇阻 / 升级** → 标准 **`[阻塞]` 报告**（问题 / 已尝试 / 候选方案 / 需谁决策，`references/blocked-report.template.md` + `.schema.json`）回报 Manager；普通进展 / 回执不刷 Manager。
- **Trigger 提案**：来源与原始内容、时间、触发 ID、去重键、建议目标项目 / 验收 / 优先级、期望响应时限 → `references/trigger-proposal.schema.json`；按触发源 / 目标项目 / 优先级聚合 digest（`aggregation`），`risk` / `auto_route` 仅在 low 且命中 Manager 预配置规则时可自动开低风险任务票；建议仅为建议，由 Manager 决策。
- **流转**：触发源 → Trigger digest 提案 → Manager 决策派发 → Worker 开发验证（同项目冲突走项目级 lead 等）→ 回执 / 升级门槛 `[阻塞]` → Manager 协调验收。
- **派发门禁**：`awf-peer send` 按发起方 cwd 项目的 `worker_role` 校验；非 manager 拒绝派发。Worker / Trigger 回报 Manager 用 `awf-peer send --report --no-reply --project <Manager 项目目录> dsh:<Manager 会话> "<[阻塞] 报告 / 提案>"`；`awf-peer role --json` 查角色。

---

## 跨项目派发

当任务目标在另一个仓库时，先过四道前置门：

1. 目标有完整 `agent-workflow/` 与 `AGENTS.md`
2. 目标已登记为当前 harness 的工作区
3. 目标没有未提交改动 / 其他 active 任务
4. 目标工作区可创建会话

全过时优先在**目标工作区的会话**中执行，不要默认无人值守（后台）执行；详细流程见 `agent-dispatch/SKILL.md`。用 `~/.agents/skills/agent-dispatch/scripts/awf-peer list --project <目标目录>` 找到目标项目 Worker 会话，再 `send --worker <名称>` 派发；没有常驻 Worker 时用同目录 `claude-run` / `codex-run -C <目标目录>` 一次性执行。

跨仓库写入一律经派发完成：**团队不承载跨仓库任务**——成员会话工作区 = 建队方工作区，直接改目标仓库会越权或撞目标门禁；需要团队时只用于「拆票据 + 每目标一个成员派发等待 + 汇总回执」。

---

## 生成与校验

```sh
~/.agents/skills/agent-workflow-scaffold/bin/awf status       # 从 tasks/ 生成 status.md
~/.agents/skills/agent-workflow-scaffold/bin/awf check        # 校验框架、入口新鲜度、任务字段、review 校验门禁
~/.agents/skills/agent-workflow-scaffold/bin/awf verify [<ID>] # 执行校验并落 Verification 记录（PASS 退出 0）
~/.agents/skills/agent-workflow-scaffold/bin/awf inbox [--json] # 审批收件箱：review/verify/handoff/blocked
~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap    # 按 project.yaml 重建 AGENTS.md 区块
./agent-workflow/check_workflow.sh    # 等价于 awf check
```

`awf check` 退出码等于失败项数量，可直接用于 pre-commit 或 CI。

---

## 缓存与归档

- `memory/cache/`：日志片段、假设与证伪结果、待确认问题。超过 7 天清理或转存。
- `memory/history/`：完整修复过程、技术决策、可复用结论。
- 命名：`<主题>_<YYYY-MM-DD>.md`；长期任务在文件内写 `<!-- long-term: true -->`。

`done.md` 归档链接格式：

```markdown
[查看归档](../../memory/history/<文件名>.md)
```

---

## 安全边界

1. 归档后提交一次本地 commit，**不自动 push**；写任务的 worktree 分支按「工作树隔离」在验证 + 独立复核 PASS 后自动合入主分支（无需二次确认），其余合并由用户明确触发
2. 发现严重回归先记录影响范围并停下，与用户确认回滚或修复策略
3. 未知字段、协议、外部依赖必须查证，查不到就标记阻塞并询问
4. 验证命令不可用时必须显式记录（环境缺失、设备不可用、权限不足）

---

## 入库策略（本机私有 ≠ 不启用）

工作流是否纳入 git 由项目决定，**不影响是否启用**：

- 默认（共享仓库）：`agent-workflow/`、`AGENTS.md`、`CLAUDE.md` 随项目入库。
- 本机私有（团队共享仓库不放私有工作流）：`awf init ... --gitignore` 或 `awf gitignore` 把上述路径写进 `.gitignore`。此时仅表示**不入 git、不上传**，工作流**照常启用**——任务账本、状态机、`awf check/status/bootstrap/log/verify` 与跨项目派发都照常可用。
- 不要把「写入 .gitignore」理解为「本仓库不启用工作流」；据此绕过任务账本属于流程违规。

---

## 新项目接入

```sh
/path/to/awf-kit/bin/awf init <项目目录> --name "项目名" --purpose "一句话定位"
```

然后编辑 `agent-workflow/project.yaml`（校验命令、并行切分、共享写点），再运行 `awf bootstrap`。

已有旧版框架（生成物过期 / 规则变化）请升级而非重装：

```sh
/path/to/awf-kit/bin/awf upgrade <项目目录>       # 复制新框架 → bootstrap → check
/path/to/awf-kit/bin/awf upgrade <项目目录> --dry-run   # 只预览变更/保留
```

`awf upgrade` 覆盖框架文件（templates/AGENTS.md.tmpl、README.md、check_workflow.sh 入口等骨架文件；派发实现只在 agent-dispatch 技能），**保留** `project.yaml`、`tasks/**`（账本历史）、`memory/**`、`agent-workflow/skills/**` 与 AGENTS.md 区块外内容；旧账本格式问题（归档块缺「状态」、旧英文表头 `| Status |`）由 `check` 输出修复指引。步骤与验收见 kit 的 `skills/upgrade/SKILL.md`。


## Workflow v2 精简说明

实现完成 → Worker 自测 → 独立 child reviewer 返回 PASS/FAIL + 简短理由 → 自动合入。review-record、评审基线冻结、delta 重锚和 rebase/ff-only 不再是强制门禁；历史记录保持兼容展示。awf merge 使用普通 `git merge --no-ff`，自动刷新账本投影。Worker 派发消息自动带【时间纪律】前缀，可用 `AWF_PEER_TIME_DISCIPLINE=0` 关闭。

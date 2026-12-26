<!-- awf:begin v1 digest:320b7da5 -->
# dsh-logcat-plugin

DSH 插件：Android Logcat 面板（Rust 日志核 + Node 宿主 + WebView 前端）

> **工作流照常启用，是否入库不影响启用**：选择「仅本机保留」时（`awf init --gitignore` / `awf gitignore` 把 `agent-workflow/`、`AGENTS.md`、`CLAUDE.md` 写入 `.gitignore`），只是**不入 git、不上传**，任务账本、状态机、校验与跨项目派发照常执行，不得据此绕过任务账本。

## 开工顺序

1. 读 `agent-workflow/tasks/status.md`（唯一状态摘要，由 awf 生成，不要手改）
2. 在第一次修改文件、运行有副作用的命令或创建外部产物前，按 `agent-workflow-scaffold/references/workflow-contract.md` 做 `direct`、`light`、`full` 路由判断，并运行 `awf route` 记录
3. 任务进入完整流程时只加载一个匹配技能。技能正文由全局技能库按 `whenToUse` 匹配，流程细节以技能和共享契约为准
4. 开始前先读 `agent-workflow/memory/history/` 中同类主题的过往结论；有 INDEX.md 则先读索引
5. 有自己名下 `active/verify/review/blocked` 的任务先恢复；完整任务没有现成记录时，从 `tasks/<type>/todo/` 认领并移入 `current/`
6. 收尾按共享契约完成验证、复核、归档、`awf status`、`check_workflow.sh` 和本地 commit

## 铁律

- 状态只写 `active` / `blocked` / `review` / `verify` / `handoff`
- 一个任务块只有一个 Owner；并行任务必须写清修改范围
- 归档后必须跑通过校验；`status.md` 必须由 `awf status` 刷新后才算完成
- 只允许本地 commit，**禁止 push**；推送由用户明确触发；写任务的 worktree 分支在验证 + 独立复核 PASS 后按下方规范自动合入主分支
- 未验证的判断只能写“待确认”，不能写成结论
- 验证命令不可用时，必须在任务块里写明阻塞原因，并置为 `blocked`
- 改任务正文必配一条 `awf log`（收工三步：改正文 → awf log → 回读末行）；`### Execution Log` 只由 awf 追加，禁止手改
- 建任务不主动：用户点名才建；「删除」只认用户原话 + 二次确认；暂停 / 取消 / 结案不互相替代，含糊先反问
- 结案 = 完成归档（`done/` + 状态 `done` + 完成日期）；取消 = 作废归档（同样进 `done/`，结论写明取消原因，不写完成）

## 本地个性化技能

- 本工程专属流程放 `agent-workflow/skills/<name>/SKILL.md`，frontmatter 写 `name` / `description` / `whenToUse`，与全局技能同格式。
- **本地技能目录名与它覆盖的全局技能同名**：`build`（打包，覆盖 `unity-build-install`）、`release`（发版，覆盖 `release`）、其他全局技能同理；不要另造 `build-android`、`release-tagging` 这类名字。
- 标准路径：`agent-workflow/skills/<name>/SKILL.md`，frontmatter `name: <name>`；全局技能第 0 步按此路径读取，命中即走本地流程、不回退默认。
- 一个流程只留一个本地技能：多目标/多产物时主入口不变，用参数或步骤区分。
- 全局技能（如 `unity-build-install`、`release`）第 0 步会先读本目录：命中本地技能就按本地技能执行，**不再走全局默认通道**；本地技能不存在时才回退默认流程。
- 本地技能与代码不一致时以代码为准，并把差异写回本地技能（工具方法名、菜单路径、产物路径、已知坑）。
- **每个项目的本地技能内容都可能不同**：同一全局技能在不同项目里的本地定制（工具入口、菜单/命令、产物路径、坑位）以各自项目代码为准，不可跨项目照搬；框架只约定目录、命名与优先级，不约定具体内容。

## 任务路由

路由决策（单会话 / 团队 / 派发）在对应技能内（派发见 `dsh-awf-dashboard/skills/agent-dispatch/SKILL.md` / 团队见 `dsh-awf-dashboard/skills/team-flow/SKILL.md`），按 `whenToUse` 自动匹配加载后逐条决策，本入口不重复。

## 角色（worker_role，DEV-263）

角色由 `agent-workflow/project.yaml` 的 `worker_role: manager|worker|trigger` 声明（未填默认 worker），可选 `reports_to: manager`；`awf projects` / `awf find` 展示角色类型（保留 `role` 描述）。**当前项目：worker**（reports_to: manager）。

- **manager（Manager）**：分析需求、拆分、归属判断、派发、**接收升级事项**并协调冲突阻塞、跟踪验收汇报；唯一可跨项目派发/改派/改优先级/拍板；只接升级事项（role-protocol §2.1），不做具体开发（自执行需审批）。
- **worker（Worker）**：只接单开发、验证、按回执格式回报发起方（默认 Manager）；**不跨项目派发、不自改范围/优先级**；同项目内实现/测试/文档/修复自决，任务号/合并/rebase/文件范围冲突走项目级 lead / 整合 owner / 分配器 / merge 锁或 Worker 间直接沟通；仅升级门槛（需求/范围/优先级/验收拍板、跨项目、权限、业务取舍、违规风险、项目内无解）→ 按标准 `[阻塞]` 报告（问题/已尝试/候选方案/需谁决策）回报 Manager。
- **trigger（Trigger Worker）**：监听外部/定时/事件触发源（cron、IM/DingTalk、告警、webhook、CI/PR、文件变化、巡检等），做校验、去重/幂等、防抖/限流，按触发源/目标项目/优先级聚合 digest 并向 Manager 提交标准化任务提案决策；**不做开发、不直接派活、不改优先级/范围**；仅 `risk: low` 且命中 Manager 预配置路由规则可自动开低风险任务票，否则升级 Manager；维护触发配置与触发日志，异常回报 Manager。

协调分级 / 升级门槛见 role-protocol §2.1（Manager 不是所有问题的默认协调者；普通进展 / 项目内日常协调不刷 Manager）；标准 `[阻塞]` 报告模板、Trigger 提案格式与三类角色流转见 `~/.agents/skills/agent-workflow-scaffold/references/role-protocol.md`（`awf-peer role` 可查当前项目角色）。`awf-peer` 按发起项目角色拒绝非 Manager 的派发；Worker / Trigger 只可用 `--report` 向 Manager 项目回报。

## 校验

- 框架与入口：`./agent-workflow/check_workflow.sh`
- 编译：`（未配置，见 agent-workflow/project.yaml）`
- 测试：`（未配置，见 agent-workflow/project.yaml）`
- 可执行校验（Script 节点，DEV-239）：`~/.agents/skills/agent-workflow-scaffold/bin/awf verify [<ID>]`
  —— 落 `### Verification` 记录；**状态=review 必须有 PASS 记录，否则 check 失败**
- 审批收件箱（DEV-239）：`~/.agents/skills/agent-workflow-scaffold/bin/awf inbox [--json]`
  —— 汇总 review/verify/handoff/blocked，等人类拍板的 gate 一处可见
- 评审冻结快照（DEV-264）：`awf review-baseline <ID>` 记录 `评审基线` SHA（进 review 前必须 commit）；`awf check` 拦截 review 任务 dirty / 缺基线 / 基线后非账本改动；reviewer 只读该 SHA，修复后 old→new delta 复审
- 复核证据门禁（DEV-269）：`状态=review`/`done` 必须有结构化复核 JSON 块（任务文件 `<!-- awf:review:begin -->` … `<!-- awf:review:end -->`，reviewer{type,name,session_id}/implementer/baseline/reviewed_sha/final_sha/verdict/checks/findings，第2轮起 delta）；`awf check` / `awf verify` 校验，缺或矛盾 FAIL；`awf review-record <ID> [--json|--template]` 查看/取模板
- 复核/验证不得另起顶层会话（DEV-270）：复核/验证子任务只能通过 Task/subagent（child session，parentID=当前发起会话）或在当前会话内 shell 执行；禁止任何 worker/reviewer/verifier 用 `tools.opencode.session.create`、`POST /api/session`、`opencode run` 新会话、`awf-peer` 新建顶层会话等方式另起顶层会话做验证/复核（`awf-peer` 池新建 `[awf]` 会话除外——那是派发 Worker）。复核记录 reviewer 写 `session_id` + `parent_session_id`（parent ≠ session，非顶层）；新记录缺 parent → `awf check` / `awf verify` FAIL（更早旧记录只 WARN）。
- **禁止反向改会话标题（DEV-270 追加）**：任何 Worker/Trigger/reviewer/verifier 不得修改 Manager/发起方/其他会话标题；`--title` 仅允许与 `--worker`/`--pool` 派发 Worker 时改被派发 Worker 会话，回执 / `--report` / 直接 `<client>:<session_id>` / `--append` / `--supersede` / caller·reply_to 目标带 `--title` 一律明确拒绝且不改任何标题；禁止绕过 awf-peer 用 `opencode api patch`（`PATCH /api/session/{id}`）、DSH `session/rename`、Codex `thread/name/set` 等任何路径改 Manager/发起方/其他会话标题；只有 Manager 能改自己的会话标题。
- 合入串行化（DEV-264）：`awf merge <分支> --task <ID> --worktree <path>` —— merge 锁（git common dir lease）→ rebase → `merge --ff-only` → 主分支复跑 gate → 清理 worktree/分支（失败回滚）
- 一屏总览（DEV-264）：`awf overview [--json]` —— current/review/blocked 任务、各客户端会话 + ctx%、池用量、worktree/未合并分支、超时/待回执、待拍板
- 通知降噪（DEV-267）：`awf-peer inbox [--json]` 只收可行动项（最终回执 / 失败 / 超时 / `--needs-decision` 显式标记的需决策），`--digest` 聚合、`--ack` 后同状态不再回传；普通状态用 `awf overview` / `awf-peer status <id> --json` 拉取，账本 gate 看 `awf inbox`
- 复核者自选（DEV-265）：独立复核由实现 Worker 自己发起并指定独立复核子 agent / 会话（非实现者、只读、独立重跑）；Manager 不指派复核者、只验收，仅在 Worker 请求 / 跨任务对照时协调交叉复核；复核记录写明复核者（子 agent 名称 / 会话 ID）与 `评审基线` SHA

## 并行

- 可并行单元：主工程(.)
- 共享写点（任何并行单元都不得同时修改）：无
- 并行时账本只由主线写；子任务返回结果，由主线合并进 `tasks/<type>/current/<ID>.md`
- **复核者由实现 Worker 自己指定**：独立复核子 agent / 会话（非实现者、只读、独立重跑），Manager 不指派复核者、只验收（仅 Worker 请求 / 跨任务对照时协调交叉复核）；复核必须独立重跑验证命令，不能只看实现者自述；复核记录写明复核者（子 agent 名称 / 会话 ID）与 `评审基线` SHA

## 工作树（一任务一 worktree，写任务默认）

- 涉及仓库写入的任务默认在独立 worktree + 任务分支里做：基线用最新主分支（kit 是 `dev`，多数项目 `main`），分支 `feat/<任务ID>-<slug>`，路径 `<repo>.worktrees/<任务ID>` 或项目约定目录；纯查询 / 只读任务不建 worktree
- 任务号用 `awf task-id <type>` 跨 worktree 原子分配（共享锁 + 扫描全部 worktree / 分支 / 主账本；禁止手数分支账本最大号 +1）；合并前 `awf check` 必须无重号
- 实现、验证（check / smoke / test）和独立复核都在 worktree 内完成；只本地 commit 到任务分支，不 push
- Worker 会话 cwd 保持目标项目主目录，不把 worktree 注册成新项目 / 新工作区；任务包写 worktree 路径，在 worktree 内操作
- 验证 + 独立复核 PASS 后自动合入（无需老板 / Manager 再次确认）：用 `awf merge` 串行合入（merge 锁 → rebase 最新主分支 → `merge --ff-only` → 主分支复跑 gate → 清理 worktree 与临时分支）；禁止多会话并发改主分支指针
- 复核冻结：进入 review 前必须 commit 并 `awf review-baseline <ID>`；reviewer 只读 `评审基线` SHA，修复后看 old→new delta
- 细则见 `agent-workflow-scaffold/references/workflow-contract.md` 的「工作树隔离」与各流程技能

## 跨项目

- 工会（全局项目索引，工作流注册表的正式名称）：`~/.agents/projects.tsv`（数据）+ `~/.agents/AGENTS.md`（视图，别名 → 路径）；`awf register` 维护，`~/.agents/skills/agent-workflow-scaffold/bin/awf projects` / `awf find` 查阅
- 按名字定位：`~/.agents/skills/agent-workflow-scaffold/bin/awf find <别名|ID>`
- 若工会里还没有本仓库（clone/移动后），运行 `~/.agents/skills/agent-workflow-scaffold/bin/awf register`；`bootstrap` 会自动刷新已登记项目的路径
- 登记后自动把工会项目同步到本机 Agent 项目目录/工作区（DSH / OpenCode / Codex / Claude Code）；手动重跑 `awf sync-projects`，`AWF_PROJECT_SYNC=0` 关闭自动同步
- 派发前先确认目标项目有工作流且已登记为当前 harness 的工作区；满足后优先在目标工作区的会话中执行，不要默认无人值守（后台）执行
- 派发工具：`~/.agents/skills/agent-dispatch/scripts/awf-peer`（已有会话 `list` / `send --worker` / `wait` / `read` / `status`，按客户端优先级选 Worker）；一次性 CLI 派发用同目录 `claude-run` / `codex-run`
- 不要在调度方会话里直接改目标仓库；写入由目标 agent 在目标工作区完成

## 项目事实

`agent-workflow/project.yaml` 是唯一输入。改完运行：

```sh
~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap   # 只刷新本文件受控区块
```

> 本区块由 `~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap` 生成，源为 `agent-workflow/project.yaml` 与该模板。区块外的内容可以自由编辑。
<!-- awf:end -->


## Workflow v2 精简说明

实现完成 → Worker 自测 → 独立 child reviewer 返回 PASS/FAIL + 简短理由 → 自动合入。review-record、评审基线冻结、delta 重锚和 rebase/ff-only 不再是强制门禁；历史记录保持兼容展示。awf merge 使用普通 `git merge --no-ff`，自动刷新账本投影。Worker 派发消息自动带【时间纪律】前缀，可用 `AWF_PEER_TIME_DISCIPLINE=0` 关闭。

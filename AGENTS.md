<!-- awf:begin v1 digest:fa9a1108 -->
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

- 状态只写 `active` / `blocked` / `review` / `verify` / `handoff`；一个任务块只有一个 Owner；并行任务必须写清修改范围
- 归档后必须跑通过校验；`status.md` 必须由 `awf status` 刷新后才算完成
- 只允许本地 commit，**禁止 push**；推送由用户明确触发；写任务的 worktree 分支在验证 + 独立复核 PASS 后按下方规范自动合入主分支
- 未验证的判断只能写“待确认”，不能写成结论；验证命令不可用时，必须在任务块里写明阻塞原因并置为 `blocked`
- 改任务正文必配一条 `awf log`（收工三步：改正文 → awf log → 回读末行）；`### Execution Log` 只由 awf 追加，禁止手改
- 建任务不主动：用户点名才建；「删除」只认用户原话 + 二次确认；暂停 / 取消 / 结案不互相替代，含糊先反问
- 结案 = 完成归档（`done/` + 状态 `done` + 完成日期）；取消 = 作废归档（同样进 `done/`，结论写明取消原因，不写完成）

## 本地个性化技能

- 本工程专属流程放 `agent-workflow/skills/<name>/SKILL.md`，frontmatter 写 `name` / `description` / `whenToUse`，与全局技能同格式。
- **本地技能目录名与它覆盖的全局技能同名**：`build`（打包，覆盖 `unity-build-install`）、`release`（发版，覆盖 `release`）、其他全局技能同理；不要另造 `build-android`、`release-tagging` 这类名字。
- 标准路径 `agent-workflow/skills/<name>/SKILL.md`，frontmatter `name: <name>`；全局技能第 0 步按此路径读取，命中即走本地流程、不回退默认。一个流程只留一个本地技能：多目标/多产物时主入口不变，用参数或步骤区分。
- 本地技能与代码不一致时以代码为准，并把差异写回本地技能；不同项目的本地定制不可跨项目照搬。

## 任务路由

路由决策（单会话 / 团队 / 派发）在对应技能内（派发见 `dsh-awf-dashboard/skills/agent-dispatch/SKILL.md` / 团队见 `dsh-awf-dashboard/skills/team-flow/SKILL.md`），按 `whenToUse` 自动匹配加载后逐条决策，本入口不重复。

## 角色（worker_role）

当前项目：`worker`（reports_to: `manager`）；开工先读 `~/.agents/skills/agent-workflow-scaffold/references/roles/worker.md`。

共享协议（`worker_role`、协调分级/升级门槛、`项目级 lead`、请求确认/需求上报卡、Trigger 提案）见 `~/.agents/skills/agent-workflow-scaffold/references/role-protocol.md`；正常完成靠 awf-peer 自动终态卡（不手写回执），仅阻塞/需确认用固定标题「⚙️ AWF 工作流 · 请求确认 ！」短卡；`awf-peer` 按发起项目角色强制门禁（Worker/Trigger 不得跨项目派发，只可用 `--report` 向 Manager 项目回报）。

## 校验

- 框架与入口：`./agent-workflow/check_workflow.sh`；编译：`（未配置，见 agent-workflow/project.yaml）`；测试：`（未配置，见 agent-workflow/project.yaml）`
- 可执行校验：`~/.agents/skills/agent-workflow-scaffold/bin/awf verify [<ID>]` —— 落 `### Verification` 实际命令结果，非 check 门禁
- 审批收件箱：`~/.agents/skills/agent-workflow-scaffold/bin/awf inbox [--json]` —— review/verify/handoff/blocked 一处可见
- 复核（Workflow v2）：实现后由 Worker 自选独立 child reviewer（非实现者、只读、独立重跑）给 PASS/FAIL + 简短理由；`awf review-baseline`/`review-record`/结构化 JSON/delta 仅历史兼容可选，不是 check/verify 门禁；复核/验证不得另起顶层会话，禁止反向修改其他会话标题（细则见 `workflow-contract.md` 与 `agent-dispatch/SKILL.md`）
- 合入串行化：`awf merge <分支> --task <ID> --worktree <path>`（merge 锁 → 普通 `git merge --no-ff` → 轻量 `awf check` → 清理 worktree/分支，失败回滚；`--gate` 仅兼容解析）；禁止多会话并发改主分支指针
- 一屏总览：`awf overview [--json]`；通知降噪：`awf-peer inbox [--json]`（只收可行动项，普通状态用 `awf overview`/`awf-peer status` 拉取，账本 gate 看 `awf inbox`）

## 并行

- 可并行单元：主工程(.)；共享写点（任何并行单元都不得同时修改）：无
- 并行时账本只由主线写；子任务返回结果，由主线合并进 `tasks/<type>/current/<ID>.md`
- 复核者由实现 Worker 自己指定独立复核 child reviewer（Manager 不指派、只验收）；独立重跑验证命令，不能只看实现者自述

## 工作树（一任务一 worktree，写任务默认）

- 写任务默认在独立 worktree + 任务分支（基线最新主分支；kit 是 `dev`，多数项目 `main`）；分支 `feat/<任务ID>-<slug>`，路径 `<repo>.worktrees/<任务ID>` 或项目约定目录；纯查询 / 只读任务不建 worktree
- 任务号用 `awf task-id <type>` 跨 worktree 原子分配（共享锁 + 扫描全部 worktree/分支/主账本；禁手数最大号 +1）；合并前 `awf check` 必须无重号
- 实现、验证和独立复核都在 worktree 内完成；只本地 commit 到任务分支，不 push；Worker 会话 cwd 保持目标项目主目录，不注册新项目/新工作区
- 验证 + 独立复核 PASS 后自动合入（无需老板 / Manager 再次确认）：`awf merge` 串行合入并清理 worktree 与临时分支；`review-baseline`/`review-record`/delta 仅历史兼容可选，不是门禁；禁止多会话并发改主分支指针
- 细则见 `agent-workflow-scaffold/references/workflow-contract.md`「工作树隔离」与各流程技能

## 跨项目

- 工会（全局项目索引，正式名称）：`~/.agents/projects.tsv`（数据）+ `~/.agents/AGENTS.md`（视图）；`awf register` 维护，`~/.agents/skills/agent-workflow-scaffold/bin/awf projects`/`find` 查阅
- 按名字定位：`~/.agents/skills/agent-workflow-scaffold/bin/awf find <别名|ID>`；若工会还没本仓库，运行 `awf register`（`bootstrap` 自动刷新已登记路径）
- 登记后自动同步工会项目到本机 Agent 项目目录/工作区（DSH/OpenCode/Codex/Claude Code）；手动重跑 `awf sync-projects`，`AWF_PROJECT_SYNC=0` 关闭
- 派发前确认目标项目有工作流且已登记为当前 harness 工作区；满足后优先在目标工作区会话执行，不要默认无人值守；派发工具 `~/.agents/skills/agent-dispatch/scripts/awf-peer`（已有会话/池）或一次性 `claude-run`/`codex-run`；不要在调度方会话直接改目标仓库

## 项目事实

`agent-workflow/project.yaml` 是唯一输入。改完运行：

```sh
~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap   # 只刷新本文件受控区块
```

> 本区块由 `~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap` 生成，源为 `agent-workflow/project.yaml` 与该模板。区块外的内容可以自由编辑。

## Workflow v2 核对

复核/合入以 `agent-workflow-scaffold/references/workflow-contract.md` 为唯一语义：实现完成 → Worker 自测 → 独立 child reviewer 返回 PASS/FAIL + 简短理由 → `awf merge` 普通 `git merge --no-ff` + 轻量 `awf check` 自动合入并清理。`review-record`/评审基线/delta 仅历史兼容，不是强制门禁。

<!-- awf:end -->


## Workflow v2 精简说明

实现完成 → Worker 自测 → 独立 child reviewer 返回 PASS/FAIL + 简短理由 → 自动合入。review-record、评审基线冻结、delta 重锚和 rebase/ff-only 不再是强制门禁；历史记录保持兼容展示。awf merge 使用普通 `git merge --no-ff`，自动刷新账本投影。Worker 派发消息自动带【时间纪律】前缀，可用 `AWF_PEER_TIME_DISCIPLINE=0` 关闭。

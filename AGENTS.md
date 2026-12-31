<!-- awf:begin v1 digest:a6ed2704 -->
# dsh-logcat-plugin

DSH 插件：Android Logcat 面板（Rust 日志核 + Node 宿主 + WebView 前端）

## 开工顺序

1. 读 `agent-workflow/tasks/status.md`，再读角色卡 `~/.agents/skills/agent-workflow-scaffold/references/roles/worker.md`（`worker_role: worker`，reports_to `manager`）。
2. 第一次改文件 / 有副作用前执行 `awf route`（direct / light / full，判据见 `agent-workflow-scaffold/SKILL.md`「任务入口」）；开始前先读 `agent-workflow/memory/history/` 的过往结论（有 INDEX.md 先读索引）。
3. 按 harness 已注入的技能描述（whenToUse）加载匹配当前任务的技能：主流程技能选一个；涉及新增/修改文档时同时遵循 docs 技能规范，不要一次加载全部。
4. 有自己名下 `active` / `verify` / `review` / `blocked` 的任务先恢复；否则从 `tasks/<type>/todo/` 认领到 `current/`，任务号用 `awf task-id <type>`。
5. 收尾：验证 → 独立复核 PASS → `awf done <ID>` → `awf status` → `./agent-workflow/check_workflow.sh` → 本地 commit（一任务一个有意义 commit；不 push）。

## 唯一源（需要细节再读）

- 任务入口 / 生命周期 / 状态通知 / 并行 / 硬规则 → `~/.agents/skills/agent-workflow-scaffold/SKILL.md`；工作树 / 合入串行化 / 提交策略 → `~/.agents/skills/dev/SKILL.md`；复核 → `~/.agents/skills/review/SKILL.md`
- 角色、协调分级、升级门槛、项目级 lead、请求确认卡 → `references/role-protocol.md` + `references/roles/worker.md`
- 派发 / 会话池 / 标题保护 / 终态卡 → `agent-dispatch/SKILL.md`
- 工作流骨架说明与维护命令 → `agent-workflow/README.md`
- 本文件不复述细则；冲突时以上述唯一源为准。

## 角色与回报

- Worker / Trigger 默认不得派发；仅用户在当前会话明确要求时显式 `--user-authorized` 派发，或用 `--report` 向 Manager 项目回报（细则见角色卡与 `agent-dispatch/SKILL.md`）。
- 每个任务结束回合前必须 `awf-watchdog report <task_id> --status done|error|blocked --summary "<一句话结果>"`（见 `role-protocol.md` §3）；阻塞 / 需拍板用固定标题请求确认卡（见 `roles/worker.md`）。

## 项目事实与校验

- `agent-workflow/project.yaml` 是唯一输入；改后运行 `~/.agents/skills/agent-workflow-scaffold/bin/awf bootstrap`（只刷新本文件 `awf:begin/end` 区块；区块外可自由编辑）。
- 校验：`./agent-workflow/check_workflow.sh`；编译：`（未配置，见 agent-workflow/project.yaml）`；测试：`（未配置，见 agent-workflow/project.yaml）`（按改动范围选相关组，不默认全量；`test_full` 见 project.yaml）。
- 并行：可并行单元 主工程(.)；共享写点（不得同时改）无；账本只由主线写。
- 常用：`awf verify [<ID>]`、`awf overview [--json]`、`awf inbox`（账本审批箱）、`awf-watchdog status <id> --json` / `awf-watchdog queue`（任务状态 / 统一消息队列）；详见 contract「自动通知过滤与状态查询」。

## 红线（细则见唯一源）

- 状态只写 `active` / `blocked` / `review` / `verify` / `handoff`；一个任务一个 Owner；改任务正文必配 `awf log`（改正文 → awf log → 回读末行），`### Execution Log` 不得手改；完成必须 `awf done <ID>` 归档。
- 写任务默认一任务一 worktree；任务号用 `awf task-id <type>`；验证 + 独立复核 PASS 后 `awf merge` 自动合入；禁止多会话并发改主分支。
- 只本地 commit，禁止 push；提交 / 合并前读 `~/.agents/skills/git-workflow/SKILL.md` 的检查清单。
- 独立复核由实现 Worker 自选非实现者、只读、独立重跑的 child reviewer；禁另起顶层会话；禁止改 Manager / 发起方 / 其他会话标题。
- 未验证判断只写「待确认」；验证不可用写清阻塞原因并置 `blocked`；建任务需用户点名；删除需原话 + 二次确认。

<!-- awf:end -->


## Workflow v2 精简说明

实现完成 → Worker 自测 → 独立 child reviewer 返回 PASS/FAIL + 简短理由 → 自动合入。review-record、评审基线冻结、delta 重锚和 rebase/ff-only 不再是强制门禁；历史记录保持兼容展示。awf merge 使用普通 `git merge --no-ff`，自动刷新账本投影。Worker 派发消息自动带【时间纪律】前缀，可用 `AWF_PEER_TIME_DISCIPLINE=0` 关闭。

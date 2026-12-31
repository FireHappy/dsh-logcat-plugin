<!-- awf:begin v1 digest:34884784 -->
# dsh-logcat-plugin

DSH 插件：Android Logcat 面板（Rust 日志核 + Node 宿主 + WebView 前端）

本文件是通用薄壳：项目事实、规则与使用手册由 `awf guide` 按当前 `agent-workflow/project.yaml` 与 kit 技能动态输出，不在此复制。

## 入口

- 开工前运行 `awf guide`（机读 `awf guide --json`；按需用 `awf guide --help` 查看主题）。
- 项目事实：`agent-workflow/project.yaml`；改后运行 `awf bootstrap` 刷新本受控区块（区块外可自由编辑）。

## 兜底（CLI 不可用时）

- 读 `agent-workflow/project.yaml`、`agent-workflow/tasks/status.md`、`agent-workflow/memory/history/` 与角色卡 `~/.agents/skills/agent-workflow-scaffold/references/roles/worker.md`，按 harness 已注入的 `whenToUse` 技能描述加载匹配技能。

本文件区块外可写项目额外约定；规则以 `awf guide` 与技能唯一源为准。
<!-- awf:end -->


## Workflow v2 精简说明

实现完成 → Worker 自测 → 独立 child reviewer 返回 PASS/FAIL + 简短理由 → 自动合入。review-record、评审基线冻结、delta 重锚和 rebase/ff-only 不再是强制门禁；历史记录保持兼容展示。awf merge 使用普通 `git merge --no-ff`，自动刷新账本投影。Worker 派发消息自动带【时间纪律】前缀，可用 `AWF_PEER_TIME_DISCIPLINE=0` 关闭。

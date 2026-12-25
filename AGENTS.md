<!-- awf:begin v1 digest:9402338b -->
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
- 只允许本地 commit，**禁止 push**；推送与合并由用户明确触发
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

## 校验

- 框架与入口：`./agent-workflow/check_workflow.sh`
- 编译：`（未配置，见 agent-workflow/project.yaml）`
- 测试：`（未配置，见 agent-workflow/project.yaml）`
- 可执行校验（Script 节点，DEV-239）：`~/.agents/skills/agent-workflow-scaffold/bin/awf verify [<ID>]`
  —— 落 `### Verification` 记录；**状态=review 必须有 PASS 记录，否则 check 失败**
- 审批收件箱（DEV-239）：`~/.agents/skills/agent-workflow-scaffold/bin/awf inbox [--json]`
  —— 汇总 review/verify/handoff/blocked，等人类拍板的 gate 一处可见

## 并行

- 可并行单元：主工程(.)
- 共享写点（任何并行单元都不得同时修改）：无
- 并行时账本只由主线写；子任务返回结果，由主线合并进 `tasks/<type>/current/<ID>.md`
- 实现与复核尽量由不同会话/角色承担；复核必须独立重跑验证命令，不能只看实现者自述

## 跨项目

- 工会（全局项目索引，工作流注册表的正式名称）：`~/.agents/projects.tsv`（数据）+ `~/.agents/AGENTS.md`（视图，别名 → 路径）；`awf register` 维护，`~/.agents/skills/agent-workflow-scaffold/bin/awf projects` / `awf find` 查阅
- 按名字定位：`~/.agents/skills/agent-workflow-scaffold/bin/awf find <别名|ID>`
- 若工会里还没有本仓库（clone/移动后），运行 `~/.agents/skills/agent-workflow-scaffold/bin/awf register`；`bootstrap` 会自动刷新已登记项目的路径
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

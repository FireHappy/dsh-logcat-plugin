# Agent Workflow 工作流使用手册

> 面向使用者（人与 Agent）的入门手册：目录、任务模型、命令、接入与升级。
> 共享规则（任务入口 / 生命周期 / 状态通知 / 硬规则）见 `~/.agents/skills/agent-workflow-scaffold/SKILL.md`；工作树 / 合入 / 提交与复核见 `dev` / `review` 技能（角色见 `role-protocol.md` 与 `roles/<role>.md`）；仓库根 `AGENTS.md` 是精简入口，由 `awf bootstrap` 生成。

## 核心原则

1. **单一事实来源**：持久化状态只写 `tasks/`；`tasks/status.md` 是摘要，由 `awf status` 生成。
2. **任务先于流程**：先识别任务，再按 harness 已注入技能的 `whenToUse` 加载匹配的技能。
3. **状态可恢复**：中断后读 `tasks/status.md` 与对应的 `tasks/<type>/current/<ID>.md` 即可接手。
4. **并行显式协调**：必须有 Owner、修改范围、下一步；共享写点不允许并行。
5. **验证优先于结论**：未验证的判断写「待确认」。
6. **流程不绑工具**：构建 / 测试命令来自 `project.yaml`，不写死技术栈。

## 目录职责

| 目录 | 用途 | 是否生成 |
| --- | --- | --- |
| `tasks/` | 持久化任务状态（唯一事实来源）；`<type>/{todo,current,done}/<ID>.md` 单任务单文件 | 部分生成 |
| `memory/cache/` | 临时证据与中间结论 | 手工 |
| `memory/history/` | 长期归档（可复用结论） | 手工 |
| `docs/` | 架构与设计文档（按需创建） | 手工 |
| `project.yaml` | 项目事实（唯一输入） | 手工 |
| `../AGENTS.md` | 仓库根入口（精简） | `awf bootstrap` 生成 |

## 任务模型

工作流类型：`dev`、`debug`、`docs`；复核、发版等由对应技能处理。

- 状态：`active`（执行中）、`blocked`（阻塞）、`review`（待审）、`verify`（待验证）、`handoff`（等待接手）。
- 任务 ID 格式：`<类型前缀>-<三位序号>`（如 `DEV-<序号>`、`DEBUG-<序号>`、`DOCS-<序号>`）；创建后不复用，新号用 `awf task-id <type>` 原子分配。
- 优先级：`P0` / `P1` / `P2` / `P3`；默认 `P0 > P1 > P2 > P3`，同优先级 `debug > dev > docs`；用户指令优先。
- 唯一主路径：`tasks/<type>/todo/<ID>.md` → `current/<ID>.md` → `done/<ID>.md`；流转与归档规则见 `agent-workflow-scaffold/SKILL.md`「共同生命周期」。

## 任务文件模板

写入 `tasks/<type>/current/<ID>.md`（`todo/current/done` 的 `README.md` 索引由 `awf status` 生成）：

```markdown
## [<任务ID>] 任务标题

| 字段 | 内容 |
| --- | --- |
| 优先级 | P1 |
| 状态 | active |
| Owner | agent-name / human / unassigned |
| 协作模式 | single / parallel |
| 来源任务 | 无 / <关联任务ID> / 用户直接触发 |
| 修改范围 | 模块 / 目录 / 关键文件 |
| 分支/工作区 | 分支名 / worktree 路径 / N/A |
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

`awf check` 校验字段与账本一致性；`### Execution Log` 只由 `awf log <ID> --note "说明"` 追加（`- 时间 · 类型 · @谁 · 说明`），不要手改该节。`awf verify <ID>` 执行任务或项目声明的校验并落 `### Verification`（历史兼容，非必选）；当前日常入口是 `awf overview` 与 `awf watchdog status`。

## 命令

```sh
AWF="${AWF:-$HOME/.agents/skills/agent-workflow-scaffold/bin/awf}"

"$AWF" route <ID> --mode full --skill dev --reason "…" --outcome "…"
"$AWF" task-id <type>          # 跨 worktree 原子分配任务号
"$AWF" log <ID> --note "…"     # 追加 Execution Log（只增不改）
"$AWF" status                  # 从 tasks/ 生成 status.md
"$AWF" check                   # 校验框架 / 入口新鲜度 / 任务字段 / 重号
"$AWF" done <ID>               # 完成归档（done + 完成日期 + done/ + status）
"$AWF" merge <分支> --task <ID> --worktree <path> [--json]   # 串行合入 + 自动归档 + 清理
"$AWF" overview [--json]       # 一屏总览
"$AWF" bootstrap               # 按 project.yaml 重建 AGENTS.md 区块
./agent-workflow/check_workflow.sh   # 等价于 awf check
```

派发、状态与上报、会话操作统一用 `awf dispatch`、`awf watchdog`、`awf session`（`--help` 查看子命令；例如 `awf dispatch send …`、`awf watchdog status <task_id> --json`、`awf watchdog report …`、`awf session …`）。Worker / Trigger 默认不得派发，仅用户在当前会话明确要求时显式 `--user-authorized` 派发，否则用 `--report` 向 Manager 项目回报。请求确认 / 需求上报 / 完成待确认卡与六字段见 `role-protocol.md` §3。

## 记忆与归档

- `memory/cache/`：日志片段、假设与证伪结果、待确认问题；超过 7 天清理或转存。
- `memory/history/`：完整修复过程、技术决策、可复用结论；命名 `<主题>_<YYYY-MM-DD>.md`，长期内容可写 `<!-- long-term: true -->`。
- 任务归档链接：`[查看归档](../../memory/history/<文件名>.md)`。

## 入库策略（本机私有 ≠ 不启用）

默认随项目入库；本机私有项目用 `awf init ... --gitignore` 或 `awf gitignore` 把 `/agent-workflow/`、`/AGENTS.md`、`/CLAUDE.md` 写进 `.gitignore`。此时仅不入库 / 上传，任务账本、状态机、`check/status/bootstrap/log/verify` 与跨项目派发照常可用；不得据此绕过任务账本。

## 新项目接入与升级

```sh
AWF="${AWF:-$HOME/.agents/skills/agent-workflow-scaffold/bin/awf}"

"$AWF" init <项目目录> --name "项目名" --purpose "一句话定位"
"$AWF" bootstrap
"$AWF" upgrade <项目目录> --dry-run  # 只预览变更 / 保留
"$AWF" upgrade <项目目录>            # 复制骨架 → bootstrap → check
```

`awf upgrade` 按 `FRAMEWORK_VERSION` 骨架差量执行：只更新骨架契约文件（模板、标准门禁入口等），保留 `project.yaml`、`tasks/**`、`memory/**`、本地定制内容与 `AGENTS.md` 区块外内容；技能源不随 upgrade 变化。步骤与验收见 `upgrade/SKILL.md`。

## 安全边界

- 只本地 commit，**不 push**；提交 / 合并按 `~/.agents/skills/git-workflow/SKILL.md` 的检查清单执行（详见 `dev/SKILL.md`「提交策略」「合入串行化」）。
- 严重回归先记录影响范围并停下，与用户确认回滚 / 修复策略。
- 未知字段 / 协议 / 外部依赖必须查证，查不到标记阻塞并询问。
- 验证命令不可用必须显式记录（环境缺失、设备不可用、权限不足）。

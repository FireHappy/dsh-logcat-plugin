## [DOCS-001] Logcat 插件需求规格（对标 Android Studio Logcat）

| 字段 | 内容 |
|------|------|
| 优先级 | P1 |
| 路由 | full |
| 状态 | active |
| Owner | lead |
| 协作模式 | single |
| 来源任务 | 用户指令（2026-12-12）：「然后整理一份需求在这个工作流中」 |
| 修改范围 | 新增 `docs/requirements.md`；不写代码；后续拆 M1–M4 实施任务 |
| 分支/工作区 | 本仓库；只本地 commit，不 push |
| 依赖 | 已调研：OpenIDEA `crates/ide-android` + Logcat 工具窗口（Apache-2.0）；Rust 日志核已跑通（真机 50k 行/s） |
| 最近更新 | 2026-12-12：评审后修订 v2——V1 收窄为基础闭环 + AS 风格语法；暂停/多面板/adb 策略定稿；老板定交付顺序：先集成进 DSH |
| 验证 | `./agent-workflow/check_workflow.sh` 通过；文档结构自检 |

### 目标

把「在 DSH 里做独立 Logcat 面板」落成可评审、可验收的需求文档：功能边界、过滤语法、
性能指标、架构分层（Rust 核 / Node 宿主 / WebView 面板）、验收标准与里程碑。

### 验收标准

- 文档落在 `docs/requirements.md`，覆盖：背景与目标、非目标、用户故事、功能需求（设备/流/过滤/搜索/堆叠折叠/导出/性能/生命周期/主题）、架构图、接口、可测验收标准、里程碑、风险。
- 关键决策标注依据（如过滤在客户端做、不重启 adb 流），未验证项标「待确认」。
- 后续实施任务（M1–M4）可逐条映射到验收标准。

### 下一步

- 评审已完成：范围/语法/暂停/多面板/adb 五项决议已落 `docs/requirements.md` §8。
- 老板已定（2026-12-12）：先集成进 DSH；v2 稿按此调整交付顺序，架构仍保持引擎/外壳解耦。
- 下一步：`docs/sidecar-contract.md` 已起草（v1，待随 M0 spike 定稿）；拆 `DEV-xxx`：先 M0 通道 spike（插件注册路由 + WS + 假日志），再做 V1-A 骨架。
- 待核对：AS 官方过滤语法细节（本机无网，未逐条核对）。

### Execution Log
- 2026-12-12 16:22 · log · @dsh-logcat-plugin · 完成《Logcat 插件需求规格（对标 AS Logcat）》初稿：设备/流/过滤语法/搜索/崩溃折叠/导出/性能指标/架构/验收/里程碑/风险，落 docs/requirements.md，待评审
- 2026-12-12 16:31 · review · @dsh-logcat-plugin · 按评审决议修订需求 v2：V1 收窄（基础闭环 + AS 风格语法，搜索/折叠/导出/fanout 转 V2）；暂停=10 万环形缓冲+丢弃提示；多面板 refcount 停流；adb 只认 PATH；语法解析器重写。落 docs/requirements.md §8 决议表
- 2026-12-12 16:47 · review · @dsh-logcat-plugin · 老板定交付顺序：先集成进 DSH，独立形态后置；引擎保持与外壳解耦
- 2026-12-12 16:56 · review · @dsh-logcat-plugin · 新增决议 7：独立形态=Node 本地服务+浏览器页，复用插件路由与面板；起草 docs/sidecar-contract.md v1
- 2026-12-12 17:09 · review · @dsh-logcat-plugin · 老板要求：提问一律发选项（不写长清单）；已写回 ~/.memory/user/preferences.md 与 log.md

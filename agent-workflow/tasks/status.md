# 全局状态摘要

<!-- awf:status:begin -->
> 本区块由 `~/.agents/skills/agent-workflow-scaffold/bin/awf status` 生成，请勿手改。
> 数据来源：`tasks/<type>/<ID>.md`（单任务文件；todo/current/done README 为检索视图）。

## 当前进行中

| 工作流 | 任务ID | 优先级 | 状态 | Owner | 任务 |
|--------|--------|--------|------|-------|------|
| dev | DEV-005 | P1 | review | lead | 日志缓存 Step 1 —— seq 缺口审计垫片 |
| dev | DEV-006 | P1 | review | lead | 日志缓存双缓存落地（对标 AS Logcat） |
| dev | DEV-008 | P2 | review | lead | IP 连接浮层贴设备下拉框正下方（宽度与下拉框一致） |
| dev | DEV-009 | P2 | review | lead | 缩略日志格：hover 显示全文 + 复制还原原文 |
| dev | DEV-010 | P2 | verify | lead | 工具栏：跟随按钮对齐回到底部样式 + 导入/导出 |
| dev | DEV-012 | P2 | verify | lead | 工具行按钮去掉描边，增加 hover 反馈 |
| dev | DEV-015 | P2 | verify | lead | 插件市场卡片缩略图：仓库声明 screenshots.json（curated 截图） |
| dev | DEV-017 | P2 | verify | lead | 工具按钮 hover 自定义提示（tooltip） |
| dev | DEV-018 | P2 | verify | lead | 会话头 utilities 增加 Logcat 图标按钮（像工作流插件一样） |
| dev | DEV-019 | P2 | verify | lead | 日志正文默认字号 11 → 12（旧配置一次性迁移） |
| docs | DOCS-001 | P1 | active | lead | Logcat 插件需求规格（对标 Android Studio Logcat） |

## 等人拍板

| 工作流 | 任务ID | 优先级 | 状态 | Owner | 任务 |
|--------|--------|--------|------|-------|------|
| dev | DEV-005 | P1 | review | lead | 日志缓存 Step 1 —— seq 缺口审计垫片 |
| dev | DEV-006 | P1 | review | lead | 日志缓存双缓存落地（对标 AS Logcat） |
| dev | DEV-008 | P2 | review | lead | IP 连接浮层贴设备下拉框正下方（宽度与下拉框一致） |
| dev | DEV-009 | P2 | review | lead | 缩略日志格：hover 显示全文 + 复制还原原文 |
| dev | DEV-010 | P2 | verify | lead | 工具栏：跟随按钮对齐回到底部样式 + 导入/导出 |
| dev | DEV-012 | P2 | verify | lead | 工具行按钮去掉描边，增加 hover 反馈 |
| dev | DEV-015 | P2 | verify | lead | 插件市场卡片缩略图：仓库声明 screenshots.json（curated 截图） |
| dev | DEV-017 | P2 | verify | lead | 工具按钮 hover 自定义提示（tooltip） |
| dev | DEV-018 | P2 | verify | lead | 会话头 utilities 增加 Logcat 图标按钮（像工作流插件一样） |
| dev | DEV-019 | P2 | verify | lead | 日志正文默认字号 11 → 12（旧配置一次性迁移） |

## 待处理

| 工作流 | 任务ID | 优先级 | 描述 | 登记日期 |
|--------|--------|--------|------|----------|
| dev | DEV-011 | P1 | Logcat 进程名列延迟：新进程 Process 最长 ~10 秒才出现、旧行不回填 | 2026-12-15 |

## 最近完成

| 工作流 | 任务ID | 优先级 | 描述 | 完成日期 |
|--------|--------|--------|------|----------|
| dev | DEV-016 | P1 | 发版 v0.9.4：刷新自愈 + 市场截图声明，同步 npm | 2026-12-21 |
| docs | DOCS-002 | P2 | README 补充：右侧栏依赖 dsh-better-sidebar | 2026-12-21 |
| dev | DEV-014 | P1 | 刷新自愈：adb server 卡死时自动重启 adb server | 2026-12-18 |
| dev | DEV-013 | P1 | npm 发布：dsh-logcat-plugin 0.9.3 与安装文档 | 2026-12-17 |
| docs | DEV-004 | P1 | 日志缓存系统设计文档（对标 Android Studio Logcat） | 2026-12-14 草案完成（docs/log-cache-design.md），待用户拍板 |
| dev | DEV-003 | P0 | M1：Logcat 面板骨架（侧栏 Tab + 设备/级别/过滤/暂停/清空） | 2026-12-14 |
| debug | DEBUG-001 | P1 | Logcat 流周期性停止刷新（adb 在线、面板未暂停） | 2026-12-13 |
| dev | DEV-002 | P0 | M1-A：requestRejection 鉴权门 + 热重载装载验证 | 2026-12-12 完成归档（t3 实现 / t4 复核 PASS / 队长集成修复 + 真实宿主装载与重载实测） |

*最后更新：2026-12-22 16:18*
<!-- awf:status:end -->

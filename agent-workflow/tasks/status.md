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
| dev | DEV-026 | P1 | verify | lead | logcat 渲染性能优化：暂停不 setState + 合帧 setTabs + 同设备单 WS |
| dev | DEV-027 | P2 | verify | lead | 清空日志成功时不再弹「已清空日志」提示 |
| dev | DEV-028 | P2 | verify | lead | 列头横滚同步不再每次更新都读 scrollWidth（syncHeaderScroll 强制布局热点） |
| dev | DEV-030 | P1 | verify | lead | 刷新时自愈 adb server 异常态：adb connect 失败但 TCP 可达 → 重启 adb server 并重试 connect |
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
| dev | DEV-026 | P1 | verify | lead | logcat 渲染性能优化：暂停不 setState + 合帧 setTabs + 同设备单 WS |
| dev | DEV-027 | P2 | verify | lead | 清空日志成功时不再弹「已清空日志」提示 |
| dev | DEV-028 | P2 | verify | lead | 列头横滚同步不再每次更新都读 scrollWidth（syncHeaderScroll 强制布局热点） |
| dev | DEV-030 | P1 | verify | lead | 刷新时自愈 adb server 异常态：adb connect 失败但 TCP 可达 → 重启 adb server 并重试 connect |

## 待处理

| 工作流 | 任务ID | 优先级 | 描述 | 登记日期 |
|--------|--------|--------|------|----------|
| dev | DEV-011 | P1 | Logcat 进程名列延迟：新进程 Process 最长 ~10 秒才出现、旧行不回填 | 2026-12-15 |

## 最近完成

| 工作流 | 任务ID | 优先级 | 描述 | 完成日期 |
|--------|--------|--------|------|----------|
| dev | DEV-029 | P1 | 发版 v0.9.8：发版 v0.9.7 漏 publish + DEV-026/027/028 渲染性能优化，同步 npm | 2026-12-28 |
| dev | DEV-025 | P1 | 发版 v0.9.7：审计垫片 seq 缺口误报 + truncate console 刷屏修复，同步 npm | 2026-12-28 |
| dev | DEV-024 | P2 | 修复审计垫片：seq 缺口误报（按行号语义校验）与「上限截断」console 刷屏 | 2026-12-22 |
| dev | DEV-023 | P1 | 发版 v0.9.6：过滤历史 + 页签拖拽，更新 README 与截图（DSH 0.3.0-rc.4），同步 npm | 2026-12-22 |
| dev | DEV-022 | P2 | Logcat 面板页签支持拖拽排序 | 2026-12-22 |
| dev | DEV-021 | P2 | 过滤框历史 + 收藏（按会话持久化） | 2026-12-22 |
| dev | DEV-020 | P1 | 发版 v0.9.5：默认字号 12 + 会话头入口 + 工具提示，同步 npm | 2026-12-22 |
| dev | DEV-019 | P2 | 日志正文默认字号 11 → 12（旧配置一次性迁移） | 2026-12-22 |

*最后更新：2026-12-28 21:00*
<!-- awf:status:end -->

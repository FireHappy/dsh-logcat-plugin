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
| dev | DEV-037 | P1 | review | lead | agent-workflow 骨架升级到 1.6.17 |
| docs | DOCS-001 | P1 | active | lead | Logcat 插件需求规格（对标 Android Studio Logcat） |
| docs | DOCS-003 | P1 | review | lead | 文档统一整理：现行文档去任务号/日期流水 + 历史报告归档 |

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
| dev | DEV-037 | P1 | review | lead | agent-workflow 骨架升级到 1.6.17 |
| docs | DOCS-003 | P1 | review | lead | 文档统一整理：现行文档去任务号/日期流水 + 历史报告归档 |

## 待处理

| 工作流 | 任务ID | 优先级 | 描述 | 登记日期 |
|--------|--------|--------|------|----------|
| dev | DEV-011 | P1 | Logcat 进程名列延迟：新进程 Process 最长 ~10 秒才出现、旧行不回填 | 2026-12-15 |

## 最近完成

| 工作流 | 任务ID | 优先级 | 描述 | 完成日期 |
|--------|--------|--------|------|----------|
| dev | DEV-036 | P1 | 发版 v0.9.9：adb 自愈强化 + 真机模拟测试 + release:src 工具 | 2026-12-30 |
| dev | DEV-035 | P2 | 发版工具：`release:src` 生成白名单源码 zip 附件（GitHub Release assets）+ npm files 精简 | 2026-12-30 |
| dev | DEV-033 | P1 | adb server 异常态自愈强化：循环「清理 → 重启 → 重连」直到把 adb 拉回来 | 2026-12-29 |
| dev | DEV-032 | P1 | 真机模拟测试套件：模拟 adb 链路 / adb server 异常并真机验证 | 2026-12-29 |
| dev | DEV-031 | P2 | 去掉状态栏「在线 · 最后收行 Xs 前」提示 | 2026-12-29 |
| dev | DEV-030 | P1 | 刷新时自愈 adb server 异常态：adb connect 失败但 TCP 可达 → 重启 adb server 并重试 connect | 2026-12-28 |
| dev | DEV-029 | P1 | 发版 v0.9.8：发版 v0.9.7 漏 publish + DEV-026/027/028 渲染性能优化，同步 npm | 2026-12-28 |
| dev | DEV-025 | P1 | 发版 v0.9.7：审计垫片 seq 缺口误报 + truncate console 刷屏修复，同步 npm | 2026-12-28 |

*最后更新：2026-12-31 21:50*
<!-- awf:status:end -->

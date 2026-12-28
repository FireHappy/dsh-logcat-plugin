# 进行中（current）目录 索引

> 由 `awf status` 生成，请勿手改；任务事实以本目录下 `<ID>.md` 文件为准。

| ID | 优先级 | 状态 | Owner | 标题 |
|----|--------|------|-------|------|
| DEV-005 | P1 | review | lead | 日志缓存 Step 1 —— seq 缺口审计垫片 |
| DEV-006 | P1 | review | lead | 日志缓存双缓存落地（对标 AS Logcat） |
| DEV-008 | P2 | review | lead | IP 连接浮层贴设备下拉框正下方（宽度与下拉框一致） |
| DEV-009 | P2 | review | lead | 缩略日志格：hover 显示全文 + 复制还原原文 |
| DEV-010 | P2 | verify | lead | 工具栏：跟随按钮对齐回到底部样式 + 导入/导出 |
| DEV-012 | P2 | verify | lead | 工具行按钮去掉描边，增加 hover 反馈 |
| DEV-015 | P2 | verify | lead | 插件市场卡片缩略图：仓库声明 screenshots.json（curated 截图） |
| DEV-026 | P1 | verify | lead | logcat 渲染性能优化：暂停不 setState + 合帧 setTabs + 同设备单 WS |
| DEV-027 | P2 | verify | lead | 清空日志成功时不再弹「已清空日志」提示 |
| DEV-028 | P2 | verify | lead | 列头横滚同步不再每次更新都读 scrollWidth（syncHeaderScroll 强制布局热点） |
| DEV-030 | P1 | active | lead | 刷新时自愈 adb server 异常态：adb connect 失败但 TCP 可达 → 重启 adb server 并重试 connect |

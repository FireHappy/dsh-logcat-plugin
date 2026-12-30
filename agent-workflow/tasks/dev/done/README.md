# 已完成（done）目录 索引

> 由 `awf status` 生成，请勿手改；任务事实以本目录下 `<ID>.md` 文件为准。

| ID | 优先级 | 标题 | 完成日期 |
|----|--------|------|----------|
| DEV-036 | P1 | 发版 v0.9.9：adb 自愈强化 + 真机模拟测试 + release:src 工具 | 2026-12-30 |
| DEV-035 | P2 | 发版工具：`release:src` 生成白名单源码 zip 附件（GitHub Release assets）+ npm files 精简 | 2026-12-30 |
| DEV-033 | P1 | adb server 异常态自愈强化：循环「清理 → 重启 → 重连」直到把 adb 拉回来 | 2026-12-29 |
| DEV-032 | P1 | 真机模拟测试套件：模拟 adb 链路 / adb server 异常并真机验证 | 2026-12-29 |
| DEV-031 | P2 | 去掉状态栏「在线 · 最后收行 Xs 前」提示 | 2026-12-29 |
| DEV-030 | P1 | 刷新时自愈 adb server 异常态：adb connect 失败但 TCP 可达 → 重启 adb server 并重试 connect | 2026-12-28 |
| DEV-029 | P1 | 发版 v0.9.8：发版 v0.9.7 漏 publish + DEV-026/027/028 渲染性能优化，同步 npm | 2026-12-28 |
| DEV-024 | P2 | 修复审计垫片：seq 缺口误报（按行号语义校验）与「上限截断」console 刷屏 | 2026-12-22 |
| DEV-023 | P1 | 发版 v0.9.6：过滤历史 + 页签拖拽，更新 README 与截图（DSH 0.3.0-rc.4），同步 npm | 2026-12-22 |
| DEV-022 | P2 | Logcat 面板页签支持拖拽排序 | 2026-12-22 |
| DEV-021 | P2 | 过滤框历史 + 收藏（按会话持久化） | 2026-12-22 |
| DEV-020 | P1 | 发版 v0.9.5：默认字号 12 + 会话头入口 + 工具提示，同步 npm | 2026-12-22 |
| DEV-019 | P2 | 日志正文默认字号 11 → 12（旧配置一次性迁移） | 2026-12-22 |
| DEV-018 | P2 | 会话头 utilities 增加 Logcat 图标按钮（像工作流插件一样） | 2026-12-22 |
| DEV-017 | P2 | 工具按钮 hover 自定义提示（tooltip） | 2026-12-22 |
| DEV-016 | P1 | 发版 v0.9.4：刷新自愈 + 市场截图声明，同步 npm | 2026-12-21 |
| DEV-014 | P1 | 刷新自愈：adb server 卡死时自动重启 adb server | 2026-12-18 |
| DEV-013 | P1 | npm 发布：dsh-logcat-plugin 0.9.3 与安装文档 | 2026-12-17 |
| DEV-003 | P0 | M1：Logcat 面板骨架（侧栏 Tab + 设备/级别/过滤/暂停/清空） | 2026-12-14 |
| DEV-025 | P1 | 发版 v0.9.7：审计垫片 seq 缺口误报 + truncate console 刷屏修复，同步 npm | - |
| DEV-007 | P1 | 设备下拉「通过 IP 连接」：POST /logcat/connect + 连接弹窗 | - |
| DEV-002 | P0 | M1-A：requestRejection 鉴权门 + 热重载装载验证 | - |
| DEV-001 | P0 | M0 通道 spike：插件注册 HTTP 路由 + WS 假日志 | - |

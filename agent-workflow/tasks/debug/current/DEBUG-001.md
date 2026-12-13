## [DEBUG-001] Logcat 流周期性停止刷新（adb 在线、面板未暂停）

| 字段 | 内容 |
|------|------|
| 优先级 | P1 |
| 路由 | full |
| 状态 | active |
| Owner | lead |
| 协作模式 | single |
| 来源任务 | 2026-12-13 用户反馈「又停了 / 没暂停也没有刷新」 |
| 修改范围 | `src/features/logcat/stream.js`、`lib/client.js`（先只加诊断，不改行为）；不改协议 |
| 分支/工作区 | 本仓库主检出 |
| 依赖 | 真机 `192.168.3.3:5555`（Wi-Fi adb）；DSH 桌面宿主 |
| 最近更新 | 2026-12-13 建任务，已加 health 诊断字段并复现一次长停 |
| 验证 | `node test/m0-harness.mjs`、`npm test`、真机观测（health `idleMs` / `bytesRead` / `restarts`） |

### 现象

面板停止刷新，但：

- adb 设备状态是「在线」，面板未暂停（单击暂停条不显示），过滤框为空；
- 服务端 `/remote/logcat/health` 显示 `state=streaming`，`seq` 长时间不增长；
- 核心进程存活（`logcat-core stream` 在跑），但一段时间后会被看门狗重启（`restarts` 递增）。

### 已收集证据（2026-12-13 12:33–12:35）

- 12:33:50 `seq=19356, idleMs=75, restarts=1, bytesRead=3.86MB, pid=3277`（正常）。
- 12:34:10 后 `seq` 冻结在 20221，`idleMs` 从 5s 一路涨到 33s，`bytesRead` 仍增长到 4.05MB。
- 12:34:47 看门狗重启核（`restarts=2`, 新 pid 3578, `--since 12-13 12:34:10.969`）。
- 重启后 `seq` 只推进到 20224 又冻结；`bytesRead` 冻结在 4050065，`idleMs` 继续增长（30s 后再次被杀）。
- 独立验证：同一时刻手工 `adb -s 192.168.3.3:5555 logcat -v threadtime -T "12-13 12:29:53.969"` **3 秒输出 9944 行**，设备侧日志正常。

### 假设与证伪

- **H1 核的 adb 子进程卡住**（设备端 logd 无输出）：证伪——手工 adb logcat 同参数有大量输出；且 `bytesRead` 曾增长而 `seq` 不动。
- **H2 宿主没读核的 stdout**（管道背压 → 核阻塞写）：当前证据支持「读到了但不产出行」——`bytesRead` 增长、`seq` 不动需要解释；待用 `lsof`/管道缓冲与 readline 行为验证。
- **H3 readline 丢行/未触发**（如 reader 被旧子进程 close 影响、多实例 hub）：证伪方法——在 `stream.js` 记录 `bytesRead` 增量与 `line` 事件数，对比是否丢行；检查是否存在两个 hub 实例持有同一 serial。
- **H4 客户端问题**（面板暂停/过滤/跟随关闭）：已排除——未暂停、过滤空、`seq` 在服务端不增长。

### 下一步

1. 在 hub 加「行事件计数 / 最后行时间 / 子进程 pid」——已完成（`stats()` 新增 `idleMs/lastLineAt/restarts/bytesRead/pid`）。
2. 复现长停时抓：`bytesRead` 是否增长、`line` 事件是否触发、`lsof -p <host>` 管道缓冲、`sample` 宿主栈。
3. 结论明确后再改代码；修复后补自动化用例（harness 可注入假核模拟「stdout 无换行大块数据 / 停止读」）。

### Execution Log
- 2026-12-13 12:35 · claim · @dsh-logcat-plugin · 建任务：加 health 诊断字段（idleMs/lastLineAt/restarts/bytesRead/pid），复现一次 seq 冻结+看门狗重启；排除暂停/过滤/设备安静

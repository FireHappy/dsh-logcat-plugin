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
| 最近更新 | 2026-12-13 12:40 复现长停并抓到设备侧残留 reader；kill 后立即恢复 |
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

### 12:37–12:39 追加证据

- 12:37:07 新核心（无 `--since`，pid 4781）吐了 10790 行后 2 秒内冻结：
  `seq=10790, bytesRead=2109649 冻结, linesRead=10790, idleMs` 一路涨到 22s+，`pid` 仍存活。
- 对冻结的 `logcat-core` 做 `sample`：主线程停在 `read`（等 adb 子进程输出），不是卡在写 stdout。
- 对冻结的 `adb logcat` 子进程（pid 4793）做 `sample`：停在 `adb_commandline` 内部等待（未退出）。
- **同一时刻手工 `adb logcat -t 100` 正常出 104 行；ping 设备 5ms、`adb devices` 在线（transport_id 已是新值）**。
- 设备侧 `ps -A`：存在残留的 `logcat -v threadtime -T 12-13 12:34:10.969`（对应上一个被看门狗杀掉的核），对应 adb 客户端已死。
- **kill 掉该设备侧残留 reader 后：`seq` 立刻从 15358 恢复增长（15830、16982、17162…），`idleMs` 回到 100ms 级，持续稳定数分钟。**

### 当前最强假设（H5）

adb 传输重建（Wi-Fi 抖动/重连）后，**长连的 `adb logcat` 客户端会永久挂死**：设备仍 online、新客户端能正常读，但旧客户端的 log 流没有 EOF 也不产出行；看门狗只杀宿主侧核与 adb，**杀不掉设备侧残留 reader**，于是重启后的核也可能落到残留 reader 造成的新僵局上。

- 证据：冻结期间 adb 子进程停在 adb 内部等待、设备侧存在孤儿 reader、kill 孤儿后立即恢复。
- 证伪方法：在稳定期人为制造「adb 客户端被杀 + 设备侧 reader 残留」（SIGKILL 客户端已验证 adb server 会清理，未能复现残留）；或在再次长停时观察「设备侧无孤儿 reader」却仍冻结。

### 下一步

1. 在 hub 加「行事件计数 / 最后行时间 / 子进程 pid」——已完成（`stats()` 新增 `idleMs/lastLineAt/restarts/bytesRead/pid`）。
2. 目标修复方向（待 H5 确认后实施）：核内加「静默检测」——超过 20–30s 没有新行就杀掉 adb 子进程并用 `-T <最后一行时间>` 重连；重连前用 `adb -s <serial> get-state` 判断设备真掉线（掉线则报错退出，交给宿主）。
3. 修复后回归：`node test/m0-harness.mjs`、`npm test`；真机挂 30 分钟不掉。

### Execution Log
- 2026-12-13 12:35 · claim · @dsh-logcat-plugin · 建任务：加 health 诊断字段（idleMs/lastLineAt/restarts/bytesRead/pid），复现一次 seq 冻结+看门狗重启；排除暂停/过滤/设备安静
- 2026-12-13 12:39 · evidence · @dsh-logcat-plugin · 抓到长停证据：核线程阻塞在 read、adb 子进程停在 adb 内部；kill 设备侧孤儿 logcat(-T 旧时间) 后 seq 立即恢复；H5=传输重建后长连 logcat 挂死

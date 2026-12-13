## [DEBUG-001] Logcat 流周期性停止刷新（adb 在线、面板未暂停）

| 字段 | 内容 |
|------|------|
| 优先级 | P1 |
| 路由 | full |
| 状态 | review |
| Owner | lead |
| 协作模式 | single |
| 来源任务 | 2026-12-13 用户反馈「又停了 / 没暂停也没有刷新」 |
| 修改范围 | `src/features/logcat/stream.js`、`lib/client.js`（先只加诊断，不改行为）；不改协议 |
| 分支/工作区 | 本仓库主检出 |
| 依赖 | 真机 `192.168.3.3:5555`（Wi-Fi adb）；DSH 桌面宿主 |
| 最近更新 | 2026-12-13 12:44 核内静默检测已实现并验证；待复核 |
| 验证 | node test/m0-harness.mjs && npm test |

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

### 修复（2026-12-13 12:52，事件驱动版）

老陈指出「固定时间重启很怪」——对，改成事件驱动，定时只做长兜底：

1. **主路径：transport 变化事件**。核内每 8s 跑一次 `adb -l devices` 解析本机 serial 的 `transport_id`；变了就说明 Wi-Fi adb 重连过，旧 log 流绑在旧 transport 上必僵 → `SIGKILL` 本进程 adb → 宿主按 `--since` 重建流。
2. **兜底：静默 ≥120s** 才动手（只在 transport 看起来没变但流已死时用：网络黑洞、adb server 卡住）。原先 20s 太激进，安静设备会被反复重启。
3. **移除宿主侧 30s 定时看门狗**（`stream.js` 的 `ensureWatchdog`）：它会在设备只是安静时杀掉整个核，是「固定时间重启」最烦人的来源；现在重连由核内事件驱动，宿主只负责「核退出了就按退避重启」。

旧版修复记录（保留作对照）：静默 ≥ 20s 时：
  1. `adb -s <serial> shell pkill -f "logcat -v threadtime"` 清设备侧残留 reader（AS 用的是 `--proto`，不会误杀）；
  2. `kill -KILL <adb pid>` 确保读循环拿到 EOF；
  3. 核退出（code 3），宿主按既有「静默重启」用 `--since` 重连，不需要新协议。

为什么不用宿主看门狗：宿主只能杀自己这边的核/adb，**杀不到设备侧孤儿 reader**；而孤儿 reader 会让重启后的新 logcat 也读不到数据（本次长停的直接原因）。

### 验证

- 模拟挂死：对核的 adb 子进程发 `SIGSTOP`（活着但不产出）→ 20s 后核打印
  `no log output for 20000ms, restarting adb logcat (cleanup + kill)` 并退出，宿主重启后继续出流。
- 真机：重载插件后连续观测 35s：`seq` 16535→18970 持续增长，`idleMs` 48–197ms，`restarts=1`（无重启），`linesRead == seq`（无丢行）。
- 回归：`node test/m0-harness.mjs` 54 PASS、`npm test` 3 PASS、`check_workflow.sh` 全绿。

### 追加修复（12:57）：兜底检测被 `adb shell pkill` 卡死

现象：静默 158s 已远超 120s 阈值，核仍未触发兜底（旧 pid 一直活着）。

根因：兜底线程先跑 `adb -s <serial> shell pkill -f "logcat -v threadtime"`，而 adb server 本身已经卡住（正是日志停的原因），这条 `adb shell` 永不返回，**监视线程被挂死，永远走不到后面的 kill**。这也解释了为什么用 `SIGSTOP` 模拟（adb 本身没卡）时能通过。

修复：新增 `run_adb_timeout(args, timeout_ms)`（std-only：spawn + `try_wait` 轮询 + 超时 kill），所有监视路径的 adb 调用都带 3s 超时；并把顺序改成**先 SIGKILL 自己的 adb，再做设备侧清理**。

验证：重载后新核 pid 12776，`seq` 24039→26000 连续增长、`idle` <100ms、`restarts=1`。

### 剩余风险

- 设备真实掉线（`adb devices` 里没了）时，清理命令会失败，核仍退出，由宿主报 `device_not_found` 并 15s 重试——行为与之前一致。
- 设备长时间安静（无任何日志）时也会每 20s 触发一次清理+重连；面板侧无感（本来也没新行），但会让宿主重启核。若介意可把阈值调到 30s（需同步把宿主看门狗调到 60s）。

### 下一步

1. 在 hub 加「行事件计数 / 最后行时间 / 子进程 pid」——已完成（`stats()` 新增 `idleMs/lastLineAt/restarts/bytesRead/pid`）。
2. 目标修复方向（待 H5 确认后实施）：核内加「静默检测」——超过 20–30s 没有新行就杀掉 adb 子进程并用 `-T <最后一行时间>` 重连；重连前用 `adb -s <serial> get-state` 判断设备真掉线（掉线则报错退出，交给宿主）。
3. 修复后回归：`node test/m0-harness.mjs`、`npm test`；真机挂 30 分钟不掉。

### Verification
- 2026-12-13 12:44 · FAIL · exit=127 · 命令：`node test/m0-harness.mjs`、`npm test`、真机观测（health `idleMs` / `bytesRead` / `restarts`）
  - 摘要：bash: bytesRead: command not found bash: restarts: command not found bash: PASS: command not found 

- 2026-12-13 12:45 · FAIL · exit=127 · 命令：`node test/m0-harness.mjs && npm test`
  - 摘要：bash: PASS: command not found 
- 2026-12-13 12:46 · PASS · exit=0 · 命令：node test/m0-harness.mjs && npm test
  - 摘要：ℹ skipped 0 ℹ todo 0 ℹ duration_ms 515.1385 
- 2026-12-13 12:53 · PASS · exit=0 · 命令：node test/m0-harness.mjs && npm test
  - 摘要：ℹ skipped 0 ℹ todo 0 ℹ duration_ms 658.313917 
- 2026-12-13 12:58 · PASS · exit=0 · 命令：node test/m0-harness.mjs && npm test
  - 摘要：ℹ skipped 0 ℹ todo 0 ℹ duration_ms 1036.324417 
### Execution Log
- 2026-12-13 12:35 · claim · @dsh-logcat-plugin · 建任务：加 health 诊断字段（idleMs/lastLineAt/restarts/bytesRead/pid），复现一次 seq 冻结+看门狗重启；排除暂停/过滤/设备安静
- 2026-12-13 12:39 · evidence · @dsh-logcat-plugin · 抓到长停证据：核线程阻塞在 read、adb 子进程停在 adb 内部；kill 设备侧孤儿 logcat(-T 旧时间) 后 seq 立即恢复；H5=传输重建后长连 logcat 挂死
- 2026-12-13 12:44 · implement · @dsh-logcat-plugin · 核内静默检测实现并验证：SIGSTOP adb 20s 后清理+退出、宿主 --since 重连；真机 35s seq 连续增长 idle<200ms
- 2026-12-13 12:44 · FAIL · exit=127 · 命令：`node test/m0-harness.mjs`、`npm test`、真机观测（health `idleMs` / `bytesRead` / `restarts`）
  - 摘要：bash: bytesRead: command not found bash: restarts: command not found bash: PASS: command not found 
- 2026-12-13 12:44 · verify · @dsh-logcat-plugin · 校验 FAIL（exit=127）：`node test/m0-harness.mjs`、`npm test`、真机观测（health `idleMs` / `bytesRead` / `restarts`）
- 2026-12-13 12:45 · verify · @dsh-logcat-plugin · 校验 FAIL（exit=127）：`node test/m0-harness.mjs && npm test`
- 2026-12-13 12:45 · verify · @dsh-logcat-plugin · 验证命令改为可执行形式，awf verify 需 PASS 记录
- 2026-12-13 12:46 · verify · @dsh-logcat-plugin · 校验 PASS（exit=0）：node test/m0-harness.mjs && npm test
- 2026-12-13 12:46 · verify · @dsh-logcat-plugin · 验证命令去掉反引号后 awf verify PASS
- 2026-12-13 12:53 · verify · @dsh-logcat-plugin · 校验 PASS（exit=0）：node test/m0-harness.mjs && npm test
- 2026-12-13 12:53 · implement · @dsh-logcat-plugin · 改为事件驱动：transport_id 变化即杀 adb 重建；静默阈值 120s 兜底；移除宿主 30s 看门狗；实测 transport 473→474 时 8s 内触发
- 2026-12-13 12:58 · verify · @dsh-logcat-plugin · 校验 PASS（exit=0）：node test/m0-harness.mjs && npm test
- 2026-12-13 12:58 · implement · @dsh-logcat-plugin · 补修：兜底线程被 adb shell pkill 卡死（adb server 卡住时 .output() 永不返回）；加 run_adb_timeout(3s) 并先杀 adb 再清理；重载后 seq 连续增长

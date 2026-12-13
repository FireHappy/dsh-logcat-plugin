## [DEBUG-001] Logcat 流周期性停止刷新（adb 在线、面板未暂停）

| 字段 | 内容 |
|------|------|
| 优先级 | P1 |
| 路由 | full |
| 状态 | done |
| 完成日期 | 2026-12-13 |
| Owner | lead |
| 协作模式 | single |
| 来源任务 | 2026-12-13 用户反馈「又停了 / 没暂停也没有刷新」 |
| 修改范围 | `crates/logcat-core/src/main.rs`（读循环/横幅过滤）、`src/features/logcat/stream.js`（重连与失败计数）、`lib/client.js`（暂停交互/图标/错误帧处理）；不改协议 |
| 分支/工作区 | 本仓库主检出 |
| 依赖 | 真机 `192.168.3.3:5555`（Wi-Fi adb）；DSH 桌面宿主 |
| 最近更新 | 2026-12-13 19:39 30 分钟观察通过：核 pid 34267 全程唯一、面板最新行与墙上时间一致、无横幅；awf verify PASS，转 review |
| 旧更新 | 2026-12-13 重连竞争与失败计数回归通过；灰白线条猫图标已接入，日志区点击暂停与黄色提示条均按最新要求移除；固定断点重复回放仍待排查，不结案 |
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

### 13:09–13:13 独立复核：已证明与未证明

- 现场同步采样 13:09:08–13:11:16：`transport_id` **始终 474**，宿主 `seq=87531`、`bytesRead=19263833` 均冻结 126s，`state=streaming`，core pid 17581 未变。这**证伪“transport 变化是本次停流的必要条件”**。
- 同时独立 `adb devices -l` 0.126s、`adb shell echo ALIVE` 0.118s、`adb logcat -t 100` 0.155s 读到 102 行。这**证伪“adb server 整体卡住”**，只能断言旧数据通道没有继续输出。
- core `sample`：主线程在 `wait4`，另一线程在 `read`；adb 子进程仍存活。设备侧同时存在 `logcat -v threadtime`。只读采样不能证明孤儿 reader 致因。
- `test/core-eof.test.js` 使用假 adb 明确复现：输出一行、关闭 stdout 后不退出；旧核一直 `child.wait()`，不触发宿主重连。修复为 stdout EOF 时先 `try_wait`，若仍活着则 kill，再 wait；测试约 1s 通过。此路径为**代码级确定性缺陷**，但真实 adb 是否先关闭 stdout 仍需更强证据。
- 冻结 16s 时仅杀**本次核所拥有的旧 adb 子进程**（不是设备侧 reader）；宿主新建 hub，`seq` 再次增长。证明重建旧客户端可恢复，但在此实验中 hub 发生重建，**不能由此断定设备侧孤儿是根因**。
- 现有 DEBUG-001 对“transport 一变旧流必僵”“adb server 整体卡住”“孤儿 reader 是直接根因”的强断言都应降级为假设。120s 静默定时兜底不是根因修复；继续观察 live core 与新版本生效后的证据。

- 13:20 第二次长停复核：旧 core pid 19185 已存活 7m34s、health `idleMs=453596` 且 seq 未动，主线程 `wait4`；旧 adb pid 19200 仍在 `read`。独立 `adb devices`/`shell echo ok`/新 `logcat -t 25` 分别在 92/126/186ms 成功；设备 reader 尚存。再次证伪“adb server 整体卡住”或“transport 变化是必要条件”。
- 13:21 受控关/开 `include:dsh-logcat` 后加载修复后 core pid 22205，health `seq=10610, idleMs=0, restarts=1`；后续持续运行观察中，**目前不宣称真机长期不复发**。
- 在 13:12 的复发现场，仅杀旧核拥有的 adb pid 18824 后 hub 重新拉起、seq 恢复（不是手动清设备 reader），说明“孤儿必为根因”不成立；仍需区分 EOF 等待和旧流活着但不输出两条路径。

### 下一步（更新）

1. 回归假 adb EOF 测试 + 原有 harness；确认真实宿主已装载修复后的 core（需要后续受控重载，不靠无刷新声称）。
2. 实机一轮持续监控 transport/seq/bytes/pid 与设备侧 stdout；若再次冻结，先读 core 栈和 adb 进程状态，再决定是否修旧连接活性探测。
3. 独立复核后再进 review；此刻不归档、不宣称全问题根治。

### 15:36–15:58 追加复现和最小修复

- 用户截图出现 `重连中…` + `[unexpected_eof] adb logcat exited with None`；随后现场 `adb devices` 一度为空，`adb connect 192.168.3.3:5555` 返回 `No route to host`，不能把网络不可达也归为宿主 bug。设备后来恢复在线，仍须覆盖双重重连路径。
- 核发可恢复 `unexpected_eof` 时，宿主在 stdout `ingest` **先广播错误帧**，客户端 `TabStream` 收到后主动 `socket.close()`；与此同时宿主 `close` 处理器准备重启核。最后一个 WS 订阅者离开会触发 `hub.stop()`，导致竞争。假核测试先复现该分支，改为仅在宿主仍有订阅者时抑制这类可恢复提示，由宿主保持原 WS 负责重启；`device_not_found` 等设备错误照常通知面板。
- 核以前每收到一行（包括 `error` 帧）就重置 `consecutiveFailures`/`restartDelay`，而每次 `start` 也重置退避。持续退出却总报错误帧时无法累计失败预算；现在**只有收到真实日志行**才重置，退避保持递增。新增 `test/recoverable-eof.test.js` 两个假核测试：错误帧不拆 WS，连续 9 次失败恰好发一次终止错误；测试以 1ms/8ms 注入定时参数，不改变生产默认值。
- 用户明确要求移除日志区单击暂停（按钮、空格和提示条仍可操作）；制作原创猫形 36×36 SVG，接入 package icon/export 和右侧栏页签图标。以上静态验证 `npm test` 6/6、宿主 harness 54/54、SVG XML 合法；桌面运行 UI 尚待验证，暂不结案。

- 用户提供的猫图标参考是灰白线条猫加左侧日志横线：已替换最初的蓝色实心图，插件包与标签共用该轮廓；保留暂停提示条，仅移除日志列表 onClick 暂停。
- 验证：`npm test` 6/6、`node test/m0-harness.mjs` 54/54、SVG XML 合法；`plugin_manager set_plugin include:dsh-logcat enabled=true` 已应用。运行 GUI 打开时出现 Host 配对挑战，未绕过；**实际图标/面板视觉与真机长时稳定性仍未验收**。

### 17:08–17:12 CUA 实测：定位「固定断点重复回放」机制

- 面板最新可见行时间停在 `17:10:31.982`，宿主时钟已到 `17:11:0x`；同一时刻 `adb logcat -t 6` 正常输出 `17:11:02` 的设备日志，说明设备与 adb 通道本身健康。
- `sample` 核主线程：874/876 采样停在 `read`（1 次 `write`），即卡在读 adb；`sample` adb 子进程停在 `send_shell_command → read`。
- 当前核为 `logcat-core stream --since 12-13 17:10:31.982`，与面板冻结时间完全一致；宿主的 `--since` 取自 tail 最后一行，该值不再前进，于是每次重启都从同一毫秒重放，表现为用户看到的「同一行 + `beginning of main` 反复出现」。
- 结论：**重复回放不是独立 bug，而是停流 + `--since` 断点不前进叠加出来的放大效果**。修复停流仍为主线；另外应加「重启后仍未出现比 `--since` 更新的行就升级处置」的保护，避免无限重放。
- 性能侧同时实测：客户端每帧路径（concat + truncate + applyFilter）在 1 万行、每帧 500 行输入下 avg 0.43ms / p95 0.69ms（50ms 预算的 0.9%）；宿主 `flush()` 的 splice 在 1 万待发行下 0.024ms；核 CPU 0.4%。即**当前吞吐下没有算法级热点**，感知到的卡顿来自停流而非渲染开销。

### 17:31 根因确认：非法 UTF-8 行被当成 EOF

- 证据 1：`adb logcat -v threadtime -d` 导出当前缓冲 18624 行，其中**第 13647 行含非 UTF-8 字节**（`[ANTI_EXPANSION]: mKey...`，坏字节在第 166 列）。
- 证据 2：核用 `BufReader::lines()` 读行，`lines()` 遇到非法 UTF-8 返回 `Err(InvalidData)`；旧代码 `let Ok(line) = line else { break }` 把解码错误当成 stdout EOF，于是「吐完缓冲就退出」。
- 证据 3：核 stderr 明确打印 `adb stdout reached EOF but process still alive; terminating adb`；同一时刻 `adb logcat` 直连文件可跑 24s+、手机侧 reader 正常。
- 机制闭环：核退出 → 宿主用 tail 末行时间 `--since` 重启 → 新核重读同一段缓冲 → 再次撞上同一坏字节 → 再退出。`--since` 永不前进，面板冻结在固定毫秒并反复重放 `--------- beginning of main/system` 横幅（用户看到的重复日志）。
- 「暂停后出现」的真实成因：暂停/跟随关闭时视图停在旧位置，恢复后一次性合并，把这段重放历史暴露出来；暂停本身不影响 WS。

修复：改为按字节 `read_until(b'\n')` + `String::from_utf8_lossy`，坏字节替换为 U+FFFD，其余照常输出；真正 EOF/读错误才退出。新增 `test/core-utf8.test.js`（假 adb 中间写坏字节，断言后续行仍输出）。

验证：独立核跑 61s 未退出并打印 `line #1 had invalid UTF-8 bytes (replaced)`；重载插件后宿主核 pid 15317 持续 1m55s 不变；面板开启跟随后最新行 `17:35:24.272` 与墙上时间一致；`npm test` 7/7、harness 54/54。

### 19:02 横幅过滤

- 核丢弃以 `--------- beginning of ` 开头的行：不再封成 `tag=logcat-core` 兜底帧、不拼进上一条 msg、也不刷新 `LAST_LINE_MS`（否则静默检测会被横幅喂活）。
- 回归 `test/core-banner.test.js`：假 adb 前后插 main/system/crash 三条横幅，断言输出无横幅且真实行完整。
- 验证：`npm test` 8/8、`node test/m0-harness.mjs` 54/54；重载后面板最新行 `19:07:57.319` 与墙上时间一致，`bannerRows=0`。
- 30 分钟稳定性观察已启动（每分钟记录一次核 pid/age 与设备最新日志），结果待补。

### 19:39 30 分钟稳定性观察（通过）

- 观察窗口 19:04–19:34，每 60s 采样一次，共 30 个采样点。
- `logcat-core` 进程 pid **34267 全程唯一**（结束时 age 33:19），未发生任何重启；修复前是十几秒换一个 pid。
- 同一时间设备侧持续产出日志；面板最新行 `19:38:24.298` 与墙上时间 `19:38:24` 一致，`beginning of` 横幅行数为 0。
- `awf verify DEBUG-001` = PASS（`node test/m0-harness.mjs && npm test`）。

### 独立复核（2026-12-13 19:50，reviewer-independent）

结论 **通过**，逐条自跑自读，未采信实现者自述：

- `npm test` 8/8、`node test/m0-harness.mjs` 54/54（本人重跑）。
- 读循环核对：`Ok(0)` 才 break；`Err` 记录后 break；`read_until` + `from_utf8_lossy`；横幅 `continue` 位于 `LAST_LINE_MS.store` 之前。
- 测试敏感性：用旧语义（严格 UTF-8、首次失败即终止）重放同一 fixture，输出停在 `before-bad`，`core-utf8` 断言 `after-bad` 必现 → 旧实现会失败；`core-banner` 同理。注：变异编译被沙箱拒绝，该方法为等价实验+静态分析。
- 副作用：含引号/反斜杠/控制字符/坏字节的行输出仍为合法 JSON（`json.loads` 通过），坏字节变 U+FFFD。
- 仓库干净（`git status --porcelain` 为空），提交与记录一致。
- 遗留小问题（不阻断）：① 任务「修改范围」过期 → 本次已更新；② 子进程已退出时偶发多余诊断文案 `stdout reached EOF but process still alive`，属噪音，记录待办。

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
- 2026-12-13 13:26 · PASS · exit=0 · 命令：node test/m0-harness.mjs && npm test
  - 摘要：ℹ skipped 0 ℹ todo 0 ℹ duration_ms 1132.132041
- 2026-12-13 19:39 · PASS · exit=0 · 命令：node test/m0-harness.mjs && npm test
  - 摘要：ℹ skipped 0 ℹ todo 0 ℹ duration_ms 9485.146042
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
- 2026-12-13 13:18 · evidence · @dsh-logcat-plugin · 独立复核：transport_id=474 未变仍停流126s，adb devices/shell/新logcat均正常；core主线程wait4；假adb关闭stdout但进程存活可确定复现永久等待，已加EOF退出回归，真实触发路径继续验证
- 2026-12-13 13:22 · evidence · @dsh-logcat-plugin · 第二次现场：transport=474 不变、旧核wait4/旧adb read、独立adb shell与新logcat均可读；假adb EOF后不退出的回归通过，受控重载后真机观察中，不宣称根治
- 2026-12-13 13:26 · verify · @dsh-logcat-plugin · 校验 PASS（exit=0）：node test/m0-harness.mjs && npm test
- 2026-12-13 13:27 · verify · @dsh-logcat-plugin · EOF 假 adb 回归及 54 条宿主 harness 通过；真机重载后数十秒正常，但再次停流风险尚未排除，状态保持 active。
- 2026-12-13 16:11 · implement · @dsh-logcat-plugin · unexpected_eof 由宿主原 WS 静默重启，错误帧不再清零失败预算；新增连续失败测试；按参考换线条猫图标，移除日志点击暂停但保留暂停条；GUI Host 配对未验收。
- 2026-12-13 17:01 · implement · @dsh-logcat-plugin · 收口已验证改动：可恢复EOF由宿主保持WS重启，错误帧不清零失败计数；灰白线条猫图标；按最新要求移除日志单击暂停与黄色提示条。npm test 6/6、harness 54/54、check通过；固定断点重复回放未解决，保持active。
- 2026-12-13 17:11 · evidence · @dsh-logcat-plugin · CUA+sample 实测：面板冻结于17:10:31.982、设备日志正常、核卡read、adb卡send_shell_command read；--since 取自 tail 末行且不前进导致同一毫秒无限重放；性能基准显示客户端每帧0.43ms、核CPU0.4%，无算法级热点。
- 2026-12-13 17:36 · evidence · @dsh-logcat-plugin · 根因确认：logcat 缓冲第13647行含非法UTF-8，BufReader::lines() 返回 Err 被当 EOF break，核吐完缓冲即退出，--since 不前进导致无限重放。改为 read_until+lossy 后核稳定61s+、面板实时、npm 7/7、harness 54/54。
- 2026-12-13 19:08 · implement · @dsh-logcat-plugin · 横幅行过滤完成（不封帧/不拼续行/不刷新LAST_LINE_MS），core-banner 回归通过，npm 8/8、harness 54/54；面板实时无横幅；30分钟观察已启动。
- 2026-12-13 19:39 · verify · @dsh-logcat-plugin · 校验 PASS（exit=0）：node test/m0-harness.mjs && npm test
- 2026-12-13 19:39 · review · @dsh-logcat-plugin · 30分钟观察通过：核 pid 34267 全程唯一、未重启；面板最新行与墙上一致、无横幅；awf verify PASS；状态转 review 待复核。
- 2026-12-13 19:51 · review · @dsh-logcat-plugin · 独立复核通过：本人重跑 npm 8/8、harness 54/54；核对读循环与横幅过滤位置；等价实验证明两条回归对旧实现敏感；JSON 输出合法、工作区干净。遗留：任务修改范围已更新，EOF 诊断文案噪音记为待办。

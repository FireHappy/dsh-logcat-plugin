# Changelog

本文件记录 dsh-logcat-plugin 的正式版本变更；遵循语义化版本，tag 形如 `vX.Y.Z`。

## [0.9.9] - 2026-12-30

### Changed

- 面板状态栏「在线」时不再显示「在线 · 最后收行 Xs 前」倒计时字样（DEV-031）：同时删掉只为它存在的 1 秒 `nowTick` interval，不再每秒白白重渲染。

### Fixed

- 刷新时 adb server 异常态自愈加强（DEV-033）：重启后重试 `adb connect` 仍失败（真机偶发重启后第一次仍 `No route to host`）不再只试一轮——循环「SIGKILL 5037 监听 → `adb start-server` → 复验 → 对仍失败的 TCP 设备重试 `adb connect`」最多 3 轮（轮间等 500ms），直到设备连接恢复；3 轮仍失败才如实返回 `connected[].ok:false`（`adbRestarted:true`）。原 DEV-030 单轮逻辑保留（`adb devices` 挂了仍先走探针超时路径）。
- 刷新时自愈 adb server 异常态（DEV-030）：`adb connect` 失败但纯 TCP 探针显示设备 `host:port` 仍可达（`adb devices` 仍正常回包 → DEV-014 的 3 秒探针看不出来），自动 `SIGKILL` 5037 的 adb 监听 → `adb start-server` → 重试一次 `adb connect` 并重置 logcat 流（响应 `adbRestarted:true`，toast「adb server 异常，已自动重启并刷新 logcat」）；TCP 不可达（设备真掉线）时不重启 adb server。

### Added

- 发版工具 `npm run release:src`（DEV-035）：按 `package.json` 的 `files` 白名单（与 npm 包同一份清单）生成 `dist/dsh-logcat-plugin-<version>-src.zip`，可作 GitHub Release 的干净源码附件（tag 自动生成的 Source code zip 是 commit 全树）。npm 包的 `files` 同步收紧：去掉 `src` 整目录，只显式列出 `lib/index.js` 引用的 6 个运行时 JS，不再带 4 个 `.ts` 开发源文件。
- 真机模拟测试套件 `test/real-device-sim.mjs`（`npm run test:device`，DEV-032）：用真机 + 真 adb server + 真 logcat-core 走插件真实 HTTP/WebSocket 路由，模拟「在线刷新 / 链路断 / adb server 卡死（SIGSTOP）/ adb server 异常态（TCP 可达但 connect 失败）」等场景并断言可观察结果（收行、adb server pid、设备状态、reset 响应）。

## [0.9.8] - 2026-12-28

### Changed

- 列头横向同步不再在每次日志更新后读 `scrollWidth`（DEV-028）：用「最宽消息显示宽度 + 字号 + 列 + 表头显隐」签名门控，签名不变时跳过测量；滚动时只写 `scrollLeft`，仅在签名变化或容器尺寸变化（ResizeObserver）时读一次宽度并更新 `minWidth`——去掉此前每次合帧的强制同步布局（trace 中最大 JS 热点）。
- 清空日志成功时不再弹「已清空日志」/「已清空阅读视图」/「服务端已清空日志缓冲区」提示：清空动作静默完成，失败仍报错；重置 logcat 的提示不变（DEV-027）。
- logcat 渲染性能优化（DEV-026）：同 serial 的多个页签共用一条 WebSocket（模块级订阅池，迟到订阅者补发 hello/backfill，最后退订才关闭）；收到的行先攒在 ref 队列里每 120ms 合帧一次 `setTabs`；暂停时行只进 ref 分块缓冲（≤10000 行 / 1 MiB，摊还裁剪），不再每帧 `setTabs`，恢复时一次性合并。

## [0.9.7] - 2026-12-22

### Fixed

- 审计垫片 `createAudit`：`seq` 按「该帧最后一行的累计行号」语义校验（`seq > lastSeq + count` 才算缺口），修复多行帧被误报「seq 缺口 / 丢 N 帧」；「上限截断」只累计计数不再逐帧 `console.info` 刷屏；清空后重置 `lastSeq` 基线（DEV-024）。

## [0.9.6] - 2026-12-22

### Added

- **过滤历史 + 收藏**：过滤词回车/失焦后记入当前会话的过滤历史（去重、最近使用在前、上限 20）；过滤框聚焦即弹出下拉：`Show History N` 分组头 + 每行收藏星标、过滤词、当前日志命中行数（`99+` 封顶）、`×` 删除；收藏置顶，点行/`↑↓`+`Enter` 整条填回输入框。历史与收藏按 DSH 会话（sessionId）隔离保存在 `localStorage` 的 `dsh-logcat.filter-history.<sessionId>`。输入文字时历史匹配在前、常规补全在后（DEV-021）。

- **页签拖拽排序**：Logcat 面板顶部页签可拖拽调整顺序（按指针位置实时换位：向左/向右都能拖，越过某页签中线即插到其后，拖到 `+` 按钮/页签条尾部空白即移到最后，整个页签条都是可放置区）；顺序随面板配置保存，刷新/重开面板后保持，不改变当前激活页签（DEV-022）。

## [0.9.5] - 2026-12-22

### Added

- **会话头 Logcat 入口按钮**：在 DSH 会话头右侧 utilities 区（`conversation.session.header.utilities`，与 dsh-awf-dashboard 的工作流按钮同一行）注册一个 Logcat 猫图标按钮，点击通过 `betterSidebar.openTab` 打开/聚焦右侧栏的 Logcat 页签（DEV-018）。
- **工具按钮 hover 提示**：工具行 12 个图标按钮（刷新、级别开关、列、暂停/继续、跟随、导入、导出、清空）hover 时用面板内自定义浮层显示原 title 文案（约 120ms 出现，右对齐不溢出），不再叠原生 title（DEV-017）。

### Changed

- 日志正文默认字号由 11 调大到 12（表头、时间列与固定列宽按字号同步缩放）；旧版本保存的面板配置里 `fontSize: 11` 视为旧默认值一次性升到 12，之后 `⌘+` / `⌘-` 仍可在 7–20 间调整（DEV-019）。

### Fixed

- 会话头 Logcat 按钮的尺寸/选中态对齐工作流按钮：按宿主根字号缩放（根字号 16px 时 27×27、图标 16，与工作流按钮相同），Logcat 页签处于激活时显示同款高亮背景（better-sidebar 的页签外壳传 `visible` 布尔值，原生槽回退 `useTabInfo`）；页签条内的猫图标图形放大到与按钮图标同尺寸（DEV-018）。
- 会话头 Logcat 按钮的选中态背景调淡为 `rgba(255,255,255,0.10)`（约 `39,39,40`，与工作流按钮 hover 的淡灰观感一致；原为 0.30 偏亮），选中态 hover 为 0.16（DEV-018）。

## [0.9.4] - 2026-12-21

### Added

- **刷新自愈**：刷新 / 重置 logcat 时先探测 adb server（3 秒）；adb server 卡死（探针超时或 daemon 级错误）时自动定位监听 5037 的 adb 进程，SIGKILL 后 `adb start-server` 再复验，随后照常走设备列表 → 掉线设备 `adb connect` → 重置日志流；每次刷新最多重启一次，非 adb 进程不杀。提示「adb 无响应，已自动重启 adb server 并刷新 logcat」（DEV-014）。
- 仓库根 `screenshots.json`：向插件市场声明 6 张 curated 截图（卡片展示前 3 张：面板全貌 / 过滤补全 / 阅读模式，详情页展示全部 6 张）（DEV-015）。

### Fixed

- 设备列表请求 8 秒超时的错误文案不再是 `signal is aborted without reason`，改为「请求超时（8 秒）」。

## [0.9.3] - 2026-12-17

### Added

- **npm 发布**：`dsh plugin --profile <profile> add dsh-logcat-plugin` 即可安装；包内自带 macOS arm64 预编译日志核（`crates/logcat-core/target/release/logcat-core`），不需要本机 Rust 工具链。
- `package.json` 补 `repository` / `homepage` / `bugs` / `keywords` / `author`，并限定 `os: darwin`、`cpu: arm64`。

### Changed

- `files` 白名单收敛：只带运行所需文件、Cargo 源码与 release 日志核二进制，不再把 `crates/logcat-core/target` 里的构建中间产物（fingerprint / build）打进 npm 包。
- README「安装」优先给 npm 安装方式；环境说明区分「npm 安装自带预编译核」与「源码安装需 `cargo`」。

## [0.9.2] - 2026-12-15

### Changed

- README 重写并补 6 张真实窗口截图（Logcat 面板全貌、实时日志、阅读模式、设备下拉、通过 IP 连接、过滤补全）：新增「截图」「环境与版本」「设计」（分层 / 数据流 / 缓存与淘汰 / 阅读模式与持久化）与「故障排查」章节，明确**仅 macOS**、在 DSH Desktop 0.3.0-rc.2 上验证、`adb` 需在 PATH、源码安装需本机 `cargo` 编译日志核。

## [0.9.1] - 2026-12-15

### Added

- **导入 / 导出日志（阅读模式）**：工具栏新增导入、导出两个图标按钮。导出把当前过滤视图存成 threadtime `.log`（带表头注释）；导入（或拖拽文件到内容区）会新开一个以文件名命名的只读「阅读模式」页签——页签带书本图标，不连设备、不占日志流，可过滤 / 复制 / 清空；阅读模式同样走 raw 缓存（1 MiB / 10000 行，丢最旧）。只读页签按源文件路径持久化，刷新面板后源文件还在就重新读取，不在则不再恢复。
- 兼容 Android Studio 导出的日志格式（`YYYY-MM-DD HH:MM:SS.mmm  PID-TID  L  TAG  PROCESS  MSG`）：PID-TID 与 Process 列正确映射；本插件导出的 `.log` 也能原样导回。

### Changed

- 工具栏只保留一个刷新按钮（行 1 设备下拉框右侧，快捷键 `⌃⌘R`），图标为圆形箭头 refresh：adb 在线时只刷新 logcat（不重连 adb）；adb 掉线（offline / unauthorized / 不在设备列表）才先 `adb connect` 再刷新。原「重置 logcat」按钮与行 1 的「刷新设备列表」按钮合并为此按钮。
- 「连接 ADB 设备」弹窗改为固定 356px 宽（不再跟设备下拉框一样铺满整行），窄面板下自动收窄，提示文案折成两行。

### Fixed

- 导入日志后显示 0 行：换设备清空逻辑把刚导入的只读页签当成 live 页签清掉（`lastSerialRef` 改为按页签 id 记录上次 serial，阅读页签跳过）；`withAutoSerial` 不再给阅读页签补 serial；落盘的配置不再把阅读页签复活成 live 页签。
- 暂停 / 跟随按钮的选中态填充统一（跟随按钮改回「回到底部」的填充圆角块样式）。

## [0.9.0] - 2026-12-15

### Added

- **缩略格悬停提示**：Tag/Process 被列宽截断时，hover 约 120ms 弹出自定义浮层显示完整原文（不用浏览器原生 `title` 的约 0.5s 延迟；贴格子下方、溢出面板底部自动上翻、滚动/移开即隐藏）；时间列与 PID-TID 列同样只在显示不全时提示。
- **选中复制还原原文**：选中日志行（整格被选区覆盖）复制时，被 `middleEllipsis` 缩略的 Tag/Process 自动还原为原文写进剪贴板；只选中格内一部分时按所选文本复制（`test/copy.test.js` 5 例）。
- **表头可选中复制**：日志表头文字同样支持鼠标选中与 `Ctrl/Cmd+C`。
- **通过 IP 连接浮层**：浮层改为贴设备下拉框正下方、宽度与下拉框一致；点下拉框/浮层之外关闭，窗口缩放重算位置，Esc 关闭、Enter 提交。

### Fixed

- PID-TID 列默认宽 72 → 80px：11px 等宽字体下 `25689-25740`（11 位，约 72.6px）在 72px 会恒定被裁一个字符；80px 可完整显示 6 位 PID + 6 位 TID，超长时才走悬停提示。

## [0.8.0] - 2026-12-15

### Added

- **通过 IP 连接设备**：设备下拉末行「＋ 通过 IP 连接…」→ 弹窗输入 `ip` 或 `ip:port`（省略端口默认 5555）→ 宿主 `POST /remote/logcat/connect` 执行 `adb connect`（10s 超时、地址校验、错误归一化）；成功后刷新设备列表并自动切到该设备，失败在弹窗内显示 adb 原文；记住上次成功地址（DEV-007）。
- **raw + view 双缓存**（对标 AS Logcat 的 MessageBacklog / DocumentAppender）：过滤编辑期只改可见性、不删缓存行；过滤「确定」（回车/失焦）后用结果覆盖 view 并删除不命中行；raw 淘汰不联动上屏缓存；两个缓存各 1 MiB 字节预算；非法 `level:` / `pid:` 词忽略，避免过滤恒假误清。

### Fixed

- 字号缩放（⌘+ / ⌘-）时所有列宽按 11px 基准等比同步缩放（Process/PID/TID/Level/Tag 固定列 + Time 23 列），此前只有时间列跟随字号。
- 暗色主题下「连接」按钮白底白字不可见：`--dsw-alias-brand-primary` 在暗色主题近白（`#f9fafb`），文字改为 `light-dark` 反色并加字重。
- 过滤收紧时不再删除已上屏行；raw 淘汰后放宽过滤仍能从页面缓存恢复。

## [0.7.0] - 2026-12-14

### Added

- 审计垫片与 `__logcatAudit`：hello/linesFrame/gap/backfill/replace/truncate/cleared 事件计数与快照（`test/audit.test.js` 6 例），用于抓 100→99 行丢失这类问题。

### Docs

- 日志缓存系统设计对标 AS Logcat 取证：MessageBacklog（原始消息，1 MiB）与 DocumentAppender（渲染文本，1 MiB）双缓存、过滤在渲染时作用于原始行（`LogcatMainPanel.kt:300,312,691-717`）。

## [0.6.0] - 2026-12-14

此版本前积压的 Unreleased 条目一并纳入；行为以最终形态为准。

### Added

- 为插件列表与 Logcat 页签加入参考用户示意的灰白线条猫与日志横线图标（36×36 SVG，不包含底板）。
- 暂停状态提示条：暂停后列表上方显示「已暂停 · 点这里或按空格继续」，点击可恢复；避免把「暂停」误判成「流断了」。

### Changed

- 日志级别配色对齐 Android Studio：D 蓝 / I 绿 / W 橙 / E 红，全部取主题 token（深浅主题自动跟随）；Tag 降到 72% 不透明度与满色正文分层，message 保持按级别上色。
- 日志区单击不再暂停或继续，黄色暂停提示条移除；暂停按钮及空格快捷键保留。
- 过滤语法中的包名过滤字段改名为 `process:`（旧 `package:`、`app:` 保留为别名）；同步补全、帮助文案与文档。
- 设备状态与日志流合并成一个状态（连接中 / 重连中 / 在线 / 设备在线 · 日志未连接 / 未授权 / 离线 / 无设备），不再出现「设备在线但日志没连 / 日志连着但设备显示无设备」。
- 设备列表自动同步：WS `hello`（流恢复）、设备类错误、窗口重新获得焦点时都会节流刷新 `adb devices`；正在读取时排队补一次。
- 切换设备即切换一切：清空旧设备日志、状态回到「连接中」，再连新设备。
- Time 列默认按 23 字符等宽显示（完整年月日与时区毫秒），Process 列加宽到 148px；表头随日志字号（⌘+ / ⌘-）同步缩放。

### Fixed

- **根因修复**：设备日志中存在含非法 UTF-8 字节的行时，`BufReader::lines()` 返回解码错误，核把它当成 stdout EOF 直接退出，宿主又用不前进的 `--since` 反复重启——表现为面板冻结在固定时间并反复重放 `--------- beginning of main/system`。改为按字节读行 + 有损解码，坏字节替换为 U+FFFD，流不再因此中断；新增假 adb 回归。
- 核的可恢复 `unexpected_eof` 交给宿主在原 WS 上静默重启，不再先通知面板主动断开造成双重重连；只有真正收到了日志行才重置连续失败计数与退避。持续失败达到上限后才报告终止错误，新增假核回归。
- 修复 `adb logcat` stdout 已 EOF、进程仍不退出时 Rust 核永久卡在 `child.wait()`、宿主仍报 `streaming` 的确定性缺陷：EOF 后先检查子进程，未退出则结束子进程再等待，触发宿主重连；假 adb 回归覆盖。真实停流现场已证实 `transport_id` 未变化且新开的 adb logcat 正常，之前把 transport 变化、adb server 整体卡住、设备侧孤儿视为必然根因的判断均未经证实。
- 修掉上一版引入的重连风暴：`loadDevices` 完成时不再 bump `retryTick`。此前「hello → 刷新设备列表 → retryTick++ → 重建 WS → 再 hello」会无限循环，核心被反复重启，表现为 logcat 老是断。
- 「+」新建 Logcat 标签改用「最小空闲编号」：删掉 Logcat 2 后再新建会补回 2，并按编号插回对应位置（不再继续加到 Logcat 4）。

### Removed

- 设备下拉里的「(默认设备)」选项：默认自动选中第一台在线设备；设备快照滞后时用 `hello` 返回的 serial 兜底显示，不再显示「无设备」。

## [0.5.0] - 2026-12-13

### Changed

- 面板历史行数上限 5000 → 10000 行（超出仍丢最旧；虚拟列表只渲染可视区，性能不变）。
- 列头文案统一英文（Time / PID-TID / Tag / Process / Level / Message；该列值是进程名，应用进程为包名，系统进程为进程名），「列」设置里的 Show header 同步。

### Removed

- 操作行的「缓存 N 行」计数：暂停期间仍在后台收行，但不再显示缓存行数（恢复时照常合并）。
- 底部「最近 N 行 / 显示 N 行 / 已丢弃 N 行」统计：列表占满剩余高度，不再显示行数。

## [0.4.0] - 2026-12-13

### Added

- 过滤框支持 AS Logcat 子集语法：`tag:` `package:` `message:` `pid:` `level:`（error = E 及以上）、`-` 排除、引号包空格；输入时弹出补全（语法 key + 当前日志里的 Tag/应用名，带出现次数），↑↓/Enter/Tab/Esc 操作。

- 快捷键 `⌘F`（Windows/Linux `Ctrl+F`）把光标定位到过滤框（不清空、不全选，光标落在文本末尾）。
- 快捷键 `⌃⌘R`（macOS；Windows/Linux 用 `Ctrl+R`）重置 logcat：在面板内拦截，改为清空并从头重读设备缓冲。`⌘R` 在桌面 App 窗口会被上层加速键吃掉（实测无响应），故以 `⌃⌘R` 为准。
- 「重置 logcat」按钮（对齐 Android Studio 的 Restart logcat）：日志操作行最右；网络设备先 `adb connect` 拉回，再清空面板与宿主尾缓冲、重启核并从设备缓冲从头重读（不带 `--since`）；`POST /remote/logcat/reset` → `{ok, connected, reset}`。

### Changed

- 移除「重连 adb logcat」按钮：`adb connect` 并入「重置」按钮与 WS 升级路径；快捷键统一挂在面板根节点（`onKeyDownCapture`，与 ⌘⌫/空格/⌘↓ 同一层），不再使用 document 捕获层。
- 操作行四按钮（暂停/跟随/清空/重置）右对齐，右缘与上一行「列」按钮齐平；状态摘要移到左侧。

### Fixed

- 设备类错误（`device_not_found` / `device_offline` / `no_device` 等）后面板不再泄漏旧 WebSocket：旧连接会关闭，15 秒自动重试只保留一条连接。
- 网络调试设备（`host:port`）掉线自愈：WS 升级前先 `adb connect`；「重置」在没有活动流时也会 `adb connect`（面板记住 hello 返回的真实 serial，`tab.serial` 为空也能定位设备）。此前设备掉线后点重置只会提示「已清空日志」，不会把设备拉回来。

## [0.3.0] - 2026-12-12

首个带 tag 的正式版本（此前仓库内版本串为 0.1.0，未打 tag）。把 Android Logcat 作为面板集成进 DSH。

### Added

- Logcat 面板（DSH 右侧栏独立 Tab）：设备下拉、级别 V/D/I/W/E、tag/msg/PID 过滤、暂停/跟随/清空、行数统计。
- 多标签：同一会话内多个标签各自独立设备/级别/过滤/暂停/跟随；双击或右键重命名（Enter 保存 / Esc 取消 / 失焦保存）。
- 可配置显示列（时间 / PID-TID / 级别 / Tag / 应用 / 消息）与表头开关，配置随 DSH 会话持久化。
- 日志横向滚动 + 列头同步；面板内 Cmd/Ctrl+A 只选中日志内容。
- 快捷键：⌘⌫ 清空、空格暂停/继续、⌘↓ 跟随到最新；⌘+ / ⌘- 调整日志字号（7–20）。
- 跟随与滚动联动：往上翻离底自动停止跟随，翻回底部自动恢复跟随（本次新增）。
- 支持 dsh-desktop 的 `dsh-app://` 内部页面（优先 `__DSH_TRANSPORT__.streamBaseUrl`）。

### Changed

- 虚拟列表渲染 + 5000 行保留上限，旧行自动丢弃；底栏只保留行数统计。
- 日志行/时间/PID-TID/应用列对齐 Android Studio；I 白、D 绿等配色与 AS 一致；包名/Tag 超宽中间省略。
- 暂停/跟随/清空/列改为图标按钮，悬停提示快捷键；所有按钮去掉聚焦 outline。
- Rust 日志核异常退出后台静默重启（1s→30s 退避，收到行即重置），WS 不断流；恢复时用 `--since` 断点续读避免重复历史。
- 状态点改为表达 adb 设备状态（在线/离线/未授权/无设备），日志流状态移入 title。

### Fixed

- 核重启竞态、hub 卡 `stopped` 不再重启、看门狗重启失效。
- 无设备时「重连中…」死循环；设备类错误 15 秒自动重试。
- 「列」浮层一直挡日志：点面板外任意位置或按 Esc 即收起（本次新增）。
- 过滤关键字同时匹配应用/进程名与 PID，对齐 AS 整行搜索。
- 状态文字不再随暂停变色；日志列表聚焦时的浏览器黑边。

### Removed

- 「新建面板」按钮与多开 openTab 逻辑（better-sidebar `single:false` 实测未生效）。
- 底栏内部 streamId 与「上限/旧行自动丢弃」提示。

### 校验

- `node test/m0-harness.mjs`：47 项 PASS（路由/鉴权/WS 帧/复查/热重载自检）。
- `./agent-workflow/check_workflow.sh`：全部检查通过。
- 真实宿主验证：DSH 桌面 GUI 内面板可用，真机（RMX5010）日志流正常。

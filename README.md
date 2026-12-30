# dsh-logcat-plugin

把 Android Logcat 作为面板集成进 DeepSeek Harness（DSH）的插件：Rust 日志核 + Node 宿主 + WebView 面板。

面板对标 Android Studio 的 Logcat：设备切换、级别过滤、AS 同形过滤表达式、多标签、暂停/跟随/重置、虚拟列表实时滚动。

## 截图

![Logcat 面板全貌：多页签、设备状态、过滤栏与实时日志列表（真机 Wi-Fi adb）](assets/screenshots/log-overview.png)

| 实时日志 | 阅读模式（导入日志） |
|---|---|
| ![实时日志面板：设备下拉、过滤栏、列头与日志行](assets/screenshots/live-logcat.png) | ![阅读模式：导入的日志文件开成只读页签](assets/screenshots/reading-mode.png) |

![设备下拉：列出 adb 设备，末行「＋ 通过 IP 连接…」](assets/screenshots/device-dropdown.png)

![通过 IP 连接 ADB 设备](assets/screenshots/ip-connect.png)

![过滤补全：输入 process: 时列出进程名与该进程的日志行数](assets/screenshots/filter-suggest.png)

![过滤历史与收藏：过滤框聚焦时列出历史，带命中行数、星标收藏与删除](assets/screenshots/filter-history.png)

> 以上是 macOS 上 DSH Desktop 0.3.0-rc.4 的真实窗口截图，已裁到 Logcat 面板：实时日志连的是真机（Wi-Fi adb）；阅读模式导入的是 Android Studio 导出的日志（289 行）。

> 截图同时通过仓库根目录 `screenshots.json` 声明给插件市场（curated 截图）：市场列表卡片会展示前 3 张缩略图（面板全貌 / 过滤补全 / 阅读模式），详情页展示全部 7 张。

## 功能

- **实时日志流**：`adb logcat -v threadtime` 流式解析，WebSocket 推送；断线自动重连，网络设备（`host:port`）掉线自动 `adb connect` 自愈。
- **设备接入**：下拉自动列出 `adb devices -l` 的设备；末行「＋ 通过 IP 连接…」打开弹窗输入 `ip` 或 `ip:port`（省略端口默认 5555），由宿主执行 `adb connect`，成功后自动切到该设备、失败在弹窗内显示 adb 原文。
- **选中复制**：日志行与表头文字都可用鼠标选中，`Ctrl/Cmd+C` 复制（虚拟列表内跨行可连续选中）。被列宽缩略的 Tag/Process 格子选中复制时自动还原为**原文**（整格被选中时）。
- **悬停提示（仅显示不全时）**：hover 被截断/裁切的 Tag/Process/时间/PID-TID 格子约 0.12s 弹出自定义浮层（Tag/Process 显示完整原文，时间显示完整时间戳，PID-TID 显示完整 `25689-25740`；显示完整的格子不弹提示；不用浏览器原生 title 的 0.5s 延迟；溢出面板底部自动上翻）。
- **多标签**：同一会话多个标签各自独立设备/级别/过滤/暂停/跟随；双击或右键重命名；**拖拽页签可调整顺序**（按指针位置实时换位，向左/向右都能拖；拖过某页签中线即插到它后面，拖到页签条最右的 `+` 按钮或尾部空白即移到最后；顺序随面板配置保存，刷新/重开面板保持）。
- **会话头入口**：会话标题行右侧（`conversation.session.header.utilities`，与工作流插件按钮同一排）有一个 Logcat 猫图标按钮，点击直接打开/切到右侧栏的 Logcat 页签（点击复用已打开的页签）；Logcat 页签正在显示时按钮有淡灰选中背景（`rgba(255,255,255,0.10)`，与工作流按钮的 hover 淡灰观感一致），按钮与页签图标尺寸都按宿主字号缩放（根字号 16px 时 27×27 按钮、16px 图标）。
- **过滤表达式**：裸词匹配 Tag/进程/消息/PID；支持 `tag:` `process:`（旧别名 `package:`/`app:`）`message:` `pid:` `level:`、`-` 排除、引号包空格；输入时自动补全。过滤词回车/失焦后记入**过滤历史**（去重、最近在前、上限 20），可按会话收藏、删除，下次聚焦过滤框直接列出来并显示当前日志的命中行数（99+ 封顶）；历史和收藏按 DSH 会话隔离持久化（`localStorage` 的 `dsh-logcat.filter-history.<sessionId>`），换会话不串。
- **显示列**：Time / PID-TID / Tag / Process / Level / Message 可勾选，表头可开关；列头英文、配置随会话持久化。
- **暂停 / 跟随 / 清空 / 刷新**：通过暂停按钮或空格切换暂停（点击日志内容不暂停）；后台照常收行、恢复时合并；跟随与滚动联动（翻离底停止、翻回底恢复）；刷新按钮在设备下拉框右侧，是「环形弧 + 播放三角」的图标（对齐 AS / JetBrains 的 Restart 动作，仅图标、tooltip 注明 `⌃⌘R`）：点击后先查一次 adb 设备状态（3 秒探针 `adb devices`：不回包或 daemon 级错误说明 **adb server 卡死**，会定位 5037 监听、确认是 `adb` 后 SIGKILL、`adb start-server` 再复验，然后照常刷新）——adb 在线就跳过 `adb connect`，只刷新 logcat（清空并从设备缓冲从头重读）；adb 掉线（`offline`/`unauthorized`/不在列表）才先 `adb connect` 再刷新；若 `adb connect` 失败但该 `host:port` 的 TCP 端口仍可连（纯 TCP 探针，说明设备网络在而 adb server 的 transport 状态坏了），再自动重启 adb server 并重试 `adb connect`——一轮（SIGKILL 5037 监听 → `adb start-server` → 复验 → 重连）仍不成会继续下一轮，最多 3 轮、轮间等 0.5 秒，直到把 adb 拉回来（USB 设备没有 adb connect 这一步，由 adb 重新枚举 + 15 秒自动重试恢复）。它也是唯一的刷新类按钮——原行 1 的「刷新设备列表」↻ 已移除（刷新内部会 `loadDevices()` 刷新设备列表；窗口回焦、流就绪、15 秒自动重试、IP 连接后也会自动刷新设备列表）。
- **导入 / 导出**：工具栏上的两个图标。导出把当前过滤视图写成 `logcat-YYYYMMDD-HHmmss.log`（threadtime 文本 + `#` 头部）；导入 `.log` / `.txt` 会新开一个只读「阅读模式」标签（页签标题 = 文件名，标题前有书本图标标明阅读模式），不连接设备，仍可过滤、复制；导入的行同样进 raw 缓存（1 MiB 字节预算 + 10000 行上限，超出丢最早，导入提示会写明丢弃行数）。可解析本插件导出、Android Studio 导出（`YYYY-MM-DD HH:MM:SS.mmm  PID-TID  L  TAG  PROCESS  MSG`，带 Process 列）和 `logcat -v threadtime` 文本。只读标签的源文件路径随面板配置保存：刷新/重开面板时按路径重读源文件（不还原上次内容）；源文件不存在就不恢复这个只读标签（`GET /remote/logcat/file?path=<绝对路径>`，上限 64 MiB）。
- **虚拟列表**：只渲染可视区；raw/view 缓存各按 1 MiB 字节预算淘汰最旧（另设 10000 行安全上限；阅读模式导入同样适用），横向滚动时列头同步。
- **快捷键**（面板内，焦点在面板时生效）：

  | 快捷键 | 作用 |
  |---|---|
  | `⌘F` / `Ctrl+F` | 光标定位到过滤框（落在文本末尾） |
  | `⌘⌫` / `Ctrl+⌫` | 清空面板与服务端尾缓冲 |
  | `⌃⌘R` / `Ctrl+R` | 刷新 logcat（adb 在线只刷新 logcat；adb 掉线先重连 adb 再刷新） |
  | `Space` | 暂停 / 继续 |
  | `⌘↓` / `Ctrl+↓` | 跟随到最新 |
  | `⌘+` / `⌘-` | 调整日志字号（默认 12，7–20），所有列宽随字号同步缩放 |
  | `⌘A` / `Ctrl+A` | 只选中日志区内容 |

  注意：`⌘R` 在 DSH 桌面端被内置命令「刷新当前页面」（`page.refresh`）占用，主进程会先吞掉，插件收不到，因此刷新用 `⌃⌘R`。想用 `⌘R` 可在 `~/Library/Application Support/@deepseek-ai/dsh-desktop/keybindings.json` 里把 `page.refresh` 挪到别的组合。

## 过滤语法

| 写法 | 含义 |
|---|---|
| `glide` | 裸词：Tag / 进程名 / 消息 / PID 任一包含即匹配 |
| `tag:glide` | Tag 包含 `glide` |
| `process:com.rokid`（旧别名 `package:` / `app:`） | 进程名包含（应用进程即包名，系统进程为进程名） |
| `message:boom` / `msg:` | 消息包含 `boom` |
| `pid:4242` | PID 或 TID 等于 4242 |
| `level:error` | E 及以上（等价 AS 的 “ERROR or higher”）；支持 `level:warn,error`、`level:W` |
| `-tag:chatty` | 排除匹配的行 |
| `tag:"two words"` | 值里带空格时用引号 |

多个词是 AND 关系；表达式不区分大小写；未知的 `key:value` 当作普通文本，不会误过滤为空。

输入时会弹出补全：没写 key 时给语法 key 与当前日志里的 Tag/进程名（带出现次数），写了 key 只给该字段候选（`level:` 给 verbose/debug/info/warn/error）。`↑↓` 选择、`Enter`/`Tab` 填入、`Esc` 收起。

过滤框聚焦时下拉里还会列出**过滤历史**（顶部 `Show History N` 分组头）：每行 `☆/★` 收藏开关 + 过滤词 + 当前日志的命中行数（`99+` 封顶）+ `×` 删除（历史和收藏一起删）。收藏排在历史前面；点行（或 `↑↓` + `Enter`）把整条过滤词填回输入框。输入了文字时只列包含该文字的条目，后面再接常规补全。历史只记「确定」过的非空过滤词（回车或失焦），去重且最近使用排最前，每会话上限 20 条；收藏与历史都按会话保存，互不串。空输入时按 `Enter` 不做任何事。

## 环境与版本

- **系统：仅 macOS。** 目前只在 macOS 上开发与验证，Rust 日志核按 macOS 构建，未适配 Windows / Linux。
- **DSH：DeepSeek Harness Desktop 0.3.0-rc.4。** 从 0.3.0-rc.2 开始开发，当前在 0.3.0-rc.4 上验证（用到它的右侧栏 slot、`connection.browserAuth` 与宿主文件路径桥）；其他版本未验证。
- **右侧栏依赖 `dsh-better-sidebar`。** Logcat 页签通过 [DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) 的 `betterSidebar.registerTab` 注册；**没装它时侧栏里看不到 Logcat**（DSH 原生的 `sidebar.right.pane.tab` 槽位在无 better-sidebar 时不渲染）。
- **`adb`**：需要在 `PATH` 里（Android platform-tools，`adb devices` 可用）；插件不内置 adb。
- **Rust 工具链（`cargo`）**：npm 包自带 macOS arm64 的预编译日志核（`crates/logcat-core/target/release/logcat-core`），装 npm 包不需要 Rust；只有从源码安装、或改了 `crates/logcat-core` 才需要本机 `cargo` 编译（`npm run build:core`）。

## 安装

**第一步：先装右侧栏插件 [DSH-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)**（Logcat 页签挂在它的右侧栏上，没装它侧栏看不到 Logcat）：

```
dsh plugin --profile <profile> add dsh-better-sidebar
```

**第二步：再装本插件**（npm，推荐）：

```
dsh plugin --profile <profile> add dsh-logcat-plugin
```

- 包内自带 macOS arm64 预编译日志核；`package.json` 已限定 `os: darwin`、`cpu: arm64`，其他平台安装会报平台不匹配。

开发时可以用 `link:` 方式装在 DSH profile 里（`~/.dsh/profiles/desktop/package.json`）：

```
"dsh-logcat-plugin": "link:/path/to/dsh-logcat-plugin"
```

- 前端改动（`lib/client.js`）：页面刷新即可（宿主按 mtime 重建客户端 bundle）。
- 宿主/核改动（`lib/index.js`、`crates/`）：用 `plugin_manager` 关/开一次 `include:dsh-logcat` 重载，或重启 DSH。

## 设计

### 分层

| 层 | 位置 | 职责 |
|---|---|---|
| 日志核 | `crates/logcat-core/` | Rust 可执行：`devices`（`adb devices -l`）、`stream`（`adb logcat -v threadtime` 流式解析、续行合并、级别/pid 预过滤、`--since` 断点续读）、`clear`；逐行输出 NDJSON。 |
| 宿主 | `lib/index.js` | Cordis 插件：spawn 日志核；注册 `/remote/logcat/{health,devices,connect,clear,reset,file}` 路由与 WS 升级；`requestRejection` 同源鉴权门（复用 DSH 的 connection browserAuth）；按 serial 复用流 hub（同设备多标签共用一条 adb 流）；看门狗与静默重启。 |
| 面板 | `lib/client.js` | 纯 `h()` 手写 React（无 JSX、无构建）：标签、设备、级别、过滤表达式与补全、列设置、虚拟列表、快捷键、导入导出与阅读模式。 |
| 纯逻辑 | `src/features/logcat/` | 从 OpenIDEA（Apache-2.0）移植的过滤/查询等纯函数与协议常量，`npm test` 直接单测。 |

### 数据流

```
手机 adb logcat ──▶ logcat-core ──NDJSON──▶ 宿主 hub(serial) ──WS hello/backfill + lines──▶ 面板虚拟列表
                                                          └─ 路由：devices / connect / reset / clear / file
浏览器拖入 .log ──▶ File.text() ──▶ parseImportedLog ──▶ 只读「阅读模式」页签
```

### 缓存与淘汰

- 每个页签的 `tab.lines` 是完整 raw 缓存，也是过滤与读取的唯一全量来源；上屏行是 raw 经级别/文本过滤后的投影，过滤结果另有一份 `createViewStore` 视图缓存（切页签即重置）。改过滤不会丢掉 raw。
- raw 与阅读模式导入使用同一套口径：**1 MiB 字节预算 + 10000 行上限**，超出从最旧行丢弃（`trimLinesToBytes(truncateLines(lines))`）。
- 虚拟列表只渲染可视窗口（`windowRange`），横向滚动时列头同步。
- 与 Android Studio 的对标、序号/缺口审计、单源 store 等设计讨论与决策记录在 [`docs/log-cache-design.md`](docs/log-cache-design.md)。

### 阅读模式与持久化

- 导入（拖拽或工具栏图标）只解析文本、不连设备；支持插件自身导出、Android Studio 导出（带 Process 列）、`logcat -v threadtime` 三种文本格式。
- 阅读模式页签 `kind = 'reading'`，`title` 为文件名；配置只持久化标签/过滤/级别/列/字号/暂停/跟随与阅读标签的 `sourcePath`，**不存日志行**。刷新/重开面板时通过 `GET /remote/logcat/file?path=<绝对路径>`（仅绝对路径，上限 64 MiB）重读源文件；读不到就移除该页签并提示。
- 面板配置按「会话 + 面板槽位」存 `localStorage`（`dsh-logcat.panel.<sessionId>:slot-<n>`）。
- 「通过 IP 连接」：面板只提交 `host[:port]`，宿主校验后执行 `adb connect`（省略端口默认 5555），成功后自动选中该设备；失败原文回显在弹窗。

### 文档

- [`docs/requirements.md`](docs/requirements.md) — 需求规格（功能需求、验收标准、里程碑）。
- [`docs/sidecar-contract.md`](docs/sidecar-contract.md) — 宿主 ↔ 日志核 ↔ 面板契约（HTTP 路由、WS 帧、错误码）。
- [`docs/log-cache-design.md`](docs/log-cache-design.md) — 日志缓存系统设计（AS 源码取证、取舍与决策）。
- [`docs/data-source-decision.md`](docs/data-source-decision.md) — 数据源与宿主层安全模型决策记录。
- [`docs/m0-spike-report.md`](docs/m0-spike-report.md) — M0 通道 spike 报告：插件注册 HTTP 路由 + WebSocket 升级。

## 构建与测试

```sh
# Rust 日志核（装了 Rust 才需要；仓库不提交 target/）
cargo build --release --manifest-path crates/logcat-core/Cargo.toml

# 面板纯函数单测（过滤解析 / 匹配 / 补全）
npm test

# 宿主通道 harness（路由 / 鉴权 / WS 帧 / 热重载，无需 adb 与真机）
node test/m0-harness.mjs

# 真机模拟测试（真机 + 真 adb server + 真 logcat-core，走插件真实 HTTP / WebSocket 路由）
# 前提：adb 在 PATH、station 在线（默认 serial 192.168.3.102:5555，可用 LOGCAT_TEST_SERIAL 覆盖）、
#       logcat-core 已构建。注意：会 SIGSTOP / SIGKILL 真实 adb server、短暂断连再重连设备，
#       请串行执行并先持设备锁（device-lock station3）。
npm run test:device

# 工作流校验
./agent-workflow/check_workflow.sh
```

真机模拟用例（`test/real-device-sim.mjs`，断言的是可观察结果——收到的日志行、adb server pid、设备状态、reset 响应、cleared 帧）：
- **S1 基线**：在线设备刷新 → 跳过 `adb connect`、不重启 adb server、pid 不变，流重置后继续收行；
- **S2 链路断**：`adb disconnect` 后刷新 → 自动 `adb connect` 拉回并继续收行；
- **S3 adb server 卡死**：`SIGSTOP` 5037 的 adb server → `adb devices` 无响应 → 刷新 → 3 秒探针超时 → `SIGKILL` 旧 server + `adb start-server` → `adbRestarted:true`、pid 变化 → 自动 connect → 继续收行；
- **S4 异常态（模拟）**：本机起一个「TCP 可达但不是 adb」的监听端口 → `adb connect` 失败但 TCP 探针可达 → 刷新 → 判定 adb server 异常并重启（`adbRestarted:true`）→ 重试 connect 仍失败（符合预期）→ 恢复 station 后刷新 → 继续收行。

## 发版

- 正式版发布 = `npm publish`。npm 包由 `package.json` 的 `files` 白名单决定（实测 19 个文件：`lib/`、6 个运行时 JS、`crates/logcat-core`、`icon.svg`、`cordis.patch.yml`、`README.md`、`CHANGELOG.md`、`NOTICE`，以及 npm 自动带入的 `package.json` 与 `LICENSE`），不含 `agent-workflow/`、`docs/`、`assets/`、`test/` 等开发资料。
- `git tag` 在 GitHub 上自动生成的 Source code zip 是 tag 所在 commit 的**全树**（无法裁剪）。要挂一份干净源码到 GitHub Release，用 `release:src` 按同一份白名单打 zip：

```sh
npm run release:src
# → dist/dsh-logcat-plugin-<version>-src.zip（与 npm 包同一份 files 白名单，含预编译 logcat-core）

gh release create vX.Y.Z dist/dsh-logcat-plugin-X.Y.Z-src.zip \
  --title "vX.Y.Z" --notes-file <release notes.md>
```

`release:src` 用 `npm pack --dry-run --json` 取真实白名单、再用系统 `zip` 打包（macOS 自带）；`--out <path>` 可改输出路径，`--dry-run` 只列清单。正常发版顺序：`npm test` → bump `package.json` + `CHANGELOG.md` → commit + annotated tag → `git push origin main vX.Y.Z` → `npm publish --access public`（2FA 见 npm 的 Security Key 页）→ `gh release create … zip`。

## 已知问题 / 排障

- **面板报 `[device_not_found]`**：Wi-Fi adb 掉线，`adb devices` 里没有该设备。点「重置」或等 15 秒自动重试（会先 `adb connect host:port`）；USB 设备检查线缆与 `adb devices`。
- **「通过 IP 连接」连不上**：确认手机与电脑在同一局域网、手机已开启「无线调试」（或先用 USB 执行 `adb tcpip 5555`）；弹窗会原样显示 `adb connect` 的失败原因（例如 `Connection refused` / `No route to host`）。
- **日志不刷新但设备在线**：设备安静（息屏/无 app 打日志）时不会有新行；确认面板顶部显示「在线」，可点「刷新」（`⌃⌘R`）重读缓冲，或按空格恢复后合并新行。
- **面板报「设备列表读取失败：请求超时（8 秒）」/「重置 logcat：adb connect … timed out after 4000ms」**：adb server 卡死（常见于 USB 读线程阻塞时 `adb devices` 不返回）。点「刷新」（`⌃⌘R`）触发自愈：3 秒探针发现不回包或 daemon 级错误 → `lsof` 找到 5037 的监听、`ps` 确认是 `adb` → `SIGKILL` → `adb start-server`（8 秒）→ 复验后照常 devices / adb connect → 重启 logcat 流；成功后 toast 显示「adb server 异常，已自动重启并刷新 logcat」。不会误杀非 adb 的 5037 监听；`adb` 不存在时不做自愈。手动等价操作：`kill -9 $(lsof -nP -iTCP:5037 -sTCP:LISTEN -t); adb start-server`（不要用会卡死的 `adb kill-server`）。
- **adb 掉线后刷新也收不到日志（面板「在线」但空、`adb connect` 立即回 `No route to host`）**：station 与 adb 的链路断过后，adb server 会进入异常态——`adb devices` 仍正常回包（3 秒探针看不出来），但 `adb connect` 对其实可达的设备立即报 `No route to host`。点「刷新」时宿主会做纯 TCP 探针（`node:net`，不握手）：TCP 端口可达 → 判定 adb server 异常 → `lsof` 找 5037 监听、确认是 `adb` → `SIGKILL` → `adb start-server` → 重试 `adb connect` → 重启 logcat 流，成功后 toast「adb server 异常，已自动重启并刷新 logcat」；若一轮重启后重试仍失败（真机曾出现重启后第一次 connect 仍 `No route to host`）会继续「清理 → 重启 → 重连」，最多 3 轮、轮间等 0.5 秒，仍失败才如实返回 `connected[].ok:false`；TCP 也不可达（设备真掉线）则不动 adb server。手动等价：`kill -9 $(lsof -nP -iTCP:5037 -sTCP:LISTEN -t); adb start-server; adb connect <host:port>`。
- **改了 `crates/logcat-core` 但面板行为没变 / Process 列全空**：宿主 spawn 的是 `crates/logcat-core/target/release/logcat-core` 预编译二进制，改核源码后必须 `npm run build:core`（或 `cargo build --release`）重编，再刷新页面重开流；只改源码不重编不会生效。
- **`⌘R` 没反应**：见上文 DSH 快捷键占用说明，用 `⌃⌘R` 或改 keybindings。
- **改完 `lib/index.js` 不生效**：需要重载插件（`plugin_manager` 关/开）或重启宿主，页面刷新只更新前端。

## 状态

- [x] Rust 日志核（devices / stream / clear，真机 ~50k 行/s 压测）
- [x] 宿主路由 + WS 转发 + 鉴权门 + 静默重启/看门狗
- [x] 面板 UI：多标签、过滤表达式与补全、列设置、虚拟列表、快捷键、刷新/掉线自愈
- [x] 导入 / 导出日志与只读阅读模式（刷新后按 `sourcePath` 重读源文件，文件不在就移除页签）
- [x] 通过 IP 连接 ADB 设备
- 限制：仅 macOS（见上文「环境与版本」）；仅 Android 日志源；`⌘F` 聚焦过滤框（过滤即搜索，没有会话内全文搜索）；不支持 iOS 等其他日志源。

## License

MIT（`src/features/logcat/` 部分逻辑源自 OpenIDEA，Apache-2.0，见 `NOTICE`）。

# dsh-logcat-plugin

把 Android Logcat 作为面板集成进 DeepSeek Harness（DSH）的插件：Rust 日志核 + Node 宿主 + WebView 面板。

面板对标 Android Studio 的 Logcat：设备切换、级别过滤、AS 同形过滤表达式、多标签、暂停/跟随/重置、虚拟列表实时滚动。

## 功能

- **实时日志流**：`adb logcat -v threadtime` 流式解析，WebSocket 推送；断线自动重连，网络设备（`host:port`）掉线自动 `adb connect` 自愈。
- **设备接入**：下拉自动列出 `adb devices -l` 的设备；末行「＋ 通过 IP 连接…」打开弹窗输入 `ip` 或 `ip:port`（省略端口默认 5555），由宿主执行 `adb connect`，成功后自动切到该设备、失败在弹窗内显示 adb 原文。
- **选中复制**：日志行与表头文字都可用鼠标选中，`Ctrl/Cmd+C` 复制（虚拟列表内跨行可连续选中）。被列宽缩略的 Tag/Process 格子选中复制时自动还原为**原文**（整格被选中时）。
- **悬停提示（仅显示不全时）**：hover 被截断/裁切的 Tag/Process/时间/PID-TID 格子约 0.12s 弹出自定义浮层（Tag/Process 显示完整原文，时间显示完整时间戳，PID-TID 显示完整 `25689-25740`；显示完整的格子不弹提示；不用浏览器原生 title 的 0.5s 延迟；溢出面板底部自动上翻）。
- **多标签**：同一会话多个标签各自独立设备/级别/过滤/暂停/跟随；双击或右键重命名。
- **过滤表达式**：裸词匹配 Tag/进程/消息/PID；支持 `tag:` `process:`（旧别名 `package:`/`app:`）`message:` `pid:` `level:`、`-` 排除、引号包空格；输入时自动补全。
- **显示列**：Time / PID-TID / Tag / Process / Level / Message 可勾选，表头可开关；列头英文、配置随会话持久化。
- **暂停 / 跟随 / 清空 / 刷新**：通过暂停按钮或空格切换暂停（点击日志内容不暂停）；后台照常收行、恢复时合并；跟随与滚动联动（翻离底停止、翻回底恢复）；刷新按钮在设备下拉框右侧，是「环形弧 + 播放三角」的图标（对齐 AS / JetBrains 的 Restart 动作，仅图标、tooltip 注明 `⌃⌘R`）：点击后先查一次 adb 设备状态——adb 在线就跳过 `adb connect`，只刷新 logcat（清空并从设备缓冲从头重读）；adb 掉线（`offline`/`unauthorized`/不在列表）才先 `adb connect` 再刷新（USB 设备没有 adb connect 这一步，由 adb 重新枚举 + 15 秒自动重试恢复）。它也是唯一的刷新类按钮——原行 1 的「刷新设备列表」↻ 已移除（刷新内部会 `loadDevices()` 刷新设备列表；窗口回焦、流就绪、15 秒自动重试、IP 连接后也会自动刷新设备列表）。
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
  | `⌘+` / `⌘-` | 调整日志字号（7–20），所有列宽随字号同步缩放 |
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

## 安装

插件以 `link:` 方式装在 DSH profile 里（`~/.dsh/profiles/desktop/package.json`）：

```
"dsh-logcat-plugin": "link:/path/to/dsh-logcat-plugin"
```

- 前端改动（`lib/client.js`）：页面刷新即可（宿主按 mtime 重建客户端 bundle）。
- 宿主/核改动（`lib/index.js`、`crates/`）：用 `plugin_manager` 关/开一次 `include:dsh-logcat` 重载，或重启 DSH。

## 架构

- `crates/logcat-core/` — Rust 日志核：`devices`（`adb devices -l`）、`stream`（`adb logcat -v threadtime` 流式解析、续行合并、级别/pid 预过滤、`--since` 断点续读）、`clear`；逐行输出 NDJSON。
- `lib/index.js` — 宿主：spawn 日志核、注册 `/remote/logcat/{health,devices,connect,clear,reset,file}` 路由与 WS 转发、`requestRejection` 鉴权门、按 serial 复用流 hub、看门狗与静默重启。
- `lib/client.js` — 面板：纯 `h()` 手写 React（无 JSX、无构建），设备/级别/过滤/列/虚拟列表/快捷键。
- `src/features/logcat/` — 从 OpenIDEA（Apache-2.0）移植的纯逻辑与协议常量。
- `docs/sidecar-contract.md` — 宿主 ↔ 核 ↔ 面板的契约（HTTP 路由、WS 帧、错误码）。

数据流：

```
手机 adb logcat ──▶ logcat-core ──NDJSON──▶ 宿主 hub ──WS lines/hello──▶ 面板虚拟列表
```

## 构建与测试

```sh
# Rust 日志核（装了 Rust 才需要；仓库不提交 target/）
cargo build --release --manifest-path crates/logcat-core/Cargo.toml

# 面板纯函数单测（过滤解析 / 匹配 / 补全）
npm test

# 宿主通道 harness（路由 / 鉴权 / WS 帧 / 热重载，无需 adb 与真机）
node test/m0-harness.mjs

# 工作流校验
./agent-workflow/check_workflow.sh
```

## 已知问题 / 排障

- **面板报 `[device_not_found]`**：Wi-Fi adb 掉线，`adb devices` 里没有该设备。点「重置」或等 15 秒自动重试（会先 `adb connect host:port`）；USB 设备检查线缆与 `adb devices`。
- **「通过 IP 连接」连不上**：确认手机与电脑在同一局域网、手机已开启「无线调试」（或先用 USB 执行 `adb tcpip 5555`）；弹窗会原样显示 `adb connect` 的失败原因（例如 `Connection refused` / `No route to host`）。
- **日志不刷新但设备在线**：设备安静（息屏/无 app 打日志）时不会有新行；看面板状态与设备状态是否分开显示，必要时重置。
- **改了 `crates/logcat-core` 但面板行为没变 / Process 列全空**：宿主 spawn 的是 `crates/logcat-core/target/release/logcat-core` 预编译二进制，改核源码后必须 `npm run build:core`（或 `cargo build --release`）重编，再刷新页面重开流；只改源码不重编不会生效。
- **`⌘R` 没反应**：见上文 DSH 快捷键占用说明，用 `⌃⌘R` 或改 keybindings。
- **改完 `lib/index.js` 不生效**：需要重载插件（`plugin_manager` 关/开）或重启宿主，页面刷新只更新前端。

## 状态

- [x] Rust 日志核（devices / stream / clear，真机 ~50k 行/s 压测）
- [x] 宿主路由 + WS 转发 + 鉴权门 + 静默重启/看门狗
- [x] 面板 UI：多标签、过滤表达式与补全、列设置、虚拟列表、快捷键、重置/掉线自愈
- [ ] 会话内搜索（`⌘F` 目前聚焦过滤框，非全文搜索）
- [ ] iOS / 其他日志源

## License

MIT（`src/features/logcat/` 部分逻辑源自 OpenIDEA，Apache-2.0，见 `NOTICE`）。

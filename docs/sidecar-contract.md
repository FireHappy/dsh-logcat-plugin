# Sidecar 契约 v1（Rust 日志核 ↔ Node 宿主 ↔ 面板）

> 状态：草案（2026-12-12），随 M0 通道 spike 定稿。
> 适用：DSH 插件形态与独立形态（Node 服务 + 浏览器页）共用同一份契约；两种形态只差「路由挂在哪」。

## 1. 进程模型

- 宿主 `child_process.spawn('logcat-core', [...])`，**不使用 shell**（路径含空格安全）。
- `stdout`：NDJSON，一行一个 JSON 帧（见 §3），**只放协议数据**。
- `stderr`：人类可读诊断（adb 原始输出、错误），宿主只记日志不解析。
- 核退出码：`0` 正常（收到 SIGTERM）；`2` adb 不可用；`3` 设备异常；其他非零 = 内部错误。
- 宿主退出 / 面板全关（refcount=0）→ 先 `SIGTERM`，5s 未退 `SIGKILL`，并 `adb kill-server` 不主动做（多会话共享）。

## 2. 启动参数

| 场景 | 命令 |
|---|---|
| 设备列表 | `logcat-core devices` → 输出 `{:type:"devices", ...}` 后退出 |
| 日志流 | `logcat-core stream --serial <S> [--level <L>] [--pid <P>]` → 常驻，持续输出 |
| 清空缓冲 | `logcat-core clear --serial <S>` → 发 `adb logcat -b all -c` 后退出 |

`--level` 是**服务端预过滤**（只收 ≥L 的行，减少传输量），V1 只做 `V|D|I|W|E|F`；`--pid` 同理。语义过滤（tag/正则/排除）在面板侧做，切过滤不重启流。

## 3. 帧格式（NDJSON，每行一个对象）

### 3.1 `lines`：日志批（流主帧）

```json
{"type":"lines","streamId":"s1","seq":10234,"lines":[{"t":"12-12 15:30:01.123","pid":1234,"tid":1235,"level":"I","tag":"ActivityManager","msg":"Displayed ..."}],"dropped":0}
```

- 批量发送：宿主每 **~50ms 或累计 500 行** flush 一帧，控制帧开销；单帧上限 1000 行。
- `seq`：该流内单调递增的**最后一行序号**，从 1 开始；面板据此检测缺口（`seq` 跳变 = 丢弃/断流）。
- `dropped`：宿主因背压丢弃的行数（累计值，非增量），面板显示「已丢弃 N 行」。
- `t`：threadtime 原始时间戳文本（`MM-DD HH:MM:SS.mmm`），不做时区换算，面板按文本排序/显示。
- `msg`：**已合并续行**。threadtime 输出里无时间戳前缀的堆栈续行由核并入上一条的 `msg`（`\n` 分隔），保证「一行 = 一条日志」。V1 不做结构化成 {@link}。
- `level`：`V|D|I|W|E|F|S|A` 单字符（`S` 静默、`A` assert，透传 adb 的字母）。
- 主缓冲区默认 `-b main`；`-b all` 作为开关留到 V2。

### 3.2 `devices`

```json
{"type":"devices","adb":{"path":"/usr/local/bin/adb","version":"1.0.41"},"list":[{"serial":"R3CT9012ABC","state":"device","model":"Rokid Station 3"}]}
```

`state`：`device | offline | unauthorized | bootloader | recovery`。`model` 由 `adb -s <S> shell getprop ro.product.model` 补，失败置空（不阻塞列表）。
adb 不可用：`{"type":"error","code":"adb_missing","message":"adb not found in PATH"}`，退出码 2。

### 3.3 `status`：流状态机

```json
{"type":"status","streamId":"s1","state":"streaming"}
```

`state`：`connecting → streaming → stopped`，异常时 `error`（附 `code`/`message`）。断连重试由宿主做：1s/2s/4s/8s 退避，最多 5 次，之后 `error` 等待手动重连。

### 3.4 `error`

```json
{"type":"error","code":"unexpected_eof","message":"adb logcat exited 1","streamId":"s1"}
```

错误码（冻结，新增只追加）：

| code | 场景 |
|---|---|
| `adb_missing` | PATH 里没有 adb（V1 不内置、不下载） |
| `adb_start_failed` | adb 进程起不来 |
| `device_not_found` | serial 不在 `adb devices` |
| `device_offline` | 设备掉线 |
| `device_unauthorized` | 未授权 USB 调试 |
| `stream_already_running` | 同 serial 已有流（宿主返回已有 streamId，幂等） |
| `unexpected_eof` | 流进程意外退出 |
| `core_missing` | 找不到 Rust 核二进制（M1 `devices`/`stream` 子进程 spawn ENOENT） |
| `core_failed` | Rust 核进程非零退出或输出不可解析（M1） |
| `bad_request` | 参数非法 |

### 3.5 心跳

宿主每 30s 向核发 `SIGUSR1`？**不做**——V1 用「最后一个 `lines` 帧超 5s 且进程仍活」判活性即可，核不实现自定义信号。

## 4. 宿主 HTTP 路由（插件注册 / 独立版本地服务同一套）

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/remote/logcat/devices` | — | `{ok:true, adb, devices:[…]}` |
| POST | `/remote/logcat/start` | `{serial, level?}` | **M1 预留**：由 WS `?serial=` 升级自动起流，此路由未注册（V2 补） |
| POST | `/remote/logcat/stop` | `{streamId \| serial}` | **M1 预留**：随 WS 最后一个订阅者断开自动停（V2 补显式停止） |
| POST | `/remote/logcat/clear` | `{streamId?}` | `{ok:true}`（清尾缓冲并广播 `{"type":"cleared"}`，不动设备） |
| POST | `/remote/logcat/reset` | `{serial?}` | `{ok:true, connected:[{serial,ok,skipped?,message}], reset:[serial…]}`（网络设备先查一次 adb 状态：`state='device'` 则跳过 `adb connect` 并在条目标 `skipped:true`，掉线才 `adb connect`；读不到状态时照旧 `adb connect`。清空宿主尾缓冲并广播 `cleared`，重启核且**不带** `--since`：从设备缓冲从头重读；对齐 AS 的 Restart logcat；缺省对全部活动流重置） |
| GET | `/remote/logcat/health` | — | `{ok:true, version, streams:[{streamId,serial,state,seq}]}` |
| GET | `/remote/logcat/file?path=<绝对路径>` | — | `{ok:true, name, text}`（按绝对路径读回本地日志文件：阅读模式只读页签刷新后重读源文件用；上限 64 MiB） |

错误统一 `{ok:false, code, message}`，HTTP 状态码：`400 bad_request` / `400 bad_path`（file 的 path 非绝对路径）/ `404 stream_not_found`（clear 未知 streamId）/ `404 file_not_found`（file 路径不存在或不是文件）/ `409 stream_exists` / `413 file_too_large`（file 超过 64 MiB）/ `503 core_missing|core_failed`（devices 失败）。

## 5. 面板 WebSocket

`GET /remote/logcat/stream?serial=<S>&from=<seq?>`（M1 实现用 `serial`；`streamId` 由服务端分配，`from` 预留给 V2 增量补齐）。

- **鉴权（DSH 插件形态）**：HTTP 路由与 WS 升级共用**同一道 admission**：
  `ctx.connection.requestRejection(req)` 返回 `undefined` = 放行；返回 `401` / `403`
  （或其他非 `undefined` 值）= 拒绝。HTTP 回对应状态码 + JSON
  `{ok:false, code, message}`（`401 unauthorized` / `403 forbidden`）；WS 升级直接
  `socket.destroy()`，不返回 101。插件 `inject = ['webServer', 'connection']`，
  `connection` 由宿主保证就绪；实现见 `lib/index.js` 的 `admitRequest`。
- **回退（仅当没有可用的 `connection.requestRejection`）**：只接受 Host 为
  `127.0.0.1` / `localhost` 的请求，其余（含缺 Host）拒绝。**回退 ≠ 等价鉴权**：
  它只挡 Host 伪造（DNS rebinding），不校验登录态 / Cookie；headless 或独立组合
  必须自行补鉴权，不能把回退当安全边界。无 `connection` 时插件会在启动日志里 warn。
- **独立版（未实现）**：V1 不引入 token，校验 `Host` 为 `127.0.0.1:<port>`。
- 连接后先收 `hello`：`{"type":"hello","contract":"v1","streamId":"s1","latestSeq":12345,"backfill":[{"t":…}]}`——`backfill` 为最近 ≤2000 行（宿主尾缓冲，用于晚加入/重连补齐）；`from` 给定则从 `seq>from` 开始，缺省从尾缓冲末尾开始。
- 之后只收 `lines` / `status` / `error` 帧；面板发 `{"type":"pause"}` 不需要（暂停是面板侧行为）。
- 慢消费者：`ws.bufferedAmount > 4MB` 时宿主丢弃最旧行、`dropped` 累加，帧里带出；面板提示「已丢弃 N 行」。

## 6. 状态归属（硬化决策）

| 状态 | 归属 | 生命周期 |
|---|---|---|
| adb 子进程 / 上游流 | 宿主 LogcatHub，按 serial 单例 | 该 serial 最后一个订阅者离开才停 |
| 尾缓冲 2000 行 | 宿主（每流一份） | 随流生命周期 |
| 面板历史 10 万行环形缓冲 | **面板**（内存 ~30MB 上限） | 面板卸载即释放；暂停只停渲染 |
| 过滤串 / 滚动位置 | 面板 | 面板内持久化（localStorage 可选 V2） |
| 掉线状态 | 宿主 → `status` 帧广播 | 重连成功自动续流 |

## 7. 版本与兼容

- 契约版本 `v1` 写在 `hello.contract`；核与宿主**同仓同发**，V1 不做跨版本兼容，版本不符直接报 `error`。
- 字段只增不改；删除/改义必须升 `v2` 并保底。

## 8. 待定（M0/S 级）

- `-b all` 多缓冲区开关；`--pid` 由面板传还是宿主解析过滤。
- 50k 行/s 下 NDJSON 的 JSON.parse 开销实测（必要时改列式/二进制或 `msg` 懒解析）。
- 多设备并行流的多路复用（V2 fanout 时再定）。
- 独立版端口发现（固定 7317 / 随机端口 + 打印 URL）。

# Android Logcat 数据源决策记录

> 数据源与采集/解析边界、性能口径、宿主层安全模型。协议帧格式以 [sidecar-contract.md](sidecar-contract.md) 为准，本文件只记决策与边界，不重复协议字段。

## 1. 数据源终选

- **Rust 解析 core + Node 插件侧做宿主/传输**：Rust 只负责 adb 交互、threadtime 解析、
  批量 flush 与背压；Node（DSH 插件）负责路由、会话、尾缓冲与面板 fanout。
  核可独立压测，宿主可换壳（插件形态 ↔ 独立本地服务）。
- **进程外 CLI，而不是库内嵌**：`logcat-core devices | stream | clear`，
  `stdout` 只放 JSON 事件流、`stderr` 只放人类可读诊断；宿主用 `spawn`（不经 shell）管理生命周期。
- **性能口径**：用吞吐（MB/s）与端到端延迟（设备产生一行 → 面板可见）衡量，
  **不用堆内存占用做达标指标**；内存只保留上限护栏（30 分钟连续运行 < 300MB）。

## 2. 终端读取层：不可信输入

- adb 输出、设备数据、管道数据一律按**不可信**处理：长度、编码、截断、半包都可能是
  故障或攻击面。
- **边读边解析**：按固定窗口（缓冲块）切割 NDJSON / threadtime 行，不整块缓冲整段输出；
  单行超长要截断并标记，不能让一行日志撑爆内存。
- **每流状态机 + 包边界检测**：识别 `--------- beginning of ...`、新时间戳、新 PID 等
  边界；截断或新包出现后从下一条完整行恢复，不把上一条的残尾拼进下一条。
- **解析失败不拖垮核**：单行/单帧解析失败 → 丢该帧并报 `error` 帧，继续读后续数据；
  区分「可恢复坏行」与「上游协议根本不可读」。

## 3. 日志语义兜底

- **尾缓冲 + 增量续读**：宿主为每个 serial 保留最近 2000 行尾缓冲供 `hello.backfill`；
  流恢复时按契约用 `--since <last time>`（核映射到 `adb logcat -T`）续读，断点之前的
  历史交给设备端 logd 缓冲。
- **默认过滤在服务端**：生产默认按级别（`--level`）、可选按 `--pid` 预过滤，减少传输量；
  tag/正则/排除等语义过滤放面板侧，切过滤不重启流。
- **buffer 清空只由用户显式触发**：`adb logcat -c` 有破坏性，插件不自动清；清空只清宿主
  尾缓冲并通知面板清 UI。
- **上游停死要提示重连**：发送端静默超过阈值（无数据、进程未退出）→ 状态机置异常并提示
  「adb 可能已断开，请重连」，不无限等。

## 4. 性能口径与观测

- 吞吐按「设备行速率 × 平均行宽」折算 MB/s；端到端延迟从 `t` 时间戳到面板渲染完成采样。
- `health` 暴露活动流 `streamId` / `serial` / `state` / `seq`；流 hub 内部记录累计丢弃行数
  `dropped`、重启次数与最近收行时间，供排障与压测取证。压测结论只认可复跑的采样数据，
  不拿单次感觉当结论。
- 50k 行/s 下 NDJSON `JSON.parse` 开销、背压丢行策略见 [sidecar-contract.md §8](sidecar-contract.md#8-待定)。

## 5. 宿主层安全模型

- **统一 admission**：HTTP 路由（`/remote/logcat/health` 等）与 WS 升级（`/remote/logcat/stream`）
  共用同一道门，避免"HTTP 有鉴权、WS 忘了"的经典漏洞。
- **优先宿主鉴权**：调 `ctx.connection.requestRejection(req)`，
  `undefined` = 放行，非 `undefined`（`401`/`403`）= 拒绝。HTTP 返回对应状态 + JSON
  `{ok:false, code, message}`；WS 直接关闭连接、不返回 101。插件声明
  `inject = ['webServer', 'connection']`，由宿主保证 `connection` 就绪。
- **回退规则**：只有拿不到可用的 `connection.requestRejection`（旧宿主 / 直接调用 / 非函数对象）时，
  才回退到 Host 回环白名单（`127.0.0.1` / `localhost`，缺 Host 拒绝）。**回退 ≠ 等价鉴权**：
  它只挡 DNS rebinding 形态的 Host 伪造，不校验登录态/Cookie；headless 或独立组合
  必须自行补鉴权，不能把回退当安全边界。回退生效时插件会打 warn 日志。
- **桌面窗口 Origin 例外**：dsh-desktop 内部页面发 `Origin: dsh-app://…` 且 Host 为本机回环名时，宿主的同源校验可能返回 403；`admitRequest` 单独放行该形态（该 Origin 不可被普通网页伪造且 Host 仍限制回环），其他 403 仍拒绝。
- **失败关闭**：`requestRejection` 抛异常按拒绝处理（403），不因鉴权后端故障放行。
- 与 [sidecar-contract.md §5](sidecar-contract.md#5-面板-websocket) 的同一规则交叉引用；
  实现位置 `lib/index.js` 的 `admitRequest`，覆盖用例见 `test/m0-harness.mjs`。

## 6. 与 sidecar-contract 的关系

| 文件 | 管什么 | 不管什么 |
|---|---|---|
| `docs/sidecar-contract.md` | Rust 核 ↔ Node 宿主 ↔ 面板的协议：帧字段、端点、背压、版本兼容、宿主接入 API | 数据源选型、终端解析策略、宿主安全决策 |
| 本文件 | 数据源与采集/解析决策、性能口径、宿主层安全模型 | 帧字段细节（不重复抄协议） |

两者冲突时：协议字段以 sidecar-contract 为准；安全模型以本文件 §5 为准并回写契约 §5。

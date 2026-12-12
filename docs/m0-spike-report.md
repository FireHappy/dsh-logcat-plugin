# M0 通道 spike 报告：插件注册 HTTP 路由 + WebSocket 升级

- 日期：2026-12-12
- 任务：DEV-001 / 共享任务 task-1（实现者 spike-impl）
- 结论：**本机可验证范围内通道成立**——插件用 `ctx.webServer.register` 注册
  `GET /remote/logcat/health`、用 `ctx.webServer.registerUpgrade` 注册
  `WS /remote/logcat/stream`，真实 `node:http` 上完成 101 握手并收到
  `hello` + 200 行/帧的假日志。真实 DSH 宿主内装载（需装插件并重启）**未验证**，
  见 §6。

## 1. 结论

1. DSH 宿主服务名是 `webServer`，两个 API 与任务给的证据**完全一致**，无冲突：
   - `ctx.webServer.register(route)`：`route = { kind: 'exact' | 'prefix', path, handler(req, res) }`，返回 disposer；重复 `(kind, path)` 抛错。
   - `ctx.webServer.registerUpgrade(route)`：`route = { path, handler(req, socket: Duplex, head: Buffer) }`，返回 disposer；只按 pathname 精确匹配，重复 path 抛错；没有匹配的升级请求由宿主 `socket.destroy()`。
2. `ws` 的用法也被真实插件证实：`import { WebSocket, WebSocketServer } from 'ws'` +
   `new WebSocketServer({ noServer: true })` + `wss.handleUpgrade(req, socket, head, cb)`。
3. 本地 harness：`node test/m0-harness.mjs` → **19 PASS / 0 FAIL，退出码 0**。
4. 额外用官方 `ws` 客户端做了一次独立冒烟（非仓库内文件，见 §5.4），同样拿到
   101、`hello` 与首帧 200 行。

## 2. 交付物

| 文件 | 说明 |
|---|---|
| `package.json` | 新增 `dependencies: { "ws": "^8.23.2" }`（npm install ws@^8.18.0 解析后的实际落盘版本） |
| `package-lock.json` | `npm install` 生成（锁定 8.23.2） |
| `lib/index.js` | ESM cordis 插件：导出 `name` / `inject` / `apply` / `default`；health 路由 + stream 升级路由 + hello/假日志/ping-pong + Host 校验 |
| `test/m0-harness.mjs` | 零第三方依赖 harness（客户端只用 node 内置模块；服务端用插件自己 import 的 `ws`） |
| `docs/m0-spike-report.md` | 本报告 |

未改动：`docs/requirements.md`、`docs/sidecar-contract.md`、`agent-workflow/tasks/**`。
未执行：`git commit` / `push` / 安装到 profile / 重启 DSH。

## 3. 证据（file:line）

### 3.1 profile 内真实插件 `dsh-better-sidebar` 0.32.1

文件：`/Users/chenlin/.dsh/profiles/desktop/node_modules/dsh-better-sidebar/lib/index.js`

- `:3` 依赖导入：`import { WebSocket, WebSocketServer } from "ws";`
- `:3690-3695` 普通路由（prefix 形态）：

  ```js
  function registerBundleRoute(ctx, fence) {
  	return ctx.webServer.register({
  		kind: "prefix",
  		path: "/sidebar/bundle",
  		handler: createBundleRouteHandler(fence)
  	});
  }
  ```

- `:10054` 鉴权 fence（契约 §5 提到的宿主鉴权入口）：

  ```js
  const fence = (req) => ctx.connection.requestRejection(req) === void 0;
  ```

- `:10473-10485` WebSocket 升级注册（另两条同形：`:10487` fs-watch、`:10504` sidechat）：

  ```js
  ctx.effect(() => ctx.webServer.registerUpgrade({
  	path: "/sidebar/ws/agent-opens",
  	handler: (req, socket, head) => {
  		if (!fence(req)) {
  			socket.destroy();
  			return;
  		}
  		agentOpenWss.handleUpgrade(req, socket, head, (ws) => {
  			attachAgentOpen(agentOpenRegistry, ws, req);
  		});
  	}
  }), "dsh-better-sidebar: agent-opens push WebSocket");
  ```

- `:10628` 导出形状：`export { Config, FS_TREES_MAX_PATHS, apply, contentDispositionOf, inject, mediaTypeForPath, name };`
- `package.json:138`：`"ws": "^8.18.0"`（dependencies）

### 3.2 `dsh-plugin-memory`（可选注入 webServer 的写法）

文件：`/Users/chenlin/.dsh/profiles/desktop/node_modules/dsh-plugin-memory/lib/index.js`

- `:749-750`：

  ```js
  ctx.inject(['webServer'], (webCtx) => {
    const disposeRoute = webCtx.webServer.register({
      kind: 'exact',
      path: CONFIG_ROUTE_PATH,
      ...
  ```

证明 `kind: 'exact'` 是真实用法、`ctx.inject(['webServer'], cb)` 也可行。
本实现取 better-sidebar 的顶层 `inject = ['webServer']` 形状，报告末尾 §6 记录
headless 边界。

### 3.3 宿主实现（DSH 应用包）

文件：`/Applications/DeepSeek Harness.app/Contents/Resources/app.asar`
（asar 是归档文件，不能 `cd`；用 `grep -a -b -o` 定位字节偏移，再 `dd` 取上下文。）

定位命令：

```sh
cd "/Applications/DeepSeek Harness.app/Contents/Resources"
grep -a -b -o "class WebServer" app.asar
grep -a -b -o "register(route: WebRoute | WebResourceRoute)" app.asar
grep -a -b -o "registerUpgrade(route: WebUpgradeRoute)" app.asar
grep -a -b -o "export type WebRouteKind" app.asar
grep -a -b -o "this.upgrades.get(new URL" app.asar
```

得到偏移：`class WebServer`=103169067、`register(route...)`=103173309、
`registerUpgrade(route...)`=103173909、`export type WebRouteKind`=103156100、
升级分发=103122873。取上下文：

```sh
dd if=app.asar bs=1 skip=103173200 count=1900 | tr -d '\000' | fold -w 200
```

关键源码（摘自上述偏移）：

```ts
/** Route match kind: 'exact' matches the pathname verbatim; 'prefix' p matches p and p/<anything>. */
export type WebRouteKind = 'exact' | 'prefix'

export interface WebRoute {
  kind: WebRouteKind
  /** Absolute pathname, no trailing slash. */
  path: string
  /** Owns the full response lifecycle (may hold the response open, e.g. SSE). */
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

export interface WebUpgradeRoute {
  /** Absolute pathname, no trailing slash. */
  path: string
  /** Owns protocol negotiation and the upgraded socket after dispatch. */
  handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>
}
```

```ts
export class WebServer extends Service {
  private readonly exact = new Map<string, WebRoute | WebResourceRoute>()
  private readonly prefixes = new Map<string, WebRoute | WebResourceRoute>()
  private readonly upgrades = new Map<string, WebUpgradeRoute>()

  register(route: WebRoute | WebResourceRoute): () => void {
    const table = route.kind === 'exact' ? this.exact : this.prefixes
    if (table.has(route.path)) {
      throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
    }
    table.set(route.path, route)
    return () => { table.delete(route.path) }
  }

  registerUpgrade(route: WebUpgradeRoute): () => void {
    if (this.upgrades.has(route.path)) {
      throw new Error(`webserver: duplicate upgrade route "${route.path}"`)
    }
    this.upgrades.set(route.path, route)
    return () => { this.upgrades.delete(route.path) }
  }
```

升级分发（`[Service.init]` 内，偏移 103122873 附近）确认了「只按 pathname 匹配、
无路由即 destroy」：

```ts
this.server.on('upgrade', (req, socket, head) => {
  ...
  route = this.upgrades.get(new URL(req.url ?? '/', 'http://x').pathname)
  ...
  if (route === undefined) {
    socket.destroy()
    return
  }
  this.upgradedSockets.add(socket)
  Promise.resolve(route.handler(req, socket, head)).catch((error) => { ... socket.destroy() })
})
```

注：app.asar 内该源码出现两份（另有 `class WebServer` 约 118M 偏移处），是应用
打包副本，签名一致；本报告引的是 103M 处一份。

### 3.4 `ws` 依赖

```text
$ npm install --save ws@^8.18.0 --no-audit --no-fund
added 1 package in 894ms
$ node -e "console.log(require('./node_modules/ws/package.json').version)"
8.23.2
$ node -e "console.log(require('/Users/chenlin/.dsh/profiles/desktop/node_modules/ws/package.json').version)"
8.22.0
```

结论：

- 仓库内已安装 `ws@8.23.2`（`package.json` 实际声明 `^8.23.2`，`package-lock.json` 锁定；安装命令以 `ws@^8.18.0` 发起，解析后 npm 写入 `^8.23.2`）。
- profile 的 `node_modules/ws@8.22.0` 也在（better-sidebar 等依赖），从
  `dsh-better-sidebar` 路径 `require.resolve('ws')` 可解析到它；但**DSH 装载本插件时
  是否直接复用 profile 的 ws、还是按插件自身 dependencies 安装**未验证，所以
  保留显式依赖声明是必要的（§6.4）。

## 4. 实现与契约的映射

端点（契约 §4/§5）：

| 实现 | 方法/路径 | 说明 |
|---|---|---|
| `lib/index.js` `HEALTH_PATH` | `GET /remote/logcat/health` | `{ok:true, contract:'v1', streams:[]}`；M0 的 `streams` 是空数组占位，真实流表留给 LogcatHub（任务要求如此） |
| `lib/index.js` `STREAM_PATH` | `WS /remote/logcat/stream` | 升级成功立即发 `hello`，之后每 100ms 发一帧 200 行 |

帧字段：

```json
{"type":"hello","contract":"v1","streamId":"s1","latestSeq":0,"backfill":[]}
{"type":"lines","streamId":"s1","seq":200,"lines":[{"t":"12-12 17:15:53.521","pid":12000,"tid":12100,"level":"V","tag":"ActivityManager","msg":"..."}],"dropped":0}
```

- `t`：`MM-DD HH:MM:SS.mmm` 本地时间文本（契约 §3.1 threadtime 形态，不换时区）。
- `seq`：该流内最后一行序号，从 1 开始，每帧 +200（首帧 `seq=200`）。
- `dropped`：正常路径恒为 0；`ws.bufferedAmount > 4MB` 时跳过本批并累计
  （契约 §5 慢消费者；M0 未做压力验证）。
- Host 校验（契约 §5 的本地版鉴权）：仅允许 `127.0.0.1` / `localhost`（任意端口），
  非法 health → 403、非法升级 → `socket.destroy()`。**未**使用
  `ctx.connection.requestRejection`，原因与风险见 §6.2。

## 5. 验证

> 2026-12-12 追加：新增「热重载自检」——`apply → dispose 全部 effect（路由注销）→ 重新 apply` 两轮，断言路由正常注销/重新注册、不撞 `duplicate route`；harness 现为 **20 PASS / 0 FAIL**。
命令与输出

### 5.1 harness（主验证）

```sh
cd /Users/chenlin/Documents/GitHub/dsh-logcat-plugin
node test/m0-harness.mjs
```

2026-12-12 实跑输出：

```text
PASS  导出 name === "dsh-logcat-plugin"
PASS  导出 inject 含 webServer
PASS  导出 apply 是函数
PASS  webServer 缺失时 apply 只 warn 不抛错（headless 兜底）
PASS  apply(ctx) 无异常且注册 2 条 route/upgrade
PASS  health 路由 kind=exact path=/remote/logcat/health
PASS  stream 升级路由 path=/remote/logcat/stream
PASS  effect 已登记 health/upgrade/teardown 的 disposer
PASS  GET /remote/logcat/health 返回 200 + {ok:true,contract:v1,streams:[]}
PASS  health 非 GET → 405
PASS  health 非本机 Host → 403
PASS  WS 升级返回 101 + 正确的 Sec-WebSocket-Accept
PASS  首帧是 hello（contract v1 / streamId s1 / latestSeq 0 / backfill []）
PASS  第二帧是 lines（seq=200 / 200 行 / dropped=0）
PASS  lines 每行字段严格符合契约 §3.1（t/pid/tid/level/tag/msg）
PASS  帧间 seq 单调递增（下一帧 seq=400）
PASS  应用层 ping → pong
PASS  非本机 Host 的 WS 升级被 destroy（拿不到 101）
PASS  teardown disposer 可注销路由且不抛错

RESULT: 19 passed, 0 failed
[exit=0]
```

harness 的验证方式（对应任务要求）：

- mock ctx：`{ logger, webServer: { register, registerUpgrade }, inject(deps, cb), effect(fn, label) }`；
  `register/registerUpgrade` 记录路由并返回 disposer，重复注册会抛错（模拟宿主行为）。
- HTTP 断言：**起真实 `node:http` 服务**（`listen(0)` 随机端口），把插件注册的
  handler 挂到 `request`，用 `node:http` 客户端请求——不是直接调 handler。
- WS 断言：**手写最小 RFC 6455 客户端**（`node:net` + `node:crypto`），
  自己计算并校验 `Sec-WebSocket-Accept = base64(sha1(key + GUID))`；
  服务端帧解析、客户端掩码发送、应用层 ping/pong 都在 harness 内实现。
- 每个断言打印 `PASS/FAIL`，有 FAIL 时 `process.exit(1)`。

### 5.2 语法与导出形状

```sh
node --check lib/index.js        # lib/index.js syntax OK
node -e "import('./lib/index.js').then(m => console.log(Object.keys(m).sort()))"
# ['apply','createHealthHandler','default','formatThreadTime','hostnameOf','inject','isLocalRequest','makeFakeLine','name']
```

### 5.3 依赖安装

见 §3.4。`node_modules/`、`package-lock.json` 的变化不 commit（由队长收尾）。

### 5.4 额外冒烟（辅助，脚本未入库）

用 `ws` 官方客户端（而非 harness 的手写客户端）连
`ws://127.0.0.1:<port>/remote/logcat/stream`，结果：

```text
ws-client smoke PASS: {"hello":{"type":"hello","contract":"v1","streamId":"s1","latestSeq":0,"backfill":[]},"linesFrame":{"type":"lines","streamId":"s1","seq":200,"lines":"<200 lines>","dropped":0}}
```

说明第三方标准客户端也能完成握手并收到帧；该临时脚本已删除，仓库内以 harness 为准。

## 6. 未验证项与待确认

1. **真实 DSH 装载未验证（任务硬约束：不装 profile、不重启宿主）。**
   需要在重启窗口内确认的项：
   - cordis loader 是否按 `{ name, inject: ['webServer'], apply }` 正常调用，宿主
     `webServer` 服务在插件 apply 前就绪；
   - `/remote/logcat/health` 在真实 Web GUI 的同源 `fetch` 下返回 200；
   - 浏览器 `new WebSocket('/remote/logcat/stream')` 能否带 Cookie/鉴权通过；
   - cordis 热重载时 dispose → 再 apply 是否会撞宿主 `duplicate route`（M0 已用
     `ctx.effect` 保证 disposer，真机行为待确认）。
2. **Host 白名单 vs 宿主鉴权。** 证据显示宿主 `WebServer.Config.host` 只接受
   **具体** IPv4/IPv6 地址（拒绝 wildcard），因此桌面版可能绑定非回环的局域网 IP；
   此时浏览器请求的 `Host` 是那个 IP，本实现的
   `127.0.0.1/localhost` 白名单会误拒。生产形态应改用契约 §5 指定的
   `ctx.connection.requestRejection(req)`（better-sidebar `:10054` 的 fence 写法），
   或把允许的 host 与 `ctx.webServer.getOrigin()` 对齐。需确认 `connection` 服务
   在插件上下文的可用性，以及 DSH Web 的鉴权头/ Cookie 形态。
3. **headless 宿主不加载。** 顶层 `inject = ['webServer']` 意味着没有 HTTP 服务的
   headless 组合不会 apply（不会注册路由，也不会报错）。M0 只针对桌面面板形态；
   若后续要 CLI/独立形态，需改 `ctx.inject(['webServer'], cb)` 的可选挂载，并落到
   独立本地端口（契约 §8 未定项）。
4. **`ws` 解析路径。** 仓库已 `npm install`（8.23.2），profile 也有 8.22.0；但 DSH
   安装插件时是否执行/复用依赖未验证。保持 `dependencies` 声明，装到 profile 后
   需确认 `import 'ws'` 能解析（否则插件 loader 会在导入期失败）。
5. **`streams` 是 M0 占位。** health 固定返回 `streams: []`（任务要求），真实实现应
   返回 `[{streamId, serial, state, seq}]`（契约 §4），由后续 LogcatHub 填充。
6. **推送节奏是演示值。** 100ms / 200 行只为 spike；契约 §3.1 的生产目标是
   ~50ms 或累计 500 行 flush、单帧 ≤1000 行。
7. **背压只做了最小实现。** `bufferedAmount > 4MB` 丢整批 + `dropped` 累计，未做
   50k 行/s 压测，也未验证 `dropped` 的端到端显示。
8. **升级路由不解析 query。** 契约 §5 的 `?streamId=&from=` 在 M0 不生效；宿主按
   pathname 精确匹配（源码证据），query 不影响匹配，但 handler 里没有读取/校验
   streamId，非法 streamId 的 400 逻辑留到 M1。
9. **`package.json` 既有缺口（非本任务引入）。** `exports["./client"]` 指向
   `./lib/client.js`，该文件尚未创建（README 也把面板列为未完成）；M0 不触碰
   client 半边，但安装后 `import 'dsh-logcat-plugin/client'` 会失败，M1 补齐前需
   注意。

## 7. 复跑步骤

```sh
cd /Users/chenlin/Documents/GitHub/dsh-logcat-plugin
npm install                    # 或 npm ci，确保 ws 可解析
node test/m0-harness.mjs       # 期望 RESULT: 19 passed, 0 failed，退出码 0
```

只读复核可另跑：

```sh
node --check lib/index.js
node -e "import('./lib/index.js').then(m => console.log(m.name, m.inject, typeof m.apply, typeof m.default))"
# dsh-logcat-plugin [ 'webServer' ] function function
grep -n "webServer.registerUpgrade" \
  /Users/chenlin/.dsh/profiles/desktop/node_modules/dsh-better-sidebar/lib/index.js | head
```

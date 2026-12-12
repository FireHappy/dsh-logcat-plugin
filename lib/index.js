/**
 * dsh-logcat-plugin — M0 通道 spike 的宿主半边。
 *
 * 证明 DSH 插件可以同时注册：
 *   - 普通 HTTP 路由：`ctx.webServer.register({ kind: 'exact', path, handler })`
 *   - WebSocket 升级路由：`ctx.webServer.registerUpgrade({ path, handler(req, socket, head) })`
 *
 * 插件导出形状与 profile 内 `dsh-better-sidebar` 一致（name / inject / apply），
 * API 签名取证见 docs/m0-spike-report.md。
 *
 * 鉴权（契约 §5）：HTTP 路由与 WS 升级共用 `admitRequest` 一道门——
 * 优先问宿主 `ctx.connection.requestRejection(req)`（`undefined` 放行，`401`/`403`
 * 拒绝）；没有 `connection` 服务时回退到 Host 回环白名单。回退**不是**等价鉴权：
 * 它只挡 DNS rebinding 形态的 Host 伪造，不校验登录态/Cookie，见
 * `docs/sidecar-contract.md` §5 与 `docs/data-source-decision.md` §5。
 *
 * M0 阶段不接 Rust 日志核，`/remote/logcat/stream` 推送的是假日志：
 * 每 100ms 一帧、每帧 200 行，字段与 `docs/sidecar-contract.md` §3.1 一致。
 *
 * @module dsh-logcat-plugin
 */

import { readFileSync } from 'node:fs'

import { WebSocketServer } from 'ws'

/** 插件身份（cordis.yml 行使用）。 */
export const name = 'dsh-logcat-plugin'

/**
 * 挂载前必须就绪的宿主服务。
 * `connection` 是 DSH 宿主自带的请求鉴权门（`requestRejection`）；
 * 与 dsh-better-sidebar 的 `inject` 一致，声明在顶层，apply 里直接使用。
 * 声明依赖后，完全没有 `connection` 服务的宿主组合不会加载本插件；
 * 代码里的回退分支只覆盖"服务对象存在但不可用"（旧宿主/直接调用）的情况。
 */
export const inject = ['webServer', 'connection']

/** 契约版本，写入 hello 帧。 */
const CONTRACT_VERSION = 'v1'

/**
 * 插件版本（写入 health，便于热重载后观察实际加载的是哪一版）。
 * 读取失败不阻塞加载：`unknown` 只损失可观测性。
 * @returns {string}
 */
function readPluginVersion() {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** health 返回的版本号（模块加载时读一次 package.json）。 */
export const PLUGIN_VERSION = readPluginVersion()

/** 假流的固定 streamId（M0 只演示单流）。 */
const STREAM_ID = 's1'

/** 健康检查路由。 */
const HEALTH_PATH = '/remote/logcat/health'

/** 日志流 WebSocket 路由。 */
const STREAM_PATH = '/remote/logcat/stream'

/** 假日志推送间隔（契约 §3.1 批量 flush 节奏的演示值）。 */
const PUSH_INTERVAL_MS = 100

/** 每帧假日志行数（契约单帧上限 1000，演示取 200）。 */
const PUSH_LINES_PER_FRAME = 200

/** 背压阈值：超过后丢弃本批（契约 §5 慢消费者）。 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024

/** Host 回退白名单：只在没有 `connection` 服务时用，且仅限本机回环名（契约 §5 回退）。 */
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost'])

const LEVELS = ['V', 'D', 'I', 'W', 'E', 'F']
const TAGS = ['ActivityManager', 'logcat-core', 'RokidStation', 'WindowManager', 'SurfaceFlinger']
const MESSAGES = [
  'Displayed com.rokid.demo/.MainActivity: +123ms',
  'sync frame, vsync 0, app 3.2ms',
  'adb logcat stream attached (fake)',
  'ViewRootImpl: performTraversals mWidth=1920 mHeight=1080',
  'surface flinger: buffer queued',
]

const pad = (value, width = 2) => String(value).padStart(width, '0')

/**
 * threadtime 形态的时间戳（`MM-DD HH:MM:SS.mmm`，本地时间，不做时区换算）。
 * @param {Date} date
 * @returns {string}
 */
export function formatThreadTime(date) {
  return (
    `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}`
  )
}

/**
 * 生成一条符合契约 §3.1 的假日志行。
 * @param {number} index 该流内从 0 开始的行号
 * @param {Date} now 统一时间戳，保证同帧内时间一致
 */
export function makeFakeLine(index, now) {
  return {
    t: formatThreadTime(now),
    pid: 12000 + (index % 7),
    tid: 12100 + (index % 13),
    level: LEVELS[index % LEVELS.length],
    tag: TAGS[index % TAGS.length],
    msg: `${MESSAGES[index % MESSAGES.length]} #${index + 1}`,
  }
}

/**
 * 取请求 Host 头里的主机名：`127.0.0.1:61508` → `127.0.0.1`，`[::1]:port` → `::1`。
 * @param {import('node:http').IncomingMessage} req
 * @returns {string | undefined}
 */
export function hostnameOf(req) {
  const host = req?.headers?.host
  if (typeof host !== 'string' || host.length === 0) return undefined
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? undefined : host.slice(1, end)
  }
  const colon = host.lastIndexOf(':')
  return colon === -1 ? host : host.slice(0, colon)
}

/**
 * 只有 Host 是本机回环名才放行（127.0.0.1 / localhost，任意端口）。
 * 这是**回退鉴权**：仅在宿主没有可用的 `connection` 服务时使用，
 * 只挡 Host 伪造（DNS rebinding），不校验登录态/Cookie，不等价于宿主鉴权。
 * 缺失/空 Host 一律拒绝（HTTP/1.1 请求必须带 Host）。
 * 注意：宿主若绑定到非回环地址，真实浏览器请求会带该 IP，本校验会拒绝；
 * M0 的边界与替代方案（ctx.connection.requestRejection）见 spike 报告。
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLocalRequest(req) {
  return ALLOWED_HOSTNAMES.has(hostnameOf(req))
}

/**
 * 取插件上下文里可用的鉴权服务。
 * `connection` 缺失、为 null，或没有 `requestRejection` 函数（旧宿主）时返回 undefined，
 * 调用方据此走 Host 回退分支。
 * @param {{ connection?: unknown }} ctx
 * @returns {{ requestRejection: (req: import('node:http').IncomingMessage) => number | undefined } | undefined}
 */
export function connectionServiceOf(ctx) {
  const connection = ctx?.connection
  if (connection === undefined || connection === null) return undefined
  if (typeof connection.requestRejection !== 'function') return undefined
  return connection
}

/**
 * 统一 admission：HTTP 路由与 WS 升级共用同一道门（契约 §5）。
 *
 * 优先宿主鉴权：`ctx.connection.requestRejection(req)` 返回 `undefined` = 放行；
 * 返回 `401`/`403` 或其他非 undefined 值 = 拒绝。鉴权服务抛异常时**失败关闭**（403），
 * 不放行。
 *
 * 没有可用 `connection` 服务时回退 Host 回环白名单。回退不是等价鉴权，
 * 仅覆盖本机回环地址，见 `isLocalRequest`。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {ReturnType<typeof connectionServiceOf>} connection
 * @returns {{ allowed: true } | { allowed: false, status: 401 | 403 }}
 */
export function admitRequest(req, connection) {
  if (connection !== undefined) {
    let rejection
    try {
      rejection = connection.requestRejection(req)
    } catch {
      // 鉴权门自身异常 = 无法证明请求可信，按拒绝处理（fail closed）。
      return { allowed: false, status: 403 }
    }
    if (rejection === undefined) return { allowed: true }
    // 宿主契约是 401（需要登录）| 403（Host/Origin 不信任）；其余异常值按 403。
    return { allowed: false, status: rejection === 401 ? 401 : 403 }
  }
  // 回退：无 connection 服务，只允许 Host 为 127.0.0.1 / localhost。不是等价鉴权。
  return isLocalRequest(req) ? { allowed: true } : { allowed: false, status: 403 }
}

/**
 * 写一个 JSON 响应。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/**
 * 写鉴权拒绝响应：401 表示宿主要求登录，403 表示 Host/Origin 不信任。
 * 响应体只含稳定的错误码，不透传宿主内部细节。
 * @param {import('node:http').ServerResponse} res
 * @param {401 | 403} status
 */
function writeRejection(res, status) {
  writeJson(res, status, {
    ok: false,
    code: status === 401 ? 'unauthorized' : 'forbidden',
    message: status === 401 ? 'authentication required' : 'request rejected',
  })
}

/**
 * `/remote/logcat/health` 的 handler（GET 返回契约 §4 的健康结构）。
 * HTTP 与 WS 升级共用 `admitRequest`；`version` 便于热重载后确认实际运行版本。
 * M0 的 `streams` 固定为空数组：真实的流表由后续 LogcatHub 填充。
 * @param {ReturnType<typeof connectionServiceOf>} [connection] 宿主鉴权服务；缺省走 Host 回退
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createHealthHandler(connection) {
  return function healthHandler(req, res) {
    const admission = admitRequest(req, connection)
    if (!admission.allowed) {
      writeRejection(res, admission.status)
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET', 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'bad_request', message: 'method not allowed' }))
      return
    }
    writeJson(res, 200, {
      ok: true,
      contract: CONTRACT_VERSION,
      version: PLUGIN_VERSION,
      streams: [],
    })
  }
}

/**
 * 给一条已升级的 WebSocket 挂上 hello + 假日志推送 + ping/pong。
 * @param {import('ws').WebSocket} ws
 * @param {(timer: NodeJS.Timeout) => void} registerTimer 收编定时器，便于销毁
 */
function attachFakeStream(ws, registerTimer) {
  /** 该流内已发送的最后一行序号，从 0 开始。 */
  let seq = 0
  /** 背压导致的累计丢弃行数（契约 §3.1 dropped）。 */
  let dropped = 0

  ws.send(JSON.stringify({
    type: 'hello',
    contract: CONTRACT_VERSION,
    streamId: STREAM_ID,
    latestSeq: 0,
    backfill: [],
  }))

  const timer = setInterval(() => {
    // 1 === WebSocket.OPEN（用数值避免依赖 ws 实例常量）
    if (ws.readyState !== 1) return
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      // 慢消费者：丢掉这一批，dropped 累计并在下一帧带出。
      dropped += PUSH_LINES_PER_FRAME
      return
    }
    const now = new Date()
    const lines = []
    for (let i = 0; i < PUSH_LINES_PER_FRAME; i += 1) {
      lines.push(makeFakeLine(seq + i, now))
    }
    seq += PUSH_LINES_PER_FRAME
    ws.send(JSON.stringify({
      type: 'lines',
      streamId: STREAM_ID,
      seq,
      lines,
      dropped,
    }))
  }, PUSH_INTERVAL_MS)
  timer.unref?.()
  registerTimer(timer)

  ws.on('message', (data, isBinary) => {
    if (isBinary) return
    let message
    try {
      message = JSON.parse(data.toString('utf8'))
    } catch {
      return
    }
    if (message?.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }))
    }
    // `pause` 是面板侧行为（契约 §5），宿主忽略。
  })
}

/**
 * 插件主体：注册 health 路由与 stream 升级路由，disposer 随 fiber 释放。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  if (ctx.webServer === undefined) {
    ctx.logger?.warn?.('dsh-logcat-plugin: webServer 不可用，路由未注册（headless 宿主）')
    return
  }

  const server = ctx.webServer
  const connection = connectionServiceOf(ctx)
  if (connection === undefined) {
    ctx.logger?.warn?.(
      'dsh-logcat-plugin: connection 服务不可用，回退 Host 回环白名单（回退鉴权，非等价鉴权）',
    )
  }

  ctx.effect(
    () => server.register({ kind: 'exact', path: HEALTH_PATH, handler: createHealthHandler(connection) }),
    'dsh-logcat-plugin: GET /remote/logcat/health',
  )

  // 每个 plugin fiber 一份，避免重复 apply 时路由互相抢 socket。
  const wss = new WebSocketServer({ noServer: true })
  /** 本 fiber 起过的所有定时器与 socket，销毁时兜底清理。 */
  const timers = new Set()
  const sockets = new Set()

  ctx.effect(
    () => server.registerUpgrade({
      path: STREAM_PATH,
      handler: (req, socket, head) => {
        const admission = admitRequest(req, connection)
        if (!admission.allowed) {
          socket.destroy()
          return
        }
        try {
          wss.handleUpgrade(req, socket, head, (ws) => {
            sockets.add(ws)
            ws.once('close', () => {
              sockets.delete(ws)
            })
            attachFakeStream(ws, (timer) => {
              timers.add(timer)
              ws.once('close', () => {
                clearInterval(timer)
                timers.delete(timer)
              })
            })
          })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-logcat-plugin: stream upgrade failed: ${error instanceof Error ? error.message : String(error)}`)
          socket.destroy()
        }
      },
    }),
    'dsh-logcat-plugin: WS /remote/logcat/stream',
  )

  ctx.effect(() => () => {
    for (const timer of timers) clearInterval(timer)
    timers.clear()
    for (const ws of sockets) {
      try {
        ws.close()
      } catch {
        // 已关闭的 socket 直接忽略
      }
    }
    sockets.clear()
    wss.close()
  }, 'dsh-logcat-plugin: teardown')
}

// 注意：不要 export default apply —— cordis 会把 default 函数当成插件对象，
// 从而忽略顶层 `inject` 声明，apply 里访问 ctx.webServer 会抛
// "cannot get property \"webServer\" without inject"。只导出具名 name/inject/apply。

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
 * M0 阶段不接 Rust 日志核，`/remote/logcat/stream` 推送的是假日志：
 * 每 100ms 一帧、每帧 200 行，字段与 `docs/sidecar-contract.md` §3.1 一致。
 *
 * @module dsh-logcat-plugin
 */

import { WebSocketServer } from 'ws'

/** 插件身份（cordis.yml 行使用）。 */
export const name = 'dsh-logcat-plugin'

/**
 * 挂载前必须就绪的宿主服务。
 * 与 dsh-better-sidebar 一致：声明在顶层，apply 里直接使用 ctx.webServer。
 */
export const inject = ['webServer']

/** 契约版本，写入 hello 帧。 */
const CONTRACT_VERSION = 'v1'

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

/** Host 头允许值：M0 只接受本机回环名（契约 §5 鉴权）。 */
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
 * 注意：宿主若绑定到非回环地址，真实浏览器请求会带该 IP，本校验会拒绝；
 * M0 的边界与替代方案（ctx.connection.requestRejection）见 spike 报告。
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLocalRequest(req) {
  return ALLOWED_HOSTNAMES.has(hostnameOf(req))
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
 * `/remote/logcat/health` 的 handler（GET 返回契约 §4 的健康结构）。
 * M0 的 `streams` 固定为空数组：真实的流表由后续 LogcatHub 填充。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createHealthHandler() {
  return function healthHandler(req, res) {
    if (!isLocalRequest(req)) {
      writeJson(res, 403, { ok: false, code: 'forbidden', message: 'host not allowed' })
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET', 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, code: 'bad_request', message: 'method not allowed' }))
      return
    }
    writeJson(res, 200, { ok: true, contract: CONTRACT_VERSION, streams: [] })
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

  ctx.effect(
    () => server.register({ kind: 'exact', path: HEALTH_PATH, handler: createHealthHandler() }),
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
        if (!isLocalRequest(req)) {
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

export default apply

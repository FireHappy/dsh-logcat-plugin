/**
 * dsh-logcat-plugin — DSH 宿主半边（M1：真设备流）。
 *
 * 注册（契约 §4 / §5）：
 *   - GET  /remote/logcat/health   健康 + 活动流表
 *   - GET  /remote/logcat/devices  spawn Rust 核 `devices` → {ok, adb, devices}
 *   - POST /remote/logcat/clear    清宿主尾缓冲并广播 cleared（不动设备）
 *   - WS   /remote/logcat/stream?serial=<S>  真设备日志流（hello/lines/ping-pong）
 *
 * 解析与组装在 `src/features/logcat/`（devices.js / stream.js / protocol.js），
 * 本文件只做 cordis 接线、HTTP 形状与鉴权。WS 的 serial 由面板按
 * `?serial=<S>` 传入；同一 serial 复用同一个 StreamHub，最后一个订阅者离开即停流。
 *
 * 鉴权（契约 §5）：HTTP 路由与 WS 升级共用 `admitRequest` 一道门——
 * 优先问宿主 `ctx.connection.requestRejection(req)`（`undefined` 放行，`401`/`403`
 * 拒绝）；没有 `connection` 服务时回退到 Host 回环白名单。回退**不是**等价鉴权：
 * 它只挡 DNS rebinding 形态的 Host 伪造，不校验登录态/Cookie，见
 * `docs/sidecar-contract.md` §5 与 `docs/data-source-decision.md` §5。
 *
 * @module dsh-logcat-plugin
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

import { WebSocketServer } from 'ws'

import { defaultCorePath } from '../src/features/logcat/core.js'
import { createDevicesService } from '../src/features/logcat/devices.js'
import { CONTRACT_VERSION } from '../src/features/logcat/protocol.js'
import { createStreamHub } from '../src/features/logcat/stream.js'

/** 插件身份（cordis.yml 行使用）。 */
export const name = 'dsh-logcat-plugin'

/**
 * 挂载前必须就绪的宿主服务。
 * `connection` 是 DSH 宿主自带的请求鉴权门（`requestRejection`）；
 * 与 dsh-better-sidebar 的 `inject` 一致，声明在顶层，apply 里直接使用。
 */
export const inject = ['webServer', 'connection']

/** 固定 streamId（M1 单流；V2 多设备时再按 serial 派生）。 */
const STREAM_ID = 's1'

/** 健康检查路由。 */
const HEALTH_PATH = '/remote/logcat/health'

/** 设备列表路由。 */
const DEVICES_PATH = '/remote/logcat/devices'

/** 清空宿主尾缓冲路由。 */
const CLEAR_PATH = '/remote/logcat/clear'

/** 手动重连路由：重启日志流（网络设备先 `adb connect` 拉回，`--since` 续读）。 */
const RECONNECT_PATH = '/remote/logcat/reconnect'

/** 重置路由：清空宿主缓冲后重启核，从设备缓冲从头重读（对齐 AS 的 Restart logcat）。 */
const RESET_PATH = '/remote/logcat/reset'

/** 日志流 WebSocket 路由。 */
const STREAM_PATH = '/remote/logcat/stream'

/** POST body 上限：clear 只带一个可选 streamId，64KB 足够且防滥用。 */
const MAX_BODY_BYTES = 64 * 1024

/** Host 回退白名单：只在没有 `connection` 服务时用，且仅限本机回环名（契约 §5 回退）。 */
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost'])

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
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLocalRequest(req) {
  return ALLOWED_HOSTNAMES.has(hostnameOf(req))
}

/**
 * 是否是 dsh-desktop 内部页面（`dsh-app://` scheme）发来的请求。
 *
 * 桌面 App 的窗口用 dsh-app:// 页面承载，WS 升级必须直连宿主回环地址，此时
 * Origin 是 `dsh-app://app`。宿主的同源校验只接受 http(s) Origin，会把它拒成
 * 403；但 dsh-app:// 只能由宿主自己的窗口产生（普通网页无法伪造 Origin），
 * 且这里仍要求 Host 是本机回环名，因此单独放行这一种形态。
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isDesktopAppOrigin(req) {
  const origin = req?.headers?.origin
  return typeof origin === 'string' && origin.startsWith('dsh-app://') && ALLOWED_HOSTNAMES.has(hostnameOf(req))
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
    // dsh-desktop 窗口是 dsh-app:// 内部页面：Origin 不是 http(s)，宿主的同源校验
    // 必然拒成 403。dsh-app:// 不可被普通网页伪造，且 Host 仍限制在回环名，放行。
    if (rejection === 403 && isDesktopAppOrigin(req)) return { allowed: true }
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
 * 方法不对：405 + `allow` 头，形状与其它错误一致。
 * @param {import('node:http').ServerResponse} res
 * @param {string} allow
 */
function writeMethodNotAllowed(res, allow) {
  res.writeHead(405, { allow, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ ok: false, code: 'bad_request', message: 'method not allowed' }))
}

/**
 * 读一个小 JSON body；空 body 视为 `{}`（clear 的 streamId 可选）。
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<{ ok: true, value: Record<string, unknown> } | { ok: false }>}
 */
function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    let size = 0
    let settled = false
    const chunks = []
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }

    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        req.destroy()
        finish({ ok: false })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        finish({ ok: true, value: {} })
        return
      }
      try {
        const value = JSON.parse(text)
        finish(value !== null && typeof value === 'object' && !Array.isArray(value)
          ? { ok: true, value }
          : { ok: false })
      } catch {
        finish({ ok: false })
      }
    })
    req.on('error', () => finish({ ok: false }))
  })
}

/**
 * `/remote/logcat/health` 的 handler（GET 返回契约 §4 的健康结构）。
 * `streams` 来自活动 hub 快照：M1 是 `{streamId,serial,state,seq,subscribers}`。
 * @param {ReturnType<typeof connectionServiceOf>} [connection] 宿主鉴权服务；缺省走 Host 回退
 * @param {() => Array<object>} [listStreams]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createHealthHandler(connection, listStreams = () => []) {
  return function healthHandler(req, res) {
    const admission = admitRequest(req, connection)
    if (!admission.allowed) {
      writeRejection(res, admission.status)
      return
    }
    if (req.method !== 'GET') {
      writeMethodNotAllowed(res, 'GET')
      return
    }
    let streams = []
    try {
      streams = listStreams()
    } catch {
      // 健康检查本身不因流表快照失败而 500
    }
    writeJson(res, 200, {
      ok: true,
      contract: CONTRACT_VERSION,
      version: PLUGIN_VERSION,
      streams,
    })
  }
}

/**
 * `/remote/logcat/devices` 的 handler：admission → GET → 服务结果。
 * 核缺失/失败返回 503 + `{ok:false, code, message}`（契约 §4 错误统一形状）。
 * @param {ReturnType<typeof connectionServiceOf>} [connection]
 * @param {ReturnType<typeof createDevicesService>} devices
 */
export function createDevicesHandler(connection, devices) {
  return async function devicesHandler(req, res) {
    const admission = admitRequest(req, connection)
    if (!admission.allowed) {
      writeRejection(res, admission.status)
      return
    }
    if (req.method !== 'GET') {
      writeMethodNotAllowed(res, 'GET')
      return
    }
    let result
    try {
      result = await devices.list()
    } catch (error) {
      // 服务约定不抛，但兜底一次，避免 handler 里出现未处理的 rejection。
      result = {
        ok: false,
        code: 'core_failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
    writeJson(res, result.ok ? 200 : 503, result)
  }
}

/**
 * `/remote/logcat/clear` 的 handler：清宿主尾缓冲 + 广播 cleared，一次只碰宿主内存。
 * `{streamId?}` 缺省清所有活动流；指定了不存在的流 → 404 stream_not_found。
 * @param {ReturnType<typeof connectionServiceOf>} [connection]
 * @param {Map<string, ReturnType<typeof createStreamHub>>} hubs
 */
export function createClearHandler(connection, hubs) {
  return async function clearHandler(req, res) {
    const admission = admitRequest(req, connection)
    if (!admission.allowed) {
      writeRejection(res, admission.status)
      return
    }
    if (req.method !== 'POST') {
      writeMethodNotAllowed(res, 'POST')
      return
    }

    const body = await readJsonBody(req)
    if (!body.ok) {
      writeJson(res, 400, { ok: false, code: 'bad_request', message: 'invalid JSON body' })
      return
    }
    const { streamId } = body.value
    if (streamId !== undefined && typeof streamId !== 'string') {
      writeJson(res, 400, { ok: false, code: 'bad_request', message: 'streamId must be a string' })
      return
    }

    let matched = 0
    for (const hub of hubs.values()) {
      if (streamId !== undefined && hub.stats().streamId !== streamId) continue
      hub.clear()
      matched += 1
    }
    if (streamId !== undefined && matched === 0) {
      writeJson(res, 404, { ok: false, code: 'stream_not_found', message: 'stream not found' })
      return
    }
    writeJson(res, 200, { ok: true })
  }
}

/** 错误对象 → 可读文本（handler 统一口径）。 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 网络调试设备（`host:port`）才需要显式 `adb connect` 拉回；USB 设备没有这一步。 */
function isTcpSerial(serial) {
  return typeof serial === 'string' && /\d$/.test(serial) && serial.includes(':')
}

/**
 * 对网络调试设备执行 `adb connect`（幂等：已连接时回 already connected）。
 * 4 秒兜底：按钮等待期间 adb 没反应就 SIGKILL，避免请求一直挂着。
 * @param {typeof spawn} spawnImpl
 * @param {string} serial
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
function adbConnect(spawnImpl, serial) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      child = spawnImpl('adb', ['connect', serial], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish({ ok: false, message: errorText(error) })
      return
    }
    let output = ''
    child.stdout?.on?.('data', (chunk) => {
      output += chunk.toString('utf8')
    })
    child.stderr?.on?.('data', (chunk) => {
      output += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      try {
        child.kill?.('SIGKILL')
      } catch {
        // 已退出则忽略
      }
      finish({ ok: false, message: 'adb connect timeout' })
    }, 4000)
    timer.unref?.()
    child.once?.('close', (code) => {
      clearTimeout(timer)
      finish({ ok: code === 0, message: output.trim() })
    })
    child.once?.('error', (error) => {
      clearTimeout(timer)
      finish({ ok: false, message: errorText(error) })
    })
  })
}

/**
 * `/remote/logcat/reconnect` 的 handler：手动重连 adb logcat。
 *
 * - `{serial?}` 指定设备；缺省对当前所有活动流逐个重连。
 * - 网络设备（`host:port`）先 `adb connect`——Wi-Fi adb 掉线时面板点一下就能拉回。
 * - 有活动 hub 则重启核（`--since` 续读，不把设备历史重复灌一遍）。
 *
 * 幂等：没有活动流也能调（返回空列表），面板随后自行重建 WS 即可。
 * @param {ReturnType<typeof connectionServiceOf>} [connection]
 * @param {{ hubs: Map<string, ReturnType<typeof createStreamHub>>, spawnImpl: typeof spawn, logger?: object }} options
 */
export function createReconnectHandler(connection, options) {
  const { hubs, spawnImpl, logger } = options
  return async function reconnectHandler(req, res) {
    const admission = admitRequest(req, connection)
    if (!admission.allowed) {
      writeRejection(res, admission.status)
      return
    }
    if (req.method !== 'POST') {
      writeMethodNotAllowed(res, 'POST')
      return
    }
    const body = await readJsonBody(req)
    if (!body.ok) {
      writeJson(res, 400, { ok: false, code: 'bad_request', message: 'invalid JSON body' })
      return
    }
    const { serial } = body.value
    if (serial !== undefined && typeof serial !== 'string') {
      writeJson(res, 400, { ok: false, code: 'bad_request', message: 'serial must be a string' })
      return
    }
    const target = typeof serial === 'string' ? serial.trim() : ''
    const targets = target.length > 0 ? [target] : [...hubs.keys()]
    const connected = []
    const restarted = []
    for (const each of targets) {
      if (isTcpSerial(each)) {
        const result = await adbConnect(spawnImpl, each)
        connected.push({ serial: each, ok: result.ok, message: result.message })
        if (!result.ok) {
          logger?.warn?.(`dsh-logcat-plugin: adb connect ${each} failed: ${result.message}`)
        }
      }
      const hub = hubs.get(each)
      if (hub !== undefined && hub.restart()) restarted.push(each)
    }
    writeJson(res, 200, { ok: true, connected, restarted })
  }
}

/**
 * `/remote/logcat/reset` 的 handler：重置日志流（对齐 Android Studio 的 Restart logcat）。
 *
 * - 清空宿主尾缓冲并广播 `cleared`（面板清屏），然后重启核；
 * - 因为 tail 已清，新核**不带** `--since`，会从设备侧 logcat 缓冲从头重读；
 * - `{serial?}` 指定设备，缺省对全部活动流重置；没有活动流返回空列表。
 * @param {ReturnType<typeof connectionServiceOf>} [connection]
 * @param {{ hubs: Map<string, ReturnType<typeof createStreamHub>> }} options
 */
export function createResetHandler(connection, options) {
  const { hubs } = options
  return async function resetHandler(req, res) {
    const admission = admitRequest(req, connection)
    if (!admission.allowed) {
      writeRejection(res, admission.status)
      return
    }
    if (req.method !== 'POST') {
      writeMethodNotAllowed(res, 'POST')
      return
    }
    const body = await readJsonBody(req)
    if (!body.ok) {
      writeJson(res, 400, { ok: false, code: 'bad_request', message: 'invalid JSON body' })
      return
    }
    const { serial } = body.value
    if (serial !== undefined && typeof serial !== 'string') {
      writeJson(res, 400, { ok: false, code: 'bad_request', message: 'serial must be a string' })
      return
    }
    const target = typeof serial === 'string' ? serial.trim() : ''
    const targets = target.length > 0 ? [target] : [...hubs.keys()]
    const reset = []
    for (const each of targets) {
      const hub = hubs.get(each)
      if (hub !== undefined && hub.reset()) reset.push(each)
    }
    writeJson(res, 200, { ok: true, reset })
  }
}

/**
 * 从 WS 升级请求里取 `?serial=<S>`；缺失/空串返回 undefined。
 * @param {import('node:http').IncomingMessage} req
 * @returns {string | undefined}
 */
function serialOf(req) {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const serial = url.searchParams.get('serial')
    const trimmed = typeof serial === 'string' ? serial.trim() : ''
    return trimmed.length > 0 ? trimmed : undefined
  } catch {
    return undefined
  }
}

/**
 * 升级成功后主动报错并关闭：用于「无可选设备」等无法开流的情况。
 * error 帧按契约 §3.4/§5 加 streamId，close code 用 1008（策略性关闭）。
 * @param {import('ws').WebSocket} ws
 * @param {{ code: string, message: string }} error
 */
function refuseSocket(ws, error) {
  try {
    ws.send(JSON.stringify({
      type: 'error',
      code: error.code,
      message: error.message,
      streamId: STREAM_ID,
    }))
  } catch {
    // 已断开则忽略
  }
  try {
    ws.close(1008, error.code)
  } catch {
    // 已关闭则忽略
  }
}

/**
 * 插件主体：注册 health/devices/clear 路由与 stream 升级路由，disposer 随 fiber 释放。
 *
 * `config.spawn` / `config.corePath` 是可选的测试/部署缝：默认用真实
 * `child_process.spawn` 与仓库内 release 核；harness 用 mock spawn 注入确定性数据。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ spawn?: typeof spawn, corePath?: string }} [config]
 */
export function apply(ctx, config = {}) {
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

  const spawnImpl = typeof config?.spawn === 'function' ? config.spawn : spawn
  const corePath =
    typeof config?.corePath === 'string' && config.corePath.length > 0
      ? config.corePath
      : defaultCorePath()
  const logger = ctx.logger

  const devices = createDevicesService({ spawnImpl, corePath, logger })

  /** serial → StreamHub（同一 serial 单例，最后一个订阅者离开即停）。 */
  const hubs = new Map()
  /** 本 fiber 升级出来的 socket，销毁时兜底关闭。 */
  const sockets = new Set()
  const wss = new WebSocketServer({ noServer: true })

  /** @param {string} serial */
  function hubFor(serial) {
    let hub = hubs.get(serial)
    if (hub === undefined) {
      hub = createStreamHub({ spawnImpl, corePath, serial, streamId: STREAM_ID, logger })
      hubs.set(serial, hub)
    }
    return hub
  }

  const listStreams = () => [...hubs.values()].map((hub) => hub.stats())

  ctx.effect(
    () => server.register({
      kind: 'exact',
      path: HEALTH_PATH,
      handler: createHealthHandler(connection, listStreams),
    }),
    'dsh-logcat-plugin: GET /remote/logcat/health',
  )

  ctx.effect(
    () => server.register({
      kind: 'exact',
      path: DEVICES_PATH,
      handler: createDevicesHandler(connection, devices),
    }),
    'dsh-logcat-plugin: GET /remote/logcat/devices',
  )

  ctx.effect(
    () => server.register({
      kind: 'exact',
      path: CLEAR_PATH,
      handler: createClearHandler(connection, hubs),
    }),
    'dsh-logcat-plugin: POST /remote/logcat/clear',
  )

  ctx.effect(
    () => server.register({
      kind: 'exact',
      path: RECONNECT_PATH,
      handler: createReconnectHandler(connection, { hubs, spawnImpl, logger }),
    }),
    'dsh-logcat-plugin: POST /remote/logcat/reconnect',
  )

  ctx.effect(
    () => server.register({
      kind: 'exact',
      path: RESET_PATH,
      handler: createResetHandler(connection, { hubs }),
    }),
    'dsh-logcat-plugin: POST /remote/logcat/reset',
  )

  ctx.effect(
    () => server.registerUpgrade({
      path: STREAM_PATH,
      handler: (req, socket, head) => {
        const admission = admitRequest(req, connection)
        if (!admission.allowed) {
          socket.destroy()
          return
        }

        /**
         * 完成升级并挂流；`serial === undefined` 表示没有设备可选 → error + close。
         * @param {string | undefined} serial
         */
        const accept = (serial) => {
          if (socket.destroyed) return
          try {
            wss.handleUpgrade(req, socket, head, (ws) => {
              sockets.add(ws)
              ws.once('close', () => {
                sockets.delete(ws)
              })
              if (serial === undefined) {
                refuseSocket(ws, {
                  code: 'no_device',
                  message: 'no device in state "device"',
                })
                return
              }
              const hub = hubFor(serial)
              hub.subscribe(ws)
              ws.once('close', () => {
                hub.unsubscribe(ws)
                if (hub.stats().subscribers === 0) {
                  if (hubs.get(serial) === hub) hubs.delete(serial)
                  hub.stop()
                }
              })
            })
          } catch (error) {
            ctx.logger?.warn?.(
              `dsh-logcat-plugin: stream upgrade failed: ${error instanceof Error ? error.message : String(error)}`,
            )
            socket.destroy()
          }
        }

        const requested = serialOf(req)
        if (requested !== undefined) {
          accept(requested)
          return
        }

        // 面板没带 ?serial=：自动选第一台 state==='device' 的设备（V2 多设备前的默认）。
        // 设备列表可能失败 → 仍先完成升级，再用 error 帧告知（客户端能展示原因）。
        devices.list()
          .then((result) => {
            if (socket.destroyed) return
            const device = result.ok
              ? result.devices.find((entry) => entry.state === 'device')
              : undefined
            accept(device?.serial)
          })
          .catch(() => {
            if (!socket.destroyed) accept(undefined)
          })
      },
    }),
    'dsh-logcat-plugin: WS /remote/logcat/stream',
  )

  ctx.effect(() => () => {
    for (const hub of hubs.values()) hub.stop()
    hubs.clear()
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

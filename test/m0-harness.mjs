#!/usr/bin/env node
/**
 * M1 通道 harness（零第三方依赖；服务端用插件自身的 ws，客户端用 node 内置字节级实现）。
 *
 * 做的事：
 *   1. 用 mock ctx（inject / effect / webServer / connection）加载 lib/index.js，断言插件
 *      声明 webServer + connection 注入、无 default 导出，并注册 health / devices /
 *      connect / clear / reset 五条 HTTP 路由与 stream 升级路由。
 *   2. 起真实 node:http 服务挂上插件 handler，用**假核**（模拟 logcat-core 的
 *      `devices` / `stream` 子命令）验证：
 *        - health JSON（version + streams）；
 *        - devices 成功 / 核缺失 / 核失败 / 非法输出 / 405；
 *        - 真实流 hello（contract v1 / streamId s1 / latestSeq 0 / backfill []）、
 *          lines 帧（seq 单调、字段按契约 §3.1、200 行收满、dropped 0）、ping/pong；
 *        - 第二个订阅者复用同一 hub（不重复 spawn 核）并拿到 hello.backfill；
 *        - POST clear 广播 cleared（两个订阅者都收到）且不 spawn 核 clear、不杀核；
 *        - WS 缺 serial → error 帧 + close 1008。
 *   3. 鉴权门用例：connection.requestRejection 的 401/403/放行/抛异常；connection 缺失
 *      时 Host 回环白名单；WS 与 HTTP 同一道门。
 *   4. teardown：dispose 注销路由、停流并杀核子进程。
 *
 * 假核让 harness 不依赖 adb、真设备或 Rust 构建；本机实测走真实核的冒烟命令见
 * docs/sidecar-contract.md / task-5 回执。
 *
 * 用法：node test/m0-harness.mjs
 * 退出码：0 全 PASS；1 有 FAIL。
 */

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { readFileSync } from 'node:fs'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'

import {
  PLUGIN_VERSION,
  admitRequest,
  apply,
  connectionServiceOf,
  createConnectHandler,
  createResetHandler,
  inject,
  isLocalRequest,
  name,
} from '../lib/index.js'
import * as pluginModule from '../lib/index.js'

// ---------------------------------------------------------------------------
// 断言收集
// ---------------------------------------------------------------------------

const results = []

function record(ok, label, error) {
  results.push({ ok, label, error })
  if (ok) {
    console.log(`PASS  ${label}`)
  } else {
    console.log(`FAIL  ${label}`)
    if (error) console.log(`      ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
  }
}

async function check(label, fn) {
  try {
    await fn()
    record(true, label)
  } catch (error) {
    record(false, label, error)
  }
}

const checkAsync = check

// ---------------------------------------------------------------------------
// mock ctx：cordis Context 的最小可观测替身
// ---------------------------------------------------------------------------

/**
 * @param {{ connection?: unknown }} [options]
 *   `connection` 只在显式传入时挂到 ctx 上；不传 = "该宿主没有 connection 服务"。
 */
function createMockCtx(options = {}) {
  const effects = []
  const warnings = []
  const routes = new Map()
  const upgrades = new Map()

  const webServer = {
    register(route) {
      assert.equal(typeof route?.kind, 'string', 'register 需要 kind')
      assert.equal(typeof route?.path, 'string', 'register 需要 path')
      assert.equal(typeof route?.handler, 'function', 'register 需要 handler')
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
    registerUpgrade(route) {
      assert.equal(typeof route?.path, 'string', 'registerUpgrade 需要 path')
      assert.equal(typeof route?.handler, 'function', 'registerUpgrade 需要 handler')
      if (upgrades.has(route.path)) throw new Error(`duplicate upgrade ${route.path}`)
      upgrades.set(route.path, route)
      return () => upgrades.delete(route.path)
    },
  }

  const ctx = {
    logger: {
      info() {},
      warn(message) {
        warnings.push(message)
      },
      error() {},
    },
    webServer,
    /** cordis 的 inject 语义：依赖就绪时回调。mock 里 webServer 恒就绪。 */
    inject(deps, callback) {
      assert.ok(Array.isArray(deps), 'inject 需要 deps 数组')
      callback(ctx)
    },
    effect(fn, label) {
      effects.push({ label, dispose: fn() })
    },
  }

  if (Object.hasOwn(options, 'connection')) ctx.connection = options.connection

  return { ctx, effects, warnings, routes, upgrades }
}

// ---------------------------------------------------------------------------
// 假核：模拟 logcat-core 的 `devices` / `stream` 子命令（不依赖 adb / 真设备 / Rust 构建）
// ---------------------------------------------------------------------------

const CORE_PATH = '/fake/logcat-core'

const FAKE_DEVICES = [
  { serial: 'serial:5555', state: 'device', model: 'RG station3', product: 'station3' },
]

/**
 * @param {{
 *   devices?: Array<object>,
 *   devicesMode?: 'ok' | 'missing' | 'failed' | 'garbage',
 *   streamLines?: number,
 *   lineIntervalMs?: number,
 * }} [options]
 */
function createFakeCore(options = {}) {
  const {
    devices = FAKE_DEVICES,
    devicesMode = 'ok',
    streamLines = 200,
    lineIntervalMs = 2,
    adbServerHung = false,
    adbListenerPid = 4242,
    adbConnectBroken = false,
    adbConnectHealAfterRestarts = 0,
    adbMissing = false,
  } = options

  let streamKilled = false
  let streamChild = null
  const invocations = []
  // DEV-014：adb server 卡死自愈场景。`adb devices` 挂起直到 start-server 后恢复。
  let adbServerRecovered = !adbServerHung
  // DEV-030：adb server 异常态场景。`adb devices` 正常回包，但 `adb connect` 对
  // TCP 可达的设备立即回 No route to host，直到重启（start-server）后才恢复。
  let adbConnectBrokenNow = adbConnectBroken
  // DEV-033：前 N 次 start-server 之后 connect 仍失败，第 N+1 次重启后才恢复
  // （N=0 同 DEV-030：一次重启即恢复）。
  let adbStartServerCount = 0

  const spawn = (command, args = []) => {
    invocations.push([command, ...args])
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = (signal = 'SIGTERM') => {
      if (command === CORE_PATH && args[0] === 'stream') streamKilled = true
      setImmediate(() => child.emit('close', null, signal))
      return true
    }

    const sub = args[0]
    if (command !== CORE_PATH) {
      if (command === 'adb' && adbMissing) {
        // adb 不在 PATH：spawn 直接 ENOENT。
        setImmediate(() => {
          const error = new Error('spawn adb ENOENT')
          error.code = 'ENOENT'
          child.emit('error', error)
        })
        return child
      }
      // ---- DEV-014：adb server 卡死自愈的假 adb ----
      if (command === 'adb' && sub === 'devices') {
        if (adbServerHung && !adbServerRecovered) return child // 永不回包：等探针超时
        setImmediate(() => {
          const list = (Array.isArray(devices) ? devices : [])
            .map((device) => `${device.serial}\t${device.state}`)
            .join('\n')
          child.stdout.end(`List of devices attached\n${list}\n`)
          child.emit('close', 0, null)
        })
        return child
      }
      if (command === 'adb' && sub === 'connect') {
        setImmediate(() => {
          if (adbConnectBrokenNow) {
            // adb 对 connect 失败有时仍退出 0；connectDevice 按输出里的 failed 判失败。
            child.stdout.end(`failed to connect to '${args[1]}': No route to host\n`)
            child.emit('close', 0, null)
            return
          }
          child.stdout.end(`connected to ${args[1]}\n`)
          child.emit('close', 0, null)
        })
        return child
      }
      if (command === '/usr/sbin/lsof') {
        setImmediate(() => {
          const hung = adbServerHung && !adbServerRecovered
          if (!hung && !adbConnectBrokenNow) {
            child.emit('close', 1, null)
            return
          }
          child.stdout.end(`${adbListenerPid}\n`)
          child.emit('close', 0, null)
        })
        return child
      }
      if (command === 'ps') {
        setImmediate(() => {
          child.stdout.end('/fake/platform-tools/adb\n')
          child.emit('close', 0, null)
        })
        return child
      }
      if (command === 'adb' && sub === 'start-server') {
        setImmediate(() => {
          adbServerRecovered = true
          adbStartServerCount += 1
          if (adbStartServerCount > adbConnectHealAfterRestarts) adbConnectBrokenNow = false
          child.stdout.end('* daemon started successfully\n')
          child.emit('close', 0, null)
        })
        return child
      }
      // `adb version` 等其余命令：只用于补齐 adb.path / adb.version。
      setImmediate(() => {
        child.stdout.end(
          'Android Debug Bridge version 1.0.41\n' +
            'Version 33.0.1-8253317\n' +
            'Installed as /fake/adb\n',
        )
        child.emit('close', 0, null)
      })
      return child
    }

    if (sub === 'devices') {
      if (devicesMode === 'missing') {
        setImmediate(() => {
          const error = new Error('spawn logcat-core ENOENT')
          error.code = 'ENOENT'
          child.emit('error', error)
        })
        return child
      }
      if (devicesMode === 'failed') {
        setImmediate(() => {
          child.stderr.end('adb server not running\n')
          child.emit('close', 1, null)
        })
        return child
      }
      setImmediate(() => {
        child.stdout.end(devicesMode === 'garbage' ? 'not json' : JSON.stringify(devices))
        child.emit('close', 0, null)
      })
      return child
    }

    if (sub === 'stream') {
      streamChild = child
      let sent = 0
      const timer = setInterval(() => {
        if (streamKilled || sent >= streamLines) {
          if (sent >= streamLines) clearInterval(timer)
          return
        }
        sent += 1
        child.stdout.write(
          `${JSON.stringify({
            id: sent,
            time: '01-01 00:00:00.000',
            pid: 100 + sent,
            tid: 200 + sent,
            level: 'info',
            tag: `TAG_${sent}`,
            msg: `line ${sent}`,
          })}\n`,
        )
      }, lineIntervalMs)
      timer.unref?.()
      child.on('close', () => clearInterval(timer))
      // 真 logcat 流不会自己结束：这里保持 stdout 打开，直到 hub.stop() 杀进程。
      return child
    }

    // 未知子命令：按失败处理，暴露误用。
    setImmediate(() => child.emit('close', 2, null))
    return child
  }

  return {
    spawn,
    invocations,
    get streamChild() {
      return streamChild
    },
    get streamKilled() {
      return streamKilled
    },
  }
}

// ---------------------------------------------------------------------------
// 真实 HTTP/WS 服务骨架（给主流程与各 admission 场景复用）
// ---------------------------------------------------------------------------

function wireServer({ routes, upgrades }) {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    const route = routes.get(pathname)
    if (!route) {
      res.writeHead(404)
      res.end()
      return
    }
    route.handler(req, res)
  })
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname
    const route = upgrades.get(pathname)
    if (!route) {
      socket.destroy()
      return
    }
    route.handler(req, socket, head)
  })
  return server
}

async function listenServer(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}

async function closeServer(server) {
  if (!server) return
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
}

/** 建一套 mock + apply + 真实服务，返回 { mock 字段, server, port, close }。 */
async function openScenario(options = {}) {
  const { connection, fakeCore = createFakeCore(), adbServer } = options
  const mock = createMockCtx(connection === undefined ? {} : { connection })
  const fake = fakeCore
  apply(mock.ctx, {
    spawn: fake.spawn,
    corePath: CORE_PATH,
    ...(adbServer === undefined ? {} : { adbServer }),
  })
  const server = wireServer(mock)
  const port = await listenServer(server)
  return {
    ...mock,
    fake,
    server,
    port,
    async close() {
      // dispose 先做：插件 teardown 会停流、杀核、关已升级的 socket。
      for (const entry of [...mock.effects].reverse()) {
        try {
          entry.dispose()
        } catch {
          // 单条 disposer 失败不阻塞场景清理
        }
      }
      await closeServer(server)
    },
  }
}

/** 跑一个隔离场景，无论断言成败都清理服务与 disposer。 */
async function withScenario(options, fn) {
  const scenario = await openScenario(options)
  try {
    await fn(scenario)
  } finally {
    await scenario.close()
  }
}

// ---------------------------------------------------------------------------
// 极简 HTTP 客户端
// ---------------------------------------------------------------------------

/**
 * @param {number} port
 * @param {string} path
 * @param {{ method?: string, host?: string | null, body?: unknown }} [options]
 *   `host: null` 表示**不发 Host 头**（用于验证缺 Host 被拒）。
 */
function httpRequest(port, path, { method = 'GET', host = `127.0.0.1:${port}`, body } = {}) {
  return new Promise((resolve, reject) => {
    const omitHost = host === null
    const payload =
      body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    const headers = omitHost ? {} : { host }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(payload.length)
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers,
        setHost: !omitHost,
        timeout: 5000,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('http timeout')))
    req.on('error', reject)
    req.end(payload)
  })
}

// ---------------------------------------------------------------------------
// 最小 RFC 6455 客户端（客户端帧必须 masked；只处理 text/close）
// ---------------------------------------------------------------------------

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

class WsClient {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.frames = []
    this.cursor = 0
    this.closed = false
    socket.on('data', (chunk) => this.feed(chunk))
    socket.on('close', () => {
      this.closed = true
    })
    socket.on('error', () => {
      this.closed = true
    })
  }

  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      const frame = this.#readFrame()
      if (frame === null) return
      if (frame.opcode === 0x8) {
        this.closed = true
        return
      }
      this.frames.push(frame)
    }
  }

  #readFrame() {
    const buf = this.buffer
    if (buf.length < 2) return null
    const fin = (buf[0] & 0x80) !== 0
    const opcode = buf[0] & 0x0f
    const masked = (buf[1] & 0x80) !== 0
    let length = buf[1] & 0x7f
    let offset = 2
    if (length === 126) {
      if (buf.length < offset + 2) return null
      length = buf.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buf.length < offset + 8) return null
      const big = buf.readBigUInt64BE(offset)
      if (big > 64n * 1024n * 1024n) throw new Error('server frame too large for harness')
      length = Number(big)
      offset += 8
    }
    let mask
    if (masked) {
      if (buf.length < offset + 4) return null
      mask = buf.subarray(offset, offset + 4)
      offset += 4
    }
    if (buf.length < offset + length) return null
    const payload = Buffer.from(buf.subarray(offset, offset + length))
    if (masked) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
    }
    this.buffer = buf.subarray(offset + length)
    assert.ok(fin, 'harness 只接受单帧消息')
    return { opcode, payload }
  }

  async nextJson(label, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      while (this.cursor < this.frames.length) {
        const frame = this.frames[this.cursor]
        this.cursor += 1
        if (frame.opcode !== 0x1) continue
        return JSON.parse(frame.payload.toString('utf8'))
      }
      if (this.closed) throw new Error(`${label}: socket closed before frame arrived`)
      if (Date.now() > deadline) throw new Error(`${label}: timeout after ${timeoutMs}ms`)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  async waitFor(predicate, label, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const json = await this.nextJson(label, Math.max(1, deadline - Date.now()))
      if (predicate(json)) return json
    }
  }

  #sendFrame(opcode, payload) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
    const mask = crypto.randomBytes(4)
    const masked = Buffer.alloc(data.length)
    for (let i = 0; i < data.length; i += 1) masked[i] = data[i] ^ mask[i % 4]

    let header
    if (data.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | data.length])
    } else if (data.length < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(data.length, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(data.length), 2)
    }
    this.socket.write(Buffer.concat([header, mask, masked]))
  }

  sendJson(value) {
    this.#sendFrame(0x1, JSON.stringify(value))
  }

  close() {
    if (this.closed) return
    try {
      this.#sendFrame(0x8, Buffer.from([0x03, 0xe8]))
    } catch {
      // ignore
    }
    this.socket.destroy()
    this.closed = true
  }
}

/**
 * 完成一次 WebSocket 握手。成功返回 {client, statusLine, headers, key}；
 * 服务端拒绝（destroy / 非 101）时 reject。
 */
function wsHandshake(port, { path = '/remote/logcat/stream', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    const key = crypto.randomBytes(16).toString('base64')
    let chunks = Buffer.alloc(0)
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(error)
    }

    const timer = setTimeout(() => fail(new Error('handshake timeout')), 5000)
    const onError = (error) => fail(error)
    const onClose = () => fail(new Error('socket closed before 101 (upgrade rejected?)'))

    const onData = (chunk) => {
      chunks = Buffer.concat([chunks, chunk])
      const end = chunks.indexOf(Buffer.from('\r\n\r\n'))
      if (end === -1) {
        if (chunks.length > 64 * 1024) fail(new Error('handshake header too large'))
        return
      }
      settled = true
      cleanup()
      const head = chunks.subarray(0, end).toString('latin1')
      const rest = chunks.subarray(end + 4)
      const [statusLine, ...lines] = head.split('\r\n')
      const headers = {}
      for (const line of lines) {
        const colon = line.indexOf(':')
        if (colon === -1) continue
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
      }
      if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
        socket.destroy()
        reject(new Error(`expected 101, got: ${statusLine}`))
        return
      }
      const client = new WsClient(socket)
      if (rest.length > 0) client.feed(rest)
      resolve({ statusLine, headers, key, client })
    }

    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)

    socket.write(
      `GET ${path} HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    )
  })
}

/** 断言一次握手被拒绝（没有 101）。 */
async function expectHandshakeRejected(port, options, label) {
  let error
  try {
    const rejected = await wsHandshake(port, options)
    rejected.client.close()
  } catch (caught) {
    error = caught
  }
  assert.ok(error, `${label}：期望握手被拒绝，实际成功升级`)
  assert.match(String(error.message), /closed|101|destroy|rejected|timeout/i)
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const mainFake = createFakeCore()
const mock = createMockCtx()
const { ctx, effects, routes, upgrades, warnings } = mock
let httpServer
let wsClient
let secondWs

const SERIAL = 'serial:5555'
const STREAM_PATH_WITH_SERIAL = `/remote/logcat/stream?serial=${encodeURIComponent(SERIAL)}`

try {
  // 1) 导出形状
  await check('导出 name === "dsh-logcat-plugin"', () => assert.equal(name, 'dsh-logcat-plugin'))
  await check('导出 inject 含 webServer 与 connection', () => {
    assert.ok(Array.isArray(inject))
    assert.ok(inject.includes('webServer'), `inject=${inject.join(',')}`)
    assert.ok(inject.includes('connection'), `inject=${inject.join(',')}`)
  })
  await check('导出 apply 是函数', () => assert.equal(typeof apply, 'function'))
  // cordis 若看到 default 导出，会把 default 值当插件对象并忽略具名 inject；
  // 首次真实装载报 "cannot get property webServer without inject" 后删除了 default，这里防回归。
  await check('i) 无 default 导出（cordis 会忽略具名 inject 的回归点）', () => {
    assert.equal('default' in pluginModule, false, `实际存在 default=${typeof pluginModule.default}`)
  })
  await check('PLUGIN_VERSION 与 package.json version 一致', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(PLUGIN_VERSION, pkg.version)
  })
  await check('connectionServiceOf：缺失/null/无 requestRejection 都视为无 connection', () => {
    assert.equal(connectionServiceOf(undefined), undefined)
    assert.equal(connectionServiceOf({}), undefined)
    assert.equal(connectionServiceOf({ connection: null }), undefined)
    assert.equal(connectionServiceOf({ connection: {} }), undefined)
    const service = { requestRejection() { return undefined } }
    assert.equal(connectionServiceOf({ connection: service }), service)
  })

  await checkAsync('webServer 缺失时 apply 只 warn 不抛错（headless 兜底）', () => {
    const headlessWarnings = []
    const headless = {
      logger: { warn(message) { headlessWarnings.push(message) } },
    }
    apply(headless, {})
    assert.equal(headlessWarnings.length, 1)
    assert.match(headlessWarnings[0], /webServer/)
  })

  // 2) 加载插件（同步注册路由）；主场景 mock 无 connection，走 Host 回退
  await checkAsync('apply(ctx) 无异常且注册 6 条 HTTP route + 1 条 upgrade', () => {
    apply(ctx, { spawn: mainFake.spawn, corePath: CORE_PATH })
    assert.equal(routes.size, 6, `routes=${[...routes.keys()].join(',')}`)
    assert.equal(upgrades.size, 1, `upgrades=${[...upgrades.keys()].join(',')}`)
  })

  await check('无 connection 时 apply 明确 warn 回退鉴权', () => {
    assert.ok(
      warnings.some((message) => /回退|fallback/i.test(message)),
      `warnings=${warnings.join(' | ')}`,
    )
  })

  await check('health 路由 kind=exact path=/remote/logcat/health', () => {
    const route = routes.get('/remote/logcat/health')
    assert.ok(route, 'health 路由未注册')
    assert.equal(route.kind, 'exact')
    assert.equal(route.handler.length, 2, 'handler 应为 (req, res)')
  })

  await check('devices 路由 kind=exact path=/remote/logcat/devices', () => {
    const route = routes.get('/remote/logcat/devices')
    assert.ok(route, 'devices 路由未注册')
    assert.equal(route.kind, 'exact')
    assert.equal(route.handler.length, 2, 'handler 应为 (req, res)')
  })

  await check('connect 路由 kind=exact path=/remote/logcat/connect', () => {
    const route = routes.get('/remote/logcat/connect')
    assert.ok(route, 'connect 路由未注册')
    assert.equal(route.kind, 'exact')
    assert.equal(route.handler.length, 2, 'handler 应为 (req, res)')
  })

  await check('clear 路由 kind=exact path=/remote/logcat/clear', () => {
    const route = routes.get('/remote/logcat/clear')
    assert.ok(route, 'clear 路由未注册')
    assert.equal(route.kind, 'exact')
    assert.equal(route.handler.length, 2, 'handler 应为 (req, res)')
  })

  await check('reset 路由 kind=exact path=/remote/logcat/reset', () => {
    const route = routes.get('/remote/logcat/reset')
    assert.ok(route, 'reset 路由未注册')
    assert.equal(route.kind, 'exact')
    assert.equal(route.handler.length, 2, 'handler 应为 (req, res)')
  })

  await check('createResetHandler 是具名导出工厂', () => {
    assert.equal(typeof createResetHandler, 'function')
    assert.equal(typeof createResetHandler(undefined, { hubs: new Map(), spawnImpl: () => {} }), 'function')
  })

  await check('createConnectHandler 是具名导出工厂', () => {
    assert.equal(typeof createConnectHandler, 'function')
    assert.equal(typeof createConnectHandler(undefined, { spawnImpl: () => {} }), 'function')
  })

  await check('stream 升级路由 path=/remote/logcat/stream', () => {
    const route = upgrades.get('/remote/logcat/stream')
    assert.ok(route, 'stream 升级路由未注册')
    assert.equal(route.handler.length, 3, 'handler 应为 (req, res, head)')
  })

  await check('effect 已登记 health/devices/clear/reset/upgrade/teardown 的 disposer', () => {
    assert.ok(effects.length >= 5, `effects=${effects.length}`)
    assert.ok(effects.every((entry) => typeof entry.dispose === 'function'))
  })

  // 3) 起真实 HTTP 服务，挂上插件注册的 handler
  httpServer = wireServer(mock)
  const port = await listenServer(httpServer)
  const localPath = (path) => `http://127.0.0.1:${port}${path}`

  await checkAsync('GET /remote/logcat/health 返回 200 + {ok:true,contract:v1,version,streams:[]}', async () => {
    const response = await httpRequest(port, '/remote/logcat/health')
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'] ?? '', /application\/json/)
    const body = JSON.parse(response.body)
    assert.deepEqual(body, { ok: true, contract: 'v1', version: PLUGIN_VERSION, streams: [] })
  })

  await checkAsync('health 非 GET → 405', async () => {
    const response = await httpRequest(port, '/remote/logcat/health', { method: 'POST' })
    assert.equal(response.status, 405)
    assert.equal(JSON.parse(response.body).ok, false)
  })

  await checkAsync('health 非本机 Host → 403', async () => {
    const response = await httpRequest(port, '/remote/logcat/health', { host: 'evil.example' })
    assert.equal(response.status, 403)
  })

  await check('缺 Host 在回退分支被拒（isLocalRequest / admitRequest 口径）', () => {
    // HTTP/1.1 缺 Host 会被 Node 的 http server 先回 400，走不到 handler；
    // 这里直接锁 admission 口径：缺 Host ≠ 回环，必须拒绝。
    assert.equal(isLocalRequest({ headers: {} }), false)
    assert.equal(isLocalRequest({ headers: { host: '' } }), false)
    assert.deepEqual(admitRequest({ headers: {} }, undefined), { allowed: false, status: 403 })
  })

  const handshake = await wsHandshake(port, { host: `localhost:${port}`, path: STREAM_PATH_WITH_SERIAL })
  wsClient = handshake.client

  await checkAsync('WS 升级返回 101 + 正确的 Sec-WebSocket-Accept', async () => {
    assert.match(handshake.statusLine, /^HTTP\/1\.1 101\b/)
    const expected = crypto
      .createHash('sha1')
      .update(handshake.key + WS_GUID)
      .digest('base64')
    assert.equal(handshake.headers['sec-websocket-accept'], expected)
    assert.equal(handshake.headers.upgrade?.toLowerCase(), 'websocket')
  })

  await check('网络设备（host:port）WS 升级前会先 adb connect（自愈掉线）', () => {
    assert.ok(
      mainFake.invocations.some(([command, sub, target]) => command === 'adb' && sub === 'connect' && target === SERIAL),
      `invocations=${JSON.stringify(mainFake.invocations.slice(0, 5))}`,
    )
  })

  await checkAsync('首帧是 hello（contract v1 / serial / streamId s1 / latestSeq 0 / backfill []）', async () => {
    const hello = await wsClient.nextJson('hello')
    assert.equal(hello.type, 'hello')
    assert.equal(hello.contract, 'v1')
    assert.equal(hello.streamId, 's1')
    assert.equal(hello.serial, SERIAL)
    assert.equal(hello.latestSeq, 0)
    assert.deepEqual(hello.backfill, [])
  })

  const collected = []
  await checkAsync('lines 帧：seq 单调递增、累积满 200 行、dropped=0、streamId=s1', async () => {
    let lastSeq = 0
    while (collected.length < 200) {
      const frame = await wsClient.waitFor((f) => f.type === 'lines', 'lines frame')
      assert.equal(frame.streamId, 's1')
      assert.ok(frame.seq > lastSeq, `seq 必须单调递增：${lastSeq} -> ${frame.seq}`)
      lastSeq = frame.seq
      assert.ok(Array.isArray(frame.lines) && frame.lines.length > 0, 'lines 必须非空')
      collected.push(...frame.lines)
      assert.equal(frame.seq, collected.length, `seq 应为累计行数（frame=${frame.seq}, 累计=${collected.length}）`)
      assert.equal(frame.dropped, 0)
    }
    assert.equal(collected.length, 200)
  })

  await checkAsync('lines 每行字段严格符合契约 §3.1（t/pid/tid/level/tag/msg）', () => {
    const allowed = new Set(['V', 'D', 'I', 'W', 'E', 'F', 'S', 'A'])
    for (const line of collected) {
      assert.deepEqual(
        Object.keys(line).filter((key) => key !== 'app').sort(),
        ['level', 'msg', 'pid', 't', 'tag', 'tid'],
        `字段不符: ${JSON.stringify(line)}`,
      )
      assert.match(line.t, /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/)
      assert.ok(Number.isInteger(line.pid) && line.pid > 0)
      assert.ok(Number.isInteger(line.tid) && line.tid > 0)
      assert.ok(allowed.has(line.level), `非法 level: ${line.level}`)
      assert.ok(typeof line.tag === 'string' && line.tag.length > 0)
      assert.ok(typeof line.msg === 'string' && line.msg.length > 0)
    }
  })

  await checkAsync('应用层 ping → pong', async () => {
    wsClient.sendJson({ type: 'ping' })
    const pong = await wsClient.waitFor((frame) => frame.type === 'pong', 'pong')
    assert.equal(pong.type, 'pong')
  })

  // 4) devices：spawn 假核 devices 子命令 + adb version 补全
  await checkAsync('GET /remote/logcat/devices → 200 {ok:true, adb, devices}', async () => {
    const response = await httpRequest(port, '/remote/logcat/devices')
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'] ?? '', /application\/json/)
    assert.deepEqual(JSON.parse(response.body), {
      ok: true,
      adb: { path: '/fake/adb', version: '1.0.41' },
      devices: FAKE_DEVICES,
    })
    assert.ok(
      mainFake.invocations.some(([command, sub]) => command === CORE_PATH && sub === 'devices'),
      'devices 必须 spawn 核的 devices 子命令',
    )
  })

  await checkAsync('devices 非 GET → 405', async () => {
    const response = await httpRequest(port, '/remote/logcat/devices', { method: 'POST' })
    assert.equal(response.status, 405)
    assert.equal(JSON.parse(response.body).ok, false)
  })

  await checkAsync('devices 非本机 Host → 403（与 health 同一道鉴权门）', async () => {
    const response = await httpRequest(port, '/remote/logcat/devices', { host: 'evil.example' })
    assert.equal(response.status, 403)
  })

  // 5) 第二个订阅者：同一 serial 复用 hub（不重复 spawn 核），hello 带 latestSeq + backfill
  secondWs = await wsHandshake(port, { path: STREAM_PATH_WITH_SERIAL })
  await checkAsync('新订阅者 hello 带最新 seq 与 backfill（200 行，字段契约 §3.1）', async () => {
    const hello = await secondWs.client.nextJson('hello2')
    assert.equal(hello.type, 'hello')
    assert.equal(hello.contract, 'v1')
    assert.equal(hello.streamId, 's1')
    assert.equal(hello.serial, SERIAL)
    assert.equal(hello.latestSeq, 200)
    assert.equal(hello.backfill.length, 200)
    for (const line of hello.backfill) {
      assert.deepEqual(Object.keys(line).filter((key) => key !== 'app').sort(), ['level', 'msg', 'pid', 't', 'tag', 'tid'])
    }
    assert.equal(
      mainFake.invocations.filter(([command, sub]) => command === CORE_PATH && sub === 'stream').length,
      1,
      '同一 serial 应复用同一个 hub/核进程',
    )
  })

  // 6) POST clear：清宿主尾缓冲并广播 cleared；不动设备（不 spawn 核 clear、不杀核）
  await checkAsync('POST /remote/logcat/clear → {ok:true} 且两个订阅者都收到 cleared', async () => {
    const response = await httpRequest(port, '/remote/logcat/clear', {
      method: 'POST',
      body: { streamId: 's1' },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), { ok: true })
    const clearedA = await wsClient.waitFor((f) => f.type === 'cleared', 'cleared A')
    const clearedB = await secondWs.client.waitFor((f) => f.type === 'cleared', 'cleared B')
    assert.equal(clearedA.streamId, 's1')
    assert.equal(clearedB.streamId, 's1')
    assert.equal(mainFake.streamKilled, false, 'clear 不许动设备/核进程')
    assert.equal(
      mainFake.invocations.some(([command, sub]) => command === CORE_PATH && sub === 'clear'),
      false,
      'clear 不应调用核的 clear 子命令',
    )
  })

  // 7) WS 缺 serial：自动选第一台 state==='device' 的设备；无设备则 error no_device + close
  await checkAsync('WS 缺 serial → 自动选第一台 device（hello.serial）', async () => {
    const auto = await wsHandshake(port)
    try {
      const hello = await auto.client.nextJson('auto hello')
      assert.equal(hello.type, 'hello')
      assert.equal(hello.contract, 'v1')
      assert.equal(hello.serial, SERIAL)
      assert.equal(hello.streamId, 's1')
    } finally {
      auto.client.close()
    }
  })

  await checkAsync('无设备时 WS 缺 serial → error no_device 后关闭', async () => {
    await withScenario({ fakeCore: createFakeCore({ devices: [] }) }, async ({ port: scenarioPort }) => {
      const bare = await wsHandshake(scenarioPort)
      try {
        const error = await bare.client.nextJson('no_device')
        assert.equal(error.type, 'error')
        assert.equal(error.code, 'no_device')
        assert.equal(error.streamId, 's1')
      } finally {
        bare.client.close()
      }
    })
  })

  // 8) 非本机 Host 的升级请求必须没有 101（主场景无 connection，走回退）
  await checkAsync('非本机 Host 的 WS 升级被 destroy（拿不到 101）', async () => {
    await expectHandshakeRejected(port, { host: 'evil.example', path: STREAM_PATH_WITH_SERIAL }, '回退 Host 校验')
  })

  // -------------------------------------------------------------------------
  // 9) admission（ctx.connection.requestRejection）用例
  // -------------------------------------------------------------------------

  await checkAsync('a) requestRejection 返回 403 → HTTP health 403 JSON', async () => {
    await withScenario({ connection: { requestRejection: () => 403 } }, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/health')
      assert.equal(response.status, 403)
      assert.match(response.headers['content-type'] ?? '', /application\/json/)
      const body = JSON.parse(response.body)
      assert.equal(body.ok, false)
      assert.equal(body.code, 'forbidden')
    })
  })

  await checkAsync('a2) requestRejection 返回 401 → HTTP health 401 JSON（登录态语义透传）', async () => {
    await withScenario({ connection: { requestRejection: () => 401 } }, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/health')
      assert.equal(response.status, 401)
      const body = JSON.parse(response.body)
      assert.equal(body.ok, false)
      assert.equal(body.code, 'unauthorized')
    })
  })

  await checkAsync('b) requestRejection 返回 403 → WS 升级被 destroy（拿不到 101）', async () => {
    await withScenario({ connection: { requestRejection: () => 403 } }, async ({ port: scenarioPort }) => {
      await expectHandshakeRejected(scenarioPort, { path: STREAM_PATH_WITH_SERIAL }, 'connection 拒绝')
    })
  })

  await checkAsync('c) requestRejection 放行 + Host=evil.example → HTTP health 仍 200（以 connection 为准）', async () => {
    await withScenario({ connection: { requestRejection: () => undefined } }, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/health', { host: 'evil.example' })
      assert.equal(response.status, 200)
      assert.equal(JSON.parse(response.body).ok, true)
    })
  })

  await checkAsync('c2) requestRejection 放行 + Host=evil.example → WS 升级仍 101 + hello', async () => {
    await withScenario({ connection: { requestRejection: () => undefined } }, async ({ port: scenarioPort }) => {
      const allowed = await wsHandshake(scenarioPort, {
        host: 'evil.example',
        path: STREAM_PATH_WITH_SERIAL,
      })
      try {
        assert.match(allowed.statusLine, /^HTTP\/1\.1 101\b/)
        const hello = await allowed.client.nextJson('hello')
        assert.equal(hello.type, 'hello')
      } finally {
        allowed.client.close()
      }
    })
  })

  await checkAsync('d) ctx.connection 缺失 → Host 回环放行、非回环拒绝', async () => {
    await withScenario({}, async ({ port: scenarioPort }) => {
      const loopback = await httpRequest(scenarioPort, '/remote/logcat/health')
      assert.equal(loopback.status, 200)
      const foreign = await httpRequest(scenarioPort, '/remote/logcat/health', { host: 'evil.example' })
      assert.equal(foreign.status, 403)
    })
  })

  await checkAsync('d2) connection 存在但 requestRejection 非函数 → 视作无 connection，回退 Host', async () => {
    await withScenario({ connection: { state: {} } }, async ({ port: scenarioPort }) => {
      const loopback = await httpRequest(scenarioPort, '/remote/logcat/health')
      assert.equal(loopback.status, 200)
      const foreign = await httpRequest(scenarioPort, '/remote/logcat/health', { host: 'evil.example' })
      assert.equal(foreign.status, 403)
    })
  })

  await checkAsync('d3) requestRejection 抛异常 → fail closed（HTTP 403）', async () => {
    await withScenario(
      { connection: { requestRejection: () => { throw new Error('auth backend down') } } },
      async ({ port: scenarioPort }) => {
        const response = await httpRequest(scenarioPort, '/remote/logcat/health')
        assert.equal(response.status, 403)
        assert.equal(JSON.parse(response.body).code, 'forbidden')
      },
    )
  })

  // -------------------------------------------------------------------------
  // 10) devices / clear 的失败路径
  // -------------------------------------------------------------------------

  await checkAsync('devices 核缺失（spawn ENOENT）→ 503 core_missing', async () => {
    await withScenario({ fakeCore: createFakeCore({ devicesMode: 'missing' }) }, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/devices')
      assert.equal(response.status, 503)
      const body = JSON.parse(response.body)
      assert.equal(body.ok, false)
      assert.equal(body.code, 'core_missing')
      assert.match(body.message, /ENOENT|failed/)
    })
  })

  await checkAsync('devices 核非零退出 → 503 core_failed', async () => {
    await withScenario({ fakeCore: createFakeCore({ devicesMode: 'failed' }) }, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/devices')
      assert.equal(response.status, 503)
      const body = JSON.parse(response.body)
      assert.equal(body.ok, false)
      assert.equal(body.code, 'core_failed')
      assert.match(body.message, /exited with code 1/)
    })
  })

  await checkAsync('devices 核输出非法 JSON → 503 core_failed', async () => {
    await withScenario({ fakeCore: createFakeCore({ devicesMode: 'garbage' }) }, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/devices')
      assert.equal(response.status, 503)
      const body = JSON.parse(response.body)
      assert.equal(body.ok, false)
      assert.equal(body.code, 'core_failed')
      assert.match(body.message, /invalid devices output/)
    })
  })

  await checkAsync('clear 指定不存在的 streamId → 404 stream_not_found', async () => {
    await withScenario({}, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/clear', {
        method: 'POST',
        body: { streamId: 'nope' },
      })
      assert.equal(response.status, 404)
      const body = JSON.parse(response.body)
      assert.equal(body.ok, false)
      assert.equal(body.code, 'stream_not_found')
    })
  })

  await checkAsync('clear 不带 body / 无活动流 → {ok:true}', async () => {
    await withScenario({}, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/clear', { method: 'POST' })
      assert.equal(response.status, 200)
      assert.deepEqual(JSON.parse(response.body), { ok: true })
    })
  })

  await checkAsync('clear 非 POST → 405', async () => {
    await withScenario({}, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/clear')
      assert.equal(response.status, 405)
    })
  })

  // -------------------------------------------------------------------------
  // 12) POST reconnect：网络设备先 adb connect，再重启核（--since 续读）
  // -------------------------------------------------------------------------

  await checkAsync('POST /remote/logcat/reset：adb 掉线（offline）→ 先 adb connect + 广播 cleared + 核重启（不带 --since）', async () => {
    const offlineCore = createFakeCore({ devices: [{ serial: SERIAL, state: 'offline' }] })
    await withScenario({ fakeCore: offlineCore }, async ({ port: scenarioPort, fake }) => {
      const ws = await wsHandshake(scenarioPort, { path: STREAM_PATH_WITH_SERIAL })
      try {
        await ws.client.nextJson('hello')
        await ws.client.waitFor((frame) => frame.type === 'lines', 'lines before reset')
        const connects = () =>
          fake.invocations.filter(([command, sub]) => command === 'adb' && sub === 'connect').length
        const before = connects()
        const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
          method: 'POST',
          body: { serial: SERIAL },
        })
        assert.equal(response.status, 200)
        const body = JSON.parse(response.body)
        assert.equal(body.ok, true)
        assert.deepEqual(body.reset, [SERIAL])
        assert.equal(body.connected.length, 1, '网络设备掉线时应尝试 adb connect')
        assert.equal(body.connected[0].serial, SERIAL)
        assert.notEqual(body.connected[0].skipped, true, 'adb 掉线时不应跳过 adb connect')
        assert.equal(connects(), before + 1, 'reset 自身应 spawn 一次 adb connect')
        const cleared = await ws.client.waitFor((frame) => frame.type === 'cleared', 'cleared after reset')
        assert.equal(cleared.streamId, 's1')
        assert.equal(fake.streamKilled, true, '重置应先杀掉旧核')
        await new Promise((resolve) => setTimeout(resolve, 150))
        const streams = fake.invocations.filter(([command, sub]) => command === CORE_PATH && sub === 'stream')
        assert.ok(streams.length >= 2, `核应重启（stream spawn=${streams.length}）`)
        assert.equal(
          streams[streams.length - 1].includes('--since'),
          false,
          `重置后不带 --since（从头重读）：${JSON.stringify(streams[streams.length - 1])}`,
        )
      } finally {
        ws.client.close()
      }
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
  })

  await checkAsync('POST /remote/logcat/reset：adb 仍在线（state=device）→ 跳过 adb connect，只刷新 logcat', async () => {
    await withScenario({}, async ({ port: scenarioPort, fake }) => {
      const ws = await wsHandshake(scenarioPort, { path: STREAM_PATH_WITH_SERIAL })
      try {
        await ws.client.nextJson('hello')
        await ws.client.waitFor((frame) => frame.type === 'lines', 'lines before reset')
        const connects = () =>
          fake.invocations.filter(([command, sub]) => command === 'adb' && sub === 'connect').length
        const before = connects()
        const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
          method: 'POST',
          body: { serial: SERIAL },
        })
        assert.equal(response.status, 200)
        const body = JSON.parse(response.body)
        assert.equal(body.ok, true)
        assert.deepEqual(body.reset, [SERIAL])
        assert.equal(body.connected.length, 1)
        assert.equal(body.connected[0].serial, SERIAL)
        assert.equal(body.connected[0].ok, true)
        assert.equal(body.connected[0].skipped, true, 'adb 在线时应跳过 adb connect')
        assert.equal(connects(), before, 'adb 在线时 reset 不应再 spawn adb connect')
        // 只刷新 logcat：旧核被杀、新核不带 --since 重启，并广播 cleared
        const cleared = await ws.client.waitFor((frame) => frame.type === 'cleared', 'cleared after reset')
        assert.equal(cleared.streamId, 's1')
        assert.equal(fake.streamKilled, true, '刷新应先杀掉旧核')
        await new Promise((resolve) => setTimeout(resolve, 150))
        const streams = fake.invocations.filter(([command, sub]) => command === CORE_PATH && sub === 'stream')
        assert.ok(streams.length >= 2, `核应重启（stream spawn=${streams.length}）`)
        assert.equal(
          streams[streams.length - 1].includes('--since'),
          false,
          `刷新后不带 --since（从头重读）：${JSON.stringify(streams[streams.length - 1])}`,
        )
        assert.ok(
          fake.invocations.some(([command, sub]) => command === CORE_PATH && sub === 'devices'),
          '应先读一次 adb 设备状态（devices 子命令）再决定是否 adb connect',
        )
      } finally {
        ws.client.close()
      }
      await new Promise((resolve) => setTimeout(resolve, 60))
    })
  })

  await checkAsync('POST /remote/logcat/reset：adb server 卡死 → 探针超时 → SIGKILL 监听 → start-server → 复验 → 恢复刷新（adbRestarted:true）', async () => {
    const hungCore = createFakeCore({ adbServerHung: true })
    const kills = []
    await withScenario(
      {
        fakeCore: hungCore,
        adbServer: {
          probeTimeoutMs: 80,
          startServerTimeoutMs: 500,
          killImpl: (pid, signal) => {
            kills.push([pid, signal])
          },
          sleepImpl: async () => {},
        },
      },
      async ({ port: scenarioPort, fake }) => {
        const ws = await wsHandshake(scenarioPort, { path: STREAM_PATH_WITH_SERIAL })
        try {
          await ws.client.nextJson('hello')
          await ws.client.waitFor((frame) => frame.type === 'lines', 'lines before reset')
          const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
            method: 'POST',
            body: { serial: SERIAL },
          })
          assert.equal(response.status, 200)
          const body = JSON.parse(response.body)
          assert.equal(body.ok, true)
          assert.equal(body.adbRestarted, true, '发生自动重启时响应应带 adbRestarted:true')
          assert.deepEqual(kills, [[4242, 'SIGKILL']], '应 SIGKILL 5037 的 adb 监听进程')
          assert.ok(
            fake.invocations.some(([command, sub]) => command === 'adb' && sub === 'start-server'),
            '应执行 adb start-server',
          )
          assert.deepEqual(body.reset, [SERIAL], '设备已在线（复验通过）→ reset 照常执行')
          const cleared = await ws.client.waitFor((frame) => frame.type === 'cleared', 'cleared after reset')
          assert.equal(cleared.streamId, 's1')
        } finally {
          ws.client.close()
        }
        await new Promise((resolve) => setTimeout(resolve, 60))
      },
    )
  })

  await checkAsync('POST /remote/logcat/reset：adb connect 报 No route to host 但 TCP 可达 → 重启 adb server 并重试 connect（adbRestarted:true）', async () => {
    const brokenCore = createFakeCore({ devices: [], adbConnectBroken: true })
    const kills = []
    await withScenario(
      {
        fakeCore: brokenCore,
        adbServer: {
          tcpProbeImpl: async (address) => address === SERIAL,
          killImpl: (pid, signal) => {
            kills.push([pid, signal])
          },
          sleepImpl: async () => {},
        },
      },
      async ({ port: scenarioPort, fake }) => {
        const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
          method: 'POST',
          body: { serial: SERIAL },
        })
        assert.equal(response.status, 200)
        const body = JSON.parse(response.body)
        assert.equal(body.ok, true)
        assert.equal(body.adbRestarted, true, '发生自动重启时响应应带 adbRestarted:true')
        assert.deepEqual(kills, [[4242, 'SIGKILL']], '应 SIGKILL 5037 的 adb 监听进程')
        assert.equal(body.connected.length, 1)
        assert.equal(body.connected[0].ok, true, '重启后重试 adb connect 应成功')
        assert.notEqual(body.connected[0].skipped, true, '重试成功后不应带 skipped')
        const connects = fake.invocations.filter(
          ([command, sub]) => command === 'adb' && sub === 'connect',
        )
        assert.equal(connects.length, 2, 'connect 失败后应重试一次')
        assert.ok(
          fake.invocations.some(([command, sub]) => command === 'adb' && sub === 'start-server'),
          '应执行 adb start-server',
        )
      },
    )
  })

  await checkAsync('POST /remote/logcat/reset：重启 1 次后 connect 仍失败 → 继续「清理 → 重启 → 重连」，第 3 轮恢复成功', async () => {
    // 真机现象：重启后第一次 connect 仍立即 No route to host；DEV-033 要求最多 3 轮。
    const stubbornCore = createFakeCore({
      devices: [],
      adbConnectBroken: true,
      adbConnectHealAfterRestarts: 2,
    })
    const kills = []
    const sleeps = []
    await withScenario(
      {
        fakeCore: stubbornCore,
        adbServer: {
          tcpProbeImpl: async (address) => address === SERIAL,
          killImpl: (pid, signal) => {
            kills.push([pid, signal])
          },
          sleepImpl: async (ms) => {
            sleeps.push(ms)
          },
        },
      },
      async ({ port: scenarioPort, fake }) => {
        const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
          method: 'POST',
          body: { serial: SERIAL },
        })
        assert.equal(response.status, 200)
        const body = JSON.parse(response.body)
        assert.equal(body.ok, true)
        assert.equal(body.adbRestarted, true)
        assert.equal(body.connected.length, 1)
        assert.equal(body.connected[0].ok, true, '第 3 轮重连应成功')
        assert.notEqual(body.connected[0].skipped, true, '重试成功后不应带 skipped')
        const connects = fake.invocations.filter(
          ([command, sub]) => command === 'adb' && sub === 'connect',
        )
        const starts = fake.invocations.filter(
          ([command, sub]) => command === 'adb' && sub === 'start-server',
        )
        assert.equal(connects.length, 4, '首连失败 + 3 轮重试 = 4 次 adb connect')
        assert.equal(starts.length, 3, '应重启 adb server 3 次（每轮一次）')
        assert.deepEqual(
          kills,
          [
            [4242, 'SIGKILL'],
            [4242, 'SIGKILL'],
            [4242, 'SIGKILL'],
          ],
          '每轮都应 SIGKILL 旧 adb server 监听',
        )
        // sleepImpl 同时承接 recoverAdbServer 的 150ms 稳定等待，这里只看轮间等待。
        assert.deepEqual(
          sleeps.filter((ms) => ms === 500),
          [500, 500],
          '轮间应等待 ADB_HEAL_RETRY_DELAY_MS（最后一轮后不等）',
        )
      },
    )
  })

  await checkAsync('POST /remote/logcat/reset：3 轮重启后 connect 仍失败 → 停止重试并如实返回 ok:false（不会无限循环）', async () => {
    const deadCore = createFakeCore({
      devices: [],
      adbConnectBroken: true,
      adbConnectHealAfterRestarts: 99,
    })
    const kills = []
    await withScenario(
      {
        fakeCore: deadCore,
        adbServer: {
          tcpProbeImpl: async (address) => address === SERIAL,
          killImpl: (pid, signal) => {
            kills.push([pid, signal])
          },
          sleepImpl: async () => {},
        },
      },
      async ({ port: scenarioPort, fake }) => {
        const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
          method: 'POST',
          body: { serial: SERIAL },
        })
        assert.equal(response.status, 200)
        const body = JSON.parse(response.body)
        assert.equal(body.ok, true)
        assert.equal(body.adbRestarted, true)
        assert.equal(body.connected[0].ok, false, '3 轮后仍失败应如实返回 ok:false')
        const connects = fake.invocations.filter(
          ([command, sub]) => command === 'adb' && sub === 'connect',
        )
        const starts = fake.invocations.filter(
          ([command, sub]) => command === 'adb' && sub === 'start-server',
        )
        assert.equal(connects.length, 4, '首连 + 3 轮重试')
        assert.equal(starts.length, 3, '只应做 ADB_HEAL_MAX_ROUNDS 轮')
        assert.equal(kills.length, 3)
      },
    )
  })

  await checkAsync('POST /remote/logcat/reset：adb connect 失败且 TCP 不可达（设备真掉线）→ 不重启 adb server', async () => {
    const brokenCore = createFakeCore({ devices: [], adbConnectBroken: true })
    const kills = []
    await withScenario(
      {
        fakeCore: brokenCore,
        adbServer: {
          tcpProbeImpl: async () => false,
          killImpl: (pid, signal) => {
            kills.push([pid, signal])
          },
          sleepImpl: async () => {},
        },
      },
      async ({ port: scenarioPort, fake }) => {
        const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
          method: 'POST',
          body: { serial: SERIAL },
        })
        assert.equal(response.status, 200)
        const body = JSON.parse(response.body)
        assert.equal(body.ok, true)
        assert.equal('adbRestarted' in body, false, 'TCP 不可达时不应重启 adb server')
        assert.deepEqual(kills, [], '不应杀任何进程')
        assert.equal(body.connected[0].ok, false, 'connect 失败结果应原样返回')
        assert.equal(
          fake.invocations.some(([command, sub]) => command === 'adb' && sub === 'start-server'),
          false,
          '不应 start-server',
        )
        assert.equal(
          fake.invocations.filter(([command, sub]) => command === 'adb' && sub === 'connect').length,
          1,
          '不应重试 adb connect',
        )
      },
    )
  })

  await checkAsync('POST /remote/logcat/reset：adb 不在 PATH（adb_missing）→ 即使 TCP 可达也不重启 adb server', async () => {
    const missingCore = createFakeCore({ devices: [], adbConnectBroken: true, adbMissing: true })
    const kills = []
    await withScenario(
      {
        fakeCore: missingCore,
        adbServer: {
          tcpProbeImpl: async () => true,
          killImpl: (pid, signal) => {
            kills.push([pid, signal])
          },
          sleepImpl: async () => {},
        },
      },
      async ({ port: scenarioPort, fake }) => {
        const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
          method: 'POST',
          body: { serial: SERIAL },
        })
        assert.equal(response.status, 200)
        const body = JSON.parse(response.body)
        assert.equal(body.ok, true)
        assert.equal('adbRestarted' in body, false, 'adb_missing 时不应重启 adb server')
        assert.deepEqual(kills, [], 'adb 不存在时不应杀 5037 监听')
        assert.equal(
          fake.invocations.some(([command, sub]) => command === 'adb' && sub === 'start-server'),
          false,
          'adb 不存在时不应 start-server',
        )
        assert.equal(body.connected[0].ok, false)
      },
    )
  })

  await checkAsync('POST /remote/logcat/reset：adb 健康 → 不探测性杀进程（不调用 lsof / 不 SIGKILL）', async () => {
    await withScenario({}, async ({ port: scenarioPort, fake }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
        method: 'POST',
        body: { serial: SERIAL },
      })
      const body = JSON.parse(response.body)
      assert.equal(body.ok, true)
      assert.equal('adbRestarted' in body, false, '健康时响应形状不变（无 adbRestarted 字段）')
      assert.equal(
        fake.invocations.some(([command]) => command === '/usr/sbin/lsof'),
        false,
        '健康时不应调用 lsof',
      )
      assert.equal(
        fake.invocations.some(([command, sub]) => command === 'adb' && sub === 'start-server'),
        false,
        '健康时不应重启 adb server',
      )
    })
  })

  await checkAsync('POST /remote/logcat/reset：adb 状态读不到（devices 失败）→ 保守地照旧 adb connect', async () => {
    const brokenDevices = createFakeCore({ devicesMode: 'failed' })
    await withScenario({ fakeCore: brokenDevices }, async ({ port: scenarioPort, fake }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
        method: 'POST',
        body: { serial: SERIAL },
      })
      assert.equal(response.status, 200)
      const body = JSON.parse(response.body)
      assert.equal(body.connected.length, 1)
      assert.notEqual(body.connected[0].skipped, true)
      assert.ok(
        fake.invocations.some(([command, sub]) => command === 'adb' && sub === 'connect'),
        '设备状态读取失败时仍应尝试 adb connect',
      )
    })
  })

  await checkAsync('POST /remote/logcat/reset 无活动流 → {ok:true, reset:[]}', async () => {
    await withScenario({}, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/reset', { method: 'POST' })
      assert.equal(response.status, 200)
      assert.deepEqual(JSON.parse(response.body), { ok: true, connected: [], reset: [] })
    })
  })

  await checkAsync('没有活动 hub 时设备掉线，reset 带 host:port 也会 adb connect（设备掉线自愈）', async () => {
    const offlineCore = createFakeCore({ devices: [{ serial: SERIAL, state: 'offline' }] })
    await withScenario({ fakeCore: offlineCore }, async ({ port: scenarioPort, fake }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
        method: 'POST',
        body: { serial: SERIAL },
      })
      assert.equal(response.status, 200)
      const body = JSON.parse(response.body)
      assert.deepEqual(body.reset, [], '没有 hub 时不应该有 reset 目标')
      assert.equal(body.connected.length, 1, '没有 hub 也要尝试 adb connect')
      assert.equal(body.connected[0].serial, SERIAL)
      assert.notEqual(body.connected[0].skipped, true)
      assert.ok(
        fake.invocations.some(([command, sub]) => command === 'adb' && sub === 'connect'),
        '应 spawn adb connect',
      )
    })
  })

  await checkAsync('没有活动 hub 但设备在线 → reset 跳过 adb connect，只回 skipped 条目', async () => {
    await withScenario({}, async ({ port: scenarioPort, fake }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/reset', {
        method: 'POST',
        body: { serial: SERIAL },
      })
      assert.equal(response.status, 200)
      const body = JSON.parse(response.body)
      assert.deepEqual(body.reset, [])
      assert.equal(body.connected.length, 1)
      assert.equal(body.connected[0].skipped, true)
      assert.equal(
        fake.invocations.filter(([command, sub]) => command === 'adb' && sub === 'connect').length,
        0,
        'adb 在线时不应 spawn adb connect',
      )
    })
  })

  await checkAsync('reset 非 POST → 405；serial 非字符串 → 400；非本机 Host → 403', async () => {
    await withScenario({}, async ({ port: scenarioPort }) => {
      assert.equal((await httpRequest(scenarioPort, '/remote/logcat/reset')).status, 405)
      assert.equal(
        (await httpRequest(scenarioPort, '/remote/logcat/reset', { method: 'POST', body: { serial: 1 } })).status,
        400,
      )
      assert.equal(
        (await httpRequest(scenarioPort, '/remote/logcat/reset', { method: 'POST', host: 'evil.example' })).status,
        403,
      )
    })
  })

  // -------------------------------------------------------------------------
  // 11) 热重载与 teardown
  // -------------------------------------------------------------------------

  // 先让主场景的订阅者全部离开：最后一次退订会停流并杀核。
  secondWs?.client.close()
  wsClient?.close()
  secondWs = undefined

  await checkAsync('teardown：dispose 注销全部路由、停流并杀核子进程', async () => {
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(mainFake.streamKilled, true, '最后一个订阅者离开后核子进程应被杀')
    for (const entry of [...effects].reverse()) {
      entry.dispose()
    }
    assert.equal(routes.size, 0, 'dispose 后 HTTP 路由应全部注销')
    assert.equal(upgrades.size, 0, 'dispose 后升级路由应注销')
  })

  await checkAsync('热重载自检：dispose 后重新 apply 不撞 duplicate route', async () => {
    // 模拟 DSH profile 热重载：旧 fiber dispose（路由注销、socket/定时器清理）→ 新 fiber apply。
    const first = createMockCtx()
    apply(first.ctx, {})
    assert.ok(first.routes.has('/remote/logcat/health'), '首轮应注册 health 路由')
    assert.ok(first.routes.has('/remote/logcat/devices'), '首轮应注册 devices 路由')
    assert.ok(first.routes.has('/remote/logcat/clear'), '首轮应注册 clear 路由')
    assert.ok(first.routes.has('/remote/logcat/reset'), '首轮应注册 reset 路由')
    assert.ok(first.routes.has('/remote/logcat/file'), '首轮应注册 file 路由')
    assert.ok(first.upgrades.has('/remote/logcat/stream'), '首轮应注册 stream 升级路由')
    for (const entry of [...first.effects].reverse()) entry.dispose()
    assert.equal(first.routes.size, 0, 'dispose 后 HTTP 路由应注销')
    assert.equal(first.upgrades.size, 0, 'dispose 后 stream 升级路由应注销')

    const second = createMockCtx()
    apply(second.ctx, {}) // 新 ctx 新路由表；复用场景由 dispose 保证了路由已清空
    assert.ok(second.routes.has('/remote/logcat/health'), '重新 apply 后应注册 health 路由')
    assert.ok(second.routes.has('/remote/logcat/devices'), '重新 apply 后应注册 devices 路由')
    assert.ok(second.routes.has('/remote/logcat/clear'), '重新 apply 后应注册 clear 路由')
    assert.ok(second.routes.has('/remote/logcat/reset'), '重新 apply 后应注册 reset 路由')
    assert.ok(second.routes.has('/remote/logcat/file'), '重新 apply 后应注册 file 路由')
    assert.ok(second.upgrades.has('/remote/logcat/stream'), '重新 apply 后应注册 stream 升级路由')
    for (const entry of [...second.effects].reverse()) entry.dispose()
  })

  // localPath 仅保留给后续可能的日志/断言（避免 no-unused 噪音时也可删）。
  void localPath
} catch (error) {
  record(false, 'harness 主体异常', error)
} finally {
  try {
    secondWs?.client.close()
  } catch {
    // ignore
  }
  try {
    wsClient?.close()
  } catch {
    // ignore
  }
  try {
    for (const entry of [...effects].reverse()) entry.dispose()
  } catch (error) {
    record(false, 'teardown 异常', error)
  }
  await closeServer(httpServer)

  const passed = results.filter((entry) => entry.ok).length
  const failed = results.length - passed
  console.log('')
  console.log(`RESULT: ${passed} passed, ${failed} failed`)
  if (warnings.length > 0) {
    console.log(`WARN: ${warnings.join(' | ')}`)
  }
  process.exit(failed === 0 ? 0 : 1)
}

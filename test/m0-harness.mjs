#!/usr/bin/env node
/**
 * M0 通道 spike 的本地 harness（零第三方依赖的客户端；服务端用插件自身的 ws）。
 *
 * 做的事：
 *   1. 用 mock ctx（inject / effect / webServer / connection）加载 lib/index.js，断言插件
 *      注册了 GET /remote/logcat/health 与 WS /remote/logcat/stream，且声明了
 *      webServer + connection 两个注入依赖。
 *   2. 起真实 node:http 服务挂上插件的 handler，验证 health JSON（含 version）。
 *   3. 手写最小 RFC 6455 客户端完成 Upgrade 握手（自己校验 Sec-WebSocket-Accept），
 *      验证 101 + hello 帧 + 首帧 lines（200 行、字段按契约 §3.1）+ ping/pong。
 *   4. 鉴权门用例：
 *      a) connection.requestRejection 返回拒绝 → HTTP health 401/403 JSON；
 *      b) 拒绝时 WS 升级不返回 101（连接被 destroy）；
 *      c) requestRejection 放行 → 即使 Host 是恶意值也放行（以 connection 为准）；
 *      d) ctx.connection 缺失 → Host 回环放行、非回环/缺 Host 拒绝；
 *      另含 connection 非函数对象、requestRejection 抛异常（fail closed）等边界。
 *
 * 客户端只用 node 内置模块，不 import ws；服务端由 lib/index.js 自己 import。
 *
 * 用法：node test/m0-harness.mjs
 * 退出码：0 全 PASS；1 有 FAIL。
 */

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { readFileSync } from 'node:fs'
import { once } from 'node:events'

import {
  PLUGIN_VERSION,
  admitRequest,
  apply,
  connectionServiceOf,
  formatThreadTime,
  inject,
  isLocalRequest,
  makeFakeLine,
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

function check(label, fn) {
  try {
    fn()
    record(true, label)
  } catch (error) {
    record(false, label, error)
  }
}

async function checkAsync(label, fn) {
  try {
    await fn()
    record(true, label)
  } catch (error) {
    record(false, label, error)
  }
}

// ---------------------------------------------------------------------------
// mock ctx：cordis Context 的最小可观测替身
// ---------------------------------------------------------------------------

/**
 * @param {{ connection?: unknown }} [options]
 *   `connection` 只在显式传入时挂到 ctx 上；不传 = "该宿主没有 connection 服务"。
 *   mock 的 requestRejection 行为由调用方给的函数决定（可控返回值/抛错）。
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
    /**
     * cordis 的 inject 语义：依赖就绪时回调。
     * mock 里 webServer 总是就绪，所以同步调用以保持断言线性。
     */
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
  const mock = createMockCtx(options)
  apply(mock.ctx, {})
  const server = wireServer(mock)
  const port = await listenServer(server)
  return {
    ...mock,
    server,
    port,
    async close() {
      // dispose 先做：插件 teardown 会关掉定时器与已升级的 socket。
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
 * @param {{ method?: string, host?: string | null }} [options]
 *   `host: null` 表示**不发 Host 头**（用于验证缺 Host 被拒）。
 */
function httpRequest(port, path, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const omitHost = host === null
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: omitHost ? {} : { host },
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
    req.end()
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

const mock = createMockCtx()

const { ctx, effects, routes, upgrades, warnings } = mock
let httpServer
let wsClient

try {
  // 1) 导出形状
  check('导出 name === "dsh-logcat-plugin"', () => assert.equal(name, 'dsh-logcat-plugin'))
  check('导出 inject 含 webServer 与 connection', () => {
    assert.ok(Array.isArray(inject))
    assert.ok(inject.includes('webServer'), `inject=${inject.join(',')}`)
    assert.ok(inject.includes('connection'), `inject=${inject.join(',')}`)
  })
  check('导出 apply 是函数', () => assert.equal(typeof apply, 'function'))
  // cordis 若看到 default 导出，会把 default 值当插件对象并忽略具名 inject；
  // 首次真实装载报 "cannot get property webServer without inject" 后删除了 default，这里防回归。
  check('i) 无 default 导出（cordis 会忽略具名 inject 的回归点）', () => {
    assert.equal('default' in pluginModule, false, `实际存在 default=${typeof pluginModule.default}`)
  })
  check('PLUGIN_VERSION 与 package.json version 一致', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(PLUGIN_VERSION, pkg.version)
  })
  check('connectionServiceOf：缺失/null/无 requestRejection 都视为无 connection', () => {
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
  await checkAsync('apply(ctx) 无异常且注册 2 条 route/upgrade', () => {
    apply(ctx, {})
    assert.equal(routes.size, 1, `routes=${[...routes.keys()].join(',')}`)
    assert.equal(upgrades.size, 1, `upgrades=${[...upgrades.keys()].join(',')}`)
  })

  check('无 connection 时 apply 明确 warn 回退鉴权', () => {
    assert.ok(
      warnings.some((message) => /回退|fallback/i.test(message)),
      `warnings=${warnings.join(' | ')}`,
    )
  })

  check('health 路由 kind=exact path=/remote/logcat/health', () => {
    const route = routes.get('/remote/logcat/health')
    assert.ok(route, 'health 路由未注册')
    assert.equal(route.kind, 'exact')
    assert.equal(route.handler.length, 2, 'handler 应为 (req, res)')
  })

  check('stream 升级路由 path=/remote/logcat/stream', () => {
    const route = upgrades.get('/remote/logcat/stream')
    assert.ok(route, 'stream 升级路由未注册')
    assert.equal(route.handler.length, 3, 'handler 应为 (req, res, head)')
  })

  check('effect 已登记 health/upgrade/teardown 的 disposer', () => {
    assert.ok(effects.length >= 3, `effects=${effects.length}`)
    assert.ok(effects.every((entry) => typeof entry.dispose === 'function'))
  })

  // 3) 起真实 HTTP 服务，挂上插件注册的 handler
  httpServer = wireServer(mock)
  const port = await listenServer(httpServer)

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

  check('缺 Host 在回退分支被拒（isLocalRequest / admitRequest 口径）', () => {
    // HTTP/1.1 缺 Host 会被 Node 的 http server 先回 400，走不到 handler；
    // 这里直接锁 admission 口径：缺 Host ≠ 回环，必须拒绝。
    assert.equal(isLocalRequest({ headers: {} }), false)
    assert.equal(isLocalRequest({ headers: { host: '' } }), false)
    assert.deepEqual(admitRequest({ headers: {} }, undefined), { allowed: false, status: 403 })
  })

  const handshake = await wsHandshake(port, { host: `localhost:${port}` })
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

  await checkAsync('首帧是 hello（contract v1 / streamId s1 / latestSeq 0 / backfill []）', async () => {
    const hello = await wsClient.nextJson('hello')
    assert.equal(hello.type, 'hello')
    assert.equal(hello.contract, 'v1')
    assert.equal(hello.streamId, 's1')
    assert.equal(hello.latestSeq, 0)
    assert.deepEqual(hello.backfill, [])
  })

  let firstLines
  await checkAsync('第二帧是 lines（seq=200 / 200 行 / dropped=0）', async () => {
    firstLines = await wsClient.nextJson('first lines')
    assert.equal(firstLines.type, 'lines')
    assert.equal(firstLines.streamId, 's1')
    assert.equal(firstLines.seq, 200)
    assert.equal(firstLines.dropped, 0)
    assert.equal(firstLines.lines.length, 200)
  })

  await checkAsync('lines 每行字段严格符合契约 §3.1（t/pid/tid/level/tag/msg）', () => {
    const allowed = new Set(['V', 'D', 'I', 'W', 'E', 'F', 'S', 'A'])
    for (const line of firstLines.lines) {
      assert.deepEqual(
        Object.keys(line).sort(),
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

  await checkAsync('帧间 seq 单调递增（下一帧 seq=400）', async () => {
    const second = await wsClient.waitFor(
      (frame) => frame.type === 'lines' && frame.seq === 400,
      'second lines',
    )
    assert.equal(second.seq, 400)
    assert.equal(second.lines.length, 200)
  })

  await checkAsync('应用层 ping → pong', async () => {
    wsClient.sendJson({ type: 'ping' })
    const pong = await wsClient.waitFor((frame) => frame.type === 'pong', 'pong')
    assert.equal(pong.type, 'pong')
  })

  // 4) 非本机 Host 的升级请求必须没有 101（主场景无 connection，走回退）
  await checkAsync('非本机 Host 的 WS 升级被 destroy（拿不到 101）', async () => {
    await expectHandshakeRejected(port, { host: 'evil.example' }, '回退 Host 校验')
  })

  // -------------------------------------------------------------------------
  // 5) admission（ctx.connection.requestRejection）用例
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
      await expectHandshakeRejected(scenarioPort, {}, 'connection 拒绝')
    })
  })

  await checkAsync('c) requestRejection 放行 + Host=evil.example → HTTP health 仍 200（以 connection 为准）', async () => {
    await withScenario({ connection: { requestRejection: () => undefined } }, async ({ port: scenarioPort }) => {
      const response = await httpRequest(scenarioPort, '/remote/logcat/health', { host: 'evil.example' })
      assert.equal(response.status, 200)
      assert.equal(JSON.parse(response.body).ok, true)
    })
  })

  await checkAsync('c2) requestRejection 放行 + Host=evil.example → WS 升级仍 101（以 connection 为准）', async () => {
    await withScenario({ connection: { requestRejection: () => undefined } }, async ({ port: scenarioPort }) => {
      const allowed = await wsHandshake(scenarioPort, { host: 'evil.example' })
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
  // 6) 热重载与 teardown
  // -------------------------------------------------------------------------

  await checkAsync('热重载自检：dispose 后重新 apply 不撞 duplicate route', async () => {
    // 模拟 DSH profile 热重载：旧 fiber dispose（路由注销、socket/定时器清理）→ 新 fiber apply。
    const first = createMockCtx()
    apply(first.ctx)
    assert.ok(first.routes.has('/remote/logcat/health'), '首轮应注册 health 路由')
    assert.ok(first.upgrades.has('/remote/logcat/stream'), '首轮应注册 stream 升级路由')
    for (const entry of [...first.effects].reverse()) entry.dispose()
    assert.equal(first.routes.size, 0, 'dispose 后 health 路由应注销')
    assert.equal(first.upgrades.size, 0, 'dispose 后 stream 升级路由应注销')

    const second = createMockCtx()
    apply(second.ctx) // 不复用旧 ctx 的路由表时也应成功；复用场景由 dispose 保证了路由已清空
    assert.ok(second.routes.has('/remote/logcat/health'), '重新 apply 后应注册 health 路由')
    assert.ok(second.upgrades.has('/remote/logcat/stream'), '重新 apply 后应注册 stream 升级路由')
    for (const entry of [...second.effects].reverse()) entry.dispose()
  })

  await checkAsync('teardown disposer 可注销路由且不抛错', async () => {
    wsClient?.close()
    await new Promise((resolve) => setTimeout(resolve, 100))
    for (const entry of [...effects].reverse()) entry.dispose()
    assert.equal(routes.size, 0)
    assert.equal(upgrades.size, 0)
  })
} catch (error) {
  record(false, 'harness 主体异常', error)
} finally {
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

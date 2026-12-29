#!/usr/bin/env node
/**
 * 真机模拟测试套件（DEV-032）
 *
 * 与 m0-harness（假 spawn + 假 logcat-core）不同：这里用**真实 adb 命令、真实 adb server、
 * 真实设备（station3）、真实 logcat-core**，走插件自己的真实 HTTP / WebSocket 路由，
 * 模拟「adb 链路 / adb server 出问题」的几种情况，断言可观察结果（收行、adb server pid、
 * 设备状态、reset 响应），不是只打接口看 200。
 *
 * 场景（按顺序执行，共享同一个真实 adb server）：
 *   S1 基线：station 在线 → 刷新 → 跳过 adb connect、不重启 adb server（pid 不变）→ 流重置并继续收行。
 *   S2 链路断：`adb disconnect` station → 刷新 → 自动 `adb connect` 拉回（非 skipped）→ 继续收行。
 *   S3 adb server 卡死：SIGSTOP 5037 的 adb server → `adb devices` 无响应 → 刷新 →
 *      3s 探针超时 → SIGKILL 旧 server + `adb start-server` → `adbRestarted:true`、pid 变化 →
 *      自动 `adb connect` → 继续收行。
 *   S4 adb server 异常态（模拟）：起一个「TCP 端口可达但不是 adb」的本机地址 → 刷新 →
 *      `adb connect` 失败 + TCP 可达 → 判定 adb server 异常 → 重启（`adbRestarted:true`）→
 *      重试 connect 仍失败（符合预期）；随后恢复真实 station（`adb connect`）→ 再刷新 → 继续收行。
 *
 * 用法：node test/real-device-sim.mjs
 * 前提：`adb` 在 PATH；station3 在 192.168.3.102:5555（可用 LOGCAT_TEST_SERIAL 覆盖）；
 *       `crates/logcat-core/target/release/logcat-core` 已构建。
 * 副作用：会 SIGSTOP / SIGKILL 真实 adb server、短暂断开再重连设备（finally 里兜底恢复）。
 *       别在别人正用 adb 的机器上并行跑；单独一个终端串行执行。
 * 退出码：0 全 PASS；1 有 FAIL。
 */

import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { WebSocket } from 'ws'

import { apply } from '../lib/index.js'

const execFileAsync = promisify(execFile)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE_PATH = path.join(ROOT, 'crates', 'logcat-core', 'target', 'release', 'logcat-core')
const STATION = process.env.LOGCAT_TEST_SERIAL || '192.168.3.102:5555'
const ADB = process.env.ADB || 'adb'
const LSOF = '/usr/sbin/lsof'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// 结果收集
// ---------------------------------------------------------------------------

const results = []

async function checkAsync(label, fn) {
  console.log(`……  ${label}`)
  try {
    await fn()
    results.push({ ok: true, label })
    console.log(`PASS  ${label}`)
  } catch (error) {
    results.push({ ok: false, label, error })
    console.log(`FAIL  ${label}`)
    console.log(`      ${(error && error.message) || error}`)
  }
}

async function waitUntil(label, fn, { timeoutMs = 20000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    if (Date.now() > deadline) {
      throw new Error(
        `等待超时（${timeoutMs}ms）：${label}${lastError ? `；最后错误：${lastError.message}` : ''}`,
      )
    }
    await sleep(intervalMs)
  }
}

// ---------------------------------------------------------------------------
// 真实 adb / lsof helpers
// ---------------------------------------------------------------------------

async function adb(args, { timeoutMs = 15000 } = {}) {
  const { stdout, stderr } = await execFileAsync(ADB, args, { timeout: timeoutMs, killSignal: 'SIGKILL' })
  return `${stdout}${stderr}`.trim()
}

async function adbDevices({ timeoutMs = 15000 } = {}) {
  const text = await adb(['devices'], { timeoutMs })
  // 冷启动时 stderr 可能带「* daemon not running...」等行 → 从表头之后开始解析。
  const lines = text.split('\n').map((line) => line.trim())
  const headerIndex = lines.findIndex((line) => line.startsWith('List of devices attached'))
  return lines
    .slice(headerIndex >= 0 ? headerIndex + 1 : 0)
    .filter((line) => line.length > 0 && !line.startsWith('*') && !line.startsWith('List of devices'))
    .map((line) => {
      const [serial, state] = line.split(/\s+/)
      return { serial, state }
    })
}

async function adbServerPid() {
  try {
    const { stdout } = await execFileAsync(LSOF, ['-nP', '-iTCP:5037', '-sTCP:LISTEN', '-t'], {
      timeout: 3000,
    })
    const pid = Number(stdout.trim().split('\n')[0])
    return Number.isInteger(pid) && pid > 0 ? pid : 0
  } catch {
    return 0
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 真实 HTTP / WS 载体（mock ctx 只提供 webServer 注册表；spawn 用真实 node:child_process）
// ---------------------------------------------------------------------------

function createMockCtx() {
  const effects = []
  const routes = new Map()
  const upgrades = new Map()
  const warnings = []
  const webServer = {
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
    registerUpgrade(route) {
      if (upgrades.has(route.path)) throw new Error(`duplicate upgrade ${route.path}`)
      upgrades.set(route.path, route)
      return () => upgrades.delete(route.path)
    },
  }
  const ctx = {
    logger: {
      info() {},
      warn(message) {
        warnings.push(String(message))
      },
      error(message) {
        warnings.push(String(message))
      },
    },
    webServer,
    inject(deps, callback) {
      callback(ctx)
    },
    effect(fn) {
      effects.push(fn())
    },
  }
  return { ctx, effects, warnings, routes, upgrades }
}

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

async function postJson(port, pathname, body) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(120000),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`POST ${pathname} 返回非 JSON（${response.status}）：${text.slice(0, 200)}`)
  }
  return { status: response.status, body: json }
}

function openStream(port, serial) {
  const url = `ws://127.0.0.1:${port}/remote/logcat/stream?serial=${encodeURIComponent(serial)}`
  const state = { frames: [], closed: false, error: null, ws: new WebSocket(url) }
  state.ws.on('message', (data) => {
    try {
      state.frames.push(JSON.parse(data.toString()))
    } catch {
      // 非 JSON 帧忽略
    }
  })
  state.ws.on('close', () => {
    state.closed = true
  })
  state.ws.on('error', (error) => {
    state.error = error
  })
  return state
}

function waitSocketOpen(stream, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (stream.ws.readyState === WebSocket.OPEN) {
      resolve()
      return
    }
    const timer = setTimeout(() => reject(new Error('WS open 超时')), timeoutMs)
    stream.ws.once('open', () => {
      clearTimeout(timer)
      resolve()
    })
    stream.ws.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

const lineCountSince = (stream, mark) =>
  stream.frames
    .slice(mark)
    .filter((frame) => frame.type === 'lines')
    .reduce((total, frame) => total + (Array.isArray(frame.lines) ? frame.lines.length : 0), 0)

// cleared 帧之后才是「本次 reset 之后新到的行」：先在 mark 之后找 cleared，返回它之后的下标。
const firstClearedAfter = (stream, mark) => {
  for (let index = mark; index < stream.frames.length; index += 1) {
    if (stream.frames[index].type === 'cleared') return index + 1
  }
  return 0
}

async function waitClearedAfter(stream, mark, timeoutMs = 10000) {
  await waitUntil('标记之后的 cleared 帧（流已重置）', () => firstClearedAfter(stream, mark) > 0, {
    timeoutMs,
    intervalMs: 50,
  })
  return firstClearedAfter(stream, mark)
}

async function waitForLines(stream, mark, timeoutMs = 30000) {
  await waitUntil(
    `等待 mark 之后真正到达的日志行（timeout ${timeoutMs}ms）`,
    () => lineCountSince(stream, mark) > 0,
    { timeoutMs, intervalMs: 100 },
  )
  return lineCountSince(stream, mark)
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  if (!existsSync(CORE_PATH)) throw new Error(`logcat-core 未构建：${CORE_PATH}`)

  const before = await adbDevices()
  console.log(`前置 adb devices：${JSON.stringify(before)}`)
  assert.ok(
    before.some((device) => device.serial === STATION && device.state === 'device'),
    `前置：${STATION} 必须是 device 状态`,
  )

  const mock = createMockCtx()
  // 关键：不传 spawn / adbServer → 用真实 node:child_process.spawn 与真实 adb。
  apply(mock.ctx, { corePath: CORE_PATH })
  const server = wireServer(mock)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  console.log(`测试宿主已启动：http://127.0.0.1:${port}（corePath=${CORE_PATH}）`)

  const stream = openStream(port, STATION)
  let stoppedPid = 0

  // 强行中断（Ctrl+C / kill）时不要留下被 SIGSTOP 的 adb server：杀掉它并拉起一个新的。
  const onSignal = (signal) => {
    if (stoppedPid !== 0) {
      try {
        process.kill(stoppedPid, 'SIGKILL')
      } catch {
        // 已被杀
      }
      stoppedPid = 0
    }
    try {
      execFileSync(ADB, ['start-server'], { timeout: 10000 })
    } catch {
      // ignore
    }
    console.error(`\n收到 ${signal}，已清理被暂停的 adb server 并退出`)
    process.exit(130)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    // ---------------- S1 基线 ----------------
    await checkAsync('S1 基线：真机 station 的流能收到 lines 帧（hello 后）', async () => {
      await waitSocketOpen(stream)
      const hello = await waitUntil('hello 帧', () => stream.frames.find((f) => f.type === 'hello'), {
        timeoutMs: 10000,
      })
      assert.equal(hello.serial, STATION)
      assert.equal(hello.streamId, 's1')
      await waitForLines(stream, 0, 20000)
    })

    await checkAsync('S1 基线：在线设备刷新 → skipped（跳过 adb connect）、不重启 adb server、pid 不变，流重置后继续收行', async () => {
      const pidBefore = await adbServerPid()
      assert.ok(pidBefore > 0, '应能通过 lsof 找到 5037 的 adb server')
      const mark = stream.frames.length
      const { status, body } = await postJson(port, '/remote/logcat/reset', { serial: STATION })
      assert.equal(status, 200)
      assert.equal(body.ok, true)
      assert.equal(body.adbRestarted, undefined, '基线不应重启 adb server')
      const entry = body.connected.find((each) => each.serial === STATION)
      assert.ok(entry, `connected 里应有 ${STATION}：${JSON.stringify(body)}`)
      assert.equal(entry.ok, true)
      assert.equal(entry.skipped, true, '在线设备应跳过 adb connect')
      assert.ok(body.reset.includes(STATION), '刷新应重置该设备的 hub')
      assert.equal(await adbServerPid(), pidBefore, 'adb server pid 应保持不变')
      const lineMark = await waitClearedAfter(stream, mark, 10000)
      await waitForLines(stream, lineMark, 20000)
    })

    // ---------------- S2 链路断开 ----------------
    await checkAsync('S2 链路断：adb disconnect → 刷新 → 自动 adb connect 拉回（非 skipped）→ 收行恢复', async () => {
      await adb(['disconnect', STATION])
      await waitUntil(
        'station 从 adb devices 列表消失',
        async () => !(await adbDevices()).some((device) => device.serial === STATION),
        { timeoutMs: 5000 },
      )
      const pidBefore = await adbServerPid()
      const mark = stream.frames.length
      const { status, body } = await postJson(port, '/remote/logcat/reset', { serial: STATION })
      assert.equal(status, 200)
      assert.equal(body.ok, true)
      assert.equal(body.adbRestarted, undefined, '只是设备断链，不应重启 adb server')
      const entry = body.connected.find((each) => each.serial === STATION)
      assert.ok(entry, `connected 里应有 ${STATION}：${JSON.stringify(body)}`)
      assert.equal(entry.ok, true, `adb connect 应成功：${JSON.stringify(entry)}`)
      assert.notEqual(entry.skipped, true, '断链设备应走 adb connect 而不是跳过')
      assert.equal(await adbServerPid(), pidBefore, 'adb server pid 应保持不变')
      const after = await adbDevices()
      assert.ok(
        after.some((device) => device.serial === STATION && device.state === 'device'),
        `adb connect 后 station 应回到 device：${JSON.stringify(after)}`,
      )
      const lineMark = await waitClearedAfter(stream, mark, 10000)
      await waitForLines(stream, lineMark, 25000)
    })

    // ---------------- S3 adb server 卡死 ----------------
    await checkAsync('S3 adb server 卡死：SIGSTOP → adb devices 无响应 → 刷新 → 3s 探针超时 → SIGKILL + start-server → adbRestarted、pid 变化 → 自动 connect → 收行恢复', async () => {
      const pidBefore = await adbServerPid()
      assert.ok(pidBefore > 0, '应能找到 5037 监听的 adb server pid')
      process.kill(pidBefore, 'SIGSTOP')
      stoppedPid = pidBefore
      try {
        await assert.rejects(
          () => adb(['devices'], { timeoutMs: 1500 }),
          'SIGSTOP 之后 adb devices 应拿不到结果（超时）',
        )
        const mark = stream.frames.length
        const startedAt = Date.now()
        const { status, body } = await postJson(port, '/remote/logcat/reset', { serial: STATION })
        const elapsed = Date.now() - startedAt
        assert.equal(status, 200)
        assert.equal(body.ok, true)
        assert.equal(body.adbRestarted, true, `应重启 adb server：${JSON.stringify(body)}`)
        assert.ok(elapsed >= 2800, `3s 探针应先等满超时（实际 ${elapsed}ms）`)
        const pidAfter = await adbServerPid()
        assert.ok(pidAfter > 0, '重启后应能找到新的 adb server pid')
        assert.notEqual(pidAfter, pidBefore, `adb server 应换成新进程（before=${pidBefore} after=${pidAfter}）`)
        assert.ok(!isAlive(pidBefore), '旧 adb server 应已被 SIGKILL')
        stoppedPid = 0
        const entry = body.connected.find((each) => each.serial === STATION)
        assert.ok(entry, `connected 里应有 ${STATION}：${JSON.stringify(body)}`)
        assert.equal(entry.ok, true, `恢复后自动 adb connect 应成功：${JSON.stringify(entry)}`)
        assert.ok(body.reset.includes(STATION), '恢复后应重置 station 的 hub')
        const devicesNow = await adbDevices()
        assert.ok(
          devicesNow.some((device) => device.serial === STATION && device.state === 'device'),
          `恢复后 station 应在 adb devices 里是 device：${JSON.stringify(devicesNow)}`,
        )
        const lineMark = await waitClearedAfter(stream, mark, 10000)
        await waitForLines(stream, lineMark, 30000)
      } finally {
        if (stoppedPid !== 0) {
          try {
            process.kill(stoppedPid, 'SIGKILL')
          } catch {
            // 已被杀
          }
          stoppedPid = 0
        }
      }
    })

    // ---------------- S4 adb server 异常态（TCP 可达但 adb connect 失败） ----------------
    await checkAsync('S4 异常态（模拟）：TCP 端口可达但 adb connect 失败 → 刷新 → 重启 adb server（adbRestarted:true）→ 重试 connect 仍失败 → 恢复 station 后再刷新 → 收行恢复', async () => {
      const accepted = new Set()
      const listener = net.createServer((socket) => {
        accepted.add(socket)
        socket.on('close', () => accepted.delete(socket))
        // 接受连接但永不回应（不是 adb 协议）→ adb connect 会一直等到 4s 超时。
        socket.on('error', () => {})
      })
      listener.listen(0, '127.0.0.1')
      await once(listener, 'listening')
      const fakeSerial = `127.0.0.1:${listener.address().port}`
      try {
        const pidBefore = await adbServerPid()
        assert.ok(pidBefore > 0, '应能找到 5037 监听的 adb server pid')
        const mark = stream.frames.length
        const { status, body } = await postJson(port, '/remote/logcat/reset', { serial: fakeSerial })
        assert.equal(status, 200)
        assert.equal(body.ok, true)
        assert.equal(body.adbRestarted, true, `TCP 可达 + connect 失败应重启 adb server：${JSON.stringify(body)}`)
        // 本机可能有别的会话此时恰好 `adb kill-server`（adb 日志: "adb server killed by
        // remote request"），我们刚重启的 server 被杀后 lsof 为空。让 adb 自己拉起一个新
        // 的再断言，只要求「现在跑着的 server 不是 pidBefore」——重启行为本身由上面的
        // adbRestarted 与 !isAlive(pidBefore) 证明。
        let pidAfter = await adbServerPid()
        if (!(pidAfter > 0 && pidAfter !== pidBefore)) {
          await adb(['start-server'], { timeoutMs: 10000 }).catch(() => {})
          pidAfter = await waitUntil(
            'adb server 在外部 adb kill-server 干扰后重新起来',
            async () => {
              const pid = await adbServerPid()
              return pid > 0 && pid !== pidBefore ? pid : 0
            },
            { timeoutMs: 10000 },
          )
        }
        assert.ok(
          pidAfter > 0 && pidAfter !== pidBefore,
          `应换成新的 adb server 进程（before=${pidBefore} after=${pidAfter}）`,
        )

        assert.ok(!isAlive(pidBefore), '旧 adb server 应已被 SIGKILL')
        const entry = body.connected.find((each) => each.serial === fakeSerial)
        assert.ok(entry, `connected 里应有 ${fakeSerial}：${JSON.stringify(body)}`)
        assert.equal(entry.ok, false, `重试 connect 对非 adb 端口仍应失败：${JSON.stringify(entry)}`)

        // 真实 station 的 transport 随 adb server 重启丢了 → 手动 adb connect 恢复后刷新应能继续收行。
        await adb(['connect', STATION], { timeoutMs: 10000 })
        await waitUntil(
          'station 回到 adb devices',
          async () => (await adbDevices()).some((d) => d.serial === STATION && d.state === 'device'),
          { timeoutMs: 5000 },
        )
        const mark2 = stream.frames.length
        const again = await postJson(port, '/remote/logcat/reset', { serial: STATION })
        assert.equal(again.status, 200)
        assert.equal(again.body.ok, true)
        assert.ok(again.body.reset.includes(STATION), '恢复后的刷新应重置 station 的 hub')
        const againEntry = again.body.connected.find((each) => each.serial === STATION)
        assert.ok(againEntry && againEntry.ok === true && againEntry.skipped === true, '恢复后刷新应跳过 adb connect')
        const lineMark = await waitClearedAfter(stream, mark2, 10000)
        await waitForLines(stream, lineMark, 30000)
      } finally {
        for (const socket of accepted) socket.destroy()
        await new Promise((resolve) => listener.close(resolve))
      }
    })
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    try {
      stream.ws.close()
    } catch {
      // ignore
    }
    for (const dispose of [...mock.effects].reverse()) {
      try {
        dispose()
      } catch {
        // disposer 失败不阻塞清理
      }
    }
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))

    // 兜底恢复真实设备：若中途失败，确保 adb server 起来、station 连上。
    try {
      await adb(['start-server'], { timeoutMs: 10000 })
    } catch {
      // ignore
    }
    try {
      const devices = await adbDevices()
      if (!devices.some((device) => device.serial === STATION && device.state === 'device')) {
        await adb(['connect', STATION], { timeoutMs: 10000 })
      }
    } catch {
      // ignore
    }
  }

  console.log('')
  for (const warning of mock.warnings) console.log(`  [plugin warn] ${warning}`)
  console.log('')
  const failed = results.filter((result) => !result.ok)
  console.log(`RESULT: ${results.length - failed.length} passed, ${failed.length} failed`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('ERR', error)
  process.exitCode = 1
})

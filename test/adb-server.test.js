/**
 * adb server 卡死自愈：探针识别 + 定位/清理监听 → start-server → 复验。
 *
 * 场景来源：2026-12-17 15:43 adb server 卡在 USB 读线程 join 上，`adb devices`
 * 不返回，reset 只能一路超时（devices 15s + adb connect 4s）。
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { test } from 'node:test'

import {
  ADB_PROBE_TIMEOUT_MS,
  probeAdbServer,
  probeTcpReachable,
  recoverAdbServer,
} from '../src/features/logcat/adb-server.js'

/** 简易假 spawn：script 自己决定 child 何时 close / 输出。 */
function fakeSpawn(script) {
  const calls = []
  const spawnImpl = (command, args = []) => {
    calls.push([command, ...args])
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    setImmediate(() => script(child, command, args, calls.length))
    return child
  }
  return { spawnImpl, calls }
}

/** 正常 adb devices 输出。 */
const DEVICES_OK = 'List of devices attached\nserial:5555\tdevice\n'

test('probeAdbServer：健康 adb devices 秒回 → ok', async () => {
  const { spawnImpl, calls } = fakeSpawn((child) => {
    child.stdout.emit('data', DEVICES_OK)
    child.emit('close', 0, null)
  })
  const probe = await probeAdbServer(spawnImpl, { timeoutMs: 500 })
  assert.equal(probe.ok, true)
  assert.equal(probe.kind, 'ok')
  assert.deepEqual(calls, [['adb', 'devices']])
})

test('probeAdbServer：daemon 自启提示 "daemon not running; starting now" 不算失败', async () => {
  const { spawnImpl } = fakeSpawn((child) => {
    child.stderr.emit(
      'data',
      '* daemon not running; starting now at tcp:5037\n* daemon started successfully\n',
    )
    child.stdout.emit('data', DEVICES_OK)
    child.emit('close', 0, null)
  })
  const probe = await probeAdbServer(spawnImpl, { timeoutMs: 500 })
  assert.equal(probe.ok, true)
})

test('probeAdbServer：adb 不回包（超时）→ kind=timeout', async () => {
  const { spawnImpl } = fakeSpawn(() => {}) // 永不 close / 永不输出
  const probe = await probeAdbServer(spawnImpl, { timeoutMs: 30 })
  assert.equal(probe.ok, false)
  assert.equal(probe.kind, 'timeout')
  assert.match(probe.message, /timed out/)
})

test('probeAdbServer：daemon 级错误文本 → kind=daemon_error', async () => {
  const { spawnImpl } = fakeSpawn((child) => {
    child.stderr.emit('data', "adb: failed to check server version: cannot connect to daemon\n")
    child.emit('close', 1, null)
  })
  const probe = await probeAdbServer(spawnImpl, { timeoutMs: 500 })
  assert.equal(probe.ok, false)
  assert.equal(probe.kind, 'daemon_error')
  assert.match(probe.message, /cannot connect to daemon/)
})

test('probeAdbServer：非零退出但无 daemon 文案 → 也算 daemon_error', async () => {
  const { spawnImpl } = fakeSpawn((child) => {
    child.stderr.emit('data', 'adb: something odd\n')
    child.emit('close', 1, null)
  })
  const probe = await probeAdbServer(spawnImpl, { timeoutMs: 500 })
  assert.equal(probe.ok, false)
  assert.equal(probe.kind, 'daemon_error')
})

test('probeAdbServer：adb 不存在（ENOENT）→ kind=adb_missing，不触发恢复', async () => {
  const { spawnImpl } = fakeSpawn((child) => {
    const error = new Error('spawn adb ENOENT')
    error.code = 'ENOENT'
    child.emit('error', error)
  })
  const probe = await probeAdbServer(spawnImpl, { timeoutMs: 500 })
  assert.equal(probe.ok, false)
  assert.equal(probe.kind, 'adb_missing')
})

test('recoverAdbServer：lsof 找到 5037 监听且是 adb → SIGKILL → start-server → 复验 ok', async () => {
  const killed = []
  let healthy = false
  const { spawnImpl, calls } = fakeSpawn((child, command, args) => {
    if (command === 'adb' && args[0] === 'devices') {
      if (!healthy) return // 卡死：不回包
      child.stdout.emit('data', DEVICES_OK)
      child.emit('close', 0, null)
      return
    }
    if (command === '/usr/sbin/lsof') {
      child.stdout.emit('data', '4242\n')
      child.emit('close', 0, null)
      return
    }
    if (command === 'ps') {
      child.stdout.emit('data', '/fake/platform-tools/adb\n')
      child.emit('close', 0, null)
      return
    }
    if (command === 'adb' && args[0] === 'start-server') {
      healthy = true
      child.stdout.emit('data', '* daemon started successfully\n')
      child.emit('close', 0, null)
      return
    }
    child.emit('close', 1, null)
  })

  const recovery = await recoverAdbServer(spawnImpl, {
    probeTimeoutMs: 30,
    startServerTimeoutMs: 300,
    killImpl: (pid, signal) => {
      killed.push([pid, signal])
    },
    sleepImpl: async () => {},
  })

  assert.equal(recovery.recovered, true)
  assert.equal(recovery.started, true)
  assert.deepEqual(recovery.killed, [4242])
  assert.deepEqual(killed, [[4242, 'SIGKILL']])
  assert.deepEqual(calls[0], ['/usr/sbin/lsof', '-nP', '-iTCP:5037', '-sTCP:LISTEN', '-t'], '先定位监听')
  assert.deepEqual(calls[1], ['ps', '-p', '4242', '-o', 'comm='], '确认是 adb')
  assert.deepEqual(calls[2], ['adb', 'start-server'])
  assert.deepEqual(calls[3], ['adb', 'devices'], '重启后复验')
})

test('recoverAdbServer：5037 监听的不是 adb → 不杀，照常 start-server', async () => {
  const killed = []
  const { spawnImpl, calls } = fakeSpawn((child, command, args) => {
    if (command === '/usr/sbin/lsof') {
      child.stdout.emit('data', '777\n')
      child.emit('close', 0, null)
      return
    }
    if (command === 'ps') {
      child.stdout.emit('data', '/usr/bin/python3\n')
      child.emit('close', 0, null)
      return
    }
    if (command === 'adb' && args[0] === 'start-server') {
      child.stdout.emit('data', '* daemon started successfully\n')
      child.emit('close', 0, null)
      return
    }
    if (command === 'adb' && args[0] === 'devices') {
      child.stdout.emit('data', DEVICES_OK)
      child.emit('close', 0, null)
      return
    }
    child.emit('close', 1, null)
  })

  const recovery = await recoverAdbServer(spawnImpl, {
    probeTimeoutMs: 30,
    startServerTimeoutMs: 300,
    killImpl: (pid, signal) => {
      killed.push([pid, signal])
    },
    sleepImpl: async () => {},
  })

  assert.deepEqual(killed, [], '不是 adb 的监听进程绝不能杀')
  assert.deepEqual(recovery.killed, [])
  assert.equal(recovery.attempts[0].reason, 'not_adb')
  assert.ok(calls.some(([command, sub]) => command === 'adb' && sub === 'start-server'))
  assert.equal(recovery.recovered, true)
})

test('recoverAdbServer：lsof 无结果（没有监听）→ 不杀进程，仍尝试 start-server', async () => {
  const killed = []
  const { spawnImpl, calls } = fakeSpawn((child, command, args) => {
    if (command === '/usr/sbin/lsof') {
      child.emit('close', 1, null) // lsof 无匹配时退出码 1
      return
    }
    if (command === 'adb' && args[0] === 'start-server') {
      child.stdout.emit('data', '* daemon started successfully\n')
      child.emit('close', 0, null)
      return
    }
    if (command === 'adb' && args[0] === 'devices') {
      child.stdout.emit('data', DEVICES_OK)
      child.emit('close', 0, null)
      return
    }
    child.emit('close', 1, null)
  })
  const recovery = await recoverAdbServer(spawnImpl, {
    probeTimeoutMs: 30,
    startServerTimeoutMs: 300,
    killImpl: (pid) => {
      killed.push(pid)
    },
    sleepImpl: async () => {},
  })
  assert.deepEqual(killed, [])
  assert.equal(recovery.started, true)
  assert.equal(recovery.recovered, true)
  assert.ok(calls.some(([command, sub]) => command === 'adb' && sub === 'start-server'))
})

test('recoverAdbServer：start-server 超时 + 复验仍失败 → recovered:false', async () => {
  const { spawnImpl } = fakeSpawn((child, command, args) => {
    if (command === '/usr/sbin/lsof') {
      child.emit('close', 1, null)
      return
    }
    if (command === 'adb' && args[0] === 'start-server') return // 卡死
    if (command === 'adb' && args[0] === 'devices') return // 仍卡死
    child.emit('close', 1, null)
  })
  const recovery = await recoverAdbServer(spawnImpl, {
    probeTimeoutMs: 25,
    startServerTimeoutMs: 25,
    killImpl: () => {},
    sleepImpl: async () => {},
  })
  assert.equal(recovery.recovered, false)
  assert.equal(recovery.started, false)
  assert.match(recovery.message, /timed out/)
})

test('ADB_PROBE_TIMEOUT_MS 默认 3 秒（健康时 ~20ms，3s 不回即视为卡死）', () => {
  assert.equal(ADB_PROBE_TIMEOUT_MS, 3000)
})


test('probeTcpReachable：监听中的 127.0.0.1 端口 → true', async () => {
  const server = net.createServer((socket) => socket.end())
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const port = server.address().port
  try {
    assert.equal(await probeTcpReachable(`127.0.0.1:${port}`, { timeoutMs: 500 }), true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('probeTcpReachable：端口已关闭 → false（不会挂起）', async () => {
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  assert.equal(await probeTcpReachable(`127.0.0.1:${port}`, { timeoutMs: 300 }), false)
})

test('probeTcpReachable：非法地址 → false（不抛异常）', async () => {
  assert.equal(await probeTcpReachable(''), false)
  assert.equal(await probeTcpReachable('onlyhost'), false)
  assert.equal(await probeTcpReachable('host:notaport'), false)
  assert.equal(await probeTcpReachable('192.0.2.1:99999'), false)
  assert.equal(await probeTcpReachable(null), false)
  assert.equal(await probeTcpReachable('a\0b:5555'), false, 'host 含 NUL 应返回 false 而不是 reject')
})

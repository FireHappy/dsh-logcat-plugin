/**
 * 网络调试接入：地址校验与 `adb connect` 进程结果归一化。
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import {
  CONNECT_TIMEOUT_MS,
  DEFAULT_ADB_PORT,
  connectDevice,
  normalizeConnectAddress,
} from '../src/features/logcat/connect.js'

/** 假 spawn：记录调用，child 用 EventEmitter 模拟 close/stdout/stderr。 */
function fakeSpawn(script) {
  const calls = []
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = false
    child.kill = () => {
      child.killed = true
    }
    setImmediate(() => script(child, calls.length))
    return child
  }
  return { spawnImpl, calls }
}

test('normalizeConnectAddress：接受 IPv4 / 主机名，省略端口补 5555', () => {
  assert.deepEqual(normalizeConnectAddress('192.168.3.102'), {
    ok: true,
    address: '192.168.3.102:5555',
  })
  assert.deepEqual(normalizeConnectAddress('  192.168.3.102:1234  '), {
    ok: true,
    address: '192.168.3.102:1234',
  })
  assert.deepEqual(normalizeConnectAddress('localhost'), { ok: true, address: 'localhost:5555' })
  assert.deepEqual(normalizeConnectAddress('lg-tv.local:5555'), {
    ok: true,
    address: 'lg-tv.local:5555',
  })
  assert.equal(DEFAULT_ADB_PORT, 5555)
})

test('normalizeConnectAddress：拒绝空、协议头、IPv6、非法 IPv4/端口', () => {
  const bad = [
    '',
    '   ',
    'adb://192.168.3.102:5555',
    'http://192.168.3.102:5555',
    '[::1]:5555',
    '::1',
    '192.168.3.256',
    '192.168.3',
    '192.168.3.9:0',
    '192.168.3.9:65536',
    '192.168.3.9:abc',
    ':5555',
    '192.168.3.9:5555:1',
    'bad_host!',
    '-leading-dash',
  ]
  for (const input of bad) {
    const result = normalizeConnectAddress(input)
    assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(input)}`)
    assert.equal(typeof result.message, 'string')
    assert.ok(result.message.length > 0)
  }
  assert.equal(normalizeConnectAddress(42).ok, false)
})

test('connectDevice：成功时返回 adb 原文并传对 argv', async () => {
  const { spawnImpl, calls } = fakeSpawn((child) => {
    child.stdout.emit('data', Buffer.from('connected to 192.168.3.9:5555\n'))
    child.emit('close', 0)
  })
  const result = await connectDevice(spawnImpl, '192.168.3.9:5555')
  assert.equal(result.ok, true)
  assert.equal(result.code, 'ok')
  assert.match(result.message, /connected to 192\.168\.3\.9:5555/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'adb')
  assert.deepEqual(calls[0].args, ['connect', '192.168.3.9:5555'])
})

test('connectDevice：adb 输出 failed 或非零退出 → 失败且保留原文', async () => {
  const refused = fakeSpawn((child) => {
    child.stdout.emit('data', Buffer.from("failed to connect to 192.168.3.9:5555: Connection refused\n"))
    child.emit('close', 1)
  })
  const result = await connectDevice(refused.spawnImpl, '192.168.3.9:5555')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'connect_failed')
  assert.match(result.message, /Connection refused/)

  // adb 有时失败仍返回 0，只看输出也要判失败。
  const zeroExit = fakeSpawn((child) => {
    child.stdout.emit('data', Buffer.from('unable to connect to 10.0.0.8:5555\n'))
    child.emit('close', 0)
  })
  const failed = await connectDevice(zeroExit.spawnImpl, '10.0.0.8:5555')
  assert.equal(failed.ok, false)
  assert.match(failed.message, /unable to connect/)
})

test('connectDevice：超时 SIGKILL 并返回 timeout', async () => {
  const { spawnImpl } = fakeSpawn(() => {
    // 永不 close：触发超时
  })
  const result = await connectDevice(spawnImpl, '192.168.3.9:5555', { timeoutMs: 20 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'timeout')
  assert.match(result.message, /timed out/)
  assert.equal(CONNECT_TIMEOUT_MS, 10_000)
})

test('connectDevice：spawn 抛错（adb 不存在）→ 失败不崩', async () => {
  const spawnImpl = () => {
    throw new Error('spawn adb ENOENT')
  }
  const result = await connectDevice(spawnImpl, '192.168.3.9:5555')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'connect_failed')
  assert.match(result.message, /ENOENT/)
})

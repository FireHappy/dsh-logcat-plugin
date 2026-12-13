import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createStreamHub } from '../src/features/logcat/stream.js'

// 核报告 unexpected_eof 时宿主仍持有订阅者：必须让宿主重启核，
// 而不是通知面板主动关 WS、把整个 hub 拆掉。
test('可恢复 unexpected_eof 保持 WS 并让宿主重启核', async () => {
  const children = []
  const spawnImpl = (_command, _args) => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => {
      queueMicrotask(() => child.emit('close', null, 'SIGTERM'))
      return true
    }
    children.push(child)
    return child
  }
  const frames = []
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.send = text => frames.push(JSON.parse(text))
  ws.close = () => { ws.readyState = 3 }
  const hub = createStreamHub({ corePath: '/fake/core', serial: 'serial:5555', spawnImpl, restartBaseMs: 1, restartMaxMs: 8 })
  try {
    hub.subscribe(ws)
    assert.equal(children.length, 1)
    // 第一轮收到真实行；之后只有错误，不能冒充健康。
    children[0].stdout.write(JSON.stringify({ time: '12-13 13:00:00.000', pid: 1, tid: 1, level: 'I', tag: 'Fake', msg: 'alive' }) + '\n')
    await new Promise(resolve => setImmediate(resolve))
    // 设备错误仍须直达面板，只有宿主会自行重试的 unexpected_eof 被抑制。
    children[0].stdout.write(JSON.stringify({ type: 'error', code: 'device_not_found', message: 'device missing' }) + '\n')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(frames.slice(1).map(frame => frame.type), ['error'])
    assert.equal(frames.at(-1).code, 'device_not_found')
    frames.length = 1
    children[0].stdout.write(JSON.stringify({ type: 'error', code: 'unexpected_eof', message: 'adb logcat exited with None' }) + '\n')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(frames.map(frame => frame.type), ['hello'])
    assert.equal(ws.readyState, 1)
    children[0].emit('close', 3, null)
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('hub did not restart core')), 3500)
      const check = () => {
        if (children.length > 1) { clearTimeout(deadline); resolve() }
        else setTimeout(check, 25)
      }
      check()
    })
    assert.equal(hub.stats().subscribers, 1)
    assert.equal(ws.readyState, 1)
  } finally {
    hub.stop()
  }
})

test('连续核错误不重置失败预算；只发生一次终止错误广播', async () => {
  const children = []
  const spawnImpl = () => {
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => true
    children.push(child)
    return child
  }
  const frames = []
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.send = value => frames.push(JSON.parse(value))
  ws.close = () => { ws.readyState = 3 }
  const hub = createStreamHub({ corePath: '/fake/core', serial: 'serial:5555', spawnImpl, restartBaseMs: 1, restartMaxMs: 8 })
  try {
    hub.subscribe(ws)
    for (let index = 0; index < 9; index += 1) {
      const child = children[index]
      assert.ok(child, `第 ${index + 1} 次核未启动`)
      child.stdout.write(JSON.stringify({ type: 'error', code: 'unexpected_eof', message: 'adb exited' }) + '\n')
      await new Promise(resolve => setImmediate(resolve))
      child.emit('close', 3, null)
      if (index < 8) {
        await new Promise((resolve, reject) => {
          const deadline = setTimeout(() => reject(new Error('next retry timed out')), 1000)
          const check = () => {
            if (children[index + 1]) { clearTimeout(deadline); resolve() }
            else setTimeout(check, 5)
          }
          check()
        })
      }
    }
    const errors = frames.filter(frame => frame.type === 'error')
    assert.equal(errors.length, 1)
    assert.equal(errors[0].code, 'unexpected_eof')
    assert.equal(hub.stats().state, 'stopped')
    assert.equal(ws.readyState, 3)
  } finally {
    hub.stop()
  }
})

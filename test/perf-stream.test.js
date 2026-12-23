import test from 'node:test'
import assert from 'node:assert/strict'

// 与 header-button.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
let definition = null
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      definition = def
    },
  },
}
globalThis.document = { documentElement: {} }
globalThis.window.getComputedStyle = () => ({ fontSize: '16px' })
await import('../lib/client.js')
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useRef(initial) {
    return { current: initial }
  },
  useEffect() {},
  useCallback(fn) {
    return fn
  },
  useMemo(fn) {
    return fn()
  },
}
const client = definition.factory((name) => {
  if (name === 'react') return fakeReact
  throw new Error('unexpected require: ' + name)
})

function line(i, msg) {
  return { t: '12-23 10:00:00.000', pid: 1, tid: 1, level: 'I', tag: 'T', msg: msg || '消息 ' + i, _id: i }
}

test('createPausedBuffer：分块攒行、drain 保序、超行数上限压平裁剪', () => {
  const buf = client.createPausedBuffer({ maxLines: 100, maxBytes: 1024 * 1024 })
  for (let i = 0; i < 5; i++) {
    buf.push(Array.from({ length: 4 }, (_, k) => line(i * 4 + k)))
  }
  assert.equal(buf.size(), 20)
  const all = buf.drain()
  assert.equal(all.length, 20)
  assert.equal(all[0]._id, 0)
  assert.equal(buf.size(), 0)

  for (let i = 0; i < 30; i++) {
    buf.push(Array.from({ length: 4 }, (_, k) => line(i * 4 + k)))
  }
  // 120 > 100 * 1.1 → 压平裁剪，只保留尾部（≤ 110 行）
  assert.ok(buf.size() <= 110, 'size=' + buf.size())
  const kept = buf.drain()
  assert.equal(kept[kept.length - 1]._id, 119)
  assert.equal(buf.size(), 0)
})

test('createPausedBuffer：字节预算超限后保留尾部', () => {
  const buf = client.createPausedBuffer({ maxLines: 100000, maxBytes: 2000 })
  for (let i = 0; i < 20; i++) buf.push([line(i, 'm'.repeat(200))])
  assert.ok(buf.size() < 20, 'size=' + buf.size())
  const kept = buf.drain()
  assert.equal(kept[kept.length - 1]._id, 19)
  assert.ok(kept.length >= 1)
})

test('createFrameCoalescer：延迟窗口内多批合并成一次 flush，flush/clear 立即生效', async () => {
  const flushed = []
  const c = client.createFrameCoalescer(30, (batch) => flushed.push(batch))
  c.push([line(1), line(2)])
  c.push([line(3)])
  assert.equal(c.size(), 3)
  assert.equal(flushed.length, 0)
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(flushed.length, 1)
  assert.deepEqual(flushed[0].map((l) => l._id), [1, 2, 3])
  assert.equal(c.size(), 0)

  c.push([line(4)])
  c.flush()
  assert.equal(flushed.length, 2)
  assert.deepEqual(flushed[1].map((l) => l._id), [4])

  c.push([line(5)])
  c.clear()
  assert.equal(c.size(), 0)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(flushed.length, 2)
})

class FakeWebSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.closed = false
    FakeWebSocket.instances.push(this)
  }
  send(data) {
    this.sent.push(data)
  }
  close() {
    this.closed = true
    this.readyState = 3
    const handler = this.onclose
    if (handler) handler()
  }
  open() {
    this.readyState = 1
    if (this.onopen) this.onopen()
  }
  message(frame) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(frame) })
  }
}
FakeWebSocket.instances = []

test('subscribeSharedStream：同 url 共用 1 条 WS、帧广播给所有订阅者、迟到者补发 hello、最后退出才关', (t) => {
  const saved = globalThis.WebSocket
  globalThis.WebSocket = FakeWebSocket
  t.after(() => {
    globalThis.WebSocket = saved
  })
  FakeWebSocket.instances.length = 0

  const url = 'ws://localhost/remote/logcat/stream?serial=abc'
  const aFrames = []
  const bFrames = []
  const aConn = []
  const bConn = []
  const subA = {
    onFrame: (f) => aFrames.push(f),
    onConn: (c) => aConn.push(c),
    onError: (e) => aConn.push('err:' + e),
  }
  const subB = {
    onFrame: (f) => bFrames.push(f),
    onConn: (c) => bConn.push(c),
    onError: (e) => bConn.push('err:' + e),
  }

  const unsubA = client.subscribeSharedStream(url, subA)
  assert.equal(FakeWebSocket.instances.length, 1)
  const ws = FakeWebSocket.instances[0]
  assert.equal(ws.url, url)
  assert.deepEqual(aConn, ['connecting'])

  ws.open()
  ws.message({ type: 'hello', streamId: 's1', latestSeq: 10, contract: 'v1', serial: 'abc', backfill: [line(1)] })
  assert.equal(aFrames.length, 1)
  assert.equal(aFrames[0].type, 'hello')

  const unsubB = client.subscribeSharedStream(url, subB)
  assert.equal(FakeWebSocket.instances.length, 1, '第二个订阅者不应新建 WS')
  assert.equal(bFrames.length, 1, '迟到订阅者应补发缓存的 hello')
  assert.equal(bFrames[0].type, 'hello')

  ws.message({ type: 'lines', seq: 12, lines: [line(2)] })
  assert.equal(aFrames.length, 2)
  assert.equal(bFrames.length, 2)
  assert.equal(bFrames[1].type, 'lines')

  unsubA()
  assert.equal(ws.closed, false, '还有订阅者时不能关')
  unsubB()
  assert.equal(ws.closed, true, '最后一个订阅者退出后应关闭')

  // 全部退出后重新订阅 → 新建一条 socket
  const unsubC = client.subscribeSharedStream(url, subA)
  assert.equal(FakeWebSocket.instances.length, 2)
  unsubC()
  assert.equal(FakeWebSocket.instances[1].closed, true)
})

test('subscribeSharedStream：error 帧（可恢复）断开 → 退避重连；设备级错误 15s 后再连', async (t) => {
  const saved = globalThis.WebSocket
  globalThis.WebSocket = FakeWebSocket
  t.after(() => {
    globalThis.WebSocket = saved
  })
  FakeWebSocket.instances.length = 0

  const url = 'ws://localhost/remote/logcat/stream?serial=retry'
  const conn = []
  const sub = { onFrame: () => {}, onConn: (c) => conn.push(c), onError: (e) => conn.push('err:' + e) }
  const unsub = client.subscribeSharedStream(url, sub)
  const first = FakeWebSocket.instances[0]
  first.open()
  first.message({ type: 'hello', latestSeq: 1, contract: 'v1' })
  conn.length = 0
  // 可恢复错误（非设备级）：关旧连接 → 1s 后重连
  first.message({ type: 'error', code: 'stream_failed', message: 'boom' })
  assert.equal(first.closed, true)
  assert.ok(conn.includes('reconnecting'))
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(FakeWebSocket.instances.length, 2, '退避 1s 后应重建 WS')
  unsub()
  assert.equal(FakeWebSocket.instances[1].closed, true)
})

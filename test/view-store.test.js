import test from 'node:test'
import assert from 'node:assert/strict'

// 与 audit.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
let definition = null
globalThis.window = {
  __ModuleLoader__: {
    load(def) {},
  },
}
globalThis.window.__ModuleLoader__.load = (def) => {
  definition = def
}
await import('../lib/client.js')
const client = definition.factory(() => {
  throw new Error('react not available in tests')
})

const ALL_LEVELS = ['V', 'D', 'I', 'W', 'E']

function line(id, msg, level) {
  return {
    _id: id,
    t: '12-14 10:00:00.000',
    pid: 1000,
    tid: 1001,
    level: level || 'I',
    tag: 'ViewStore',
    msg,
  }
}

test('viewStore：无过滤时不物化，显示=raw 投影', () => {
  const store = client.createViewStore()
  const raw = [line(1, 'a'), line(2, 'b')]
  const view = store.update(raw, ALL_LEVELS, '', 'tab-a')
  assert.equal(view.length, 2)
  assert.equal(view[0], raw[0])
  assert.equal(client.filterIsActive(ALL_LEVELS, ''), false)
  assert.equal(client.filterIsActive(ALL_LEVELS, 'a'), true)
  assert.equal(client.filterIsActive(['E'], ''), true)
})

test('viewStore：收紧只隐藏、不删除缓存行（页面缓存语义）', () => {
  const store = client.createViewStore()
  const raw = [line(1, 'alpha'), line(2, 'beta'), line(3, 'alphabet'), line(4, 'gamma')]
  store.update(raw, ALL_LEVELS, '', 'tab-a')
  const view = store.update(raw, ALL_LEVELS, 'alpha', 'tab-a')
  assert.deepEqual(view.map((l) => l._id), [1, 3])
  assert.equal(view[0], raw[0])
  assert.equal(view[1], raw[2])
})

test('viewStore：raw 已淘汰已上屏行时，收紧/放宽仍从页面缓存恢复', () => {
  const store = client.createViewStore()
  const raw = [line(1, 'alpha'), line(2, 'beta'), line(3, 'alphabet'), line(4, 'gamma')]
  store.update(raw, ALL_LEVELS, 'alpha', 'tab-a')
  // 模拟 adb 缓存换轮：raw 只剩 3、4（1 已被淘汰）。
  const shrunk = [line(3, 'alphabet'), line(4, 'gamma')]
  assert.deepEqual(store.update(shrunk, ALL_LEVELS, 'alpha', 'tab-a').map((l) => l._id), [1, 3])
  // 放宽：无过滤先投影 raw（只有 3、4），但 1 仍留在页面缓存里。
  assert.deepEqual(store.update(shrunk, ALL_LEVELS, '', 'tab-a').map((l) => l._id), [3, 4])
  // 再收紧回 alpha：1 从页面缓存恢复，不依赖 raw。
  assert.deepEqual(store.update(shrunk, ALL_LEVELS, 'alpha', 'tab-a').map((l) => l._id), [1, 3])
})

test('raw 缓存按 1 MiB 字节口径淘汰最旧行', () => {
  const big = (id) => ({
    _id: id, t: '12-14 10:00:00.000', level: 'I', tag: 'T', app: 'a', msg: 'x'.repeat(600), pid: 1, tid: 1,
  })
  const lines = Array.from({ length: 50 }, (_, i) => big(i + 1))
  const trimmed = client.trimLinesToBytes(lines, 3000)
  assert.ok(trimmed.length >= 1 && trimmed.length < lines.length)
  assert.deepEqual(trimmed.map((l) => l._id), [49, 50])
  const edge = client.trimLinesToBytes(lines, 1)
  assert.equal(edge.length, 1, '至少保留最新一行')
})

test('viewStore：过滤「确定」后删除不命中行（用过滤结果覆盖 view）', () => {
  const store = client.createViewStore()
  const raw = [line(1, 'alpha'), line(2, 'beta'), line(3, 'alphabet'), line(4, 'gamma')]
  // 先按 'a' 缓存全部 4 行。
  assert.deepEqual(store.update(raw, ALL_LEVELS, 'a', 'tab-a').map((l) => l._id), [1, 2, 3, 4])
  // 收紧到 alpha 并「确定」：2、4 从缓存删除，不再隐藏保留。
  const committed = store.update(raw, ALL_LEVELS, 'alpha', 'tab-a', { commit: true })
  assert.deepEqual(committed.map((l) => l._id), [1, 3])
  // raw 同时淘汰 1、2 后改用 beta：2 已随「确定」删除，找不回来。
  const shrunk = [line(3, 'alphabet'), line(4, 'gamma')]
  assert.deepEqual(store.update(shrunk, ALL_LEVELS, 'beta', 'tab-a'), [])
})

test('viewStore：非法 level:/pid: 词被忽略，确定时不误清缓存', () => {
  const store = client.createViewStore()
  const raw = [line(1, 'alpha'), line(2, 'beta')]
  store.update(raw, ALL_LEVELS, 'level:zzz', 'tab-a')
  const committed = store.update(raw, ALL_LEVELS, 'level:zzz', 'tab-a', { commit: true })
  assert.deepEqual(committed.map((l) => l._id), [1, 2])
  assert.deepEqual(store.update(raw, ALL_LEVELS, 'pid:abc beta', 'tab-a').map((l) => l._id), [2])
})

test('viewStore：放宽时从 raw 补入新命中行，顺序正确且不重复', () => {
  const store = client.createViewStore()
  const raw = [
    line(1, 'a1'),
    line(2, 'aa1'),
    line(3, 'a2'),
    line(4, 'aa2'),
    line(5, 'a3'),
    line(6, 'aa3'),
  ]
  const narrow = store.update(raw, ALL_LEVELS, 'aa', 'tab-a')
  assert.deepEqual(narrow.map((l) => l._id), [2, 4, 6])
  const widened = store.update(raw, ALL_LEVELS, 'a', 'tab-a')
  assert.deepEqual(widened.map((l) => l._id), [1, 2, 3, 4, 5, 6])
  assert.equal(new Set(widened.map((l) => l._id)).size, widened.length)
})

test('viewStore：raw 淘汰头部不联动 view（显示行按自身预算保留）', () => {
  const store = client.createViewStore()
  const raw = [line(1, 'a1'), line(2, 'a2'), line(3, 'a3'), line(4, 'a4')]
  store.update(raw, ALL_LEVELS, 'a', 'tab-a')
  // 模拟 raw 头部被淘汰：raw 只剩 3、4，再追加 5。
  const shrunk = [line(3, 'a3'), line(4, 'a4'), line(5, 'a5')]
  const view = store.update(shrunk, ALL_LEVELS, 'a', 'tab-a')
  assert.deepEqual(view.map((l) => l._id), [1, 2, 3, 4, 5])
})

test('viewStore：view 按 1 MiB 预算独立淘汰最旧行', () => {
  const store = client.createViewStore()
  const raw = []
  for (let i = 1; i <= 12000; i += 1) {
    // 每行约 120 字节（msg 约 30 字符），12000 行 > 1 MiB，必然触发淘汰。
    raw.push(line(i, 'm'.repeat(30)))
  }
  const view = store.update(raw, ALL_LEVELS, 'm', 'tab-a')
  assert.ok(view.length > 0)
  assert.ok(view.length < raw.length)
  const bytes = view.reduce((sum, item) => sum + client.estimateLineBytes(item), 0)
  assert.ok(bytes <= client.VIEW_BUDGET_BYTES, `view 预算 ${bytes} > ${client.VIEW_BUDGET_BYTES}`)
  assert.equal(view[view.length - 1]._id, 12000)
})

test('viewStore：切页签重置缓存（只有页签/卸载才清空）', () => {
  const store = client.createViewStore()
  const tabA = [line(1, 'a1'), line(2, 'a2')]
  const tabB = [line(9, 'ba1'), line(10, 'ba2')]
  store.update(tabA, ALL_LEVELS, 'a', 'tab-a')
  const view = store.update(tabB, ALL_LEVELS, 'a', 'tab-b')
  assert.deepEqual(view.map((l) => l._id), [9, 10])
})

test('viewStore：清空 raw 后 view 随之清空', () => {
  const store = client.createViewStore()
  store.update([line(1, 'a1')], ALL_LEVELS, 'a', 'tab-a')
  const view = store.update([], ALL_LEVELS, 'a', 'tab-a')
  assert.deepEqual(view, [])
})

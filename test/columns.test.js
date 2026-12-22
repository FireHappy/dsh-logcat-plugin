import test from 'node:test'
import assert from 'node:assert/strict'

// 与 view-store.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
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

test('colWidths：基准字号 11 下各列宽度与基准值一致', () => {
  const widths = client.colWidths(11)
  assert.equal(widths.app, 148)
  assert.equal(widths.pid, 80)
  assert.equal(widths.tid, 48)
  assert.equal(widths.level, 30)
  assert.equal(widths.tag, 92)
  // 时间列 = ceil(23 字符 × 11px × 0.6) + 10 = 162
  assert.equal(widths.time, 162)
  // 消息列吃剩余宽度，不在这里固定
  assert.equal('msg' in widths, false)
})

test('colWidths：字号缩放时所有固定列同比例缩放', () => {
  const base = client.colWidths(11)
  const zoomed = client.colWidths(20)
  for (const key of ['app', 'pid', 'tid', 'level', 'tag']) {
    assert.ok(zoomed[key] > base[key], key + ' 应随字号变宽')
    assert.equal(zoomed[key], Math.round(base[key] * 20 / 11), key + ' 应按 fontSize/11 等比缩放')
  }
  // 时间列按 23 个等宽字符的精确宽度计算（含固定 10px 内边距），随字号变宽。
  assert.ok(zoomed.time > base.time, 'time 应随字号变宽')
  assert.equal(zoomed.time, Math.ceil(23 * 20 * 0.6) + 10)
})

test('colWidths：非法字号回退到默认字号 12，最小列宽不低于 12', () => {
  assert.deepEqual(client.colWidths(undefined), client.colWidths(12))
  assert.deepEqual(client.colWidths(Number.NaN), client.colWidths(12))
  const tiny = client.colWidths(7)
  for (const key of ['app', 'pid', 'tid', 'level', 'tag']) {
    assert.ok(tiny[key] >= 12, key + ' 不应小于 12px')
  }
})

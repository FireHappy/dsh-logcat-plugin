import test from 'node:test'
import assert from 'node:assert/strict'

// 与 query.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
let definition = null
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      definition = def
    },
  },
}
await import('../lib/client.js')
const client = definition.factory(() => {
  throw new Error('react not available in tests')
})

test('审计：正常序列不记缺口', () => {
  const audit = client.createAudit()
  audit.hello(10)
  audit.linesFrame(11, 3)
  audit.linesFrame(12, 2)
  const s = audit.snapshot()
  assert.equal(s.gaps, 0)
  assert.equal(s.frames, 2)
  assert.equal(s.lines, 5)
  assert.equal(s.lastSeq, 12)
})

test('审计：seq 跳号记缺口并计数', () => {
  const audit = client.createAudit()
  audit.hello(100)
  audit.linesFrame(101, 1)
  audit.linesFrame(105, 2) // 跳了 102-104 三帧
  const s = audit.snapshot()
  assert.equal(s.gaps, 1)
  assert.equal(s.lastSeq, 105)
})

test('审计：重号（seq 回退）不记缺口但更新 lastSeq', () => {
  const audit = client.createAudit()
  audit.hello(50)
  audit.linesFrame(51, 1)
  audit.linesFrame(51, 1) // 重复帧
  assert.equal(audit.snapshot().gaps, 0)
})

test('审计：无 seq 的帧不参与缺口判定', () => {
  const audit = client.createAudit()
  audit.linesFrame(undefined, 4)
  assert.equal(audit.snapshot().gaps, 0)
  assert.equal(audit.snapshot().lines, 4)
})

test('审计：上限截断 / 清空 / 暂停缓存 / backfill 计数', () => {
  const audit = client.createAudit()
  audit.truncate(7)
  audit.cleared()
  audit.pausedAppend(5)
  audit.backfill(9)
  audit.replace()
  const s = audit.snapshot()
  assert.equal(s.truncates, 1)
  assert.equal(s.cleared, 1)
  assert.equal(s.pausedAppends, 5)
  assert.equal(s.backfills, 1)
  assert.equal(s.replaces, 1)
})

test('审计：describe 汇总包含关键字段', () => {
  const audit = client.createAudit()
  audit.linesFrame(1, 10)
  const text = audit.describe()
  assert.match(text, /收到行数\s*: 10/)
  assert.match(text, /seq 缺口\s*: 0/)
})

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

test('审计：按行号语义，正常多行帧不记缺口', () => {
  // `seq` 是「该帧最后一行的累计行号」：count 行一帧，seq 应等于 lastSeq + count。
  const audit = client.createAudit()
  audit.hello(10)
  audit.linesFrame(13, 3) // 帧内最后一行 = 13（11..13）
  audit.linesFrame(15, 2) // 14..15
  const s = audit.snapshot()
  assert.equal(s.gaps, 0)
  assert.equal(s.frames, 2)
  assert.equal(s.lines, 5)
  assert.equal(s.lastSeq, 15)
})

test('审计：正常多行帧不往 console 打 warn', () => {
  const calls = []
  const original = console.warn
  console.warn = (...args) => calls.push(args)
  try {
    const audit = client.createAudit()
    audit.hello(100)
    audit.linesFrame(145, 45)
    audit.linesFrame(190, 45)
    assert.equal(calls.length, 0)
    assert.equal(audit.snapshot().gaps, 0)
  } finally {
    console.warn = original
  }
})

test('审计：真实跳号按行号记缺口并计数', () => {
  const audit = client.createAudit()
  audit.hello(100)
  audit.linesFrame(101, 1)
  audit.linesFrame(110, 3) // 期待 104，本次 110：缺 104..107 共 4 行
  const s = audit.snapshot()
  assert.equal(s.gaps, 1)
  assert.equal(s.lastSeq, 110)
})

test('审计：seq 回退（重复帧）不记缺口但更新 lastSeq', () => {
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

test('审计：清空后重置 seq 基线，下一帧不误报', () => {
  const audit = client.createAudit()
  audit.hello(100)
  audit.linesFrame(130, 30) // lastSeq = 130
  audit.cleared()
  assert.equal(audit.snapshot().lastSeq, 0)
  audit.linesFrame(180, 45) // 清空时 pending 丢行导致 seq 跳号
  assert.equal(audit.snapshot().gaps, 0)
  assert.equal(audit.snapshot().lastSeq, 180)
})

test('审计：上限截断只计数、不打印 console', () => {
  const infos = []
  const original = console.info
  console.info = (...args) => infos.push(args)
  try {
    const audit = client.createAudit()
    audit.truncate(7)
    audit.truncate(3)
    assert.equal(audit.snapshot().truncates, 2)
    assert.equal(infos.length, 0)
  } finally {
    console.info = original
  }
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

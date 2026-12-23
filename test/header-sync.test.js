import test from 'node:test'
import assert from 'node:assert/strict'

// 与 perf-stream.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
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

const ALL_COLUMNS = { time: true, pid: true, tag: true, app: true, level: true, msg: true }

test('logcatWidthSignature: 更短/等长的新行不改变签名（稳态不重量 scrollWidth）', () => {
  const a = client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, ALL_COLUMNS, true)
  const b = client.logcatWidthSignature(
    [{ msg: 'abcdefgh' }, { msg: 'xyz' }, { msg: '12345678' }],
    12,
    ALL_COLUMNS,
    true,
  )
  assert.equal(a, b)
})

test('logcatWidthSignature: 出现更长的消息 → 签名变化', () => {
  const a = client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, ALL_COLUMNS, true)
  const b = client.logcatWidthSignature([{ msg: 'abcdefgh' }, { msg: 'abcdefghi' }], 12, ALL_COLUMNS, true)
  assert.notEqual(a, b)
})

test('logcatWidthSignature: CJK 全角按 2 个西文字符宽近似（同样 8 字符也能区分）', () => {
  const latin = client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, ALL_COLUMNS, true)
  const cjk = client.logcatWidthSignature([{ msg: '中文中文中文中文' }], 12, ALL_COLUMNS, true)
  assert.notEqual(latin, cjk)
  // 4 个全角（权重 8）与 8 个西文同权重：sig 数值部分一致，但列/字号/显隐部分相同 → 相等
  assert.equal(
    client.logcatWidthSignature([{ msg: '中文中文' }], 12, ALL_COLUMNS, true),
    client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, ALL_COLUMNS, true),
  )
})

test('logcatWidthSignature: 字号 / 列 / 表头显隐变化都会改变签名', () => {
  const base = client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, ALL_COLUMNS, true)
  assert.notEqual(base, client.logcatWidthSignature([{ msg: 'abcdefgh' }], 13, ALL_COLUMNS, true))
  assert.notEqual(
    base,
    client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, { ...ALL_COLUMNS, app: false }, true),
  )
  assert.notEqual(base, client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, ALL_COLUMNS, false))
  // 关闭「非消息」列会改变固定列宽之和；msg 列不可关闭（不改变签名）
  assert.notEqual(
    base,
    client.logcatWidthSignature([{ msg: 'abcdefgh' }], 12, { ...ALL_COLUMNS, time: false }, true),
  )
})

test('logcatWidthSignature: 空列表与缺省 msg 容错', () => {
  assert.equal(
    client.logcatWidthSignature([], 12, ALL_COLUMNS, true),
    client.logcatWidthSignature([{ msg: '' }, { msg: undefined }, null], 12, ALL_COLUMNS, true),
  )
  assert.ok(client.logcatWidthSignature([{ msg: 'x' }], 12, null, true).startsWith('1|12|1|'))
})

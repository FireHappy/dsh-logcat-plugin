import test from 'node:test'
import assert from 'node:assert/strict'

// 同 columns.test.js：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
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
const { expandTruncatedCopyText } = client

test('expandTruncatedCopyText：无缩略格时原样返回', () => {
  assert.equal(expandTruncatedCopyText('12-15 10:00:00.000 1-1 Tag Msg', []), '12-15 10:00:00.000 1-1 Tag Msg')
  assert.equal(expandTruncatedCopyText('', [{ shown: 'a...b', full: 'abc' }]), '')
})

test('expandTruncatedCopyText：单格被完整覆盖时还原为原文', () => {
  const out = expandTruncatedCopyText(
    '10:00:00.000 4991-5200 com.exam...ivity I hello',
    [{ shown: 'com.exam...ivity', full: 'com.example.activity' }],
  )
  assert.equal(out, '10:00:00.000 4991-5200 com.example.activity I hello')
})

test('expandTruncatedCopyText：多行多格按文档顺序还原；只还原出现过的格', () => {
  const out = expandTruncatedCopyText(
    'r1 system...server\nr2 system...server',
    [
      { shown: 'system...server', full: 'system_server' },
      { shown: 'system...server', full: 'system_server' },
    ],
  )
  assert.equal(out, 'r1 system_server\nr2 system_server')
})

test('expandTruncatedCopyText：选中里没有对应文本时保持原样（不误替换）', () => {
  const out = expandTruncatedCopyText('只选了 hello', [{ shown: 'com.exam...ivity', full: 'com.example.activity' }])
  assert.equal(out, '只选了 hello')
})

test('expandTruncatedCopyText：顺序扫描，不因前文含相同字符串而错位替换', () => {
  const out = expandTruncatedCopyText(
    'msg mentions a...b first\nrow tag: a...b',
    [{ shown: 'a...b', full: 'aaaaaaaaaaab' }],
  )
  // 第一个出现位置在 msg 里——顺序扫描只能命中它，这是已知边界（整格选中才进入 cells）。
  assert.equal(out, 'msg mentions aaaaaaaaaaab first\nrow tag: a...b')
})

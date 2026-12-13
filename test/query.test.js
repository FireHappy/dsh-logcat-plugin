import test from 'node:test'
import assert from 'node:assert/strict'

// DSH 客户端插件是 `window.__ModuleLoader__.load({ factory })` 形态；
// 这里用最小 shim 抓出 factory，再注入一个会抛错的 require（React 可选，纯函数用不到）。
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

const lines = [
  { tag: 'bt_bta_dm', app: 'com.android.bluetooth', msg: 'bta_dm_rm_cback count:2', pid: 30237, tid: 30309, level: 'D' },
  { tag: 'HwcComposer', app: 'com.android.surfaceflinger', msg: 'getLuts failed', pid: 2195, tid: 3035, level: 'E' },
  { tag: 'chatty', app: 'com.example.myxrruntime', msg: 'Skipping entry', pid: 4242, tid: 4300, level: 'I' },
]

test('parseLogcatQuery：裸词 / 字段 / 排除 / 引号', () => {
  assert.deepEqual(client.parseLogcatQuery('boom'), [{ field: null, value: 'boom', negated: false }])
  assert.deepEqual(client.parseLogcatQuery('tag:glide level:error'), [
    { field: 'tag', value: 'glide', negated: false },
    { field: 'level', value: 'error', negated: false },
  ])
  assert.deepEqual(client.parseLogcatQuery('-tag:chatty'), [
    { field: 'tag', value: 'chatty', negated: true },
  ])
  assert.deepEqual(client.parseLogcatQuery('message:"two words"'), [
    { field: 'message', value: 'two words', negated: false },
  ])
  // 未知 key 当普通文本
  assert.deepEqual(client.parseLogcatQuery('foo:bar'), [{ field: null, value: 'foo:bar', negated: false }])
})

test('applyFilter：tag / package / message / level / 排除', () => {
  const all = ['V', 'D', 'I', 'W', 'E']
  assert.equal(client.applyFilter(lines, all, 'tag:bt_bta').length, 1)
  assert.equal(client.applyFilter(lines, all, 'package:bluetooth').length, 1)
  assert.equal(client.applyFilter(lines, all, 'message:failed').length, 1)
  assert.equal(client.applyFilter(lines, all, 'pid:4242').length, 1)
  // level:warn = W 及以上
  const warnUp = client.applyFilter(lines, all, 'level:warn')
  assert.deepEqual(warnUp.map((line) => line.tag), ['HwcComposer'])
  // 排除
  assert.equal(client.applyFilter(lines, all, '-tag:chatty').length, 2)
  // 多词 AND
  assert.equal(client.applyFilter(lines, all, 'tag:bta package:bluetooth').length, 1)
  // 空表达式不过滤
  assert.equal(client.applyFilter(lines, all, '  ').length, 3)
})

test('buildFilterSuggestions：key 补全 / 值补全 / level 候选', () => {
  const keyItems = client.buildFilterSuggestions(lines, 'lev', 3)
  assert.ok(keyItems.items.some((item) => item.insert === 'level:'))

  const valueItems = client.buildFilterSuggestions(lines, 'package:com.android', 'package:com.android'.length)
  assert.ok(
    valueItems.items.some((item) => item.insert === 'package:com.android.bluetooth'),
    JSON.stringify(valueItems.items),
  )

  const levelItems = client.buildFilterSuggestions(lines, 'level:err', 'level:err'.length)
  assert.deepEqual(levelItems.items.map((item) => item.insert), ['level:error'])

  const tagItems = client.buildFilterSuggestions(lines, 'tag:hw', 'tag:hw'.length)
  assert.deepEqual(tagItems.items.map((item) => item.insert), ['tag:HwcComposer'])

  const bareItems = client.buildFilterSuggestions(lines, 'bt', 2)
  assert.ok(bareItems.items.some((item) => item.insert === 'bt_bta_dm'))
})

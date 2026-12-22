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

test('过滤历史：去重、MRU 置顶、上限 20、坏数据规范化', () => {
  let store = client.normalizeFilterHistory(null)
  assert.deepEqual(store, { history: [], favorites: [] })
  store = client.addFilterHistory(store, '  tag:chatty  ')
  store = client.addFilterHistory(store, 'level:error')
  assert.deepEqual(store.history, ['level:error', 'tag:chatty'])
  store = client.addFilterHistory(store, 'tag:chatty')
  assert.deepEqual(store.history, ['tag:chatty', 'level:error'])
  for (let i = 0; i < 30; i += 1) store = client.addFilterHistory(store, 'f' + i)
  assert.equal(store.history.length, client.FILTER_HISTORY_MAX)
  assert.equal(store.history[0], 'f29')
  assert.equal(new Set(store.history).size, store.history.length)
  assert.deepEqual(client.normalizeFilterHistory({ history: ['a', 3, '', 'a'], favorites: 'bad' }), {
    history: ['a'],
    favorites: [],
  })
})

test('过滤收藏：切换、删除、按会话读写 localStorage', () => {
  let store = { history: ['level:error', 'tag:chatty'], favorites: [] }
  store = client.toggleFilterFavorite(store, 'tag:chatty')
  assert.deepEqual(store.favorites, ['tag:chatty'])
  store = client.toggleFilterFavorite(store, 'tag:chatty')
  assert.deepEqual(store.favorites, [])
  store = client.toggleFilterFavorite(store, 'level:error')
  store = client.removeFilterHistory(store, 'level:error')
  assert.deepEqual(store, { history: ['tag:chatty'], favorites: [] })

  const memory = new Map()
  globalThis.window.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
  }
  try {
    client.saveFilterHistory('sess-A', { history: ['level:error'], favorites: ['tag:chatty'] })
    assert.ok(memory.has(client.FILTER_HISTORY_PREFIX + 'sess-A'))
    assert.deepEqual(client.loadFilterHistory('sess-A'), { history: ['level:error'], favorites: ['tag:chatty'] })
    assert.deepEqual(client.loadFilterHistory('sess-B'), { history: [], favorites: [] })
  } finally {
    delete globalThis.window.localStorage
  }
})

test('buildFilterDropdown：收藏/历史在前、命中数、输入过滤与纯补全回退', () => {
  const levels = ['V', 'D', 'I', 'W', 'E']
  const store = { history: ['level:error', 'tag:chatty'], favorites: ['tag:chatty'] }
  const empty = client.buildFilterDropdown(lines, levels, '', 0, store)
  assert.equal(empty.historyCount, 2)
  const historyItems = empty.items.filter((item) => item.kind === 'history')
  assert.deepEqual(historyItems.map((item) => item.insert), ['tag:chatty', 'level:error'])
  assert.equal(historyItems[0].favorite, true)
  assert.equal(historyItems[0].replaceAll, true)
  assert.equal(historyItems[0].count, 1)
  assert.equal(historyItems[1].count, 1)

  const typed = client.buildFilterDropdown(lines, levels, 'tag:', 4, store)
  assert.equal(typed.items[0].kind, 'history')
  assert.ok(typed.items.some((item) => item.kind !== 'history'))

  const plain = client.buildFilterDropdown(lines, levels, 'lev', 3, null)
  assert.ok(plain.items.every((item) => item.kind !== 'history'))
  assert.equal(plain.historyCount, 0)
})

test('moveTab：拖拽调整页签顺序（前移/后移/相邻/无效 id）', () => {
  const tabs = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]
  const ids = (list) => list.map((tab) => tab.id)
  assert.deepEqual(ids(client.moveTab(tabs, 4, 1, false)), [4, 1, 2, 3])
  assert.deepEqual(ids(client.moveTab(tabs, 1, 4, true)), [2, 3, 4, 1])
  assert.deepEqual(ids(client.moveTab(tabs, 1, 2, true)), [2, 1, 3, 4])
  assert.deepEqual(ids(client.moveTab(tabs, 1, 2, false)), [1, 2, 3, 4])
  assert.deepEqual(ids(client.moveTab(tabs, 2, 4, false)), [1, 3, 2, 4])
  assert.deepEqual(ids(client.moveTab(tabs, 2, 4, true)), [1, 3, 4, 2])
  assert.equal(client.moveTab(tabs, 9, 1, false), tabs)
  assert.equal(client.moveTab(tabs, 1, 1, false), tabs)
  assert.deepEqual(ids(tabs), [1, 2, 3, 4])
})

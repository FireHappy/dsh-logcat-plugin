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

test('tabInsertIndex：按指针 x 与各页签中心点算插入下标（左右同一套规则）', () => {
  const centers = [43, 117, 192]
  // 指针在第一个页签左半 → 插到最前
  assert.equal(client.tabInsertIndex(centers, 10), 0)
  // 越过第一个页签中心（还在它内部/刚进第二个）→ 插到第二个之前，即第一个往后挪一位
  assert.equal(client.tabInsertIndex(centers, 50), 1)
  assert.equal(client.tabInsertIndex(centers, 80), 1)
  // 越过第二个页签中心 → 插到它后面
  assert.equal(client.tabInsertIndex(centers, 120), 2)
  assert.equal(client.tabInsertIndex(centers, 191), 2)
  // 最后页签之后 / `+` 按钮 / 页签条尾部空白 → 插到最后
  assert.equal(client.tabInsertIndex(centers, 230), 3)
  assert.equal(client.tabInsertIndex([], 100), 0)
})

test('moveTabToIndex：左右都能挪（按插入下标；插回原位/非法时原样返回）', () => {
  const tabs = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]
  const ids = (list) => list.map((tab) => tab.id)
  // 往右拖
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 1, 2)), [2, 1, 3, 4])
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 1, 4)), [2, 3, 4, 1])
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 2, 4)), [1, 3, 4, 2])
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 2, 3)), [1, 3, 2, 4])
  // 往左拖
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 4, 0)), [4, 1, 2, 3])
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 2, 0)), [2, 1, 3, 4])
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 3, 1)), [1, 3, 2, 4])
  // 插回原位 / 紧随原位 / 越界限制 / 非法 id / 非法下标 → 原样返回（同一引用）
  assert.equal(client.moveTabToIndex(tabs, 1, 0), tabs)
  assert.equal(client.moveTabToIndex(tabs, 1, 1), tabs)
  assert.equal(client.moveTabToIndex(tabs, 2, 2), tabs)
  assert.equal(client.moveTabToIndex(tabs, 9, 2), tabs)
  assert.equal(client.moveTabToIndex(tabs, 1, NaN), tabs)
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 1, 99)), [2, 3, 4, 1])
  assert.deepEqual(ids(client.moveTabToIndex(tabs, 4, -3)), [4, 1, 2, 3])
  assert.deepEqual(ids(tabs), [1, 2, 3, 4])
})

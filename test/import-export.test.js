import test from 'node:test'
import assert from 'node:assert/strict'

// 与 columns.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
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

test('parseImportedLog：formatLine 的输出可还原为同一批行', () => {
  const rows = [
    { t: '12-15 03:49:19.018', pid: 541, tid: 1234, level: 'I', tag: 'ActivityManager', msg: 'Start proc 1234: com.example' },
    { t: '12-15 03:49:19.020', pid: 999, tid: 1, level: 'W', tag: 'chatty', msg: 'uid=1000 repeated 3 times' },
    { t: '12-15 03:49:19.021', pid: 7, tid: 8, level: 'E', tag: 'libc', msg: 'Fatal signal 11 (SIGSEGV)' },
  ]
  const text = ['# dsh-logcat export', '# lines: 3', ...rows.map(client.formatLine)].join('\n')
  assert.deepEqual(client.parseImportedLog(text), rows)
})

test('parseImportedLog：跳过空行与 # 注释，无法识别的行整行放进 msg', () => {
  const text = '# header\r\n\r\nnot a logcat line\r\n12-15 03:49:19.020  999  1 W  chatty: hello\r\n'
  const parsed = client.parseImportedLog(text)
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed[0], { t: '', pid: '', tid: '', level: 'I', tag: '', msg: 'not a logcat line' })
  assert.deepEqual(parsed[1], { t: '12-15 03:49:19.020', pid: 999, tid: 1, level: 'W', tag: 'chatty', msg: 'hello' })
})

test('parseImportedLog：带年份前缀的时间取 MM-DD HH:MM:SS.mmm，空文本返回空数组', () => {
  const parsed = client.parseImportedLog('2026-12-15 03:49:19.020  999  1 W  chatty: hello')
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].t, '12-15 03:49:19.020')
  assert.equal(parsed[0].tag, 'chatty')
  assert.deepEqual(client.parseImportedLog(''), [])
  assert.deepEqual(client.parseImportedLog(undefined), [])
})

test('withAutoSerial：阅读模式标签不自动补设备，live 标签照常补', () => {
  const tabs = [
    { id: 1, kind: 'live', serial: '', serialTouched: false },
    { id: 2, kind: 'reading', serial: '', serialTouched: false },
    { id: 3, kind: 'live', serial: 'X:5555', serialTouched: true },
  ]
  assert.deepEqual(
    client.withAutoSerial(tabs, 'Y:5555').map((tab) => tab.serial),
    ['Y:5555', '', 'X:5555'],
  )
})

test('filterRestoredTabs：带 sourcePath 的阅读标签可恢复，无路径的阅读/旧导入标签丢弃', () => {
  const saved = [
    { id: 1, title: 'Logcat 1', serial: 'A:5555' },
    { id: 2, title: 'logcat-20261215-152610.log' },
    { id: 3, title: 'Logcat 3', kind: 'reading' },
    { id: 4, title: 'Logcat 4', kind: 'live' },
    { id: 5, title: 'a.log', kind: 'reading', sourcePath: '/tmp/a.log' },
  ]
  assert.deepEqual(
    client.filterRestoredTabs(saved).map((tab) => tab.id),
    [1, 4, 5],
  )
  assert.deepEqual(client.filterRestoredTabs(undefined), [])
})

test('loadSavedPanelState：阅读模式标签按 sourcePath 恢复为只读（不挂设备），过滤配置保留', () => {
  const storage = new Map()
  const hadLocalStorage = Object.prototype.hasOwnProperty.call(globalThis.window, 'localStorage')
  const previous = globalThis.window.localStorage
  globalThis.window.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    key: () => null,
    length: 0,
  }
  try {
    storage.set(
      'slot-1',
      JSON.stringify({
        activeId: 3,
        tabs: [
          { id: 1, title: 'Logcat 1', serial: 'A:5555', serialTouched: true, levels: ['I'], filterText: '', paused: false, follow: true },
          { id: 2, title: 'logcat-20261215-152610.log' },
          { id: 3, title: 'a.log', kind: 'reading', sourcePath: '/tmp/a.log', serial: '', serialTouched: false, levels: ['W'], filterText: 'tag:foo', paused: true, follow: false },
          { id: 4, title: 'b.log', kind: 'reading' },
        ],
      }),
    )
    const makeTab = (id, serial, serialTouched) => ({
      id,
      serial,
      serialTouched,
      title: 'Logcat ' + id,
      levels: new Set(['V', 'D', 'I', 'W', 'E']),
      filterText: '',
      paused: false,
      follow: true,
      kind: 'live',
      conn: 'idle',
    })
    const state = client.loadSavedPanelState(['slot-1'], makeTab, ['V', 'D', 'I', 'W', 'E'], { time: true })
    assert.deepEqual(state.tabs.map((tab) => tab.id), [1, 3])
    assert.equal(state.activeId, 3)
    const reading = state.tabs[1]
    assert.equal(reading.kind, 'reading')
    assert.equal(reading.conn, 'reading')
    assert.equal(reading.sourcePath, '/tmp/a.log')
    assert.equal(reading.serial, '')
    assert.equal(reading.serialTouched, false)
    assert.deepEqual([...reading.levels], ['W'])
    assert.equal(reading.filterText, 'tag:foo')
    assert.equal(reading.paused, true)
    assert.equal(reading.follow, false)
    assert.equal(state.tabs[0].serial, 'A:5555')
  } finally {
    if (hadLocalStorage) globalThis.window.localStorage = previous
    else delete globalThis.window.localStorage
  }
})

test('loadSavedPanelState：默认字号 12；旧快照的 11 一次性升到 12，v2 已保存的 11 原样保留', () => {
  const storage = new Map()
  const hadLocalStorage = Object.prototype.hasOwnProperty.call(globalThis.window, 'localStorage')
  const previous = globalThis.window.localStorage
  globalThis.window.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    key: () => null,
    length: 0,
  }
  const makeTab = (id, serial, serialTouched) => ({
    id,
    serial,
    serialTouched,
    title: 'Logcat ' + id,
    levels: new Set(['V', 'D', 'I', 'W', 'E']),
    filterText: '',
    paused: false,
    follow: true,
  })
  const load = (key, extra) => {
    storage.set(
      key,
      JSON.stringify({
        activeId: 1,
        tabs: [{ id: 1, title: 'Logcat 1', serial: 'A:5555', serialTouched: true, levels: ['I'], filterText: '', paused: false, follow: true }],
        ...extra,
      }),
    )
    return client.loadSavedPanelState([key], makeTab, ['V', 'D', 'I', 'W', 'E'], { time: true })
  }
  try {
    assert.equal(load('no-font').fontSize, 12)
    assert.equal(load('old-default', { fontSize: 11 }).fontSize, 12)
    assert.equal(load('old-zoomed', { fontSize: 10 }).fontSize, 10)
    assert.equal(load('v2-11', { v: 2, fontSize: 11 }).fontSize, 11)
    assert.equal(load('v2-16', { v: 2, fontSize: 16 }).fontSize, 16)
  } finally {
    if (hadLocalStorage) globalThis.window.localStorage = previous
    else delete globalThis.window.localStorage
  }
})

test('parseImportedLog：Android Studio 导出格式（带年份 + PID-TID + Process 列）', () => {
  const text = [
    '2026-12-15 11:54:51.488  1408-3504  I  ANDR-PWR-OPT  vendor.qti.hardware.perf@2.2-service  perf_lockRelease() 301: Releasing handle:230757',
    '2026-12-15 11:54:51.507  22024-22026  D  PipelineWatcher  app_process  onInputBufferReleased: frameIndex not found (55609); ignored',
    '2026-12-15 11:54:51.505  25698-26003  W  RK-Openxr-API  com.rokid.Naboo  RK-Openxr-unity-loader xrglassGetElectrochromism: 0',
  ].join('\n')
  const parsed = client.parseImportedLog(text)
  assert.deepEqual(parsed[0], {
    t: '12-15 11:54:51.488',
    pid: 1408,
    tid: 3504,
    level: 'I',
    tag: 'ANDR-PWR-OPT',
    app: 'vendor.qti.hardware.perf@2.2-service',
    msg: 'perf_lockRelease() 301: Releasing handle:230757',
  })
  assert.deepEqual(parsed[1], {
    t: '12-15 11:54:51.507',
    pid: 22024,
    tid: 22026,
    level: 'D',
    tag: 'PipelineWatcher',
    app: 'app_process',
    msg: 'onInputBufferReleased: frameIndex not found (55609); ignored',
  })
  assert.equal(parsed[2].app, 'com.rokid.Naboo')
  assert.equal(parsed[2].msg, 'RK-Openxr-unity-loader xrglassGetElectrochromism: 0')
})

test('trimImportedLines：只读模式走同一 raw 缓存口径（1 MiB 字节预算，丢最旧、留最新）', () => {
  const lines = []
  for (let i = 0; i < 2000; i += 1) {
    lines.push({ t: '12-15 03:49:19.018', pid: 541, tid: 1234, level: 'I', tag: 'ActivityManager', app: 'system_server', msg: 'x'.repeat(300) + ' #' + i })
  }
  const kept = client.trimImportedLines(lines)
  assert.ok(kept.length > 0 && kept.length < lines.length, '应丢弃最旧的行')
  assert.equal(kept[kept.length - 1], lines[lines.length - 1], '保留最新的行')
  assert.deepEqual(kept, lines.slice(lines.length - kept.length))
  const total = kept.reduce((sum, line) => sum + client.estimateLineBytes(line), 0)
  assert.ok(total <= client.VIEW_BUDGET_BYTES, '保留字节不超过 1 MiB')
})

test('trimImportedLines：10000 行安全上限，少量行原样返回', () => {
  const many = Array.from({ length: 10050 }, (_, i) => ({ t: '12-15 03:49:19.018', pid: 1, tid: 2, level: 'I', tag: 'T', msg: 'm' + i }))
  const kept = client.trimImportedLines(many)
  assert.equal(kept.length, 10000)
  assert.equal(kept[0].msg, 'm50')
  const small = [{ t: '12-15 03:49:19.018', pid: 1, tid: 2, level: 'I', tag: 'T', msg: 'a' }]
  assert.deepEqual(client.trimImportedLines(small), small)
})

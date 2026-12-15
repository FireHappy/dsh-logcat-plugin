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

test('filterRestoredTabs：阅读模式标签不随配置恢复（含旧版无 kind 的导入标签）', () => {
  const saved = [
    { id: 1, title: 'Logcat 1', serial: 'A:5555' },
    { id: 2, title: 'logcat-20261215-152610.log' },
    { id: 3, title: 'Logcat 3', kind: 'reading' },
    { id: 4, title: 'Logcat 4', kind: 'live' },
  ]
  assert.deepEqual(
    client.filterRestoredTabs(saved).map((tab) => tab.id),
    [1, 4],
  )
  assert.deepEqual(client.filterRestoredTabs(undefined), [])
})

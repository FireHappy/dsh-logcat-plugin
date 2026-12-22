import test from 'node:test'
import assert from 'node:assert/strict'

// 与 import-export.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
// 这里给一个最小的假 React：h() 只做可断言的元素树，不渲染 DOM。
let definition = null
// 假 React 的 useEffect 立即执行并收集 cleanup，方便断言「卸载时清理」。
const effectCleanups = []
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      definition = def
    },
  },
}
// 宿主根字号 16px → 与 dsh-awf-dashboard 相同的 F(n)=round(n*16/14)：F(24)=27、F(14)=16。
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
  useEffect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') effectCleanups.push(cleanup)
  },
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

/** 造一个最小的 cordis ctx + betterSidebar mock，并记录所有登记项。 */
function createEnv() {
  const registered = []
  const calls = { tabs: [], opened: [] }
  const better = {
    registerTab(descriptor) {
      calls.tabs.push(descriptor)
      return () => {}
    },
    openTab(seed, scope) {
      calls.opened.push({ seed, scope })
    },
  }
  let hasBetter = true
  const ctx = {
    effect(fn) {
      return fn()
    },
    slots: {
      inject(name, callback) {
        const dispose = callback()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    inject(names, callback) {
      if (names.includes('betterSidebar') && hasBetter) {
        return callback({ get: (key) => (key === 'betterSidebar' ? better : undefined) })
      }
      return () => {}
    },
  }
  return { ctx, registered, calls, better, withoutBetter() { hasBetter = false } }
}

test('apply：betterSidebar 注入回调里注册会话头 utilities 的 Logcat 按钮', () => {
  const env = createEnv()
  client.apply(env.ctx)
  // 右侧栏 tab 仍按原样注册
  assert.equal(env.calls.tabs.length, 1)
  assert.equal(env.calls.tabs[0].id, 'dsh-logcat-plugin')
  // 新增：conversation.session.header.utilities 槽登记
  const header = env.registered.find((r) => r.options.name === 'conversation.session.header.utilities')
  assert.ok(header, '应注册 conversation.session.header.utilities')
  assert.equal(header.options.id, 'dsh-logcat-open')
  assert.equal(header.options.priority, 2)
  const injected = header.options.inject('S1')
  assert.deepEqual(injected, { sessionId: 'S1' })
  // 渲染：拿到 button（猫图标按钮），文案/可访问名齐全，onClick 调 better.openTab
  const slotTree = header.component(injected)
  assert.equal(slotTree.type, client.LogcatHeaderButton)
  const button = slotTree.type(slotTree.props)
  assert.equal(button.type, 'button')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props.title, '打开 Logcat 面板')
  assert.equal(button.props['aria-label'], '打开 Logcat 面板')
  assert.equal(button.props['data-logcat-header-button'], 'true')
  assert.equal(button.children.length, 1)
  assert.equal(button.children[0].type, 'svg')
  button.props.onClick()
  assert.deepEqual(env.calls.opened, [{ seed: { type: 'dsh-logcat-plugin' }, scope: { sessionId: 'S1' } }])
})

test('apply：没有 betterSidebar 时不注册 header utilities 按钮', () => {
  const env = createEnv()
  env.withoutBetter()
  client.apply(env.ctx)
  assert.equal(env.registered.filter((r) => r.options.name === 'conversation.session.header.utilities').length, 0)
})

test('LogcatHeaderButton：better 缺失/openTab 抛错时不抛异常', () => {
  const originalWarn = console.warn
  console.warn = () => {}
  try {
    const tree = client.LogcatHeaderButton({ better: undefined, sessionId: 'S1' })
    assert.equal(tree.type, 'button')
    tree.props.onClick()
    const throwing = {
      openTab() {
        throw new Error('boom')
      },
    }
    const tree2 = client.LogcatHeaderButton({ better: throwing, sessionId: 'S1' })
    assert.doesNotThrow(() => tree2.props.onClick())
  } finally {
    console.warn = originalWarn
  }
})

test('LogcatHeaderButton：小猫图标 16px 并收紧视窗居中', () => {
  const tree = client.LogcatHeaderButton({ better: undefined, sessionId: 'S1' })
  const svg = tree.children[0]
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.width, 16)
  assert.equal(svg.props.height, 16)
  // 按钮背景块与工作流按钮同尺寸（24→F(24)=27），圆角/左边距同样按 F() 缩放。
  assert.equal(tree.props.style.width, 27)
  assert.equal(tree.props.style.height, 27)
  assert.equal(tree.props.style.borderRadius, 7)
  assert.equal(tree.props.style.marginLeft, 5)
  // 图形描边外框 x 3.1..32.95 / y 7.55..30.65，中心 18.025/19.1；视窗以中心为圆心取 30×30。
  assert.equal(svg.props.viewBox, '3.025 4.1 30 30')
  assert.equal(svg.children.length, 3)
  // 没有可见的 Logcat 面板时按钮不是选中态。
  assert.equal(tree.props['aria-pressed'], 'false')
  assert.equal(tree.props['data-logcat-header-active'], 'false')
})

test('Logcat 页签图标与会话头按钮同一套紧视窗图形，16px 画出 16 宽', () => {
  const env = createEnv()
  client.apply(env.ctx)
  const svg = env.calls.tabs[0].icon(16)
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.width, 16)
  assert.equal(svg.props.viewBox, '3.025 4.1 30 30')
  assert.equal(svg.children.length, 3)
})

test('会话头按钮的选中态跟随右侧栏 Logcat 页签是否正在显示', () => {
  const ownerA = {}
  const ownerB = {}
  client.setLogcatPanelVisible('S1', ownerA, true)
  assert.equal(client.isLogcatTabVisible('S1'), true)
  assert.equal(client.isLogcatTabVisible('S2'), false)
  const active = client.LogcatHeaderButton({ sessionId: 'S1' })
  assert.equal(active.props['aria-pressed'], 'true')
  assert.equal(active.props['data-logcat-header-active'], 'true')
  assert.equal(active.props.style.background, 'rgba(255,255,255,0.10)')
  // hover 选中态略亮一档，非选中态 hover 与选中态同观感（淡灰）。
  const hoverEl = { style: {} }
  active.props.onMouseEnter({ currentTarget: hoverEl })
  assert.equal(hoverEl.style.background, 'rgba(255,255,255,0.16)')
  // 分屏两个 Logcat 面板：移除其中一个后仍保持选中。
  client.setLogcatPanelVisible('S1', ownerB, true)
  client.setLogcatPanelVisible('S1', ownerA, false)
  assert.equal(client.isLogcatTabVisible('S1'), true)
  client.setLogcatPanelVisible('S1', ownerB, false)
  assert.equal(client.isLogcatTabVisible('S1'), false)
  const idle = client.LogcatHeaderButton({ sessionId: 'S1' })
  assert.equal(idle.props['aria-pressed'], 'false')
  assert.equal(idle.props.style.background, 'transparent')
  // 非选中态 hover 与选中态默认背景同观感（淡灰 0.10）。
  const idleHoverEl = { style: {} }
  idle.props.onMouseEnter({ currentTarget: idleHoverEl })
  assert.equal(idleHoverEl.style.background, 'rgba(255,255,255,0.10)')
})

test('LogcatTabVisibility：visible prop 驱动登记与卸载清理', () => {
  effectCleanups.length = 0
  const tree = client.LogcatTabVisibility({ sessionId: 'S3', visible: true })
  assert.equal(tree, null)
  assert.equal(client.isLogcatTabVisible('S3'), true)
  for (const cleanup of effectCleanups.splice(0)) cleanup()
  assert.equal(client.isLogcatTabVisible('S3'), false)
})

test('LogcatSlotTabVisibility：原生槽的 useTabInfo().tab.visible 也驱动选中态', () => {
  effectCleanups.length = 0
  const slotTree = client.LogcatSlotTabVisibility({
    sessionId: 'S4',
    useTabInfo: () => ({ tab: { visible: true } }),
  })
  assert.equal(slotTree.type, client.LogcatTabVisibility)
  assert.equal(slotTree.props.visible, true)
  assert.equal(client.LogcatTabVisibility(slotTree.props), null)
  assert.equal(client.isLogcatTabVisible('S4'), true)
  for (const cleanup of effectCleanups.splice(0)) cleanup()
  assert.equal(client.isLogcatTabVisible('S4'), false)
})

import test from 'node:test'
import assert from 'node:assert/strict'

// 与 import-export.test.js 相同的加载姿势：DSH 客户端是 `window.__ModuleLoader__.load({factory})`。
// 这里给一个最小的假 React：h() 只做可断言的元素树，不渲染 DOM。
let definition = null
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      definition = def
    },
  },
}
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

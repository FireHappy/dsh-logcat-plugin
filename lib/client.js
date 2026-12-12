/**
 * dsh-logcat-plugin — 客户端（浏览器侧）：DSH 右侧边栏「Logcat」页签。
 *
 * 挂载（与 rokid-remote-command-center 同一范式）：
 *   ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ ... }, LogcatPanel))
 *   ctx.inject(['betterSidebar'], ...) → better.registerTab({ id, title, description, single, component })
 *   ctx.slots.inject('sidebar.right.pane.tab.title', ...) → 页签标题「Logcat」
 *
 * 服务端契约见 docs/sidecar-contract.md §4/§5：
 *   GET  /remote/logcat/devices      → { ok, adb, devices:[{ serial, state, model }] }
 *   POST /remote/logcat/clear        → { ok }（清尾部缓冲；面板同时清空本地列表）
 *   WS   /remote/logcat/stream?serial=<S>
 *        hello { contract, streamId, latestSeq, backfill }
 *        lines { streamId, seq, lines:[{t,pid,tid,level,tag,msg}], dropped }
 *        cleared / error / pong / status
 *
 * 约束：纯 h() 手写 React（无 JSX、无构建、无第三方依赖）；颜色/字体用 DSH 主题变量。
 * 纯函数（formatLine / applyFilter / windowRange 等）挂在 factory exports 上，供
 * test harness 直接覆盖，不依赖 DOM。
 */
window.__ModuleLoader__.load({
  id: 'dsh-logcat-plugin',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var exports = module.exports

    // ---------------------------------------------------------------------
    // 常量
    // ---------------------------------------------------------------------

    /** 面板级过滤级别（契约里的 F/S/A 归并见 levelForFilter）。 */
    const LEVELS = ['V', 'D', 'I', 'W', 'E']
    /** 面板历史行数硬上限（超出丢最旧）。 */
    const MAX_LINES = 5000
    /** 虚拟列表固定行高（px）。 */
    const ROW_HEIGHT = 20
    /** 虚拟列表上下各多渲染的行数。 */
    const OVERSCAN = 20
    /** 断线重连退避：1s 起、10s 封顶。 */
    const MIN_BACKOFF_MS = 1000
    const MAX_BACKOFF_MS = 10000
    /** 心跳 ping 间隔（服务端回 pong；契约未强制，仅保活）。 */
    const PING_INTERVAL_MS = 20000
    /** HTTP 基础路径。 */
    const API = '/remote/logcat'
    /** 契约版本（hello.contract）。 */
    const CONTRACT_VERSION = 'v1'

    /** DSH 主题变量（与 rokid-remote-command-center 的 C 常量同源）。 */
    const C = {
      text: 'var(--dsw-alias-label-primary, #2c3138)',
      sub: 'var(--dsw-alias-label-secondary, #8a919c)',
      faint: 'var(--dsw-alias-label-tertiary, #b3bac4)',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.16))',
      hairline: 'var(--dsw-alias-hairline, rgba(127,127,127,0.10))',
      surface: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05))',
      surface2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.09))',
      accent: 'var(--dsw-alias-brand-primary, #4f8ef7)',
      success: 'var(--dsw-alias-state-success-primary, #3ecf8e)',
      warn: 'var(--dsw-alias-state-warn-primary, #e8a33d)',
      error: 'var(--dsw-alias-state-error-primary, #e5484d)',
      mono: 'var(--dsl-terminal-font, ui-monospace, SFMono-Regular, Menlo, monospace)',
      radius: 'var(--dsl-web-radius, 10px)',
    }

    /** 行级别颜色：V 灰 / D 蓝 / I 绿 / W 橙 / E 红（F/A 归红，S 灰）。 */
    const LEVEL_COLOR = {
      V: C.faint,
      D: C.accent,
      I: C.success,
      W: C.warn,
      E: C.error,
      F: C.error,
      A: C.error,
      S: C.faint,
    }

    /** 连接状态点颜色。 */
    const CONN_COLOR = {
      idle: C.faint,
      connecting: C.warn,
      open: C.success,
      reconnecting: C.warn,
      closed: C.faint,
      error: C.error,
    }

    /** 连接状态中文文案。 */
    const CONN_LABEL = {
      idle: '未连接',
      connecting: '连接中…',
      open: '已连接',
      reconnecting: '重连中…',
      closed: '已断开',
      error: '连接异常',
    }

    /** adb 设备 state 中文文案。 */
    const DEVICE_STATE_LABEL = {
      device: '在线',
      offline: '离线',
      unauthorized: '未授权',
      bootloader: 'bootloader',
      recovery: 'recovery',
    }

    // ---------------------------------------------------------------------
    // 纯函数（exports 暴露，test harness 直接调用）
    // ---------------------------------------------------------------------

    /**
     * 数字左补零到固定宽度（用于 pid / tid 列）。
     * @param {unknown} value
     * @param {number} width
     * @returns {string}
     */
    function pad(value, width) {
      const text = value === null || value === undefined ? '' : String(value)
      return text.length >= width ? text : ' '.repeat(width - text.length) + text
    }

    /**
     * 把单字符级别规范成大写字符（保留 F/S/A 原样，供过滤时归并）。
     * @param {unknown} level
     * @returns {string}
     */
    function normalizeLevel(level) {
      const text = String(level === null || level === undefined ? '' : level).trim().toUpperCase()
      return text.length > 0 ? text.slice(0, 1) : 'I'
    }

    /**
     * 过滤桶映射：面板只有 V/D/I/W/E 五个开关，F/A 归入 E，S 归入 V。
     * @param {unknown} level
     * @returns {string}
     */
    function levelForFilter(level) {
      const value = normalizeLevel(level)
      if (value === 'F' || value === 'A') return 'E'
      if (value === 'S') return 'V'
      return LEVELS.indexOf(value) >= 0 ? value : 'V'
    }

    /**
     * 把 levels 参数（数组 / Set / {V:true,...}）转成 Set。
     * @param {unknown} levels
     * @returns {Set<string>}
     */
    function toLevelSet(levels) {
      if (levels instanceof Set) return levels
      if (Array.isArray(levels)) return new Set(levels.map(normalizeLevel))
      if (levels && typeof levels === 'object') {
        const picked = []
        for (const key of Object.keys(levels)) {
          if (levels[key]) picked.push(normalizeLevel(key))
        }
        return new Set(picked)
      }
      return new Set(LEVELS)
    }

    /**
     * 行的时间列（`mm-dd hh:mm:ss.mmm  pid tid`），不含级别与正文。
     * @param {object} line
     * @returns {string}
     */
    function formatMeta(line) {
      if (!line || typeof line !== 'object') return ''
      const t = String(line.t === null || line.t === undefined ? '' : line.t)
      return t + '  ' + pad(line.pid, 5) + '  ' + pad(line.tid, 5)
    }

    /**
     * 行渲染文本：`mm-dd hh:mm:ss.mmm  pid  tid  L  Tag: msg`。
     * @param {object} line `{ t, pid, tid, level, tag, msg }`
     * @returns {string}
     */
    function formatLine(line) {
      if (!line || typeof line !== 'object') return ''
      const level = normalizeLevel(line.level)
      const tag = String(line.tag === null || line.tag === undefined ? '' : line.tag)
      const msg = String(line.msg === null || line.msg === undefined ? '' : line.msg)
      return formatMeta(line) + '  ' + level + '  ' + tag + ': ' + msg
    }

    /**
     * 面板过滤：级别多选 + tag/msg 子串（大小写不敏感）。
     * @param {Array<object>} lines
     * @param {Array<string>|Set<string>} [levels] 启用的级别（缺省全开）
     * @param {string} [text] 过滤子串
     * @returns {Array<object>} 过滤后的行（保持原顺序）
     */
    function applyFilter(lines, levels, text) {
      const list = Array.isArray(lines) ? lines : []
      const enabled = toLevelSet(levels)
      if (enabled.size === 0) return []
      const keyword = typeof text === 'string' ? text.trim().toLowerCase() : ''
      const out = []
      for (const line of list) {
        if (!line || typeof line !== 'object') continue
        if (!enabled.has(levelForFilter(line.level))) continue
        if (keyword.length > 0) {
          const tag = String(line.tag === null || line.tag === undefined ? '' : line.tag).toLowerCase()
          const msg = String(line.msg === null || line.msg === undefined ? '' : line.msg).toLowerCase()
          if (tag.indexOf(keyword) < 0 && msg.indexOf(keyword) < 0) continue
        }
        out.push(line)
      }
      return out
    }

    /**
     * 虚拟列表窗口：只渲染可视区上下各 overscan 行。
     * @param {number} scrollTop 滚动容器的 scrollTop
     * @param {number} viewportHeight 滚动容器可视高度
     * @param {number} total 过滤后的总行数
     * @param {number} [rowHeight] 固定行高（默认 20）
     * @param {number} [overscan] 上下多渲染行数（默认 20）
     * @returns {{ start: number, end: number, rowHeight: number, totalHeight: number }}
     */
    function windowRange(scrollTop, viewportHeight, total, rowHeight, overscan) {
      const rh = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : ROW_HEIGHT
      const padding = Number.isFinite(overscan) && overscan >= 0 ? overscan : OVERSCAN
      const totalRows = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0
      const top = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0
      const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0
      const firstVisible = Math.floor(top / rh)
      const visibleCount = Math.ceil(height / rh) + 1
      const start = Math.max(0, firstVisible - padding)
      const end = Math.min(totalRows, firstVisible + visibleCount + padding)
      return { start, end, rowHeight: rh, totalHeight: totalRows * rh }
    }

    /**
     * 行数截断：超过 max 丢最旧（返回新数组；未超限返回原数组引用）。
     * @param {Array<object>} lines
     * @param {number} [max]
     * @returns {Array<object>}
     */
    function truncateLines(lines, max) {
      const list = Array.isArray(lines) ? lines : []
      const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_LINES
      if (list.length <= limit) return list
      return list.slice(list.length - limit)
    }

    /**
     * 指数退避：首次 1s，之后翻倍，10s 封顶。
     * @param {number} previous 上一次的等待毫秒（0 表示还没退避过）
     * @returns {number}
     */
    function nextBackoff(previous) {
      if (!Number.isFinite(previous) || previous <= 0) return MIN_BACKOFF_MS
      return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, previous * 2))
    }

    /**
     * 同源 WS 地址：
     * `ws(s)://<host>/remote/logcat/stream?serial=<encodeURIComponent(serial)>`。
     * @param {string} serial 设备 serial；空串表示交给宿主选默认设备
     * @param {{ protocol?: string, host?: string }} [locationLike] 便于单测注入
     * @returns {string}
     */
    function buildStreamUrl(serial, locationLike) {
      const loc = locationLike || (typeof location !== 'undefined' ? location : null)
      if (!loc || !loc.host) return ''
      const scheme = loc.protocol === 'https:' ? 'wss' : 'ws'
      let url = scheme + '://' + loc.host + API + '/stream'
      if (serial) url += '?serial=' + encodeURIComponent(serial)
      return url
    }

    /**
     * 单条 error 的展示文本。
     * @param {{ code?: string, message?: string }} frame
     * @returns {string}
     */
    function errorMessage(frame) {
      const code = frame && frame.code ? '[' + frame.code + '] ' : ''
      const message = frame && frame.message ? String(frame.message) : '未知错误'
      return code + message
    }

    /**
     * 统一把异常转成可展示字符串。
     * @param {unknown} error
     * @returns {string}
     */
    function errorTextOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    /**
     * HTTP JSON 请求（same-origin；`{ok:false}` 也按失败抛出）。
     * @param {string} url
     * @param {RequestInit} [options]
     * @returns {Promise<any>}
     */
    async function requestJson(url, options) {
      const init = options || {}
      const response = await fetch(url, {
        credentials: 'same-origin',
        ...init,
        headers: init.body ? { 'content-type': 'application/json' } : init.headers,
      })
      const text = await response.text()
      let payload = null
      try {
        payload = text ? JSON.parse(text) : null
      } catch (_error) {
        payload = null
      }
      if (!response.ok || !payload || payload.ok === false) {
        const detail =
          payload && typeof payload === 'object'
            ? payload.message || payload.code || ''
            : ''
        throw new Error(detail || '请求失败（HTTP ' + response.status + '）')
      }
      return payload
    }

    /**
     * 读取设备列表，兼容契约 `{devices:[…]}` 与内核帧 `{list:[…]}` 两种键名。
     * @param {RequestInit} [options] 透传给 fetch（可带 AbortSignal 超时）
     * @returns {Promise<{ adb: object|null, devices: Array<object> }>}
     */
    async function fetchDevices(options) {
      const payload = await requestJson(API + '/devices', options)
      const raw = Array.isArray(payload.devices)
        ? payload.devices
        : Array.isArray(payload.list)
          ? payload.list
          : []
      return {
        adb: payload.adb && typeof payload.adb === 'object' ? payload.adb : null,
        devices: raw.filter((device) => device && typeof device === 'object'),
      }
    }

    // ---------------------------------------------------------------------
    // React（纯 h()，无 JSX）
    // ---------------------------------------------------------------------

    /**
     * require('react') 做保护：test harness 只测纯函数时可以不提供 React。
     * 真正渲染面板时 DSH 客户端一定注入 React 18。
     */
    const ReactLib = (() => {
      try {
        return require('react')
      } catch (_error) {
        return null
      }
    })()
    const h = ReactLib ? ReactLib.createElement : function () { return null }

    /** 通用输入框样式。 */
    const inputStyle = {
      minWidth: 0,
      padding: '4px 8px',
      borderRadius: 7,
      border: '1px solid ' + C.border,
      background: 'transparent',
      color: C.text,
      fontSize: 11.5,
      lineHeight: '17px',
      outline: 'none',
      boxSizing: 'border-box',
    }

    /** 设备下拉样式。 */
    const selectStyle = {
      ...inputStyle,
      flex: '1 1 auto',
      height: 26,
      cursor: 'pointer',
    }

    /**
     * 小工具按钮。
     * @param {string} label
     * @param {Function} onClick
     * @param {{ primary?: boolean, active?: boolean, disabled?: boolean, title?: string }} [options]
     */
    function toolButton(label, onClick, options) {
      const opts = options || {}
      return h(
        'button',
        {
          type: 'button',
          onClick,
          disabled: !!opts.disabled,
          title: opts.title,
          style: {
            padding: '3px 8px',
            borderRadius: 6,
            border: '1px solid ' + (opts.primary ? C.accent : opts.active ? C.accent : C.border),
            background: opts.primary || opts.active ? C.surface2 : 'transparent',
            color: opts.primary || opts.active ? C.accent : C.text,
            fontSize: 11,
            lineHeight: '16px',
            cursor: opts.disabled ? 'not-allowed' : 'pointer',
            opacity: opts.disabled ? 0.45 : 1,
            whiteSpace: 'nowrap',
            boxSizing: 'border-box',
          },
        },
        label,
      )
    }

    /**
     * 级别开关按钮（激活时用级别色）。
     * @param {string} level
     * @param {boolean} active
     * @param {Function} onClick
     */
    function levelButton(level, active, onClick) {
      const color = LEVEL_COLOR[level] || C.sub
      return h(
        'button',
        {
          type: 'button',
          onClick,
          title: '级别 ' + level + (active ? '：显示' : '：隐藏'),
          'aria-pressed': active,
          style: {
            width: 24,
            padding: '3px 0',
            borderRadius: 6,
            border: '1px solid ' + (active ? color : C.border),
            background: active ? C.surface2 : 'transparent',
            color: active ? color : C.faint,
            fontFamily: C.mono,
            fontSize: 11,
            fontWeight: active ? 700 : 400,
            lineHeight: '16px',
            cursor: 'pointer',
            boxSizing: 'border-box',
          },
        },
        level,
      )
    }

    /**
     * 设备下拉选项文案。
     * @param {object} device
     * @returns {string}
     */
    function deviceOptionLabel(device) {
      if (!device || typeof device !== 'object') return ''
      const serial = String(device.serial || '')
      const model = device.model ? String(device.model) : ''
      const state = DEVICE_STATE_LABEL[device.state] || String(device.state || '')
      return (model ? model + ' · ' : '') + serial + (state ? ' [' + state + ']' : '')
    }

    /** 单行日志（绝对定位，固定 20px）。 */
    function LogRow(props) {
      const line = props.line || {}
      const level = normalizeLevel(line.level)
      const color = LEVEL_COLOR[level] || C.sub
      return h(
        'div',
        {
          style: {
            position: 'absolute',
            top: props.top,
            left: 0,
            right: 0,
            height: ROW_HEIGHT,
            display: 'flex',
            alignItems: 'center',
            padding: '0 8px',
            boxSizing: 'border-box',
            fontFamily: C.mono,
            fontSize: 11,
            lineHeight: ROW_HEIGHT + 'px',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          },
        },
        h('span', { style: { color: C.faint, flex: '0 0 auto' } }, formatMeta(line)),
        h(
          'span',
          { style: { color, fontWeight: 700, flex: '0 0 auto', padding: '0 4px' } },
          normalizeLevel(line.level),
        ),
        h(
          'span',
          {
            style: {
              color: level === 'E' || level === 'F' || level === 'A' ? color : C.text,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          },
          String(line.tag === null || line.tag === undefined ? '' : line.tag) +
            ': ' +
            String(line.msg === null || line.msg === undefined ? '' : line.msg),
        ),
      )
    }

    /** 页签标题槽。 */
    function LogcatTabTitle() {
      return h('span', { style: { fontWeight: 600 } }, 'Logcat')
    }

    /**
     * 「Logcat」面板。
     * 状态归属：日志行/过滤/暂停/跟随全部在面板内存（契约 §6）。
     */
    function LogcatPanel() {
      const [devices, setDevices] = ReactLib.useState([])
      const [adb, setAdb] = ReactLib.useState(null)
      const [devicesReady, setDevicesReady] = ReactLib.useState(false)
      const [devicesBusy, setDevicesBusy] = ReactLib.useState(false)
      const [devicesError, setDevicesError] = ReactLib.useState('')
      const [serial, setSerial] = ReactLib.useState('')
      const [levels, setLevels] = ReactLib.useState(() => new Set(LEVELS))
      const [filterText, setFilterText] = ReactLib.useState('')
      const [lines, setLines] = ReactLib.useState([])
      const [paused, setPaused] = ReactLib.useState(false)
      const [follow, setFollow] = ReactLib.useState(true)
      const [conn, setConn] = ReactLib.useState('idle')
      const [streamId, setStreamId] = ReactLib.useState('')
      const [pendingCount, setPendingCount] = ReactLib.useState(0)
      const [dropped, setDropped] = ReactLib.useState(0)
      const [error, setError] = ReactLib.useState('')
      const [hint, setHint] = ReactLib.useState('')
      const [scrollTop, setScrollTop] = ReactLib.useState(0)
      const [viewportHeight, setViewportHeight] = ReactLib.useState(240)

      const listRef = ReactLib.useRef(null)
      const linesRef = ReactLib.useRef([])
      const pausedRef = ReactLib.useRef(false)
      const followRef = ReactLib.useRef(true)
      const serialRef = ReactLib.useRef('')
      const streamIdRef = ReactLib.useRef('')
      const lastSeqRef = ReactLib.useRef(0)
      const nextLineIdRef = ReactLib.useRef(0)
      const pendingRef = ReactLib.useRef([])
      const scrollRafRef = ReactLib.useRef(0)
      const hintTimerRef = ReactLib.useRef(0)
      const serialTouchedRef = ReactLib.useRef(false)
      const devicesBusyRef = ReactLib.useRef(false)
      const prevSerialRef = ReactLib.useRef('')

      linesRef.current = lines
      followRef.current = follow
      serialRef.current = serial

      /** 自动消失的提示。 */
      const showHint = (text) => {
        if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
        setHint(text)
        hintTimerRef.current = setTimeout(() => {
          hintTimerRef.current = 0
          setHint('')
        }, 4000)
      }

      /** 读取设备列表（带忙态防重入；首次成功后自动选第一台在线设备）。 */
      const loadDevices = ReactLib.useCallback(async () => {
        if (devicesBusyRef.current) return
        devicesBusyRef.current = true
        setDevicesBusy(true)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8000)
        try {
          const payload = await fetchDevices({ signal: controller.signal })
          setDevices(payload.devices)
          setAdb(payload.adb)
          setDevicesError('')
          if (!serialTouchedRef.current) {
            const first =
              payload.devices.find((device) => device.state === 'device') || payload.devices[0]
            if (first && first.serial && first.serial !== serialRef.current) {
              serialRef.current = first.serial
              setSerial(first.serial)
            }
          }
        } catch (error) {
          setDevicesError('设备列表读取失败：' + errorTextOf(error))
        } finally {
          clearTimeout(timer)
          devicesBusyRef.current = false
          setDevicesBusy(false)
          setDevicesReady(true)
        }
      }, [])

      ReactLib.useEffect(() => {
        loadDevices()
      }, [loadDevices])

      // 切换设备时清空上一个设备的行与流状态。
      ReactLib.useEffect(() => {
        if (prevSerialRef.current === serial) return
        prevSerialRef.current = serial
        setLines([])
        pendingRef.current = []
        setPendingCount(0)
        setDropped(0)
        lastSeqRef.current = 0
        streamIdRef.current = ''
        setStreamId('')
        setError('')
      }, [serial])

      // WS 生命周期：serial 变化或设备列表就绪后连接；断线指数退避重连。
      ReactLib.useEffect(() => {
        if (!devicesReady) return undefined
        if (typeof WebSocket !== 'function') {
          setConn('error')
          setError('当前环境不支持 WebSocket，无法接收日志流')
          return undefined
        }
        const url = buildStreamUrl(serial)
        if (!url) return undefined

        let disposed = false
        let socket = null
        let retryTimer = 0
        let pingTimer = 0
        /** 0 = 尚未退避；否则为上一次等待毫秒。 */
        let backoff = 0

        /** 给收到的行补稳定 key（避免虚拟列表 React key 冲突）。 */
        const decorateLines = (incoming) =>
          incoming
            .filter((line) => line && typeof line === 'object')
            .map((line) => {
              nextLineIdRef.current += 1
              return { ...line, _id: nextLineIdRef.current }
            })

        const scheduleReconnect = () => {
          if (disposed) return
          backoff = nextBackoff(backoff)
          setConn('reconnecting')
          retryTimer = setTimeout(connect, backoff)
        }

        const handleFrame = (frame) => {
          if (!frame || typeof frame !== 'object') return
          if (frame.type === 'hello') {
            backoff = 0
            setConn('open')
            setError('')
            if (frame.streamId) {
              streamIdRef.current = String(frame.streamId)
              setStreamId(String(frame.streamId))
            }
            if (typeof frame.contract === 'string' && frame.contract !== CONTRACT_VERSION) {
              setError('契约版本不匹配：服务端 ' + frame.contract + '，面板期望 ' + CONTRACT_VERSION)
            }
            if (Number.isFinite(frame.latestSeq)) lastSeqRef.current = frame.latestSeq
            // backfill 只在首次连接、本地为空时填充；重连保留已收行（契约 §5）。
            if (
              Array.isArray(frame.backfill) &&
              frame.backfill.length > 0 &&
              linesRef.current.length === 0 &&
              pendingRef.current.length === 0
            ) {
              const backfill = decorateLines(frame.backfill)
              if (backfill.length > 0) setLines(truncateLines(backfill))
            }
            return
          }
          if (frame.type === 'lines') {
            const incoming = decorateLines(Array.isArray(frame.lines) ? frame.lines : [])
            if (incoming.length === 0) return
            if (Number.isFinite(frame.seq)) lastSeqRef.current = frame.seq
            if (typeof frame.dropped === 'number') setDropped(frame.dropped)
            if (pausedRef.current) {
              pendingRef.current = truncateLines(pendingRef.current.concat(incoming))
              setPendingCount(pendingRef.current.length)
            } else {
              setLines((previous) => truncateLines(previous.concat(incoming)))
            }
            return
          }
          if (frame.type === 'cleared') {
            setLines([])
            pendingRef.current = []
            setPendingCount(0)
            setDropped(0)
            if (Number.isFinite(frame.seq)) lastSeqRef.current = frame.seq
            showHint('服务端已清空日志缓冲区')
            return
          }
          if (frame.type === 'error') {
            setError('日志流错误：' + errorMessage(frame))
            setConn('error')
            return
          }
          if (frame.type === 'status') {
            if (frame.state === 'streaming') setConn('open')
            else if (frame.state === 'error') setConn('error')
            else if (frame.state === 'stopped') setConn('closed')
            return
          }
          // pong 及其它未知帧忽略（字段只增不改，契约 §7）。
        }

        function connect() {
          if (disposed) return
          setConn(backoff === 0 ? 'connecting' : 'reconnecting')
          let ws
          try {
            ws = new WebSocket(url)
          } catch (error) {
            setError('无法建立 WebSocket：' + errorTextOf(error))
            scheduleReconnect()
            return
          }
          socket = ws
          ws.onmessage = (event) => {
            let frame
            try {
              frame = JSON.parse(String(event.data))
            } catch (_error) {
              return
            }
            handleFrame(frame)
          }
          ws.onclose = () => {
            if (disposed) return
            socket = null
            if (pingTimer) {
              clearInterval(pingTimer)
              pingTimer = 0
            }
            scheduleReconnect()
          }
          ws.onerror = () => {
            // 具体的关闭与重连统一由 onclose 处理。
          }
          ws.onopen = () => {
            if (pingTimer) clearInterval(pingTimer)
            // 1 === WebSocket.OPEN
            pingTimer = setInterval(() => {
              if (socket && socket.readyState === 1) {
                try {
                  socket.send(JSON.stringify({ type: 'ping' }))
                } catch (_error) {
                  // 发送失败交给 onclose
                }
              }
            }, PING_INTERVAL_MS)
          }
        }

        connect()

        return () => {
          disposed = true
          if (retryTimer) clearTimeout(retryTimer)
          if (pingTimer) clearInterval(pingTimer)
          if (socket) {
            try {
              socket.onclose = null
              socket.close()
            } catch (_error) {
              // 已关闭的 socket 直接忽略
            }
          }
        }
      }, [serial, devicesReady])

      // 暂停恢复：把暂停期间缓存的行一次性合并并截断到上限。
      ReactLib.useEffect(() => {
        if (paused) return
        if (pendingRef.current.length === 0) return
        const buffered = pendingRef.current
        pendingRef.current = []
        setPendingCount(0)
        setLines((previous) => truncateLines(previous.concat(buffered)))
      }, [paused])

      // 列表可视高度（ResizeObserver 优先，退化到 window resize）。
      ReactLib.useEffect(() => {
        const element = listRef.current
        if (!element) return undefined
        const measure = () => setViewportHeight(element.clientHeight || 240)
        measure()
        if (typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(measure)
          observer.observe(element)
          return () => observer.disconnect()
        }
        window.addEventListener('resize', measure)
        return () => window.removeEventListener('resize', measure)
      }, [])

      // 跟随：新行到达时贴底。
      const filtered = ReactLib.useMemo(
        () => applyFilter(lines, levels, filterText),
        [lines, levels, filterText],
      )
      ReactLib.useEffect(() => {
        if (!follow) return
        const element = listRef.current
        if (!element) return
        element.scrollTop = element.scrollHeight
        setScrollTop(element.scrollTop)
      }, [follow, filtered.length, viewportHeight])

      // 滚动：rAF 节流；用户上滚自动取消跟随。
      const handleScroll = () => {
        if (scrollRafRef.current) return
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = 0
          const element = listRef.current
          if (!element) return
          const top = element.scrollTop
          setScrollTop(top)
          if (followRef.current && top + element.clientHeight < element.scrollHeight - ROW_HEIGHT * 2) {
            followRef.current = false
            setFollow(false)
          }
        })
      }

      ReactLib.useEffect(() => () => {
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
        if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
      }, [])

      const toggleLevel = (level) => {
        setLevels((previous) => {
          const next = new Set(previous)
          if (next.has(level)) next.delete(level)
          else next.add(level)
          return next
        })
      }

      const togglePause = () => {
        const next = !paused
        pausedRef.current = next
        setPaused(next)
      }

      /** 清空：先 POST 服务端尾缓冲，再清本地（服务端失败也清本地并提示）。 */
      const clearLogs = async () => {
        const sid = streamIdRef.current
        let serverCleared = false
        try {
          await requestJson(API + '/clear', {
            method: 'POST',
            body: JSON.stringify(sid ? { streamId: sid } : serial ? { serial } : {}),
          })
          serverCleared = true
        } catch (error) {
          setError('服务端清空失败（已清空本地）：' + errorTextOf(error))
        }
        setLines([])
        pendingRef.current = []
        setPendingCount(0)
        setDropped(0)
        lastSeqRef.current = 0
        setScrollTop(0)
        if (serverCleared) showHint('已清空日志')
      }

      const range = windowRange(scrollTop, viewportHeight, filtered.length)
      const selectedDevice =
        devices.find((device) => device && device.serial === serial) || null
      const adbText = adb
        ? (adb.version ? 'adb ' + adb.version : 'adb 已发现')
        : devices.length > 0
          ? 'adb 信息未知'
          : ''
      const deviceMetaText = [
        adbText,
        devices.length > 0 ? devices.length + ' 台设备' : '',
        selectedDevice
          ? '当前 ' + (DEVICE_STATE_LABEL[selectedDevice.state] || selectedDevice.state || '未知状态')
          : devices.length === 0 && devicesReady && !devicesError
            ? '未发现 adb 设备，尝试连接默认设备'
            : '',
      ]
        .filter(Boolean)
        .join(' · ')

      return h(
        'div',
        {
          style: {
            height: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 7,
            padding: '10px 10px 8px',
            boxSizing: 'border-box',
            color: C.text,
          },
        },
        // 标题行：Logcat + 连接状态 + 刷新设备
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('span', { style: { fontSize: 13, fontWeight: 700 } }, 'Logcat'),
          h('span', {
            style: {
              width: 7,
              height: 7,
              display: 'inline-block',
              borderRadius: 4,
              background: CONN_COLOR[conn] || C.faint,
              flex: '0 0 auto',
            },
            title: CONN_LABEL[conn] || conn,
          }),
          h(
            'span',
            { style: { fontSize: 10.5, color: paused ? C.warn : C.sub, whiteSpace: 'nowrap' } },
            paused ? '已暂停' : CONN_LABEL[conn] || conn,
          ),
          h('span', { style: { flex: '1 1 auto' } }),
          toolButton(devicesBusy ? '刷新中…' : '刷新设备', () => loadDevices(), {
            disabled: devicesBusy,
            title: '重新读取 adb 设备列表',
          }),
        ),
        // 设备下拉
        h(
          'select',
          {
            value: serial,
            disabled: devicesBusy,
            title: '选择 adb 设备（默认交给宿主挑第一台）',
            onChange: (event) => {
              const value = event.target.value
              serialTouchedRef.current = true
              serialRef.current = value
              setSerial(value)
            },
            style: selectStyle,
          },
          h('option', { value: '' }, '(默认设备)'),
          devices.map((device) =>
            h(
              'option',
              { key: String(device.serial || ''), value: String(device.serial || '') },
              deviceOptionLabel(device),
            ),
          ),
        ),
        deviceMetaText
          ? h('div', { style: { fontSize: 10, color: C.faint, lineHeight: '14px' } }, deviceMetaText)
          : null,
        devicesError
          ? h('div', { style: { fontSize: 10.5, color: C.error, lineHeight: '15px' } }, devicesError)
          : null,
        // 级别过滤
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } },
          LEVELS.map((level) =>
            levelButton(level, levels.has(level), () => toggleLevel(level)),
          ),
          h('span', { style: { flex: '1 1 auto' } }),
          toolButton('全部', () => setLevels(new Set(LEVELS)), {
            active: levels.size === LEVELS.length,
            title: '显示全部级别',
          }),
        ),
        // 文本过滤
        h('input', {
          value: filterText,
          placeholder: '过滤 tag / msg（不区分大小写）',
          onChange: (event) => setFilterText(event.target.value),
          style: { ...inputStyle, width: '100%', flex: '0 0 auto' },
        }),
        // 操作行
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' } },
          toolButton(paused ? '继续' : '暂停', togglePause, {
            active: paused,
            title: paused ? '合并暂停期间缓存的日志' : '暂停视图刷新，WS 继续收日志',
          }),
          toolButton('跟随', () => setFollow((value) => !value), {
            active: follow,
            title: follow ? '新日志自动滚到底（上滚自动取消）' : '点击恢复自动滚底',
          }),
          toolButton('清空', clearLogs, { title: '清空面板与服务端尾缓冲' }),
          h('span', { style: { flex: '1 1 auto' } }),
          paused && pendingCount > 0
            ? h(
                'span',
                { style: { fontSize: 10, color: C.warn, whiteSpace: 'nowrap' } },
                '缓存 ' + pendingCount + ' 行',
              )
            : null,
        ),
        error
          ? h('div', { style: { fontSize: 10.5, color: C.error, lineHeight: '15px' } }, error)
          : null,
        hint
          ? h('div', { style: { fontSize: 10.5, color: C.sub, lineHeight: '15px' } }, hint)
          : null,
        // 虚拟列表
        h(
          'div',
          {
            ref: listRef,
            onScroll: handleScroll,
            style: {
              flex: '1 1 auto',
              minHeight: 60,
              position: 'relative',
              overflowY: 'auto',
              overflowX: 'hidden',
              borderRadius: 8,
              border: '1px solid ' + C.hairline,
              background: C.surface,
            },
          },
          filtered.length === 0
            ? h(
                'div',
                {
                  style: {
                    height: '100%',
                    minHeight: 80,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 12,
                    boxSizing: 'border-box',
                    textAlign: 'center',
                    color: C.faint,
                    fontSize: 11,
                    lineHeight: '17px',
                  },
                },
                lines.length === 0
                  ? '暂无日志：选择设备后等待日志流接入'
                  : '没有符合当前过滤条件的日志',
              )
            : h(
                'div',
                { style: { position: 'relative', height: range.totalHeight + 'px' } },
                filtered
                  .slice(range.start, range.end)
                  .map((line, index) =>
                    h(LogRow, {
                      key: line._id !== undefined ? line._id : 'row-' + (range.start + index),
                      line,
                      top: (range.start + index) * ROW_HEIGHT,
                    }),
                  ),
              ),
        ),
        // 底部统计
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              fontSize: 10,
              color: C.faint,
              lineHeight: '14px',
            },
          },
          h('span', null, '共 ' + lines.length + ' 行'),
          h('span', null, '显示 ' + filtered.length + ' 行'),
          dropped > 0
            ? h('span', { style: { color: C.warn } }, '已丢弃 ' + dropped + ' 行')
            : null,
          streamId
            ? h('span', { style: { marginLeft: 'auto' } }, '流 ' + streamId)
            : null,
        ),
      )
    }

    // ---------------------------------------------------------------------
    // cordis 客户端插件
    // ---------------------------------------------------------------------

    const inject = ['slots']

    /**
     * 注册右侧栏页签：原生 tab 槽 + better-sidebar tab 服务 + 标题槽。
     * 未安装 better-sidebar 时其回调永不触发，原生槽位仍然生效。
     * @param {import('@deepseek-ai/cordis').Context} ctx
     */
    function apply(ctx) {
      ctx.effect(() => {
        const disposers = []
        disposers.push(
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              {
                name: 'sidebar.right.pane.tab',
                key: 'dsh-logcat-plugin',
                inject: (sessionId) => ({ sessionId }),
              },
              LogcatPanel,
            ),
          ),
        )
        disposers.push(
          ctx.inject(['betterSidebar'], (injected) => {
            const better = injected.get('betterSidebar')
            if (!better || typeof better.registerTab !== 'function') return () => {}
            try {
              const end = better.registerTab({
                id: 'dsh-logcat-plugin',
                title: 'Logcat',
                description: 'Android Logcat 实时日志：设备、级别、过滤、暂停/跟随',
                single: true,
                component: () => h(LogcatPanel),
              })
              return () => {
                try {
                  end()
                } catch (_error) {
                  // 重复卸载忽略
                }
              }
            } catch (_error) {
              return () => {}
            }
          }),
        )
        disposers.push(
          ctx.slots.inject('sidebar.right.pane.tab.title', () =>
            ctx.slots.register(
              {
                name: 'sidebar.right.pane.tab.title',
                key: 'dsh-logcat-plugin',
                inject: (sessionId) => ({ sessionId }),
              },
              LogcatTabTitle,
            ),
          ),
        )
        return () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch (_error) {
              // 卸载失败不阻塞其它 disposer
            }
          }
        }
      })
    }

    exports.inject = inject
    exports.apply = apply
    exports.LogcatPanel = LogcatPanel
    exports.formatLine = formatLine
    exports.formatMeta = formatMeta
    exports.applyFilter = applyFilter
    exports.windowRange = windowRange
    exports.truncateLines = truncateLines
    exports.nextBackoff = nextBackoff
    exports.buildStreamUrl = buildStreamUrl
    exports.normalizeLevel = normalizeLevel
    exports.levelForFilter = levelForFilter
    exports.requestJson = requestJson
    exports.fetchDevices = fetchDevices
    return module.exports
  },
})

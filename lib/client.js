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
    const MAX_LINES = 10000
    /** 虚拟列表固定行高（px）。 */
    const ROW_HEIGHT = 20
    /** 日志正文字号默认值（⌘+ / ⌘- 可在 7..20 间调整）。2026-12-22 由 11 调大到 12。 */
    const DEFAULT_FONT_SIZE = 12
    /** 持久化配置版本：v2 起 fontSize 默认 12；旧快照（无 v）里 11 视为旧默认，一次性升到 12。 */
    const CONFIG_VERSION = 2
    /** 虚拟列表上下各多渲染的行数。 */
    const OVERSCAN = 20
    /** 断线重连退避：1s 起、10s 封顶。 */
    const MIN_BACKOFF_MS = 1000
    const MAX_BACKOFF_MS = 10000
    /** 心跳 ping 间隔（服务端回 pong；契约未强制，仅保活）。 */
    const PING_INTERVAL_MS = 20000
    /** 合帧间隔（ms）：这段时间内收到的多批行合并成一次 setTabs（DEV-026）。 */
    const STREAM_COALESCE_MS = 120
    /** HTTP 基础路径。 */
    const API = '/remote/logcat'
    /** 下拉里「通过 IP 连接…」的哨兵值：不是设备 serial，选中即打开连接弹窗。 */
    const CONNECT_OPTION = '__ip_connect__'
    /** 连接弹窗记住上次输入地址的 localStorage 键。 */
    const LAST_CONNECT_KEY = 'dsh.logcat.lastConnectAddress'
    /** 契约版本（hello.contract）。 */
    const CONTRACT_VERSION = 'v1'

    /**
     * 审计垫片（DEV-005 Step 1）：只记录、不改变渲染行为。
     *
     * 背景：用户复现「100 行突然变 99 行、最顶行真丢」。丢行可能发生在
     * 清空 / 上限截断 / backfill 替换 / 传输缺口四条路径，这里把每条路径都计数，
     * 并在 seq 跳号时立即 warn，便于 DevTools 现场取证。
     * 现场查看：`__logcatAudit.describe()` / `__logcatAudit.snapshot()`。
     */
    function createAudit() {
      const counters = {
        hellos: 0,
        frames: 0,
        lines: 0,
        gaps: 0,
        backfills: 0,
        replaces: 0,
        truncates: 0,
        cleared: 0,
        pausedAppends: 0,
      }
      let lastSeq = 0
      return {
        hello(seq) {
          counters.hellos += 1
          if (Number.isFinite(seq) && Number.isFinite(lastSeq) && seq >= 0) lastSeq = seq
        },
        linesFrame(seq, count) {
          counters.frames += 1
          counters.lines += count
          if (!Number.isFinite(seq)) return
          // `seq` 是「该帧最后一行的累计行号」（契约 §3.1），不是帧计数：
          // 无缺口时 seq === lastSeq + count（count = 本帧行数）。
          if (lastSeq > 0 && seq > lastSeq + count) {
            counters.gaps += 1
            if (typeof console !== 'undefined') {
              console.warn(
                '[logcat-audit] seq 缺口：上次',
                lastSeq,
                '本次',
                seq,
                '本帧',
                count,
                '行，丢',
                seq - lastSeq - count,
                '行'
              )
            }
          }
          lastSeq = seq
        },
        backfill(count) {
          counters.backfills += 1
          counters.lines += count
        },
        replace() {
          counters.replaces += 1
        },
        truncate(dropped) {
          // 视图预算满后淘汰最旧行是常态：只计数，不往 console 刷（describe() 可查）。
          counters.truncates += 1
        },
        cleared() {
          counters.cleared += 1
          // 清空/重置会丢掉尚未 flush 的 pending 行，而服务端 seq 不归零：
          // 重置基线，避免清空后的首帧被当成缺口。
          lastSeq = 0
        },
        pausedAppend(count) {
          counters.pausedAppends += count
        },
        snapshot() {
          return Object.assign({ lastSeq }, counters)
        },
        describe() {
          const s = this.snapshot()
          return [
            '[logcat-audit] 审计汇总',
            '  hello 帧   : ' + s.hellos,
            '  lines 帧   : ' + s.frames,
            '  收到行数   : ' + s.lines,
            '  seq 缺口   : ' + s.gaps,
            '  backfill   : ' + s.backfills,
            '  替换覆盖   : ' + s.replaces,
            '  上限截断   : ' + s.truncates,
            '  清空事件   : ' + s.cleared,
            '  暂停缓存行 : ' + s.pausedAppends,
            '  lastSeq    : ' + s.lastSeq,
          ].join('\n')
        },
      }
    }
    const audit = createAudit()
    if (typeof window !== 'undefined') window.__logcatAudit = audit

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

    /** 按参考截图分级：青蓝 D、黄绿 I、黄 W、珊瑚红 E；浅色主题另配深色文字。 */
    const LEVEL_COLOR = {
      V: 'light-dark(#59636c, #bcbab8)',
      D: 'light-dark(#176c75, #4c9293)',
      I: 'light-dark(#586a16, #a9b851)',
      W: 'light-dark(#79640c, #c1bd56)',
      E: 'light-dark(#b02f36, #e78585)',
      F: 'light-dark(#b02f36, #e78585)',
      A: 'light-dark(#b02f36, #e78585)',
      S: 'light-dark(#59636c, #bcbab8)',
    }

    /** 只给 Level 小格上底色，不给整行铺底，保持参考图的扫描锚点。 */
    const LEVEL_BADGE_BG = {
      V: 'light-dark(#eee5d7, #d8cbb8)',
      D: 'light-dark(#d5e9eb, #305e77)',
      I: 'light-dark(#edf1d3, #698759)',
      W: 'light-dark(#f4efcf, #bcb629)',
      E: 'light-dark(#f7dada, #cf5c57)',
      F: 'light-dark(#f7dada, #cf5c57)',
      A: 'light-dark(#f7dada, #cf5c57)',
      S: 'light-dark(#eee5d7, #d8cbb8)',
    }

    /** 仅日志表格的中性元数据用暖灰；不改变面板其它控件的主题色。 */
    const LOG_META_COLOR = {
      time: 'light-dark(#756b60, #bfb6ab)',
      pid: 'light-dark(#685e54, #c8bfb4)',
      app: 'light-dark(#685e54, #c8bfb4)',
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
     * 解析导入的日志文本为行对象。支持三种行：
     *   1) Android Studio 导出：`YYYY-MM-DD HH:MM:SS.mmm  PID-TID  L  TAG  PROCESS  MSG`
     *   2) 本插件导出 / logcat threadtime：`[YYYY-]MM-DD HH:MM:SS.mmm  PID  TID  L  TAG: MSG`
     *   3) 其余行（含 `#` 注释与空行跳过）整行放进 msg，时间/pid/tid 留空
     * @param {string} text
     * @returns {Array<object>}
     */
    function parseImportedLog(text) {
      const source = String(text === null || text === undefined ? '' : text).replace(/\r\n?/g, '\n')
      const rows = []
      for (const raw of source.split('\n')) {
        if (raw === '' || raw.charAt(0) === '#') continue
        // Android Studio「导出」格式：时间带年份，PID-TID 连写，Tag 与消息之间多一列进程名。
        const asMatched = /^(\d{4})-(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s{2,}(\d+)-(\d+)\s{2,}([VDIWEF])\s{2,}(.+?)\s{2,}(.+?)\s{2,}(.*)$/.exec(raw)
        if (asMatched) {
          rows.push({
            t: asMatched[2],
            pid: Number(asMatched[3]),
            tid: Number(asMatched[4]),
            level: asMatched[5],
            tag: asMatched[6],
            app: asMatched[7],
            msg: asMatched[8],
          })
          continue
        }
        const matched = /^(?:(\d{4})-)?(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+(.*?):\s?(.*)$/.exec(raw)
        if (matched) {
          rows.push({
            t: matched[2],
            pid: Number(matched[3]),
            tid: Number(matched[4]),
            level: matched[5],
            tag: matched[6],
            msg: matched[7],
          })
        } else {
          rows.push({ t: '', pid: '', tid: '', level: 'I', tag: '', msg: raw })
        }
      }
      return rows
    }

    /**
     * 只读（导入）模式的 raw 缓存口径：与实时流一致——10000 行安全上限 + 1 MiB
     * 字节预算，超出从最旧（文件开头）丢。raw 是唯一全量来源，view 缓存照常工作。
     * @param {Array<object>} lines
     * @returns {Array<object>}
     */
    function trimImportedLines(lines) {
      return trimLinesToBytes(truncateLines(lines))
    }

    /**
     * 面板过滤：级别多选 + tag/msg 子串（大小写不敏感）。
     * @param {Array<object>} lines
     * @param {Array<string>|Set<string>} [levels] 启用的级别（缺省全开）
     * @param {string} [text] 过滤子串
     * @returns {Array<object>} 过滤后的行（保持原顺序）
     */
    /** 过滤框支持的 key（对齐 AS Logcat 子集；未知 key 当普通文本）。 */
    const FILTER_FIELDS = [
      { key: 'level', hint: '级别：verbose/debug/info/warn/error 或 V/D/I/W/E' },
      { key: 'tag', hint: '按 Tag 过滤' },
      { key: 'process', hint: '按进程名过滤（应用进程即包名，系统进程为进程名）' },
      { key: 'message', hint: '按消息内容过滤' },
      { key: 'pid', hint: '按 PID / TID 过滤' },
    ]
    const FILTER_FIELD_BY_KEY = FILTER_FIELDS.reduce((map, field) => {
      map[field.key] = field
      if (field.key === 'message') map.msg = field
      if (field.key === 'process') {
        map.package = field
        map.app = field
      }
      return map
    }, {})

    const LEVEL_SUGGESTIONS = [
      { value: 'verbose', hint: 'V：全部日志' },
      { value: 'debug', hint: 'D 及以上' },
      { value: 'info', hint: 'I 及以上' },
      { value: 'warn', hint: 'W 及以上' },
      { value: 'error', hint: 'E（含 Fatal）' },
    ]

    const FILTER_LEVEL_RANK = { V: 0, D: 1, I: 2, W: 3, E: 4 }

    const textOf = (value) => (value === null || value === undefined ? '' : String(value))

    /**
     * 解析过滤表达式（对齐 AS Logcat 子集）：
     *   tag:xxx / process:xxx / message:xxx / pid:123 / level:error[,warn]
     *   `-` 前缀表示排除；裸词匹配 Tag / 应用 / 消息 / PID；值可用引号包住空格。
     * @param {string} text
     * @returns {Array<{field: string|null, value: string, negated: boolean}>}
     */
    function parseLogcatQuery(text) {
      const source = typeof text === 'string' ? text : ''
      const tokens = []
      let current = ''
      let quote = ''
      for (const ch of source) {
        if (quote) {
          if (ch === quote) quote = ''
          else current += ch
          continue
        }
        if (ch === '"' || ch === "'") {
          quote = ch
          continue
        }
        if (ch === ' ' || ch === '\t') {
          if (current) {
            tokens.push(current)
            current = ''
          }
          continue
        }
        current += ch
      }
      if (current) tokens.push(current)

      const terms = []
      for (const raw of tokens) {
        let token = raw
        let negated = false
        if (token.charAt(0) === '-' && token.length > 1) {
          negated = true
          token = token.slice(1)
        }
        const colon = token.indexOf(':')
        let field = null
        let value = token
        if (colon > 0) {
          const key = token.slice(0, colon).toLowerCase()
          if (FILTER_FIELD_BY_KEY[key]) {
            field = FILTER_FIELD_BY_KEY[key].key
            value = token.slice(colon + 1)
          }
        }
        if (value.length === 0) continue
        if (field === 'level') {
          // 合法级别名才生效；非法值（如 level:zzz）忽略该词，避免匹配恒假并在
          // 过滤「确定」时误清页面缓存（与 AS 宽松解析一致）。
          const valid = value
            .split(',')
            .map((part) => part.trim())
            .some(
              (part) =>
                LEVEL_NAME_TO_LETTER[part] !== undefined ||
                (part.length === 1 && FILTER_LEVEL_RANK[part.toUpperCase()] !== undefined),
            )
          if (!valid) continue
        }
        if (field === 'pid' && !/^\d+$/.test(value)) {
          // pid: 只接受数字；非法值忽略该词（同上，避免确定时误清缓存）。
          continue
        }
        terms.push({ field, value: value.toLowerCase(), negated })
      }
      return terms
    }

    /** 单行是否满足一个过滤器词。 */
    function matchTerm(line, term) {
      const value = term.value
      let hit
      if (term.field === 'level') {
        // `level:error` = E 及以上（与 AS 的 “Filter by ERROR or higher” 一致）。
        const ranks = value
          .split(',')
          .map((part) => part.trim())
          .map((part) => LEVEL_NAME_TO_LETTER[part] || (part.length === 1 ? part.toUpperCase() : ''))
          .filter((letter) => FILTER_LEVEL_RANK[letter] !== undefined)
        const lineRank = FILTER_LEVEL_RANK[String(line.level || '').toUpperCase()] ?? 0
        hit = ranks.some((letter) => lineRank >= FILTER_LEVEL_RANK[letter])
      } else if (term.field === 'pid') {
        hit = String(line.pid) === value || String(line.tid) === value
      } else if (term.field === 'tag') {
        hit = textOf(line.tag).toLowerCase().indexOf(value) >= 0
      } else if (term.field === 'process') {
        hit = textOf(line.app).toLowerCase().indexOf(value) >= 0
      } else if (term.field === 'message') {
        hit = textOf(line.msg).toLowerCase().indexOf(value) >= 0
      } else {
        hit =
          textOf(line.tag).toLowerCase().indexOf(value) >= 0 ||
          textOf(line.app).toLowerCase().indexOf(value) >= 0 ||
          textOf(line.msg).toLowerCase().indexOf(value) >= 0 ||
          String(line.pid) === value
      }
      return term.negated ? !hit : hit
    }

    const LEVEL_NAME_TO_LETTER = {
      verbose: 'V',
      v: 'V',
      debug: 'D',
      d: 'D',
      info: 'I',
      i: 'I',
      warn: 'W',
      warning: 'W',
      w: 'W',
      error: 'E',
      e: 'E',
      assert: 'E',
      fatal: 'E',
      f: 'E',
    }

    function applyFilter(lines, levels, text) {
      const list = Array.isArray(lines) ? lines : []
      const enabled = toLevelSet(levels)
      if (enabled.size === 0) return []
      const terms = parseLogcatQuery(text)
      const out = []
      for (const line of list) {
        if (!line || typeof line !== 'object') continue
        if (!enabled.has(levelForFilter(line.level))) continue
        if (terms.length > 0) {
          let matched = true
          for (const term of terms) {
            if (!matchTerm(line, term)) {
              matched = false
              break
            }
          }
          if (!matched) continue
        }
        out.push(line)
      }
      return out
    }

    // ---------------------------------------------------------------------
    // 双缓存：raw 全量 + view 上屏（过滤生效时物化）
    // ---------------------------------------------------------------------

    /** viewStore 的显示预算：字节口径与 raw 的 1 MiB 相同，但独立周转。 */
    const VIEW_BUDGET_BYTES = 1024 * 1024

    /** 一行在缓存里的估算字节（用于 view 预算淘汰；粗估即可）。 */
    function estimateLineBytes(line) {
      if (!line || typeof line !== 'object') return 0
      const width =
        textOf(line.t).length +
        textOf(line.tag).length +
        textOf(line.app).length +
        textOf(line.msg).length +
        textOf(line.level).length
      return 48 + width * 2
    }

    /**
     * 按字节预算从尾部保留（超预算丢最旧；与 view 的淘汰口径一致）。
     * @param {Array<object>} lines
     * @param {number} [budgetBytes] 缺省 VIEW_BUDGET_BYTES（1 MiB，对齐 AS）
     * @returns {Array<object>}
     */
    function trimLinesToBytes(lines, budgetBytes) {
      const list = Array.isArray(lines) ? lines : []
      const budget = Number.isFinite(budgetBytes) && budgetBytes > 0 ? budgetBytes : VIEW_BUDGET_BYTES
      let total = 0
      let index = list.length
      while (index > 0) {
        const size = estimateLineBytes(list[index - 1])
        if (total + size > budget && total > 0) break
        total += size
        index -= 1
      }
      return index === 0 ? list : list.slice(index)
    }

    /** 过滤是否生效：级别全开且没有关键词 → view 不物化（显示 = raw 尾部投影）。 */
    function filterIsActive(levels, text) {
      const enabled = toLevelSet(levels)
      for (const level of LEVELS) {
        if (!enabled.has(level)) return true
      }
      return parseLogcatQuery(text).length > 0
    }

    /** 单行是否命中过滤（与 applyFilter 同一套判定）。 */
    function matchesFilter(line, enabled, terms) {
      if (!line || typeof line !== 'object') return false
      if (!enabled.has(levelForFilter(line.level))) return false
      for (const term of terms) {
        if (!matchTerm(line, term)) return false
      }
      return true
    }

    /** 按字节预算从尾部保留（超预算丢最旧）。 */
    function trimToBytes(lines) {
      let total = 0
      let index = lines.length
      while (index > 0) {
        const size = estimateLineBytes(lines[index - 1])
        if (total + size > VIEW_BUDGET_BYTES && total > 0) break
        total += size
        index -= 1
      }
      return index === 0 ? lines : lines.slice(index)
    }

    /**
     * 创建 viewStore：过滤条件下维护「上屏行」增量视图。
     *
     * 语义（2026-12-14 老板拍板）：
     * - raw 是唯一全量来源；raw 淘汰不联动 view（显示行由 view 自身预算兜底）；
     * - view 只在过滤生效时物化，按自身 1 MiB 预算独立淘汰；
     * - 编辑过滤时只改可见性：收紧只隐藏、放宽从页面缓存恢复，raw 只补从未进过 view 的行；
     * - 过滤「确定」（回车/失焦）时用过滤结果覆盖 view、删除不命中行；
     * - 缓存随页签/面板生命周期清理（tab 变化即重置）。
     */
    function createViewStore() {
      let view = []
      let lastTabId = null
      let lastActive = false
      let lastFilterKey = ''
      let lastRawTailId = 0

      const idOf = (line) => (line && line._id) || 0

      /**
       * @param {Array<object>} rawLines 完整 raw 缓存（按 _id 升序）
       * @param {unknown} levels 级别过滤
       * @param {string} text 关键词过滤
       * @param {string} tabId 页签 id（切页签即重置）
       * @returns {Array<object>} 上屏行
       */
      function update(rawLines, levels, text, tabId, options) {
        const raw = Array.isArray(rawLines) ? rawLines : []
        const commit = !!(options && options.commit)
        const active = filterIsActive(levels, text)
        const enabled = toLevelSet(levels)
        const terms = parseLogcatQuery(text)
        const activeFilterKey = JSON.stringify([
          Array.from(enabled).sort(),
          String(text || ''),
        ])
        const rawTailId = raw.length > 0 ? idOf(raw[raw.length - 1]) : 0

        if (!active) {
          // 无过滤：view 保留（供下一次收紧/放宽恢复），显示直接投影 raw。
          if (view.length > 0) view = trimToBytes(view)
          lastTabId = tabId
          lastActive = false
          lastFilterKey = activeFilterKey
          lastRawTailId = rawTailId
          return raw
        }

        const reset = tabId !== lastTabId || raw.length === 0
        if (reset) {
          // 切页签 / 面板清空：view 重置（缓存清理时机之一）。
          view = []
          lastRawTailId = 0
        }

        const changed = reset || !(lastActive && activeFilterKey === lastFilterKey)
        if (changed) {
          // 过滤条件变化：**不删除已缓存行**（收紧只隐藏，放宽能立刻从页面缓存恢复），
          // raw 只补充“从未进入过 view”的新命中行，按 _id 有序合并。
          const cached = new Set(view.map(idOf))
          const merged = []
          let k = 0
          for (const line of raw) {
            const id = idOf(line)
            while (k < view.length && idOf(view[k]) < id) merged.push(view[k++])
            if (cached.has(id)) {
              while (k < view.length && idOf(view[k]) === id) merged.push(view[k++])
            } else if (matchesFilter(line, enabled, terms)) {
              merged.push(line)
            }
          }
          while (k < view.length) merged.push(view[k++])
          view = merged
        } else {
          // 同一过滤条件、raw 只追加：只追加新命中行，已有行原样保留。
          for (const line of raw) {
            if (idOf(line) > lastRawTailId && matchesFilter(line, enabled, terms)) {
              view.push(line)
            }
          }
        }

        view = trimToBytes(view)
        lastTabId = tabId
        lastActive = true
        lastFilterKey = activeFilterKey
        lastRawTailId = rawTailId

        const visible = []
        for (const line of view) {
          if (matchesFilter(line, enabled, terms)) visible.push(line)
        }
        if (commit && visible.length === 0 && view.length > 0 && terms.length === 0) {
          // 防御：表达式没解析出任何有效词（疑似非法）时不覆盖删除，避免误清缓存。
          return visible
        }
        if (commit) {
          // 过滤条件「确定」（回车/失焦）：用过滤结果覆盖 view，删除不命中行，
          // 页面缓存回到“所见即所存”；之后放宽只从 raw 补（raw 已淘汰则丢失）。
          view = trimToBytes(visible)
        }
        return visible
      }

      return {
        update,
        clear: () => {
          view = []
          lastRawTailId = 0
        },
      }
    }

    /**
     * 过滤框补全候选（纯函数）：当前 token 决定补什么——
     * 没写 key 时给语法 key + Tag/应用名；写了 key 时只给该字段的值（带出现次数）。
     * @param {Array<object>} lines 当前已收日志
     * @param {string} text 过滤框内容
     * @param {number} caret 光标位置
     * @returns {{ items: Array<object>, start: number, end: number }}
     */
    function buildFilterSuggestions(lines, text, caret) {
      const source = typeof text === 'string' ? text : ''
      const pos = Number.isFinite(caret) ? Math.min(Math.max(caret, 0), source.length) : source.length
      const head = source.slice(0, pos)
      const start = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\t')) + 1
      const end = pos
      const chunk = head.slice(start)
      if (chunk.length === 0) return { items: [], start, end }
      const negated = chunk.charAt(0) === '-'
      const body = negated ? chunk.slice(1) : chunk
      const colon = body.indexOf(':')
      const rawKey = colon > 0 ? body.slice(0, colon).toLowerCase() : ''
      const field = rawKey ? FILTER_FIELD_BY_KEY[rawKey] : null
      const prefix = (colon >= 0 ? body.slice(colon + 1) : body).toLowerCase()
      const items = []

      if (!field) {
        for (const candidate of FILTER_FIELDS) {
          if (candidate.key.startsWith(prefix)) {
            items.push({ insert: candidate.key + ':', label: candidate.key + ':', detail: candidate.hint })
          }
        }
        for (const value of collectValues(lines, null, prefix)) {
          items.push({
            insert: (negated ? '-' : '') + value.value,
            label: value.value,
            detail: 'Tag / 应用',
            count: value.count,
          })
        }
      } else if (field.key === 'level') {
        for (const candidate of LEVEL_SUGGESTIONS) {
          if (candidate.value.startsWith(prefix)) {
            items.push({
              insert: 'level:' + candidate.value,
              label: 'level:' + candidate.value,
              detail: candidate.hint,
            })
          }
        }
      } else if (field.key === 'pid') {
        for (const value of collectValues(lines, 'pid', prefix)) {
          items.push({ insert: 'pid:' + value.value, label: 'pid:' + value.value, detail: 'PID', count: value.count })
        }
      } else {
        for (const value of collectValues(lines, field.key, prefix)) {
          items.push({
            insert: (negated ? '-' : '') + rawKey + ':' + value.value,
            label: rawKey + ':' + value.value,
            detail: VALUE_DETAIL[field.key],
            count: value.count,
          })
        }
      }
      return { items: items.slice(0, 12), start, end }
    }

    const VALUE_DETAIL = { tag: 'Tag', process: '进程名', message: '消息（不区分大小写）' }

    /** 从当前日志里收集某字段的值 + 出现次数（按次数降序）。 */
    function collectValues(lines, field, prefix) {
      const list = Array.isArray(lines) ? lines : []
      const counts = new Map()
      for (const line of list) {
        if (!line || typeof line !== 'object') continue
        let value
        if (field === 'pid') value = line.pid === undefined || line.pid === null ? '' : String(line.pid)
        else if (field === 'tag') value = textOf(line.tag)
        else if (field === 'process') value = textOf(line.app)
        else {
          // 裸词：Tag 和应用名都算
          const tag = textOf(line.tag)
          const app = textOf(line.app)
          if (tag && tag.toLowerCase().startsWith(prefix)) counts.set(tag, (counts.get(tag) || 0) + 1)
          if (app && app.toLowerCase().startsWith(prefix)) counts.set(app, (counts.get(app) || 0) + 1)
          continue
        }
        if (!value) continue
        if (value.toLowerCase().startsWith(prefix)) counts.set(value, (counts.get(value) || 0) + 1)
      }
      return [...counts.entries()]
        .sort((left, right) => right[1] - left[1])
        .slice(0, 10)
        .map(([value, count]) => ({ value, count }))
    }

    /** 过滤历史/收藏的 localStorage 键前缀（按 DSH 会话隔离，跟着会话走）。 */
    const FILTER_HISTORY_PREFIX = 'dsh-logcat.filter-history.'
    /** 每个会话最多保留的过滤历史条数 / 收藏条数（对齐 AS 上限 20）。 */
    const FILTER_HISTORY_MAX = 20

    /**
     * 规范化过滤历史：只留非空字符串、去重、截断；结构损坏时当空。
     * @param {unknown} raw
     * @returns {{ history: string[], favorites: string[] }}
     */
    function normalizeFilterHistory(raw) {
      const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const clean = (value) => {
        const out = []
        const seen = new Set()
        for (const item of Array.isArray(value) ? value : []) {
          if (typeof item !== 'string') continue
          const text = item.trim()
          if (!text || seen.has(text)) continue
          seen.add(text)
          out.push(text)
          if (out.length >= FILTER_HISTORY_MAX) break
        }
        return out
      }
      return { history: clean(source.history), favorites: clean(source.favorites) }
    }

    /** 从 localStorage 读某个会话的过滤历史（读不到/坏数据 → 空）。 */
    function loadFilterHistory(sessionId) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return { history: [], favorites: [] }
        const raw = window.localStorage.getItem(FILTER_HISTORY_PREFIX + (sessionId || 'default'))
        if (!raw) return { history: [], favorites: [] }
        return normalizeFilterHistory(JSON.parse(raw))
      } catch (_error) {
        return { history: [], favorites: [] }
      }
    }

    /** 把某个会话的过滤历史写回 localStorage（写不了就忽略）。 */
    function saveFilterHistory(sessionId, store) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return
        window.localStorage.setItem(
          FILTER_HISTORY_PREFIX + (sessionId || 'default'),
          JSON.stringify(normalizeFilterHistory(store)),
        )
      } catch (_error) {
        // localStorage 不可写时忽略
      }
    }

    /** 记一次过滤：去重、最近使用排最前、上限 FILTER_HISTORY_MAX。 */
    function addFilterHistory(store, text) {
      const clean = normalizeFilterHistory(store)
      const value = typeof text === 'string' ? text.trim() : ''
      if (!value) return clean
      return {
        ...clean,
        history: [value, ...clean.history.filter((item) => item !== value)].slice(0, FILTER_HISTORY_MAX),
      }
    }

    /** 收藏 / 取消收藏某条过滤词（收藏单独一份列表，最多 FILTER_HISTORY_MAX 条）。 */
    function toggleFilterFavorite(store, text) {
      const clean = normalizeFilterHistory(store)
      const value = typeof text === 'string' ? text.trim() : ''
      if (!value) return clean
      if (clean.favorites.includes(value)) {
        return { ...clean, favorites: clean.favorites.filter((item) => item !== value) }
      }
      return { ...clean, favorites: [value, ...clean.favorites].slice(0, FILTER_HISTORY_MAX) }
    }

    /** 从历史里删掉一条（同时移出收藏）。 */
    function removeFilterHistory(store, text) {
      const clean = normalizeFilterHistory(store)
      const value = typeof text === 'string' ? text.trim() : ''
      if (!value) return clean
      return {
        history: clean.history.filter((item) => item !== value),
        favorites: clean.favorites.filter((item) => item !== value),
      }
    }

    /**
     * 过滤框下拉候选（纯函数）：收藏/历史在前 + 当前 token 的补全在后。
     * 历史项 replaceAll=true（选中后整段替换过滤词），补全项沿用 start/end 的 token 替换。
     * @param {Array<object>} lines 当前日志
     * @param {Set<string>|Array<string>|object} levels 级别开关
     * @param {string} text 过滤框内容
     * @param {number} caret 光标位置
     * @param {{history: string[], favorites: string[]}} store
     * @returns {{ items: Array<object>, start: number, end: number, historyCount: number }}
     */
    function buildFilterDropdown(lines, levels, text, caret, store) {
      const source = typeof text === 'string' ? text : ''
      const base = buildFilterSuggestions(lines, source, caret)
      const clean = normalizeFilterHistory(store)
      const query = source.trim().toLowerCase()
      const items = []
      const seen = new Set()
      const pushHistory = (value, favorite) => {
        if (query && !value.toLowerCase().includes(query)) return
        if (seen.has(value)) return
        seen.add(value)
        items.push({
          kind: 'history',
          replaceAll: true,
          insert: value,
          label: value,
          favorite,
          count: applyFilter(lines, levels, value).length,
        })
      }
      for (const value of clean.favorites) pushHistory(value, true)
      for (const value of clean.history) pushHistory(value, false)
      for (const item of base.items) {
        if (seen.has(item.insert)) continue
        items.push(item)
      }
      return {
        items: items.slice(0, FILTER_HISTORY_MAX + base.items.length),
        start: base.start,
        end: base.end,
        historyCount: new Set([...clean.favorites, ...clean.history]).size,
      }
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
     * 中间省略：超宽时保留头尾、中间用 `...`（AS 的包名/Tag 列就是这么截的，
     * 如 `vendor.opl...11-service`），比尾部省略更容易认出进程/标签。
     * @param {unknown} value
     * @param {number} max 最多显示的字符数
     * @returns {string}
     */
    function middleEllipsis(value, max) {
      const text = String(value === null || value === undefined ? '' : value)
      const limit = Math.max(4, Math.floor(Number(max) || 0))
      if (text.length <= limit) return text
      const keep = limit - 3
      const head = Math.ceil(keep / 2)
      const tail = keep - head
      return text.slice(0, head) + '...' + (tail > 0 ? text.slice(text.length - tail) : '')
    }

    /**
     * 复制时把选中文本里被缩略的单元格还原成原文：`cells` 必须按文档顺序排列，
     * 每项 `{ shown, full }`；找不到的项跳过（选中被截断/只覆盖一部分时保持原样）。
     * @param {string} selectedText
     * @param {{shown: string, full: string}[]} cells
     * @returns {string}
     */
    function expandTruncatedCopyText(selectedText, cells) {
      const text = String(selectedText === null || selectedText === undefined ? '' : selectedText)
      if (!text || !Array.isArray(cells) || cells.length === 0) return text
      let out = ''
      let cursor = 0
      for (const item of cells) {
        const shown = item && typeof item.shown === 'string' ? item.shown : ''
        const full = item && typeof item.full === 'string' ? item.full : ''
        if (!shown || !full || shown === full) continue
        const index = text.indexOf(shown, cursor)
        if (index === -1) continue
        out += text.slice(cursor, index) + full
        cursor = index + shown.length
      }
      return out + text.slice(cursor)
    }

    /**
     * 缩略单元格的辅助属性：`data-full` 供复制处理器还原原文；hover 提示是否出现
     * 由「显示是否不全」在悬停时判定（见 `tipTextFor`），未显示不全的格子不弹提示。
     * @param {unknown} value
     * @param {number} max
     * @returns {{ 'data-full'?: string }}
     */
    function truncatedCellProps(value, max) {
      const full = String(value === null || value === undefined ? '' : value)
      const shown = middleEllipsis(full, max)
      return shown === full ? {} : { 'data-full': full }
    }

    /**
     * 给 threadtime（`MM-DD HH:MM:SS.mmm`）补当前年份，对齐 AS 的完整时间列。
     * @param {string} t
     * @returns {string}
     */
    function withYear(t) {
      const text = String(t === null || t === undefined ? '' : t)
      return /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(text) ? new Date().getFullYear() + '-' + text : text
    }

    /**
     * WS 流地址。
     *
     * 浏览器页面直接用 `location`；dsh-desktop 的窗口却是 `dsh-app://app` 内部页面，
     * 它的 `location.host` 是 `app`（拼出 `ws://app/...` 必失败）。桌面宿主会注入
     * `__DSH_TRANSPORT__.streamBaseUrl` 给出真实宿主地址，与 dsh 自身 remote stream
     * 的取法一致（见 @deepseek-ai/dsh-api-gateway 的 remoteStreamUrl）。
     * @param {string} serial 设备 serial；空串表示交给宿主选默认设备
     * @param {{ protocol?: string, host?: string, href?: string }} [locationLike] 便于单测注入
     * @returns {string}
     */
    function buildStreamUrl(serial, locationLike) {
      const globals = typeof globalThis === 'object' && globalThis !== null ? globalThis : {}
      const transport = globals.__DSH_TRANSPORT__
      const transportBase =
        transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl.length > 0
          ? transport.streamBaseUrl
          : ''
      const loc = locationLike || (typeof location !== 'undefined' ? location : null)
      let base = transportBase
      if (!base && loc) {
        if (typeof loc.href === 'string' && loc.href) base = loc.href
        else if (loc.host) base = (loc.protocol || 'http:') + '//' + loc.host + '/'
      }
      if (!base) return ''
      let url
      try {
        // 与 dsh 一致：相对 base 解析（保留 base 的路径前缀），再切到 ws(s)。
        url = new URL((API + '/stream').replace(/^\//, ''), base)
      } catch (_error) {
        return ''
      }
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      if (serial) url.searchParams.set('serial', serial)
      return url.href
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

    /** 设备下拉样式：只在横向工具栏里占宽，绝不纵向拉伸。 */
    const selectStyle = {
      ...inputStyle,
      flex: '1 1 0',
      minWidth: 0,
      height: 24,
      cursor: 'pointer',
    }

    /** 时间列宽度（px）：按 `YYYY-MM-DD HH:MM:SS.mmm` 的 23 个等宽字符在行字号下
     *  的宽度计算（Menlo/SF Mono 字符宽 ≈ 0.6em）。表头和行共用同一数值，
     *  字号缩放（Cmd +/-）时两边一起变；不能用 ch——ch 按各自元素的字号算，会错位。 */
    const timeColWidth = (fontSize) =>
      Math.ceil(23 * (Number.isFinite(fontSize) ? fontSize : DEFAULT_FONT_SIZE) * 0.6) + 10

    /** 基准字号下各列宽度（px）：Process / PID / TID / 级别 / Tag；时间列按 23 字符算，消息列吃剩余宽度。 */
    // pid 由 72 → 80：11px 等宽字下 `25689-25740`（11 位）约 72.6px，72 会恒定被裁一个字符；
    // 80px 能放下 6 位 PID + 6 位 TID，超长时再靠 hover 提示。
    const BASE_COL_WIDTHS = { app: 148, pid: 80, tid: 48, level: 30, tag: 92 }

    /**
     * 按字号缩放所有固定列宽（表头与行共用）。
     * 只同步字体、不同步列宽会让 Cmd +/- 后各列挤在一起，所以统一按 fontSize/11 等比缩放。
     */
    const colWidths = (fontSize) => {
      const base = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : DEFAULT_FONT_SIZE
      const scale = base / 11
      const widths = { time: timeColWidth(base) }
      for (const [key, width] of Object.entries(BASE_COL_WIDTHS)) {
        widths[key] = Math.max(12, Math.round(width * scale))
      }
      return widths
    }

    /** 日志表格列头。 */
    const COLUMN_LABELS = [
      { key: 'time', text: 'Time', align: 'left' },
      { key: 'pid', text: 'PID-TID', align: 'left' },
      { key: 'tag', text: 'Tag', align: 'left' },
      { key: 'app', text: 'Process', align: 'left' },
      { key: 'level', text: 'Level', align: 'center' },
      { key: 'msg', text: 'Message', align: 'left', flex: 1 },
    ]

    /** 内联图标（12×12，跟随 currentColor）。 */
    function iconSvg(children) {
      return h(
        'svg',
        {
          width: 12,
          height: 12,
          viewBox: '0 0 12 12',
          fill: 'currentColor',
          style: { display: 'block' },
          'aria-hidden': 'true',
        },
        children,
      )
    }

    const IconPause = () =>
      iconSvg([
        h('rect', { key: 'l', x: 2, y: 1.5, width: 2.6, height: 9, rx: 0.6 }),
        h('rect', { key: 'r', x: 7.4, y: 1.5, width: 2.6, height: 9, rx: 0.6 }),
      ])

    const IconPlay = () => iconSvg(h('polygon', { points: '3.2,1.5 10.6,6 3.2,10.5' }))

    const IconFollow = () =>
      iconSvg(
        h('path', {
          d: 'M1.6 2.9h3.2M1.6 5.6h3.2M7.6 1.6v6.4M5.7 6.2l1.9 2 1.9-2M1.6 10.6h8.8',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )

    /**
     * 「刷新」（用户 m07571 指定）：顺时针圆形箭头 + 右上三角箭头（环形缺口朝右下）。
     * 用户 m06975 觉得 ⏮ 版不好看，m07346 起它是唯一的刷新类按钮（原「刷新设备列表」↻ 已移除，
     * 设备列表随重置 / 焦点 / 流就绪自动刷新）。
     */
    const IconReset = () =>
      iconSvg([
        h('path', {
          key: 'arc',
          d: 'M10.5 7.06A4.6 4.6 0 1 1 9.98 3.8',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.25,
          strokeLinecap: 'round',
        }),
        h('path', {
          key: 'head',
          d: 'M11.3 0.9 8.5 3.05 11.45 4.2Z',
          fill: 'currentColor',
        }),
      ])

    /** 「阅读模式」标记：摊开的书（只读导入页签的页签图标，用户 m07314）。 */
    const IconReading = () =>
      iconSvg([
        h('path', {
          key: 'left',
          d: 'M6 3.6C5 2.9 3.4 2.6 1.9 2.8v6.8c1.5-.2 3.1.1 4.1.8',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          key: 'right',
          d: 'M6 3.6c1-.7 2.6-1 4.1-.8v6.8c-1.5-.2-3.1.1-4.1.8',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          key: 'spine',
          d: 'M6 3.6v6.8',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
        }),
      ])

    /** 「导入日志」：左下角括号 + 斜向左下的入箭头（用户 m06294 的图标）。 */
    const IconImport = () =>
      iconSvg(
        h('path', {
          d: 'M2.2 1.8v8.4h8.4M9.9 2.3 4.4 7.8M4.4 4.4v3.4h3.4',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )

    /** 「导出日志」：左下角括号 + 斜向右上的出箭头。 */
    const IconExport = () =>
      iconSvg(
        h('path', {
          d: 'M2.2 1.8v8.4h8.4M4.4 7.6 9.9 2.1M6.4 2.1h3.5v3.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )

    const IconColumns = () =>
      iconSvg([
        h('rect', {
          key: 'frame',
          x: 1,
          y: 1.8,
          width: 10,
          height: 8.4,
          rx: 1.6,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
        }),
        h('line', { key: 'a', x1: 4.4, y1: 1.8, x2: 4.4, y2: 10.2, stroke: 'currentColor', strokeWidth: 1 }),
        h('line', { key: 'b', x1: 7.6, y1: 1.8, x2: 7.6, y2: 10.2, stroke: 'currentColor', strokeWidth: 1 }),
      ])

    const IconClear = () =>
      iconSvg(
        h('path', {
          d: 'M2 3.2h8M4.4 3.2V2h3.2v1.2M3.1 3.2l.5 7.6h4.8l.5-7.6M5 5.2v4M7 5.2v4',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )

    // 工具按钮 hover 反馈：内联样式写不了 :hover，用根部 scoped <style> + data-logcat-tool 属性。
    // 非激活 hover 取 DSH 交互色 token；激活态（已填充）hover 再深一档。
    const TOOL_BUTTON_HOVER_CSS = [
      '[data-logcat-tool]:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14))!important}',
      '[data-logcat-tool][data-logcat-tool-on="1"]:not(:disabled):hover{background:rgba(127,127,127,0.36)!important}',
    ].join('\n')

    /**
     * 小工具按钮。
     * @param {string | object} label 文本或图标节点
     * @param {Function} onClick
     * @param {{ primary?: boolean, active?: boolean, disabled?: boolean, title?: string }} [options]
     */
    function toolButton(label, onClick, options) {
      const opts = options || {}
      const isOn = !!(opts.primary || opts.active)
      return h(
        'button',
        {
          type: 'button',
          onClick,
          disabled: !!opts.disabled,
          // 提示走自定义 hover 浮层（data-tool-tip，120ms 出现、可右对齐不溢出面板）；
          // aria-label 保住按钮的可访问性名称。不再保留原生 title，避免两个提示叠在一起。
          'aria-label': opts.title,
          'data-tool-tip': opts.title,
          'data-logcat-tool': '1',
          'data-logcat-tool-on': isOn ? '1' : undefined,
          style: {
            padding: '3px 8px',
            borderRadius: opts.filled ? 7 : 6,
            // 所有工具按钮统一无可见描边（保留 1px 透明边框占位，切换状态不跳动）。
            border: '1px solid transparent',
            background: opts.filled
              ? opts.active
                ? 'rgba(127,127,127,0.28)'
                : 'transparent'
              : isOn
                ? C.surface2
                : 'transparent',
            color: opts.filled
              ? opts.active
                ? C.text
                : C.sub
              : opts.primary || opts.active
                ? C.accent
                : C.text,
            fontSize: 11,
            lineHeight: '16px',
            cursor: opts.disabled ? 'not-allowed' : 'pointer',
            opacity: opts.disabled ? 0.45 : 1,
            whiteSpace: 'nowrap',
            boxSizing: 'border-box',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            // 图标按钮内容只有 12px：统一最小高度，和级别按钮/输入框对齐。
            minHeight: 24,
            outline: 'none',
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
          'aria-label': '级别 ' + level + (active ? '：显示' : '：隐藏'),
          'data-tool-tip': '级别 ' + level + (active ? '：显示' : '：隐藏'),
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
            outline: 'none',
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
      // 原生 option 无法给「在线/离线」单独上色，状态改由面板左上角的状态点表达。
      return (model ? model + ' · ' : '') + serial
    }

    /**
     * 单条日志（绝对定位，固定 20px）：按列对齐——
     * 时间 / PID / TID / 级别 / Tag / 消息，与列头共用同一套宽度。
     */
    function LogRow(props) {
      const line = props.line || {}
      const cols = props.columns || {}
      const show = (key) => cols[key] !== false
      const level = normalizeLevel(line.level)
      const color = LEVEL_COLOR[level] || C.sub
      const badgeBackground = LEVEL_BADGE_BG[level] || LEVEL_BADGE_BG.V
      const badgeText = level === 'D' || level === 'I'
        ? 'light-dark(#39342e, #f3eadb)'
        : 'light-dark(#39342e, #39342e)'
      const rowHeight = Number.isFinite(props.rowHeight) ? props.rowHeight : ROW_HEIGHT
      const fontSize = Number.isFinite(props.fontSize) ? props.fontSize : DEFAULT_FONT_SIZE
      const widths = colWidths(fontSize)
      const cell = { flex: '0 0 auto', overflow: 'hidden', textOverflow: 'ellipsis' }
      return h(
        'div',
        {
          style: {
            position: 'absolute',
            top: props.top,
            left: 0,
            // 行宽随内容增长（至少铺满可视区）：外层容器横向滚动看完整日志。
            width: 'max-content',
            minWidth: '100%',
            height: rowHeight,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '0 8px',
            boxSizing: 'border-box',
            fontFamily: C.mono,
            fontSize: fontSize,
            lineHeight: rowHeight + 'px',
            whiteSpace: 'nowrap',
          },
        },
        show('time')
          ? h(
              'span',
              {
                style: { ...cell, width: widths.time, color: LOG_META_COLOR.time },
                'data-cell-tip': 'time',
              },
              withYear(line.t),
            )
          : null,
        show('pid')
          ? h(
              'span',
              {
                style: { ...cell, width: widths.pid, color: LOG_META_COLOR.pid },
                'data-cell-tip': 'pid',
              },
              String(line.pid ?? '') + '-' + String(line.tid ?? ''),
            )
          : null,
        show('tag')
          ? h(
              'span',
              {
                style: { ...cell, width: widths.tag, color },
                'data-cell-tip': 'tag',
                ...truncatedCellProps(line.tag, Math.floor(widths.tag / (fontSize * 0.62))),
              },
              middleEllipsis(line.tag, Math.floor(widths.tag / (fontSize * 0.62))),
            )
          : null,
        show('app')
          ? h(
              'span',
              {
                style: { ...cell, width: widths.app, color: LOG_META_COLOR.app },
                'data-cell-tip': 'app',
                ...truncatedCellProps(line.app, Math.floor(widths.app / (fontSize * 0.62))),
              },
              middleEllipsis(line.app, Math.floor(widths.app / (fontSize * 0.62))),
            )
          : null,
        show('level')
          ? h(
              'span',
              {
                style: {
                  ...cell,
                  width: widths.level,
                  textAlign: 'center',
                  color: badgeText,
                  background: badgeBackground,
                  fontWeight: 700,
                  lineHeight: rowHeight + 'px',
                },
              },
              level,
            )
          : null,
        h(
          'span',
          {
            style: {
              flex: '0 0 auto',
              // 正文跟随级别色（老陈指定：message 也要配色）。
              color,
            },
          },
          String(line.msg ?? ''),
        ),
      )
    }

    /** 日志表格列头：纵向固定，横向随列表同步滚动。 */
    function LogHeader(props) {
      const headerFontSize = Math.max(
        9,
        Math.round((Number.isFinite(props.fontSize) ? props.fontSize : DEFAULT_FONT_SIZE) - 1),
      )
      const widths = colWidths(props.fontSize)
      const outerRef = props && props.outerRef
      const innerRef = props && props.innerRef
      return h(
        'div',
        {
          ref: outerRef,
          style: { flex: '0 0 auto', overflow: 'hidden', borderBottom: '1px solid ' + C.hairline },
        },
        h(
          'div',
          {
            ref: innerRef,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '2px 8px',
              boxSizing: 'border-box',
              fontSize: headerFontSize,
              lineHeight: '14px',
              color: C.faint,
              userSelect: 'text',
              minWidth: '100%',
            },
          },
          COLUMN_LABELS.filter(
            (col) => col.key === 'msg' || !props || !props.columns || props.columns[col.key] !== false,
          ).map((col) =>
            h(
              'span',
              {
                key: col.key,
                style: {
                  flex: col.flex ? '1 1 auto' : '0 0 auto',
                  width:
                    col.flex
                      ? undefined
                      : widths[col.key],
                  textAlign: col.align,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              col.text,
            ),
          ),
        ),
      )
    }

    /** 页签标题槽。 */
    // 小猫图标的三组 path（页签/侧栏图标与会话头按钮共用同一份图形）。
    const logcatCatPathDefs = [
      { d: 'M4 14.5h5M5.5 19h4.5M4 23.5h5', stroke: '#B8BCC4', strokeWidth: 1.8, strokeLinecap: 'round' },
      { d: 'M11 8.5v17.2c0 2.2 1.8 4 4 4h13c2.2 0 4-1.8 4-4V8.5l-4.7 3-5.8-2.5-5.8 2.5-4.7-3Z', stroke: '#D4D8DF', strokeWidth: 1.9, strokeLinejoin: 'round' },
      { d: 'M16 18.5h2.2m8.6 0H29M19.8 23l1.7 1.3 1.7-1.3m-1.7 1.3V26m-3.1.1c1.1 1 2 1 3.1-.1 1.1 1.1 2 .9 3.1-.1', stroke: '#D4D8DF', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    ]
    const logcatCatSvg = (size, viewBox) =>
      h(
        'svg',
        { width: size, height: size, viewBox, fill: 'none', 'aria-hidden': 'true' },
        ...logcatCatPathDefs.map((def) => h('path', def)),
      )
    const LogcatCatIcon = (size) => logcatCatSvg(size, '0 0 36 36')
    // 会话头按钮专用：viewBox 收紧到图形外框并居中（描边外框 x 3.1..32.95 / y 7.55..30.65，中心 18.025/19.1）。
    // 原 36 视窗在 16px 下只画出约 13.3×10.3，且图形中心比按钮中心低约 0.5px（用户反馈「小、没居中」）。
    const LogcatHeaderCatIcon = (size) => logcatCatSvg(size, '3.025 4.1 30 30')

    // 与 dsh-awf-dashboard 的工作流按钮同一套宿主字号缩放：F(n) = round(n * rootFontSize / 14)。
    // 宿主根字号 16px 时 F(24)=27、F(14)=16 —— 背景块与图标都和「工作流」按钮一样大。
    function logcatHostFontScale() {
      try {
        const rootFont =
          typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
            ? parseFloat(window.getComputedStyle(document.documentElement).fontSize)
            : NaN
        if (Number.isFinite(rootFont) && rootFont > 0) return rootFont / 14
      } catch (_error) {
        // 宿主未就绪时保持 1
      }
      return 1
    }
    const logcatF = (n) => Math.round(n * logcatHostFontScale())

    function LogcatTabTitle() {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 } }, LogcatHeaderCatIcon(16), 'Logcat')
    }

    // ---------------------------------------------------------------------
    // 会话头 Logcat 按钮的「选中态」数据源
    // 右侧栏 Logcat 页签内容（LogcatPanel）里的 LogcatTabVisibility 读取
    // 槽注入的 useTabInfo().tab.visible 并在此登记；按钮订阅后切换 aria-pressed / 背景。
    // ---------------------------------------------------------------------

    /** sessionId -> 正在显示 Logcat 页签的面板实例集合（分屏时可能有多个）。 */
    const logcatVisiblePanels = new Map()
    const logcatVisibleListeners = new Set()

    function logcatVisibleNotify() {
      for (const listener of Array.from(logcatVisibleListeners)) {
        try {
          listener()
        } catch (_error) {
          // 忽略
        }
      }
    }

    function isLogcatTabVisible(sessionId) {
      const set = logcatVisiblePanels.get(sessionId || '')
      return !!(set && set.size > 0)
    }

    /** 登记某个面板实例「是否正在显示」（可见实例数 0↔1 时通知订阅者）。 */
    function setLogcatPanelVisible(sessionId, owner, visible) {
      const key = sessionId || ''
      const before = isLogcatTabVisible(key)
      let set = logcatVisiblePanels.get(key)
      if (visible) {
        if (!set) {
          set = new Set()
          logcatVisiblePanels.set(key, set)
        }
        set.add(owner)
      } else if (set) {
        set.delete(owner)
        if (set.size === 0) logcatVisiblePanels.delete(key)
      }
      if (before !== isLogcatTabVisible(key)) logcatVisibleNotify()
    }

    function subscribeLogcatTabVisible(listener) {
      logcatVisibleListeners.add(listener)
      return () => {
        logcatVisibleListeners.delete(listener)
      }
    }

    /**
     * 右侧栏 Logcat 页签内容里的「是否正在显示」上报器（不渲染任何东西）。
     * `visible` 由外层传入：better-sidebar 的 tab 外壳直接把 nativeTab.visible 当 prop 传给我们
     * （它不透传 useTabInfo）；原生槽路径则由 LogcatSlotTabVisibility 用 tabInfo 钩子算出来。
     */
    function LogcatTabVisibility(props) {
      const ownerRef = ReactLib.useRef(null)
      if (ownerRef.current === null) ownerRef.current = {}
      const sessionId = props.sessionId || ''
      const visible = !!props.visible
      ReactLib.useEffect(() => {
        setLogcatPanelVisible(sessionId, ownerRef.current, visible)
        return () => setLogcatPanelVisible(sessionId, ownerRef.current, false)
      }, [sessionId, visible])
      return null
    }

    /**
     * 原生 sidebar.right.pane.tab 槽的钩子适配：槽会把 tabInfo 钩子注入成 props.useTabInfo，
     * tab.visible 只在页签所在面板激活且右侧栏展开（或浮动面板）时为 true。
     */
    function LogcatSlotTabVisibility(props) {
      const info = props.useTabInfo()
      const visible = !!(info && info.tab && info.tab.visible)
      return h(LogcatTabVisibility, { sessionId: props.sessionId, visible: visible })
    }

    /**
     * 会话头右侧 utilities 区的 Logcat 入口按钮（与 dsh-awf-dashboard 的工作流按钮同一行）。
     * 点击通过 better-sidebar 的 openTab 打开/聚焦右侧栏 Logcat 页签（single 页签会复用已开的）。
     * @param {{ better?: any, sessionId?: string }} props
     */
    function LogcatHeaderButton(props) {
      const better = props && props.better
      const sessionId = props && props.sessionId
      const [active, setActive] = ReactLib.useState(() => isLogcatTabVisible(sessionId))
      ReactLib.useEffect(() => {
        setActive(isLogcatTabVisible(sessionId))
        return subscribeLogcatTabVisible(() => setActive(isLogcatTabVisible(sessionId)))
      }, [sessionId])
      // 选中态用淡背景（老板 2026-12-22 反馈）：和「工作流按钮 hover 的淡灰」一个观感
      // （21,21,22 底 + 0.10 白 × opacity 0.82 ≈ 39,39,40）。
      const activeBg = 'rgba(255,255,255,0.10)'
      const openLogcat = () => {
        try {
          if (better && typeof better.openTab === 'function') {
            better.openTab({ type: 'dsh-logcat-plugin' }, { sessionId: sessionId })
          }
        } catch (error) {
          try {
            console.warn('[dsh-logcat-plugin] 打开 Logcat 页签失败', error)
          } catch (_error) {
            // 忽略
          }
        }
      }
      return h(
        'button',
        {
          type: 'button',
          title: '打开 Logcat 面板',
          'aria-label': '打开 Logcat 面板',
          'aria-pressed': active ? 'true' : 'false',
          'data-logcat-header-button': 'true',
          'data-logcat-header-active': active ? 'true' : 'false',
          onClick: openLogcat,
          onMouseEnter: (event) => {
            try {
              const el = event && event.currentTarget
              if (el) el.style.background = active ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.10)'
            } catch (_error) {
              // 忽略
            }
          },
          onMouseLeave: (event) => {
            try {
              const el = event && event.currentTarget
              if (el) el.style.background = active ? activeBg : 'transparent'
            } catch (_error) {
              // 忽略
            }
          },
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: logcatF(24),
            height: logcatF(24),
            marginLeft: logcatF(4),
            padding: 0,
            border: 'none',
            borderRadius: logcatF(6),
            background: active ? activeBg : 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            opacity: 0.82,
          },
        },
        LogcatHeaderCatIcon(logcatF(14)),
      )
    }

    /**
     * 「Logcat」面板。
     * 状态归属：日志行/过滤/暂停/跟随全部在面板内存（契约 §6）。
     */
    /** 新建一个 Logcat 标签的初始状态。 */
    function makeTab(id, serial, serialTouched) {
      return {
        id,
        kind: 'live',
        title: 'Logcat ' + id,
        serial: serial || '',
        serialTouched: !!serialTouched,
        levels: new Set(LEVELS),
        filterText: '',
        paused: false,
        follow: true,
        lines: [],
        pending: [],
        pendingCount: 0,
        dropped: 0,
        conn: 'idle',
        streamId: '',
        // hello 返回的真实 serial（tab.serial 为空时服务端自动挑一台）：重置/重连时用它。
        linkedSerial: '',
        error: '',
        hint: '',
        scrollTop: 0,
      }
    }

    /**
     * 给还没选设备的 live 标签补第一台在线设备。
     * 阅读模式标签（导入文件）不连设备：补了 serial 会触发「换设备清空」把导入的行清掉。
     */
    function withAutoSerial(tabs, serial) {
      return tabs.map((tab) =>
        tab.kind === 'reading' || tab.serial || tab.serialTouched ? tab : { ...tab, serial },
      )
    }

    /**
     * 页签拖拽排序的「插入位置」模型：centers 是各页签中心点的屏幕 x（按当前顺序）。
     * 返回 0..tabs.length 的插入下标（插到该下标页签之前；tabs.length 表示最后）。
     * 只看指针 x，与指针落在哪个页签的哪一半无关，所以左右拖动同一套逻辑。
     */
    function tabInsertIndex(centers, clientX) {
      let index = 0
      for (let i = 0; i < centers.length; i += 1) {
        if (clientX > centers[i]) index = i + 1
        else break
      }
      return index
    }

    /**
     * 把 dragId 的页签挪到 insertIndex（0..tabs.length，按挪动前顺序）位置。
     * 不产生实际移动（插回原位 / 紧随原位）或找不到 id 时原样返回（React 不重渲染）；不改 activeId。
     */
    function moveTabToIndex(tabs, dragId, insertIndex) {
      const fromIndex = tabs.findIndex((tab) => tab.id === dragId)
      if (fromIndex < 0 || !Number.isFinite(insertIndex)) return tabs
      const index = Math.max(0, Math.min(tabs.length, Math.round(insertIndex)))
      if (index === fromIndex || index === fromIndex + 1) return tabs
      const next = tabs.slice()
      const moved = next.splice(fromIndex, 1)[0]
      next.splice(index > fromIndex ? index - 1 : index, 0, moved)
      return next
    }

    /**
     * DEV-028：列头宽度签名 —— 行宽由「最宽消息的显示宽度 + 字号 + 列 + 表头显隐」决定
     * （LogRow 是 width: max-content，其余列固定宽）。签名不变就不必读 scrollWidth 去量。
     * 显示宽度按字符数近似：非 Latin-1 字符（CJK 等全角）记 2。
     */
    function logcatWidthSignature(lines, fontSize, columns, showHeader) {
      let widest = 0
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        const msg = line && line.msg
        if (typeof msg !== 'string' || msg.length === 0) continue
        // 权重 ≤ 2×长度：长度都够不到当前最宽的候选直接跳过（常见路径 O(1)）。
        if (msg.length * 2 <= widest) continue
        let weight = msg.length
        for (let k = 0; k < msg.length; k += 1) {
          if (msg.charCodeAt(k) > 0xff) weight += 1
        }
        if (weight > widest) widest = weight
      }
      const cols = columns || {}
      return (
        widest +
        '|' +
        fontSize +
        '|' +
        (showHeader ? '1' : '0') +
        '|' +
        COLUMN_LABELS.map((col) => (cols[col.key] === false ? '0' : '1')).join('')
      )
    }

    // ---------------------------------------------------------------------
    // DEV-026：客户端流侧的性能优化 —— 合帧 / 暂停缓冲 / 同 serial 共享 WS。
    // ---------------------------------------------------------------------

    /**
     * 暂停期间的行缓冲（不参与 React state）：分块数组攒行，到 1.1 倍上限才压平裁剪，
     * 摊还到每行 O(1)，不再每帧 `pending.concat + truncate + trim`。
     * @param {{ maxLines?: number, maxBytes?: number }} [options]
     */
    function createPausedBuffer(options) {
      const opts = options || {}
      const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : MAX_LINES
      const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : VIEW_BUDGET_BYTES
      let chunks = []
      let lineCount = 0
      let byteCount = 0

      const compact = () => {
        const flat = []
        for (const chunk of chunks) {
          for (const line of chunk) flat.push(line)
        }
        const kept = trimLinesToBytes(truncateLines(flat, maxLines), maxBytes)
        chunks = [kept]
        lineCount = kept.length
        byteCount = 0
        for (const line of kept) byteCount += estimateLineBytes(line)
      }

      return {
        push(incoming) {
          if (!Array.isArray(incoming) || incoming.length === 0) return
          chunks.push(incoming)
          lineCount += incoming.length
          for (const line of incoming) byteCount += estimateLineBytes(line)
          if (lineCount > maxLines * 1.1 || byteCount > maxBytes * 1.1) compact()
        },
        size() {
          return lineCount
        },
        drain() {
          if (chunks.length === 0) return []
          const flat = []
          for (const chunk of chunks) {
            for (const line of chunk) flat.push(line)
          }
          chunks = []
          lineCount = 0
          byteCount = 0
          return flat
        },
        clear() {
          chunks = []
          lineCount = 0
          byteCount = 0
        },
      }
    }

    /**
     * 合帧器：把 delayMs 内 push 进来的多批行合并成一次 onFlush(batch)。
     * @param {number} delayMs
     * @param {(batch: Array<object>) => void} onFlush
     */
    function createFrameCoalescer(delayMs, onFlush) {
      let queue = []
      let timer = 0
      const flush = () => {
        if (timer) {
          clearTimeout(timer)
          timer = 0
        }
        if (queue.length === 0) return
        const batch = queue
        queue = []
        onFlush(batch)
      }
      return {
        push(incoming) {
          if (!Array.isArray(incoming) || incoming.length === 0) return
          for (const line of incoming) queue.push(line)
          if (!timer) {
            timer = setTimeout(() => {
              timer = 0
              flush()
            }, delayMs)
          }
        },
        flush,
        clear() {
          if (timer) {
            clearTimeout(timer)
            timer = 0
          }
          queue = []
        },
        size() {
          return queue.length
        },
      }
    }

    /** 共享流池：同一 URL（同 serial）的多个页签共用一条 WebSocket（DEV-026）。 */
    const sharedStreams = new Map()
    const STREAM_NEED_DEVICE_CODES = [
      'no_device',
      'core_missing',
      'device_not_found',
      'device_offline',
      'device_unauthorized',
      'adb_missing',
    ]

    /** 关闭共享连接（不触发 onclose 的重连逻辑；要不要重连由调用方决定）。 */
    function closeSharedStream(shared) {
      const socket = shared.socket
      shared.socket = null
      if (shared.pingTimer) {
        clearInterval(shared.pingTimer)
        shared.pingTimer = 0
      }
      if (!socket) return
      try {
        socket.onclose = null
        socket.onmessage = null
        socket.onopen = null
        socket.close()
      } catch (_error) {
        // 已关闭忽略
      }
    }

    function scheduleSharedReconnect(shared) {
      if (shared.closed || shared.fatal) return
      shared.backoff = nextBackoff(shared.backoff)
      for (const sub of shared.subs) sub.onConn('reconnecting')
      shared.retryTimer = setTimeout(() => {
        shared.retryTimer = 0
        sharedConnect(shared)
      }, shared.backoff)
    }

    function sharedConnect(shared) {
      if (shared.closed) return
      for (const sub of shared.subs) sub.onConn(shared.backoff === 0 ? 'connecting' : 'reconnecting')
      let socket
      try {
        socket = new WebSocket(shared.url)
      } catch (error) {
        for (const sub of shared.subs) sub.onError('无法建立 WebSocket：' + errorTextOf(error))
        scheduleSharedReconnect(shared)
        return
      }
      shared.socket = socket
      socket.onmessage = (event) => {
        let frame
        try {
          frame = JSON.parse(String(event.data))
        } catch (_error) {
          return
        }
        if (!frame || typeof frame !== 'object') return
        if (frame.type === 'hello') {
          shared.backoff = 0
          shared.lastHello = frame
        }
        // 帧只解析一次；每个订阅者各自 decorate（自己的 _id）并 patch 自己的页签。
        for (const sub of Array.from(shared.subs)) {
          try {
            sub.onFrame(frame)
          } catch (error) {
            if (typeof console !== 'undefined') console.error('[logcat] 帧处理失败', error)
          }
        }
        if (shared.socket !== socket) return
        if (frame.type === 'error') {
          if (STREAM_NEED_DEVICE_CODES.indexOf(frame.code) >= 0) {
            // 设备级错误：停下自动重连，15s 后再试（与原 TabStream 行为一致）。
            shared.fatal = true
            closeSharedStream(shared)
            if (shared.retryTimer) clearTimeout(shared.retryTimer)
            shared.retryTimer = setTimeout(() => {
              shared.retryTimer = 0
              if (shared.closed) return
              shared.fatal = false
              sharedConnect(shared)
            }, 15_000)
          } else {
            // 可恢复错误：断开走退避重连。
            closeSharedStream(shared)
            scheduleSharedReconnect(shared)
          }
        }
      }
      socket.onclose = () => {
        if (shared.socket !== socket) return
        shared.socket = null
        if (shared.closed) return
        if (shared.pingTimer) {
          clearInterval(shared.pingTimer)
          shared.pingTimer = 0
        }
        scheduleSharedReconnect(shared)
      }
      socket.onerror = () => {
        // 具体的关闭与重连统一由 onclose 处理。
      }
      socket.onopen = () => {
        if (shared.pingTimer) clearInterval(shared.pingTimer)
        // 1 === WebSocket.OPEN
        shared.pingTimer = setInterval(() => {
          if (shared.socket && shared.socket.readyState === 1) {
            try {
              shared.socket.send(JSON.stringify({ type: 'ping' }))
            } catch (_error) {
              // 发送失败交给 onclose
            }
          }
        }, PING_INTERVAL_MS)
      }
    }

    /**
     * 订阅共享日志流（同一 url 一条 WS）。
     * @param {string} url
     * @param {{ onFrame: (frame: object) => void, onConn: (conn: string) => void, onError: (message: string) => void }} subscriber
     * @returns {() => void} unsubscribe
     */
    function subscribeSharedStream(url, subscriber) {
      let shared = sharedStreams.get(url)
      if (!shared) {
        shared = {
          url,
          subs: new Set(),
          socket: null,
          retryTimer: 0,
          pingTimer: 0,
          backoff: 0,
          fatal: false,
          closed: false,
          lastHello: null,
        }
        sharedStreams.set(url, shared)
        shared.subs.add(subscriber)
        sharedConnect(shared)
      } else {
        shared.subs.add(subscriber)
        // 迟到订阅者：补发缓存的 hello（含 backfill），让新页签也能拿到初始行。
        if (shared.lastHello) subscriber.onFrame(shared.lastHello)
      }
      return () => {
        shared.subs.delete(subscriber)
        if (shared.subs.size > 0) return
        shared.closed = true
        sharedStreams.delete(url)
        if (shared.retryTimer) clearTimeout(shared.retryTimer)
        shared.retryTimer = 0
        closeSharedStream(shared)
      }
    }

    /**
     * 单个标签的数据通道（只跑副作用，不渲染 UI）。
     *
     * 同一 serial 的多个页签共用一条 WS（subscribeSharedStream）；宿主仍按 serial
     * 复用 StreamHub。行先攒在 ref 队列里 120ms 合帧一次 setTabs；暂停时的行进
     * ref 缓冲、不碰 state。连接状态 / 行 / 暂停 / 清空都通过 onPatch 回写父级标签状态。
     */
    function TabStream(props) {
      const tab = props.tab
      const devicesReady = props.devicesReady
      const retryTick = props.retryTick
      const onPatch = props.onPatch

      const tabRef = ReactLib.useRef(tab)
      tabRef.current = tab
      // onPatch 每次渲染都是新函数：用 ref 保证不会因为父级重渲染而重建 WS。
      const onPatchRef = ReactLib.useRef(onPatch)
      onPatchRef.current = onPatch
      const onStreamReadyRef = ReactLib.useRef(props.onStreamReady)
      onStreamReadyRef.current = props.onStreamReady
      const patch = (value) => onPatchRef.current(value)
      const lineIdRef = ReactLib.useRef(0)
      const lastSeqRef = ReactLib.useRef(0)
      const hintTimerRef = ReactLib.useRef(0)
      const pausedRef = ReactLib.useRef(false)
      pausedRef.current = tab.paused

      // DEV-026：合帧 / 暂停缓冲都放 ref 里，不再每帧 setTabs（整面板重渲染的来源）。
      const streamMetaRef = ReactLib.useRef({ dropped: 0, lastLineAt: 0 })
      const coalesceRef = ReactLib.useRef(null)
      if (!coalesceRef.current) {
        coalesceRef.current = createFrameCoalescer(STREAM_COALESCE_MS, (batch) => {
          const meta = streamMetaRef.current
          patch((previous) => {
            const merged = previous.lines.concat(batch)
            const next = trimLinesToBytes(truncateLines(merged))
            if (next.length < merged.length) audit.truncate(merged.length - next.length)
            return { lines: next, dropped: meta.dropped, lastLineAt: meta.lastLineAt }
          })
        })
      }
      const pausedBufRef = ReactLib.useRef(null)
      if (!pausedBufRef.current) {
        pausedBufRef.current = createPausedBuffer({ maxLines: MAX_LINES, maxBytes: VIEW_BUDGET_BYTES })
      }

      /** 给收到的行补稳定 key（只在标签内唯一即可）。 */
      const decorateLines = (incoming) =>
        incoming
          .filter((line) => line && typeof line === 'object')
          .map((line) => {
            lineIdRef.current += 1
            return { ...line, _id: lineIdRef.current }
          })

      /** 自动消失的提示（每个标签一个计时器）。 */
      const showHint = (text) => {
        if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
        patch({ hint: text })
        hintTimerRef.current = setTimeout(() => {
          hintTimerRef.current = 0
          patch({ hint: '' })
        }, 4000)
      }

      // 暂停恢复（DEV-026）：暂停期间的行存在 ref 缓冲里（不进 state），恢复时一次性合并。
      ReactLib.useEffect(() => {
        if (tab.paused) return
        const buffered = pausedBufRef.current ? pausedBufRef.current.drain() : []
        if (buffered.length === 0 && tab.pending.length === 0) return
        patch((previous) => ({
          lines: trimLinesToBytes(truncateLines(previous.lines.concat(previous.pending, buffered))),
          pending: [],
          pendingCount: 0,
        }))
      }, [tab.paused, tab.pending.length])

      // 卸载时清掉提示计时器，并丢掉还没冲刷的行（不足 120ms 的尾巴）。
      ReactLib.useEffect(
        () => () => {
          if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
          if (coalesceRef.current) coalesceRef.current.clear()
          if (pausedBufRef.current) pausedBufRef.current.clear()
        },
        [],
      )

      // WS 生命周期（DEV-026）：同一 serial 的多个页签共用一条 WS（sharedStreams）；
      // serial 变化或设备列表就绪后订阅；断线退避重连由共享流统一处理。
      ReactLib.useEffect(() => {
        const serial = tabRef.current.serial
        if (!devicesReady) return undefined
        if (typeof WebSocket !== 'function') {
          patch({ conn: 'error', error: '当前环境不支持 WebSocket，无法接收日志流' })
          return undefined
        }
        const url = buildStreamUrl(serial)
        if (!url) return undefined

        let disposed = false
        const coalescer = coalesceRef.current
        const pausedBuffer = pausedBufRef.current

        const handleFrame = (frame) => {
          if (!frame || typeof frame !== 'object') return
          const current = tabRef.current
          if (frame.type === 'hello') {
            audit.hello(Number.isFinite(frame.latestSeq) ? frame.latestSeq : undefined)
            patch({
              conn: 'open',
              error: '',
              streamId: frame.streamId ? String(frame.streamId) : current.streamId,
              linkedSerial: typeof frame.serial === 'string' ? frame.serial : current.linkedSerial || '',
            })
            if (typeof frame.contract === 'string' && frame.contract !== CONTRACT_VERSION) {
              patch({ error: '契约版本不匹配：服务端 ' + frame.contract + '，面板期望 ' + CONTRACT_VERSION })
            }
            if (Number.isFinite(frame.latestSeq)) lastSeqRef.current = frame.latestSeq
            // 流恢复：让父级同步一次设备列表（避免「流已重连、设备显示无设备」）。
            onStreamReadyRef.current?.()
            // backfill 只在首次连接、本地为空时填充；重连保留已收行（契约 §5）。
            if (
              Array.isArray(frame.backfill) &&
              frame.backfill.length > 0 &&
              current.lines.length === 0 &&
              current.pending.length === 0 &&
              coalescer.size() === 0 &&
              pausedBuffer.size() === 0
            ) {
              const backfill = decorateLines(frame.backfill)
              audit.backfill(backfill.length)
              if (backfill.length > 0) patch({ lines: trimLinesToBytes(truncateLines(backfill)) })
            }
            return
          }
          if (frame.type === 'lines') {
            const incoming = decorateLines(Array.isArray(frame.lines) ? frame.lines : [])
            if (incoming.length === 0) return
            if (Number.isFinite(frame.seq)) lastSeqRef.current = frame.seq
            const dropped = typeof frame.dropped === 'number' ? frame.dropped : current.dropped
            audit.linesFrame(frame.seq, incoming.length)
            streamMetaRef.current = { dropped, lastLineAt: Date.now() }
            if (pausedRef.current) {
              // 暂停：只往 ref 缓冲里放，不 setTabs（DEV-026）。
              audit.pausedAppend(incoming.length)
              pausedBuffer.push(incoming)
            } else {
              // 合帧：120ms 内的多帧攒成一次 setTabs（DEV-026）。
              coalescer.push(incoming)
            }
            return
          }
          if (frame.type === 'cleared') {
            audit.cleared()
            coalescer.clear()
            pausedBuffer.clear()
            patch({ lines: [], pending: [], pendingCount: 0, dropped: 0 })
            if (Number.isFinite(frame.seq)) lastSeqRef.current = frame.seq
            return
          }
          if (frame.type === 'error') {
            // 设备级错误由共享流停下自动重连（15 秒后再试）；可恢复错误由共享流断开走退避重连。
            // 这里只更新本页签的展示状态。
            const needDevice = STREAM_NEED_DEVICE_CODES.indexOf(frame.code) >= 0
            if (needDevice) {
              if (frame.code === 'no_device') {
                patch({ error: '', conn: 'closed' })
                showHint('没有可用的 adb 设备，15 秒后自动重试')
              } else {
                patch({ error: '日志流错误：' + errorMessage(frame), conn: 'closed' })
              }
            } else {
              patch({ error: '日志流错误：' + errorMessage(frame), conn: 'error' })
            }
            return
          }
          if (frame.type === 'status') {
            if (frame.state === 'streaming') patch({ conn: 'open' })
            else if (frame.state === 'error') patch({ conn: 'error' })
            else if (frame.state === 'stopped') patch({ conn: 'closed' })
            return
          }
          // pong 及其它未知帧忽略（字段只增不改，契约 §7）。
        }

        const unsubscribe = subscribeSharedStream(url, {
          onFrame: (frame) => {
            if (!disposed) handleFrame(frame)
          },
          onConn: (conn) => {
            if (!disposed) patch({ conn })
          },
          onError: (message) => {
            if (!disposed) patch({ error: message })
          },
        })

        return () => {
          disposed = true
          unsubscribe()
          // 还没到点的行先落一次，别丢（120ms 内的尾巴）。
          coalescer.flush()
        }
      }, [tab.serial, devicesReady, retryTick])

      return null
    }

    /**
     * 从 localStorage 恢复某个 DSH 会话的 Logcat 面板配置（标签集合/过滤/暂停/列）。
     * @param {string} storageKey
     * @param {(id: number, serial: string, touched: boolean) => object} makeTab
     * @param {string[]} levels
     * @param {Record<string, boolean>} defaults
     */
    /** 同会话内 Logcat 面板的开启顺序槽位（第 1/2/3 个面板）。 */
    const panelSlots = new Map()
    function acquirePanelSlot(sessionId) {
      const key = sessionId || 'default'
      let slots = panelSlots.get(key)
      if (!slots) {
        slots = new Set()
        panelSlots.set(key, slots)
      }
      let slot = 1
      while (slots.has(slot)) slot += 1
      slots.add(slot)
      return slot
    }
    function releasePanelSlot(sessionId, slot) {
      const slots = panelSlots.get(sessionId || 'default')
      if (slots) slots.delete(slot)
    }

    /**
     * 从已保存的配置里挑出可恢复的标签。
     * 阅读模式标签只存源文件路径（日志行不落盘）：刷新后源文件还在就读回来，
     * 没有 sourcePath 的旧阅读标签、旧版本（无 kind 字段）已存进去的导入标签
     * 都丢弃，避免刷新后复活成一个连设备的 live 标签。
     */
    function filterRestoredTabs(savedTabs) {
      return (Array.isArray(savedTabs) ? savedTabs : []).filter((saved) => {
        if (!saved || typeof saved !== 'object') return false
        if (saved.kind === 'reading') {
          return typeof saved.sourcePath === 'string' && saved.sourcePath.length > 0
        }
        if (
          saved.kind === undefined &&
          typeof saved.title === 'string' &&
          /^logcat-\d{8}-\d{6}\.log$/.test(saved.title)
        ) {
          return false
        }
        return true
      })
    }

    function loadSavedPanelState(storageKeys, makeTab, levels, defaults) {
      const candidates = Array.isArray(storageKeys) ? storageKeys : [storageKeys]
      for (const key of candidates) {
        try {
          const raw = typeof window !== 'undefined' ? window.localStorage.getItem(key) : null
          if (!raw) continue
          const parsed = JSON.parse(raw)
          if (parsed && Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
            const restoredTabs = filterRestoredTabs(parsed.tabs)
            if (restoredTabs.length === 0) continue
            const tabs = restoredTabs.map((saved, index) => {
              const id = Number.isFinite(saved.id) ? saved.id : index + 1
              const reading = saved.kind === 'reading'
              const tab = makeTab(
                id,
                reading ? '' : typeof saved.serial === 'string' ? saved.serial : '',
                reading ? false : !!saved.serialTouched,
              )
              if (reading) {
                tab.kind = 'reading'
                tab.conn = 'reading'
                tab.sourcePath = saved.sourcePath
              }
              if (typeof saved.title === 'string' && saved.title) tab.title = saved.title
              if (Array.isArray(saved.levels)) {
                const picked = saved.levels.filter((level) => levels.includes(level))
                if (picked.length > 0) tab.levels = new Set(picked)
              }
              tab.filterText = typeof saved.filterText === 'string' ? saved.filterText : ''
              tab.paused = !!saved.paused
              tab.follow = saved.follow !== false
              return tab
            })
            const activeId = tabs.some((tab) => tab.id === parsed.activeId) ? parsed.activeId : tabs[0].id
            const savedFontSize = Number.isFinite(parsed.fontSize)
              ? Math.min(20, Math.max(7, parsed.fontSize))
              : DEFAULT_FONT_SIZE
            return {
              tabs,
              activeId,
              columns:
                parsed.columns && typeof parsed.columns === 'object'
                  ? { ...defaults, ...parsed.columns }
                  : defaults,
              showHeader: parsed.showHeader === true,
              // 旧配置没有 v 字段：其中 fontSize=11 是旧默认值，一次性升到新默认 12。
              // 已经过 v2 保存（用户自己缩放过）则原样读取。
              fontSize: parsed.v !== CONFIG_VERSION && parsed.fontSize === 11 ? DEFAULT_FONT_SIZE : savedFontSize,
            }
          }
        } catch (_error) {
          // 这个 key 的值损坏：继续尝试下一个
        }
      }
      return { tabs: [makeTab(1, '', false)], activeId: 1, columns: defaults, showHeader: false, fontSize: DEFAULT_FONT_SIZE }
    }

    /**
     * 「Logcat」面板：多标签（每个标签独立设备/级别/过滤/暂停/跟随）。
     *
     * 设计对齐 Android Studio 的多开 Logcat：标签只是视图，宿主侧同一设备共享
     * 一条 adb 流（fanout），所以开多个标签不会多占设备连接。
     */
    function LogcatPanel(props) {
      // DSH 会话 id：原生槽注入 props.sessionId；better-sidebar 挂在 tab/scope 上。
      const sessionId =
        (props && props.sessionId) ||
        (props && props.tab && props.tab.sessionId) ||
        (props && props.scope && props.scope.sessionId) ||
        ''
      // 按「会话 + 开启顺序」保存：同一会话里的第 1/2/3 个 Logcat 面板各占一个槽位。
      // 关掉面板会释放槽位，再打开时复用最小空闲槽位，因此配置能对得上。
      const slotRef = ReactLib.useRef(null)
      if (slotRef.current === null) slotRef.current = acquirePanelSlot(sessionId)
      const slot = slotRef.current
      ReactLib.useEffect(
        () => () => releasePanelSlot(sessionId, slot),
        [sessionId, slot],
      )
      const storageKey = 'dsh-logcat.panel.' + (sessionId || 'default') + ':slot-' + slot
      // 旧版本按会话保存的 key，作为一次性迁移来源。
      const legacySessionKey = 'dsh-logcat.session.' + (sessionId || 'default')
      const defaultColumns = { time: true, app: true, pid: true, level: true, tag: true }

      const initialRef = ReactLib.useRef(null)
      if (initialRef.current === null) {
        const candidates = [storageKey]
        try {
          if (typeof window !== 'undefined' && window.localStorage) {
            const prefix = 'dsh-logcat.panel.' + (sessionId || 'default') + ':'
            for (let i = 0; i < window.localStorage.length; i += 1) {
              const key = window.localStorage.key(i)
              // 旧版本的实例 key（含随机 tab id）也纳入迁移候选。
              if (key && key.startsWith(prefix)) candidates.push(key)
            }
          }
        } catch (_error) {
          // localStorage 不可用时只用主 key
        }
        candidates.push(legacySessionKey, 'dsh-logcat.session.default')
        // 旧实例 key 里 tab 编号是递增的：降序优先最近实例写下的配置。
        const primary = candidates.shift()
        const legacy = candidates.sort().reverse()
        initialRef.current = loadSavedPanelState([primary, ...legacy], makeTab, LEVELS, defaultColumns)
      }
      const initial = initialRef.current

      const [devices, setDevices] = ReactLib.useState([])
      const [adb, setAdb] = ReactLib.useState(null)
      const [devicesReady, setDevicesReady] = ReactLib.useState(false)
      const [devicesBusy, setDevicesBusy] = ReactLib.useState(false)
      const [devicesError, setDevicesError] = ReactLib.useState('')
      // 「通过 IP 连接」弹窗：打开 / 进行中 / 错误 / 地址（上次输入预填）。
      const [connectOpen, setConnectOpen] = ReactLib.useState(false)
      const [connectBusy, setConnectBusy] = ReactLib.useState(false)
      const [connectError, setConnectError] = ReactLib.useState('')
      const [connectAddress, setConnectAddress] = ReactLib.useState(() => {
        try {
          if (typeof window === 'undefined') return ''
          return window.localStorage.getItem(LAST_CONNECT_KEY) || ''
        } catch (_error) {
          return ''
        }
      })
      // 弹窗锚点（相对面板根）：贴在设备下拉框正下方、固定宽度（用户 m07658：不能跟着下拉框变宽）。
      const [connectAnchor, setConnectAnchor] = ReactLib.useState(null)
      const [tabs, setTabs] = ReactLib.useState(initial.tabs)
      const [activeId, setActiveId] = ReactLib.useState(initial.activeId)
      const [renamingId, setRenamingId] = ReactLib.useState(null)
      const [hoverTabId, setHoverTabId] = ReactLib.useState(null)
      // 页签拖拽排序：dragTabRef 存被拖的页签 id（事件里同步读，避免 state 时序），
      // dragTabId 仅用于让被拖的页签变淡；拖动时由页签条容器按指针 x 实时换位。
      const dragTabRef = ReactLib.useRef(null)
      const [dragTabId, setDragTabId] = ReactLib.useState(null)
      const tabStripRef = ReactLib.useRef(null)
      // 日志列显示开关（面板级，随会话持久化）。
      const [columns, setColumns] = ReactLib.useState(initial.columns)
      // 列头默认不显示（可在「列」设置里打开）。
      const [showHeader, setShowHeader] = ReactLib.useState(initial.showHeader === true)
      const [columnsOpen, setColumnsOpen] = ReactLib.useState(false)
      // 过滤框补全：开关 / 高亮项 / 光标位置（用于判断当前 token）。
      const [suggestOpen, setSuggestOpen] = ReactLib.useState(false)
      const [suggestIndex, setSuggestIndex] = ReactLib.useState(0)
      const [filterCaret, setFilterCaret] = ReactLib.useState(0)
      // 过滤历史 / 收藏（按会话持久化；换会话时重读）。
      const [filterHistory, setFilterHistory] = ReactLib.useState(() => loadFilterHistory(sessionId))
      ReactLib.useEffect(() => {
        setFilterHistory(loadFilterHistory(sessionId))
      }, [sessionId])
      // 每秒走一次，用于显示「最后收行 X 秒前」（判断「没数据」是设备安静还是流断了）。
      const [nowTick, setNowTick] = ReactLib.useState(0)
      ReactLib.useEffect(() => {
        const timer = setInterval(() => setNowTick((value) => value + 1), 1000)
        return () => clearInterval(timer)
      }, [])
      // 日志字号（Cmd/Ctrl + - 缩放；随会话持久化）。
      const [fontSize, setFontSize] = ReactLib.useState(initial.fontSize || DEFAULT_FONT_SIZE)
      const rowHeight = Math.max(12, Math.round(fontSize * 1.82))
      const [viewportHeight, setViewportHeight] = ReactLib.useState(240)
      // 自定义 hover 提示浮层状态（{ text, left, anchorTop, bottom, maxWidth, alignRight?, flipped? }）。
      const [tip, setTip] = ReactLib.useState(null)

      const nextTabIdRef = ReactLib.useRef(tabs.reduce((max, tab) => Math.max(max, tab.id), 0) + 1)
      // 阅读模式（导入文件）的行 id：和流式行的 id 各自独立（不同标签不同时渲染）。
      const readingLineIdRef = ReactLib.useRef(0)
      // 「重置」后递增，让每个标签的 WS effect 重建一次（fatal 状态外的补连）。
      const [retryTick, setRetryTick] = ReactLib.useState(0)
      const listRef = ReactLib.useRef(null)
      const filterInputRef = ReactLib.useRef(null)
      const connectInputRef = ReactLib.useRef(null)
      const panelRootRef = ReactLib.useRef(null)
      const deviceSelectRef = ReactLib.useRef(null)
      const connectDialogRef = ReactLib.useRef(null)
      const tipTimerRef = ReactLib.useRef(0)
      const tipTargetRef = ReactLib.useRef(null)
      const tipElRef = ReactLib.useRef(null)
      const columnsRef = ReactLib.useRef(null)
      const headerOuterRef = ReactLib.useRef(null)
      const headerInnerRef = ReactLib.useRef(null)
      // DEV-028：列头宽度缓存 + 签名（签名没变就不读 scrollWidth 重新量）。
      const headerWidthSigRef = ReactLib.useRef('')
      const headerWidthRef = ReactLib.useRef(-1)
      const devicesBusyRef = ReactLib.useRef(false)
      const scrollRafRef = ReactLib.useRef(0)
      const followRef = ReactLib.useRef(true)
      const tabsRef = ReactLib.useRef(tabs)
      tabsRef.current = tabs
      const activeIdRef = ReactLib.useRef(activeId)
      activeIdRef.current = activeId

      const activeTab = tabs.find((tab) => tab.id === activeId) || tabs[0]
      followRef.current = activeTab.follow

      // 按 DSH 会话保存面板配置：只存配置（标签/过滤/暂停/列），不存日志行。
      // 阅读模式标签只存 kind + sourcePath：刷新后源文件还在就重读，不在就丢弃。
      const persistedTabs = tabs
      const configSnapshot = JSON.stringify({
        activeId,
        columns,
        showHeader,
        fontSize,
        v: CONFIG_VERSION,
        tabs: persistedTabs.map((tab) => {
          const saved = {
            id: tab.id,
            title: tab.title,
            serial: tab.serial,
            serialTouched: tab.serialTouched,
            levels: Array.from(tab.levels),
            filterText: tab.filterText,
            paused: tab.paused,
            follow: tab.follow,
          }
          if (tab.kind === 'reading') {
            saved.kind = 'reading'
            saved.sourcePath = typeof tab.sourcePath === 'string' ? tab.sourcePath : ''
          }
          return saved
        }),
      })
      const configSnapshotRef = ReactLib.useRef(configSnapshot)
      configSnapshotRef.current = configSnapshot
      ReactLib.useEffect(() => {
        try {
          if (typeof window !== 'undefined') window.localStorage.setItem(storageKey, configSnapshot)
        } catch (_error) {
          // localStorage 不可写时忽略
        }
        return () => {
          // 面板卸载（切会话/关面板）时再落一次，避免最后一次改动来不及写。
          try {
            if (typeof window !== 'undefined') {
              window.localStorage.setItem(storageKey, configSnapshotRef.current)
            }
          } catch (_error) {
            // 忽略
          }
        }
      }, [configSnapshot, storageKey])

      // 恢复失败移除只读页签后（activeId 被置为 -1）兜底：保证 activeId 指向存在的页签。
      ReactLib.useEffect(() => {
        if (tabs.length === 0) return
        if (tabs.some((tab) => tab.id === activeId)) return
        setActiveId(tabs[tabs.length - 1].id)
      }, [tabs, activeId])

      /** 只改某个标签的状态；patch 可以是对象或 (previous) => patch。 */
      const patchTab = ReactLib.useCallback((id, patch) => {
        setTabs((previous) =>
          previous.map((tab) => {
            if (tab.id !== id) return tab
            const next = typeof patch === 'function' ? patch(tab) : patch
            return { ...tab, ...next }
          }),
        )
      }, [])

      /** 读取设备列表（带忙态防重入；为还没选设备的标签补第一台在线设备）。 */
      const pendingDevicesRefreshRef = ReactLib.useRef(false)
      const loadDevicesRef = ReactLib.useRef(null)
      const loadDevices = ReactLib.useCallback(async () => {
        if (devicesBusyRef.current) {
          // 正在读设备列表：记一笔，读完后自动补一次（否则流恢复时的那次刷新会被吞掉）。
          pendingDevicesRefreshRef.current = true
          return
        }
        devicesBusyRef.current = true
        setDevicesBusy(true)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8000)
        try {
          const payload = await fetchDevices({ signal: controller.signal })
          setDevices(payload.devices)
          setAdb(payload.adb)
          setDevicesError('')
          const first =
            payload.devices.find((device) => device.state === 'device') || payload.devices[0]
          if (first && first.serial) {
            setTabs((previous) => withAutoSerial(previous, first.serial))
          }
        } catch (error) {
          // 8 秒 AbortController 超时：Chrome 的报错是 "signal is aborted without reason"，
          // 对用户没有信息量，这里换成明确的超时文案。
          const reason = error && error.name === 'AbortError' ? '请求超时（8 秒）' : errorTextOf(error)
          setDevicesError('设备列表读取失败：' + reason)
        } finally {
          clearTimeout(timer)
          devicesBusyRef.current = false
          setDevicesBusy(false)
          setDevicesReady(true)
          // 注意：这里不能 bump retryTick —— 流恢复（hello）会触发设备列表刷新，
          // 刷新再 bump 就会重建 WS → 再 hello → 无限重连，核心被反复重启。
          // 需要重连的场景走：serial 变化、重置按钮、15 秒自动重试。
          if (pendingDevicesRefreshRef.current) {
            pendingDevicesRefreshRef.current = false
            setTimeout(() => loadDevicesRef.current?.(), 200)
          }
        }
      }, [loadDevicesRef])

      loadDevicesRef.current = loadDevices

      ReactLib.useEffect(() => {
        loadDevices()
      }, [loadDevices])

      // 切换设备：先清空旧设备的日志与连接状态，再交给 WS 连新设备。
      // 否则会出现「设备已切、画面还是旧设备日志」的状态错位。
      // 按「每个标签自己的上一次 serial」判断：切标签不算换设备；阅读模式
      // 标签不连设备，切到它（serial=''）或切回来都不能清空任何标签的行。
      const lastSerialByIdRef = ReactLib.useRef(new Map())
      ReactLib.useEffect(() => {
        const previous = lastSerialByIdRef.current.get(activeTab.id)
        lastSerialByIdRef.current.set(activeTab.id, activeTab.serial)
        if (activeTab.kind === 'reading') return
        if (previous === undefined || previous === activeTab.serial) return
        patchTab(activeTab.id, {
          lines: [],
          pending: [],
          pendingCount: 0,
          dropped: 0,
          streamId: '',
          linkedSerial: '',
          error: '',
          conn: 'connecting',
          scrollTop: 0,
        })
      }, [activeTab.serial, activeTab.id, activeTab.kind, patchTab])

      /** 节流刷新设备列表：流恢复、设备错误、窗口回焦时用，避免频繁 spawn adb。 */
      const lastDevicesRefreshRef = ReactLib.useRef(0)
      const refreshDevices = ReactLib.useCallback(
        (minIntervalMs) => {
          const now = Date.now()
          if (now - lastDevicesRefreshRef.current < (minIntervalMs || 0)) return
          lastDevicesRefreshRef.current = now
          loadDevices()
        },
        [loadDevices],
      )

      // 流已恢复（或报了设备类错误）时同步设备列表：
      // 否则会出现「日志流重连了、设备还显示无设备」的不一致。
      ReactLib.useEffect(() => {
        if (activeTab.conn === 'open') refreshDevices(1500)
        else if (activeTab.error && /\[device_|\[no_device\]/.test(activeTab.error)) refreshDevices(2000)
      }, [activeTab.conn, activeTab.error, activeTab.id, refreshDevices])

      // 窗口重新获得焦点：外面手动 adb connect 回来后，设备状态自动跟上。
      ReactLib.useEffect(() => {
        const onFocus = () => refreshDevices(5000)
        window.addEventListener('focus', onFocus)
        return () => window.removeEventListener('focus', onFocus)
      }, [refreshDevices])

      // 列表可视高度（ResizeObserver 优先，退化到 window resize）。
      ReactLib.useEffect(() => {
        const element = listRef.current
        if (!element) return undefined
        const measure = () => {
          setViewportHeight(element.clientHeight || 240)
          // 容器尺寸变了（面板拉宽/收窄）：列头 minWidth 要按新的 clientWidth 重量一次（DEV-028）。
          if (headerInnerRef.current) syncHeaderWidth()
        }
        measure()
        if (typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(measure)
          observer.observe(element)
          return () => observer.disconnect()
        }
        window.addEventListener('resize', measure)
        return () => window.removeEventListener('resize', measure)
      }, [])

      // 双缓存：raw（activeTab.lines）→ view（上屏行）。过滤生效才物化 view，
      // 编辑过滤时只隐藏不删；过滤「确定」（回车/失焦）后删除不命中行并覆盖 view。
      const viewCacheRef = ReactLib.useRef(null)
      const [filterCommitTick, setFilterCommitTick] = ReactLib.useState(0)
      const lastCommitTickRef = ReactLib.useRef(0)
      const filtered = ReactLib.useMemo(() => {
        if (!viewCacheRef.current) viewCacheRef.current = createViewStore()
        const commit = lastCommitTickRef.current !== filterCommitTick
        lastCommitTickRef.current = filterCommitTick
        return viewCacheRef.current.update(
          activeTab.lines,
          activeTab.levels,
          activeTab.filterText,
          activeTab.id,
          { commit },
        )
      }, [activeTab.lines, activeTab.levels, activeTab.filterText, activeTab.id, filterCommitTick])

      /** 导出当前过滤视图（threadtime 文本，带 # 头部注释，可被「导入」还原）。 */
      const exportLogView = () => {
        const stamp = new Date()
        const two = (value) => String(value).padStart(2, '0')
        const name =
          'logcat-' +
          stamp.getFullYear() +
          two(stamp.getMonth() + 1) +
          two(stamp.getDate()) +
          '-' +
          two(stamp.getHours()) +
          two(stamp.getMinutes()) +
          two(stamp.getSeconds()) +
          '.log'
        const header = [
          '# dsh-logcat export',
          '# device: ' + (activeTab.linkedSerial || activeTab.serial || '-'),
          '# exported: ' + stamp.toISOString(),
          '# lines: ' + filtered.length,
          '# filter: ' + (activeTab.filterText || ''),
          '',
        ].join('\n')
        const blob = new Blob([header + filtered.map(formatLine).join('\n') + '\n'], {
          type: 'text/plain;charset=utf-8',
        })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = name
        anchor.style.display = 'none'
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        setTimeout(() => URL.revokeObjectURL(url), 2000)
        showToast('已导出 ' + filtered.length + ' 行 → ' + name)
      }

      const importInputRef = ReactLib.useRef(null)

      /** 导入/恢复只读页签：给行盖 id 并走 raw 缓存口径（1 MiB 字节预算 + 10000 行上限，丢最旧）。 */
      const readingLinesFromText = (text) => {
        const parsed = parseImportedLog(text)
        const stamped = parsed.map((line) => {
          readingLineIdRef.current += 1
          return { ...line, _id: readingLineIdRef.current }
        })
        return { parsed, kept: trimImportedLines(stamped) }
      }

      /** 文件对象 → 源文件绝对路径（DSH 桌面端 preload 提供 __DSH_HOST_PATHS__；其它环境退回 file.path）。 */
      const sourcePathOf = (file) => {
        try {
          const bridge = typeof window !== 'undefined' ? window.__DSH_HOST_PATHS__ : null
          if (bridge && typeof bridge.pathFor === 'function') {
            const path = bridge.pathFor(file)
            if (typeof path === 'string' && path) return path
          }
        } catch (_error) {
          // 取不到路径：只影响刷新后能否重读源文件
        }
        return file && typeof file.path === 'string' ? file.path : ''
      }

      /** 导入日志文件 → 新开一个只读「阅读模式」标签（页签标题 = 文件名）。 */
      const handleImportFile = (file) => {
        if (!file) return
        const sourcePath = sourcePathOf(file)
        file
          .text()
          .then((text) => {
            const { parsed, kept } = readingLinesFromText(text)
            const id = nextTabIdRef.current
            nextTabIdRef.current = id + 1
            const created = makeTab(id, '', false)
            created.kind = 'reading'
            created.conn = 'reading'
            created.sourcePath = sourcePath
            created.title = String(file.name || '导入日志').slice(0, 40)
            const dropped = parsed.length - kept.length
            created.lines = kept
            created.scrollTop = 0
            created.hint =
              '已导入 ' +
              kept.length +
              ' 行' +
              (dropped > 0
                ? '（原文 ' + parsed.length + ' 行，超出缓存上限，已丢弃最早 ' + dropped + ' 行）'
                : '') +
              ' → ' + created.title
            setTabs((previous) => previous.concat([created]))
            setActiveId(id)
            setTimeout(() => patchTab(id, { hint: '' }), 4000)
          })
          .catch((error) => {
            showToast('读取文件失败：' + errorTextOf(error))
          })
      }

      const handleImportChange = (event) => {
        const files = event.target.files
        const file = files && files[0] ? files[0] : null
        event.target.value = ''
        handleImportFile(file)
      }

      /**
       * 刷新/重开面板后：只读页签按保存的源文件路径重新读取（不还原上次的内容）。
       * 源文件已不存在（读失败）就不恢复这个只读页签，并提示一句。
       */
      const restoreReadingTab = (tab) => {
        requestJson(API + '/file?path=' + encodeURIComponent(tab.sourcePath))
          .then((payload) => {
            const text = typeof payload.text === 'string' ? payload.text : ''
            const { parsed, kept } = readingLinesFromText(text)
            const dropped = parsed.length - kept.length
            patchTab(tab.id, {
              lines: kept,
              hint:
                '已重新读取源文件 ' +
                kept.length +
                ' 行' +
                (dropped > 0
                  ? '（原文 ' + parsed.length + ' 行，超出缓存上限，已丢弃最早 ' + dropped + ' 行）'
                  : '') +
                ' → ' + tab.title,
            })
            setTimeout(() => patchTab(tab.id, { hint: '' }), 4000)
          })
          .catch(() => {
            // 源文件不在了：移除这个只读页签；没有别的页签就补一个空白 live 页签。
            const remaining = tabsRef.current.filter((item) => item.id !== tab.id)
            setTabs((previous) => {
              const next = previous.filter((item) => item.id !== tab.id)
              if (next.length > 0) return next
              const freshId = nextTabIdRef.current
              nextTabIdRef.current = freshId + 1
              return [makeTab(freshId, '', false)]
            })
            setActiveId((previous) => (previous === tab.id ? -1 : previous))
            const notice = remaining.find((item) => item.id === activeIdRef.current) || remaining[0]
            if (notice) {
              patchTab(notice.id, { hint: '源文件已不存在，已移除只读页签：' + tab.title })
              setTimeout(() => patchTab(notice.id, { hint: '' }), 4000)
            }
          })
      }

      // 首次挂载跑一次：把上次保存的只读页签按源文件路径重新读出来。
      const restoredReadingRef = ReactLib.useRef(false)
      ReactLib.useEffect(() => {
        if (restoredReadingRef.current) return
        restoredReadingRef.current = true
        for (const tab of initial.tabs) {
          if (tab.kind === 'reading' && tab.sourcePath) restoreReadingTab(tab)
        }
      }, [])

      /** 当前 token 的补全候选 + 过滤历史/收藏（只在输入框聚焦时算）。 */
      const filterSuggestions = ReactLib.useMemo(
        () =>
          suggestOpen
            ? buildFilterDropdown(activeTab.lines, activeTab.levels, activeTab.filterText, filterCaret, filterHistory)
            : { items: [], start: 0, end: 0, historyCount: 0 },
        [suggestOpen, activeTab.lines, activeTab.levels, activeTab.filterText, filterCaret, filterHistory],
      )

      /** 过滤词「确定」（回车/失焦）：记进当前会话的过滤历史（去重、最近使用排前）。 */
      const commitFilterHistory = () => {
        const text = activeTab.filterText.trim()
        if (!text) return
        setFilterHistory((previous) => {
          const next = addFilterHistory(previous, text)
          saveFilterHistory(sessionId, next)
          return next
        })
      }

      /** 收藏 / 取消收藏一条过滤词（保持下拉打开、不改当前输入）。 */
      const toggleFilterFavoriteItem = (text) => {
        setSuggestIndex(0)
        setFilterHistory((previous) => {
          const next = toggleFilterFavorite(previous, text)
          saveFilterHistory(sessionId, next)
          return next
        })
      }

      /** 从历史里删掉一条（收藏也一起删）。 */
      const removeFilterHistoryItem = (text) => {
        setSuggestIndex(0)
        setFilterHistory((previous) => {
          const next = removeFilterHistory(previous, text)
          saveFilterHistory(sessionId, next)
          return next
        })
      }

      /** 把选中的候选替换进过滤框：历史项整段替换，补全项替换当前 token。 */
      const applySuggestion = (item) => {
        if (!item) return
        const text = activeTab.filterText
        let next
        let caret
        if (item.replaceAll) {
          next = item.insert
          caret = next.length
        } else {
          const { start, end } = filterSuggestions
          next = text.slice(0, start) + item.insert + text.slice(end)
          caret = start + item.insert.length
        }
        patchTab(activeTab.id, { filterText: next })
        setSuggestOpen(false)
        setSuggestIndex(0)
        setFilterCaret(caret)
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            const input = filterInputRef.current
            if (!input) return
            input.focus()
            try {
              input.setSelectionRange(caret, caret)
            } catch (_error) {
              // 忽略
            }
          })
        }
      }

      /** 过滤框键盘操作：↑↓ 选候选，Enter/Tab 填入，Esc 收起。 */
      const handleFilterKeyDown = (event) => {
        const items = filterSuggestions.items
        if (items.length === 0) return
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          setSuggestIndex((value) => (value + 1) % items.length)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          setSuggestIndex((value) => (value - 1 + items.length) % items.length)
          return
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault()
          applySuggestion(items[Math.min(suggestIndex, items.length - 1)])
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          setSuggestOpen(false)
        }
      }

      // 列头宽度同步（DEV-028）：行宽只由「最宽的 message + 字号 + 列 + 表头显隐」决定。
      // 用签名门控：签名没变就不读 scrollWidth（读它会强制同步样式/布局，是渲染进程最大 JS 热点）。
      const headerWidthSignature = ReactLib.useMemo(
        () => logcatWidthSignature(filtered, fontSize, columns, showHeader),
        [filtered, fontSize, columns, showHeader],
      )
      ReactLib.useEffect(() => {
        if (!showHeader) {
          // 表头隐藏后再打开是新的 DOM 节点：清掉缓存，下次必须重新量、重新写 minWidth。
          headerWidthSigRef.current = ''
          headerWidthRef.current = -1
          return
        }
        if (headerWidthSigRef.current === headerWidthSignature) return
        headerWidthSigRef.current = headerWidthSignature
        syncHeaderWidth()
      }, [headerWidthSignature, showHeader])
      // 横向偏移跟随：只写 scrollLeft，不读宽度（每个合帧 / 滚动走这条轻量路径）。
      ReactLib.useEffect(() => {
        syncHeaderOffset()
      }, [filtered])

      // 跟随：新行到达时贴底。
      ReactLib.useEffect(() => {
        if (!activeTab.follow) return
        const element = listRef.current
        if (!element) return
        element.scrollTop = element.scrollHeight
        patchTab(activeTab.id, { scrollTop: element.scrollTop })
      }, [activeTab.follow, filtered.length, viewportHeight, activeTab.id, patchTab])

      // 「列」下拉收起：点面板外任意位置（或按 Esc）就关，不要一直挡着日志区。
      ReactLib.useEffect(() => {
        if (!columnsOpen) return undefined
        const closeIfOutside = (event) => {
          const wrapper = columnsRef.current
          const target = event.target
          if (wrapper && target instanceof Node && wrapper.contains(target)) return
          setColumnsOpen(false)
        }
        const closeOnEscape = (event) => {
          if (event.key === 'Escape') setColumnsOpen(false)
        }
        document.addEventListener('pointerdown', closeIfOutside, true)
        document.addEventListener('keydown', closeOnEscape, true)
        return () => {
          document.removeEventListener('pointerdown', closeIfOutside, true)
          document.removeEventListener('keydown', closeOnEscape, true)
        }
      }, [columnsOpen])

      ReactLib.useEffect(
        () => () => {
          if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
        },
        [],
      )

      /**
       * 面板内 Cmd/Ctrl + - 缩放日志字号（点击日志区后生效）。
       * Cmd+= / Cmd++ 放大，Cmd+- 缩小，范围 9–20。
       */
      const handleFontKey = (event) => {
        if (!(event.metaKey || event.ctrlKey)) return
        const key = String(event.key)
        if (key === '-' || key === '_') {
          event.preventDefault()
          event.stopPropagation()
          setFontSize((value) => Math.max(7, value - 1))
        } else if (key === '=' || key === '+') {
          event.preventDefault()
          event.stopPropagation()
          setFontSize((value) => Math.min(20, value + 1))
        }
      }

      /** 跟随并滚到底（Cmd/Ctrl + ↓）。 */
      const jumpToLatest = () => {
        patchTab(activeTab.id, { follow: true })
        const element = listRef.current
        if (element) element.scrollTop = element.scrollHeight
      }

      /**
       * 面板快捷键（都挂在面板根节点的 onKeyDownCapture 上，与日志列表同一层）：
       * Cmd/Ctrl+Delete 清空、Cmd/Ctrl+R 重置 logcat、Cmd/Ctrl+F 聚焦过滤框、
       * 空格暂停/继续、Cmd/Ctrl+↓ 跟随到最新。
       * 焦点在输入类元素上时放行（空格/删除/方向键要能正常编辑）；⌘F 例外，它就是用来定位过滤框的。
       */
      const handlePanelShortcut = (event) => {
        const target = event.target
        const tag = target && target.tagName
        const inField =
          tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)
        const key = String(event.key).toLowerCase()
        if (key === 'f' && (event.metaKey || event.ctrlKey)) {
          // 拦掉浏览器查找，把光标定位到过滤框（有内容时全选）。
          event.preventDefault()
          event.stopPropagation()
          focusFilter()
          return
        }
        if (inField) return
        if ((event.metaKey || event.ctrlKey) && key === 'r') {
          // 拦掉浏览器刷新，改成重启 logcat（对齐 AS 的 Restart logcat）。
          event.preventDefault()
          event.stopPropagation()
          resetLogcat()
          return
        }
        if ((event.metaKey || event.ctrlKey) && (event.key === 'Backspace' || event.key === 'Delete')) {
          event.preventDefault()
          event.stopPropagation()
          clearLogs()
          return
        }
        if (event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault()
          event.stopPropagation()
          togglePause()
          return
        }
        if ((event.metaKey || event.ctrlKey) && event.key === 'ArrowDown') {
          event.preventDefault()
          event.stopPropagation()
          jumpToLatest()
        }
      }

      /**
       * 面板内 Cmd/Ctrl+A：全选日志区内容，而不是整页（DSH 页面默认会全选整个界面）。
       * 焦点在输入类元素上时放行原生行为（选中输入内容）。
       */
      const handleSelectAll = (event) => {
        if (!(event.metaKey || event.ctrlKey) || String(event.key).toLowerCase() !== 'a') return
        const target = event.target
        const tag = target && target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return
        const list = listRef.current
        if (!list) return
        event.preventDefault()
        event.stopPropagation()
        const selection = typeof window !== 'undefined' ? window.getSelection() : null
        if (!selection) return
        const range = document.createRange()
        range.selectNodeContents(list)
        selection.removeAllRanges()
        selection.addRange(range)
      }

      /** 列头横向偏移跟随列表：只写 scrollLeft，不读任何布局（DEV-028）。 */
      const syncHeaderOffset = () => {
        const list = listRef.current
        const outer = headerOuterRef.current
        if (!list || !outer) return
        if (outer.scrollLeft !== list.scrollLeft) outer.scrollLeft = list.scrollLeft
      }

      /**
       * 重新量一次列表横向宽度并撑开列头 inner（DEV-028）。
       * 只在宽度签名变化或容器 resize 时调用；值没变不写 style。
       */
      const syncHeaderWidth = () => {
        const list = listRef.current
        const inner = headerInnerRef.current
        if (!list || !inner) return
        const width = Math.max(list.scrollWidth, list.clientWidth)
        if (width !== headerWidthRef.current) {
          headerWidthRef.current = width
          inner.style.minWidth = width + 'px'
        }
        syncHeaderOffset()
      }

      const handleScroll = () => {
        if (scrollRafRef.current) return
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = 0
          const element = listRef.current
          if (!element) return
          syncHeaderOffset()
          const top = element.scrollTop
          const patch = { scrollTop: top }
          // 跟随与滚动联动（和 AS/浏览器控制台一致）：
          // 往上翻离底 → 停止跟随；再翻回底部 → 自动恢复跟随。
          const nearBottom = top + element.clientHeight >= element.scrollHeight - rowHeight * 2
          if (followRef.current && !nearBottom) {
            patch.follow = false
          } else if (!followRef.current && nearBottom) {
            patch.follow = true
          }
          patchTab(activeTab.id, patch)
        })
      }

      const toggleLevel = (level) => {
        patchTab(activeTab.id, (tab) => {
          const next = new Set(tab.levels)
          if (next.has(level)) next.delete(level)
          else next.add(level)
          return { levels: next }
        })
      }

      const togglePause = () => patchTab(activeTab.id, (tab) => ({ paused: !tab.paused }))

      const createTab = () => {
        // 标题用「最小空闲编号」：删掉 Logcat 2 之后新建的标签补回 2，
        // 而不是继续往上加到 Logcat 4；重命名过的标签不占号。
        const used = new Set()
        for (const tab of tabs) {
          const matched = /^Logcat (\d+)$/.exec(String(tab.title || ''))
          if (matched) used.add(Number(matched[1]))
        }
        let number = 1
        while (used.has(number)) number += 1
        // id 只做内部 key，继续单调递增（复用 id 会让 React state / WS 串号）。
        const id = nextTabIdRef.current
        nextTabIdRef.current = id + 1
        const inherited = activeTab.serial
        const touched = !!inherited || activeTab.serialTouched
        const created = makeTab(id, inherited, touched)
        created.title = 'Logcat ' + number
        // 按编号插到对应位置：补回 3 号就排在 2 和 4 之间，而不是甩到最后。
        setTabs((previous) => {
          const next = previous.slice()
          let index = next.length
          for (let cursor = 0; cursor < next.length; cursor += 1) {
            const matched = /^Logcat (\d+)$/.exec(String(next[cursor].title || ''))
            if (matched && Number(matched[1]) > number) {
              index = cursor
              break
            }
          }
          next.splice(index, 0, created)
          return next
        })
        setActiveId(id)
      }

      const closeTab = (id) => {
        if (tabs.length <= 1) return
        const next = tabs.filter((tab) => tab.id !== id)
        setTabs(next)
        if (id === activeId) setActiveId(next[next.length - 1].id)
      }

      /** 清空：先 POST 服务端尾缓冲，再清本地（服务端失败也清本地并提示）。成功不弹提示。 */
      const clearLogs = async () => {
        if (activeTab.kind === 'reading') {
          patchTab(activeTab.id, { lines: [], pending: [], pendingCount: 0, dropped: 0, scrollTop: 0 })
          return
        }
        const sid = activeTab.streamId
        try {
          await requestJson(API + '/clear', {
            method: 'POST',
            body: JSON.stringify(sid ? { streamId: sid } : activeTab.serial ? { serial: activeTab.serial } : {}),
          })
        } catch (error) {
          patchTab(activeTab.id, { error: '服务端清空失败（已清空本地）：' + errorTextOf(error) })
        }
        patchTab(activeTab.id, { lines: [], pending: [], pendingCount: 0, dropped: 0, scrollTop: 0 })
      }

      /** 面板级短提示（清空这类一次性动作）。 */
      const showToast = (text) => {
        patchTab(activeTab.id, { hint: text })
        setTimeout(() => patchTab(activeTab.id, { hint: '' }), 4000)
      }

      /**
       * 重置 logcat（对齐 AS 的 Restart logcat）：清空面板与宿主尾缓冲，重启核并
       * 从设备缓冲**从头**重读（不带 --since）。
       * 与「重连」的区别：重连保留已有行、只续读；重置是清空后重新拉一遍。
       */
      const resetLogcat = async () => {
        if (activeTab.kind === 'reading') {
          showToast('阅读模式不支持刷新 logcat')
          return
        }
        // tab.serial 为空 = 交给服务端挑第一台；这时用 hello 里拿到的真实 serial，
        // 否则「设备掉线后没有活动 hub」时重置拿不到 serial，连 adb connect 都不会发。
        const target = activeTab.serial || activeTab.linkedSerial || ''
        try {
          const result = await requestJson(API + '/reset', {
            method: 'POST',
            body: JSON.stringify(target ? { serial: target } : {}),
          })
          const reset = Array.isArray(result?.reset) ? result.reset : []
          const connected = Array.isArray(result?.connected) ? result.connected : []
          const failedConnect = connected.filter((entry) => entry && entry.ok === false)
          // 宿主在 reset 里探到 adb server 卡死并自动 kill + start-server 时带这个标记。
          const adbRestarted = result?.adbRestarted === true
          // adb 仍在线时宿主跳过 adb connect（skipped）；「already connected」同样不算重新连接：
          // 避免每次刷新都误报「已重新连接 adb 设备」。
          const reconnected = connected.some(
            (entry) =>
              entry &&
              entry.ok !== false &&
              entry.skipped !== true &&
              !/already connected/i.test(String(entry.message || '')),
          )
          patchTab(activeTab.id, {
            error: failedConnect.length > 0
              ? '重置 logcat：' + (failedConnect[0].message || failedConnect[0].serial || 'adb connect 失败')
              : '',
            lines: [],
            pending: [],
            pendingCount: 0,
            dropped: 0,
            scrollTop: 0,
          })
          const connectedOk = connected.some((entry) => entry && entry.ok !== false)
          showToast(
            adbRestarted
              ? failedConnect.length > 0
                ? '已自动重启 adb server，但 adb connect 仍失败'
                : 'adb 无响应，已自动重启 adb server 并刷新 logcat'
              : reset.length > 0
                ? reconnected
                  ? '已重新连接 adb 设备，正在刷新 logcat'
                  : '已刷新 logcat：正在从设备缓冲重新读取'
                : connectedOk
                  ? reconnected
                    ? '已重新连接 adb 设备，正在重连日志流'
                    : '正在重连日志流'
                  : '已清空日志（当前没有活动流）',
          )
          await loadDevices()
          if (activeTab.conn !== 'open') setRetryTick((value) => value + 1)
        } catch (error) {
          patchTab(activeTab.id, { error: '刷新 logcat 失败：' + errorTextOf(error) })
        }
      }

      /** 弹窗固定宽度：参考用户给的设计稿（m07658，约 357px 宽，提示文案折成两行）。 */
      const CONNECT_DIALOG_WIDTH = 356

      /** 计算弹窗锚点：贴在设备下拉框正下方，宽度取固定值（不跟下拉框宽度走），右侧不超出面板。 */
      const placeConnectDialog = () => {
        const root = panelRootRef.current
        const select = deviceSelectRef.current
        if (!root || !select) return
        const rootRect = root.getBoundingClientRect()
        const selectRect = select.getBoundingClientRect()
        const left = Math.round(selectRect.left - rootRect.left)
        const maxWidth = Math.max(220, Math.round(rootRect.width - left - 8))
        setConnectAnchor({
          left,
          top: Math.round(selectRect.bottom - rootRect.top + 4),
          width: Math.min(CONNECT_DIALOG_WIDTH, maxWidth),
        })
      }

      /** 打开「通过 IP 连接」弹窗：清空上次错误，先定位到下拉框下方，再聚焦输入框（交给 effect）。 */
      const openConnectDialog = () => {
        setConnectError('')
        placeConnectDialog()
        setConnectOpen(true)
      }

      /** 关闭弹窗（连接进行中不允许关，避免请求回来后状态错位）。 */
      const closeConnectDialog = () => {
        if (connectBusy) return
        setConnectOpen(false)
        setConnectError('')
      }

      ReactLib.useEffect(() => {
        if (!connectOpen) return
        const input = connectInputRef.current
        if (input && typeof input.focus === 'function') {
          input.focus()
          if (typeof input.select === 'function') input.select()
        }
      }, [connectOpen])

      // 弹窗打开期间：窗口尺寸变化时重新贴住下拉框；点弹窗与下拉框之外关闭。
      ReactLib.useEffect(() => {
        if (!connectOpen) return undefined
        const onResize = () => placeConnectDialog()
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [connectOpen])

      ReactLib.useEffect(() => {
        if (!connectOpen) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (!(target instanceof Node)) return
          if (connectDialogRef.current && connectDialogRef.current.contains(target)) return
          if (deviceSelectRef.current && deviceSelectRef.current.contains(target)) return
          // 连接进行中不关闭，避免请求回来后状态错位。
          if (!connectBusy) closeConnectDialog()
        }
        document.addEventListener('mousedown', onPointerDown)
        return () => document.removeEventListener('mousedown', onPointerDown)
      }, [connectOpen, connectBusy])

      /**
       * 提交「通过 IP 连接」：POST /connect 让宿主执行 adb connect。
       * 成功后刷新设备列表并切到该设备（serial 就是 host:port），失败原样展示 adb 文案。
       */
      const submitConnect = async () => {
        if (connectBusy) return
        const address = connectAddress.trim()
        if (address.length === 0) {
          setConnectError('请输入设备地址，例如 192.168.3.9:5555')
          return
        }
        setConnectBusy(true)
        setConnectError('')
        try {
          const payload = await requestJson(API + '/connect', {
            method: 'POST',
            body: JSON.stringify({ address }),
          })
          const target =
            typeof payload?.address === 'string' && payload.address.length > 0
              ? payload.address
              : address
          try {
            if (typeof window !== 'undefined') window.localStorage.setItem(LAST_CONNECT_KEY, target)
          } catch (_error) {
            // localStorage 不可写时忽略；下次会话再预填不生效而已
          }
          setConnectOpen(false)
          showToast('已连接 ' + target + '，正在切换日志流')
          await loadDevices()
          // serial 变化会触发清空旧设备日志并重连（见 lastSerialRef effect）。
          patchTab(activeTab.id, { serial: target, serialTouched: true })
        } catch (error) {
          setConnectError('连接失败：' + errorTextOf(error))
        } finally {
          setConnectBusy(false)
        }
      }

      /** ⌘F：把光标定位到过滤框（不清空、不全选，光标落在文本末尾）。 */
      const focusFilter = () => {
        const input = filterInputRef.current
        if (!input) return
        input.focus()
        try {
          const end = input.value.length
          input.setSelectionRange(end, end)
        } catch (_error) {
          // 特殊 input 类型可能不支持 setSelectionRange，忽略
        }
      }

      // 下拉选项：设备快照 + hello 返回的 serial 兜底。
      // 快照可能滞后（刚 adb connect 回来时），但流已经连上，下拉不能再显示「无设备」。
      const deviceChoices = devices.slice()
      if (
        activeTab.linkedSerial &&
        !deviceChoices.some((device) => device && String(device.serial || '') === activeTab.linkedSerial)
      ) {
        deviceChoices.push({ serial: activeTab.linkedSerial, state: 'device', model: '' })
      }

      const range = windowRange(activeTab.scrollTop, viewportHeight, filtered.length, rowHeight, OVERSCAN)
      const selectedDevice =
        devices.find((device) => device && device.serial === activeTab.serial) || null
      // 状态点/文字反映的是「adb 设备」状态，而不是面板的日志流连接状态。
      const onlineDevice = devices.find((device) => device && device.state === 'device') || null
      const currentDevice = selectedDevice || onlineDevice
      // 设备（adb 快照）和日志流（WS）合成一个状态：两者一起变，
      // 不允许出现「设备在线但日志没连 / 日志连着但设备显示无设备」。
      const conn = activeTab.conn
      const deviceState = currentDevice ? currentDevice.state : ''
      let deviceStatusText
      let deviceDotColor
      if (activeTab.kind === 'reading') {
        deviceStatusText = '阅读模式 · ' + activeTab.lines.length + ' 行'
        deviceDotColor = C.sub
      } else if (!devicesReady) {
        deviceStatusText = '检测中…'
        deviceDotColor = C.faint
      } else if (conn === 'connecting') {
        deviceStatusText = '连接中…'
        deviceDotColor = C.warn
      } else if (conn === 'reconnecting') {
        deviceStatusText = '重连中…'
        deviceDotColor = C.warn
      } else if (deviceState === 'unauthorized') {
        deviceStatusText = '未授权'
        deviceDotColor = C.warn
      } else if (deviceState === 'offline') {
        deviceStatusText = '离线'
        deviceDotColor = C.error
      } else if (conn === 'open') {
        const idleMs = activeTab.lastLineAt ? Date.now() - activeTab.lastLineAt : 0
        deviceStatusText =
          idleMs > 5000 ? '在线 · 最后收行 ' + Math.round(idleMs / 1000) + 's 前' : '在线'
        deviceDotColor = C.success
      } else if (currentDevice) {
        deviceStatusText = '设备在线 · 日志未连接'
        deviceDotColor = C.warn
      } else if (conn === 'error' || conn === 'closed') {
        deviceStatusText = '无设备'
        deviceDotColor = C.error
      } else {
        deviceStatusText = '无设备'
        deviceDotColor = C.error
      }
      const adbText = adb
        ? adb.version
          ? 'adb ' + adb.version
          : 'adb 已发现'
        : devices.length > 0
          ? 'adb 信息未知'
          : ''
      /** 行尾摘要只放环境信息（连接/暂停状态由行1 的状态点与文字表达，避免重复）。 */
      const statusSummary = [adbText, devices.length > 0 ? devices.length + ' 台设备' : '']
        .filter(Boolean)
        .join(' · ')

      /** 标签重命名：空名回退默认「Logcat N」，最长 24 字符。 */
      const commitRename = (tab, value) => {
        const name = String(value === null || value === undefined ? '' : value).trim().slice(0, 24)
        patchTab(tab.id, { title: name || 'Logcat ' + tab.id })
        setRenamingId(null)
      }

      const tabButton = (tab) => {
        const isActive = tab.id === activeTab.id
        // 双击标签进入原地重命名（Enter 保存 / Esc 取消 / 失焦保存）。
        if (tab.id === renamingId) {
          return h('input', {
            key: 'tab-rename-' + tab.id,
            defaultValue: tab.title,
            autoFocus: true,
            onFocus: (event) => {
              const element = event.target
              try {
                element.setSelectionRange(element.value.length, element.value.length)
              } catch (_error) {
                // 非文本输入元素忽略
              }
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter') commitRename(tab, event.target.value)
              else if (event.key === 'Escape') setRenamingId(null)
            },
            onBlur: (event) => commitRename(tab, event.target.value),
            onClick: (event) => event.stopPropagation(),
            style: {
              width: 100,
              padding: '1px 6px',
              borderRadius: 6,
              border: '1px solid ' + C.accent,
              background: 'transparent',
              color: C.text,
              fontSize: 10.5,
              lineHeight: '15px',
              outline: 'none',
              boxSizing: 'border-box',
            },
          })
        }
        const isHover = hoverTabId === tab.id
        return h(
          'button',
          {
            type: 'button',
            key: 'tab-' + tab.id,
            title:
              tab.kind === 'reading'
                ? '阅读模式（只读）：' + tab.title + '（右键 / 双击重命名）'
                : tab.title + '（右键 / 双击重命名；拖拽可调整页签顺序）',
            // 页签拖拽排序（HTML5 drag）：开始拖时只为变淡/记录 id；换位由页签条容器的
            // onDragOver 按指针 x 计算插入位置并实时完成（左右拖动同一套逻辑，不依赖 drop 坐标）。
            draggable: true,
            'data-logcat-tab': '1',
            onDragStart: (event) => {
              dragTabRef.current = tab.id
              setDragTabId(tab.id)
              try {
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', String(tab.id))
              } catch (_error) {
                // 合成事件里没有 dataTransfer 时忽略
              }
            },
            onDragEnd: () => {
              dragTabRef.current = null
              setDragTabId(null)
            },
            onClick: () => setActiveId(tab.id),
            onDoubleClick: () => {
              setActiveId(tab.id)
              setRenamingId(tab.id)
            },
            // 右键直接进入原地重命名；用 capture 阶段抢在 DSH 全局右键菜单之前。
            onContextMenuCapture: (event) => {
              event.preventDefault()
              event.stopPropagation()
              setActiveId(tab.id)
              setRenamingId(tab.id)
            },
            onMouseEnter: () => setHoverTabId(tab.id),
            onMouseLeave: () => setHoverTabId((current) => (current === tab.id ? null : current)),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '3px 9px 2px',
              borderRadius: 0,
              border: 'none',
              // 选中用下划线高亮（不再用边框/底色）。
              borderBottom: '2px solid ' + (isActive ? C.accent : 'transparent'),
              background: 'transparent',
              color: isActive ? C.accent : isHover ? C.text : C.sub,
              fontSize: 10.5,
              lineHeight: '15px',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              outline: 'none',
              userSelect: 'none',
              opacity: dragTabId === tab.id ? 0.45 : 1,
            },
          },
          tab.kind === 'reading'
            ? h(
                'span',
                {
                  title: '阅读模式（只读）',
                  'aria-label': '阅读模式',
                  style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 },
                },
                IconReading(),
              )
            : null,
          h('span', null, tab.title),
          tabs.length > 1
            ? h(
                'span',
                {
                  title: '关闭此标签',
                  onClick: (event) => {
                    event.stopPropagation()
                    closeTab(tab.id)
                  },
                  style: { color: isActive ? C.accent : C.faint, cursor: 'pointer', padding: '0 1px' },
                },
                '×',
              )
            : null,
        )
      }

      /**
       * 复制日志文本时把被缩略的 Tag/Process 还原成原文：
       * 只处理被选区**完整覆盖**的缩略格（部分选中时保持用户选中的那段文本），
       * 再交给系统默认复制；还原失败（找不到）则不动原选中文本。
       */
      const handleCopy = (event) => {
        const selection = typeof window !== 'undefined' ? window.getSelection() : null
        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
        const list = listRef.current
        if (!list) return
        const range = selection.getRangeAt(0)
        if (!list.contains(range.commonAncestorContainer)) return
        const cells = []
        for (const el of list.querySelectorAll('[data-full]')) {
          const full = el.getAttribute('data-full')
          const shown = el.textContent
          const node = el.firstChild
          if (!full || !shown || shown === full || !node || node.nodeType !== 3) continue
          if (!range.intersectsNode(node)) continue
          const nodeRange = document.createRange()
          nodeRange.selectNodeContents(node)
          // 选区必须把整个格子包住；只选了一部分时按用户选中的文本复制。
          if (range.compareBoundaryPoints(Range.START_TO_START, nodeRange) > 0) continue
          if (range.compareBoundaryPoints(Range.END_TO_END, nodeRange) < 0) continue
          cells.push({ shown, full })
        }
        if (cells.length === 0) return
        const selectedText = selection.toString()
        const expanded = expandTruncatedCopyText(selectedText, cells)
        if (expanded === selectedText || !event.clipboardData) return
        event.clipboardData.setData('text/plain', expanded)
        event.preventDefault()
      }

      // 自定义 hover 提示：带 data-tip 的缩略格悬停 ~120ms 弹出完整原文；
      // 用事件委托（mouseover/mouseout 冒泡）只挂面板根，不增加每行监听器。
      const TIP_DELAY_MS = 120
      const clearTip = () => {
        if (tipTimerRef.current) {
          clearTimeout(tipTimerRef.current)
          tipTimerRef.current = 0
        }
        tipTargetRef.current = null
        setTip((prev) => (prev === null ? prev : null))
      }
      /** 只有显示不全的格子才提示：JS 中间省略（data-full 与显示文本不同）或 CSS 被裁（scrollWidth 溢出）。 */
      const tipTextFor = (element) => {
        // 工具按钮的提示文案直接来自 data-tool-tip（不做「显示不全才弹」的判定）。
        const toolTip = element.getAttribute('data-tool-tip')
        if (toolTip) return toolTip
        const shown = element.textContent || ''
        const full = element.getAttribute('data-full')
        if (full && full !== shown) return full
        return element.scrollWidth > element.clientWidth + 1 ? full || shown : ''
      }
      const showTipFor = (element) => {
        if (!element || !element.isConnected) return
        const text = tipTextFor(element)
        const root = panelRootRef.current
        if (!text || !root) return
        const rootRect = root.getBoundingClientRect()
        const cellRect = element.getBoundingClientRect()
        const anchorTop = Math.round(cellRect.top - rootRect.top)
        const bottom = Math.round(cellRect.bottom - rootRect.top + 4)
        if (element.hasAttribute('data-tool-tip')) {
          // 工具按钮提示：靠右排的按钮用 right 定位（锚在按钮右边缘、向左展开），不溢出面板右边缘；
          // 靠左的按钮（级别开关）改左对齐。注意：绝对定位元素设 left 后，可用宽度 = 容器宽 - left，
          // 所以右对齐不能用 left + translateX(-100%)（会被挤成一字一行），要走 right 属性。
          const space = Math.round(cellRect.right - rootRect.left)
          const alignRight = space >= 160
          const left = Math.max(0, Math.round(cellRect.left - rootRect.left))
          setTip({
            text,
            left: alignRight ? undefined : left,
            right: alignRight ? Math.round(rootRect.right - cellRect.right) : undefined,
            alignRight,
            maxWidth: alignRight
              ? Math.max(120, Math.min(320, space - 8))
              : Math.max(160, Math.min(320, Math.floor(rootRect.width - left - 8))),
            anchorTop,
            bottom,
            flipped: false,
          })
          return
        }
        const left = Math.max(0, Math.round(cellRect.left - rootRect.left))
        setTip({
          text,
          left,
          maxWidth: Math.max(160, Math.min(560, Math.floor(rootRect.width - left - 8))),
          anchorTop,
          bottom,
          flipped: false,
        })
      }
      const handleTipOver = (event) => {
        const target = event.target
        const element =
          target && typeof target.closest === 'function'
            ? target.closest('[data-cell-tip],[data-tool-tip]')
            : null
        if (!element) return
        // 缩略格提示仍限定在列表内；工具按钮提示在列表外。
        if (element.hasAttribute('data-cell-tip') && listRef.current && !listRef.current.contains(element)) return
        if (tipTargetRef.current === element) return
        if (tipTimerRef.current) {
          clearTimeout(tipTimerRef.current)
          tipTimerRef.current = 0
        }
        tipTargetRef.current = element
        setTip((prev) => (prev === null ? prev : null))
        tipTimerRef.current = setTimeout(() => {
          tipTimerRef.current = 0
          if (tipTargetRef.current !== element) return
          showTipFor(element)
        }, TIP_DELAY_MS)
      }
      const handleTipOut = (event) => {
        const element = tipTargetRef.current
        if (!element) return
        const related = event.relatedTarget
        if (related && element.contains(related)) return
        clearTip()
      }
      ReactLib.useEffect(() => {
        return () => {
          if (tipTimerRef.current) clearTimeout(tipTimerRef.current)
        }
      }, [])
      // 浮层渲染后若会溢出面板底部，就翻到格子上方并只调整一次。
      ReactLib.useEffect(() => {
        if (!tip || tip.flipped) return
        const element = tipElRef.current
        const root = panelRootRef.current
        if (!element || !root) return
        const rootHeight = root.getBoundingClientRect().height
        if (tip.bottom + element.offsetHeight > rootHeight - 2) {
          const above = Math.max(2, tip.anchorTop - element.offsetHeight - 4)
          if (above !== tip.bottom) setTip((prev) => (prev === tip ? { ...prev, bottom: above, flipped: true } : prev))
        }
      }, [tip])

      return h(
        'div',
        {
          ref: panelRootRef,
          onCopy: handleCopy,
          onMouseOver: handleTipOver,
          onMouseOut: handleTipOut,
          onMouseLeave: clearTip,
          onScrollCapture: clearTip,
          onKeyDownCapture: (event) => {
            handleSelectAll(event)
            handleFontKey(event)
            handlePanelShortcut(event)
          },
          style: {
            height: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: '8px 8px 6px',
            boxSizing: 'border-box',
            position: 'relative',
            color: C.text,
          },
        },
        // 工具按钮 hover 样式（scoped 到本面板）：只作用于 toolButton 生成的按钮。
        h('style', null, TOOL_BUTTON_HOVER_CSS),
        // 上报「本面板是否正在显示」给会话头按钮（选中态）：
        // better-sidebar 的 tab 外壳传 visible 布尔值；原生槽注入 useTabInfo 钩子。
        typeof props.visible === 'boolean'
          ? h(LogcatTabVisibility, { visible: props.visible, sessionId })
          : typeof props.useTabInfo === 'function'
            ? h(LogcatSlotTabVisibility, { useTabInfo: props.useTabInfo, sessionId })
            : null,
        // 标签栏：每个标签独立过滤；「+」紧跟在最后一个标签后面，一起横向滚动。
        h(
          'div',
          {
            ref: tabStripRef,
            // 拖拽换位：整个页签条都是 drop 区（页签、间隙、`+` 按钮、尾部空白都行），
            // 插入位置由指针 x 相对各页签中心点决定 → 向左/向右同一套规则、实时生效。
            onDragOver: (event) => {
              const dragId = dragTabRef.current
              if (dragId === null) return
              event.preventDefault()
              try {
                event.dataTransfer.dropEffect = 'move'
              } catch (_error) {
                // 忽略
              }
              const strip = tabStripRef.current
              if (!strip) return
              const buttons = strip.querySelectorAll('button[data-logcat-tab]')
              if (buttons.length !== tabs.length) return
              const centers = []
              for (let i = 0; i < buttons.length; i += 1) {
                const rect = buttons[i].getBoundingClientRect()
                centers.push(rect.left + rect.width / 2)
              }
              setTabs((previous) => moveTabToIndex(previous, dragId, tabInsertIndex(centers, event.clientX)))
            },
            onDrop: (event) => {
              if (dragTabRef.current === null) return
              event.preventDefault()
              dragTabRef.current = null
              setDragTabId(null)
            },
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              flex: '0 0 auto',
              overflowX: 'auto',
              overflowY: 'hidden',
            },
          },
          tabs.map(tabButton),
          h(
            'button',
            {
              type: 'button',
              title: '新建 Logcat 标签（继承当前设备）',
              onClick: createTab,
              style: {
                padding: '3px 9px 2px',
                borderRadius: 6,
                border: 'none',
                borderBottom: '2px solid transparent',
                background: 'transparent',
                color: C.sub,
                fontSize: 11,
                lineHeight: '15px',
                cursor: 'pointer',
                flex: '0 0 auto',
                outline: 'none',
              },
            },
            '+',
          ),
        ),
        // 工具行 1：连接状态 + 设备下拉 + 刷新（并成一行，省高度）
        // gap 与行2 保持一致，下拉框/输入框右缘才能对齐。
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4 } },
          h('span', {
            style: {
              width: 7,
              height: 7,
              display: 'inline-block',
              borderRadius: 4,
              background: deviceDotColor,
              flex: '0 0 auto',
            },
            title:
              '状态：' +
              deviceStatusText +
              (adbText ? ' · ' + adbText : '') +
              (activeTab.paused ? ' · 已暂停' : ''),
          }),
          h(
            'span',
            {
              style: {
                fontSize: 10,
                lineHeight: '14px',
                // 状态文字只表达 adb 设备状态，不随暂停/运行变色。
                color: C.sub,
                whiteSpace: 'nowrap',
                flex: '0 0 auto',
              },
            },
            deviceStatusText,
          ),
          h(
            'select',
            {
              ref: deviceSelectRef,
              value: activeTab.serial,
              disabled: devicesBusy || activeTab.kind === 'reading',
              title:
                activeTab.kind === 'reading'
                  ? '阅读模式（导入的日志文件）不会连接 adb 设备'
                  : '选择 adb 设备（设备列表会自动同步）',
              onChange: (event) => {
                const value = event.target.value
                if (value === CONNECT_OPTION) {
                  // 哨兵选项不是设备：恢复原选中项，再打开连接浮层。
                  event.target.value = activeTab.serial || ''
                  openConnectDialog()
                  return
                }
                patchTab(activeTab.id, { serial: value, serialTouched: true })
                if (connectOpen) closeConnectDialog()
              },
              style: selectStyle,
            },
            activeTab.kind === 'reading'
              ? h('option', { value: '' }, '阅读模式（导入文件）')
              : deviceChoices.length === 0
                ? h('option', { value: '' }, devicesReady ? '无设备' : '检测中…')
                : null,
            deviceChoices.map((device) =>
              h(
                'option',
                { key: String(device.serial || ''), value: String(device.serial || '') },
                deviceOptionLabel(device),
              ),
            ),
            h('option', { key: CONNECT_OPTION, value: CONNECT_OPTION }, '＋ 通过 IP 连接…'),
          ),
          toolButton(IconReset(), resetLogcat, {
            title: '刷新（⌃⌘R）：adb 在线时只刷新 logcat；adb 掉线时先重连 adb 再刷新',
          }),
        ),
        // 工具行 2：级别开关 + 文本过滤（每个标签各自独立）
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4 } },
          LEVELS.map((level) =>
            levelButton(level, activeTab.levels.has(level), () => toggleLevel(level)),
          ),
          h(
            'div',
            { style: { position: 'relative', flex: '1 1 90px', minWidth: 80 } },
            h('input', {
              ref: filterInputRef,
              value: activeTab.filterText,
              placeholder: '过滤（⌘F）：tag: / process: / message: / level: / pid:',
              title:
                '过滤：裸词匹配 Tag/进程/消息/PID；支持 tag: process: message: level: pid:（package:/app: 为旧别名），前缀 - 表示排除',
              onFocus: () => {
                setSuggestOpen(true)
                setSuggestIndex(0)
              },
              onBlur: () => {
                // 过滤「确定」：失焦时删除不命中行，用过滤结果覆盖 view。
                setFilterCommitTick((value) => value + 1)
                commitFilterHistory()
                // 延迟收起，先让候选项的 mousedown 落地
                setTimeout(() => setSuggestOpen(false), 120)
              },
              onKeyDown: (event) => {
                if (event.key === 'Enter' && !(suggestOpen && filterSuggestions.items.length > 0)) {
                  // 过滤「确定」：回车提交过滤结果并删除不命中行。
                  event.preventDefault()
                  setFilterCommitTick((value) => value + 1)
                  commitFilterHistory()
                  return
                }
                handleFilterKeyDown(event)
              },
              onClick: (event) => setFilterCaret(event.target.selectionStart || 0),
              onKeyUp: (event) => setFilterCaret(event.target.selectionStart || 0),
              onChange: (event) => {
                patchTab(activeTab.id, { filterText: event.target.value })
                setFilterCaret(event.target.selectionStart || 0)
                setSuggestIndex(0)
                setSuggestOpen(true)
              },
              style: { ...inputStyle, width: '100%', height: 24 },
            }),
            suggestOpen && filterSuggestions.items.length > 0
              ? h(
                  'div',
                  {
                    style: {
                      position: 'absolute',
                      left: 0,
                      right: 0,
                      top: 26,
                      zIndex: 40,
                      padding: 4,
                      borderRadius: 8,
                      border: '1px solid ' + C.border,
                      background: C.surface2,
                      boxShadow: '0 6px 20px rgba(0,0,0,0.18)',
                      maxHeight: 210,
                      overflowY: 'auto',
                    },
                  },
                  filterSuggestions.historyCount > 0
                    ? h(
                        'div',
                        {
                          key: 'history-header',
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            padding: '2px 6px 3px',
                            fontSize: 10,
                            lineHeight: '14px',
                            color: C.faint,
                          },
                        },
                        'Show History ' + filterSuggestions.historyCount,
                      )
                    : null,
                  filterSuggestions.items.map((item, index) => {
                    const historyItem = item.kind === 'history'
                    return h(
                      'div',
                      {
                        key: item.insert + ':' + index,
                        onMouseDown: (event) => {
                          event.preventDefault()
                          applySuggestion(item)
                        },
                        onMouseEnter: () => setSuggestIndex(index),
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '3px 6px',
                          borderRadius: 5,
                          cursor: 'pointer',
                          fontSize: 11,
                          lineHeight: '16px',
                          color: C.text,
                          background: index === suggestIndex ? C.surface : 'transparent',
                        },
                      },
                      historyItem
                        ? h(
                            'span',
                            {
                              role: 'button',
                              title: item.favorite ? '取消收藏' : '收藏到当前会话',
                              onMouseDown: (event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                toggleFilterFavoriteItem(item.insert)
                              },
                              style: {
                                flex: '0 0 auto',
                                width: 12,
                                textAlign: 'center',
                                fontSize: 12,
                                lineHeight: '16px',
                                color: item.favorite ? C.accent : C.faint,
                                cursor: 'pointer',
                              },
                            },
                            item.favorite ? '★' : '☆',
                          )
                        : null,
                      h(
                        'span',
                        {
                          style: {
                            flex: historyItem ? '0 1 auto' : '0 0 auto',
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontFamily: C.mono,
                          },
                        },
                        item.label,
                      ),
                      item.detail
                        ? h(
                            'span',
                            {
                              style: {
                                flex: '1 1 auto',
                                minWidth: 0,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                color: C.faint,
                                fontSize: 10.5,
                              },
                            },
                            item.detail,
                          )
                        : h('span', { style: { flex: '1 1 auto' } }),
                      item.count || historyItem
                        ? h(
                            'span',
                            { style: { flex: '0 0 auto', color: C.faint, fontSize: 10 } },
                            historyItem
                              ? item.count > 99
                                ? '99+'
                                : String(item.count) + ' 行'
                              : String(item.count) + ' 行',
                          )
                        : null,
                      historyItem
                        ? h(
                            'span',
                            {
                              role: 'button',
                              title: '从历史和收藏里删除',
                              onMouseDown: (event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                removeFilterHistoryItem(item.insert)
                              },
                              style: {
                                flex: '0 0 auto',
                                width: 12,
                                textAlign: 'center',
                                fontSize: 12,
                                lineHeight: '16px',
                                color: C.faint,
                                cursor: 'pointer',
                              },
                            },
                            '×',
                          )
                        : null,
                    )
                  }),
                )
              : null,
          ),
          h(
            'div',
            { ref: columnsRef, style: { position: 'relative', flex: '0 0 auto' } },
            toolButton(IconColumns(), () => setColumnsOpen((value) => !value), {
              active: columnsOpen,
              title: 'Columns: Time / PID-TID / Tag / App / Level / Message',
            }),
            columnsOpen
              ? h(
                  'div',
                  {
                    style: {
                      position: 'absolute',
                      right: 0,
                      top: 28,
                      zIndex: 30,
                      minWidth: 96,
                      padding: '6px 8px',
                      borderRadius: 8,
                      border: '1px solid ' + C.border,
                      background: C.surface2,
                      boxShadow: '0 6px 20px rgba(0,0,0,0.18)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 2,
                    },
                  },
                  h('span', {
                    key: 'col-sep',
                    style: { height: 1, background: C.border, margin: '4px 0' },
                  }),
                  h(
                    'label',
                    {
                      key: 'col-header',
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 11,
                        color: C.text,
                        cursor: 'pointer',
                        padding: '2px 0',
                        whiteSpace: 'nowrap',
                      },
                    },
                    h('input', {
                      type: 'checkbox',
                      checked: showHeader,
                      onChange: () => setShowHeader((value) => !value),
                    }),
                    'Show header',
                  ),
                  ['time', 'pid', 'tag', 'app', 'level'].map((key) => {
                    const label = COLUMN_LABELS.find((col) => col.key === key)
                    return h(
                      'label',
                      {
                        key: 'col-' + key,
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 11,
                          color: C.text,
                          cursor: 'pointer',
                          padding: '2px 0',
                          whiteSpace: 'nowrap',
                        },
                      },
                      h('input', {
                        type: 'checkbox',
                        checked: columns[key] !== false,
                        onChange: () =>
                          setColumns((previous) => ({ ...previous, [key]: previous[key] === false })),
                      }),
                      label ? label.text : key,
                    )
                  }),
                )
              : null,
          ),
        ),
        // 工具行 3：状态摘要（左）+ 暂停 / 跟随 / 清空 / 重置（右，右缘与上一行「列」按钮对齐）
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 5 } },
          h(
            'span',
            {
              style: {
                fontSize: 9.5,
                color: C.faint,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                minWidth: 0,
                flex: '0 1 auto',
              },
              title: statusSummary,
            },
            statusSummary,
          ),
          h('span', { style: { flex: '1 1 auto' } }),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 4, flex: '0 0 auto' } },
            toolButton(activeTab.paused ? IconPlay() : IconPause(), togglePause, {
              active: activeTab.paused,
              filled: true,
              title: activeTab.paused ? '继续（空格）' : '暂停视图刷新（空格）',
            }),
            toolButton(IconFollow(), () => patchTab(activeTab.id, { follow: !activeTab.follow }), {
              active: activeTab.follow,
              filled: true,
              title: activeTab.follow
                ? '跟随：自动滚到底（⌘↓）'
                : '跟随已关：点按钮或滚到底部恢复（⌘↓）',
            }),
            toolButton(IconImport(), () => {
              if (importInputRef.current) importInputRef.current.click()
            }, { title: '导入日志文件：新开一个只读的阅读模式标签' }),
            toolButton(IconExport(), exportLogView, { title: '导出当前过滤视图为 .log 文件' }),
            h('input', {
              ref: importInputRef,
              type: 'file',
              accept: '.log,.txt,text/*',
              style: { display: 'none' },
              onChange: handleImportChange,
            }),
            toolButton(IconClear(), clearLogs, { title: '清空面板与服务端尾缓冲（⌘⌫）' }),
          ),
        ),
        devicesError
          ? h('div', { style: { fontSize: 10.5, color: C.error, lineHeight: '15px' } }, devicesError)
          : null,
        activeTab.error
          ? h('div', { style: { fontSize: 10.5, color: C.error, lineHeight: '15px' } }, activeTab.error)
          : null,
        activeTab.hint
          ? h('div', { style: { fontSize: 10.5, color: C.sub, lineHeight: '15px' } }, activeTab.hint)
          : null,
        // 日志表头（默认隐藏，可在「列」里打开）
        showHeader
          ? LogHeader({ outerRef: headerOuterRef, innerRef: headerInnerRef, columns, fontSize })
          : null,
        // 虚拟列表（只渲染当前标签；其它标签的数据仍在后台累积）
        h(
          'div',
          {
            ref: listRef,
            tabIndex: 0,
            onScroll: handleScroll,
            // 聚焦是为了 Cmd+A 全选日志，不需要浏览器默认的焦点黑边。
            onFocus: (event) => {
              event.currentTarget.style.outline = 'none'
            },
            style: {
              flex: '1 1 auto',
              minHeight: 60,
              position: 'relative',
              overflowY: 'auto',
              overflowX: 'auto',
              outline: 'none',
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
                activeTab.lines.length === 0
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
                      top: (range.start + index) * rowHeight,
                      columns,
                      fontSize,
                      rowHeight,
                    }),
                  ),
              ),
        ),
        // 每个标签一个后台数据通道（非激活标签也收日志）。
        tabs
          .filter((tab) => tab.kind !== 'reading')
          .map((tab) =>
          h(TabStream, {
            key: 'stream-' + tab.id,
            tab,
            devicesReady,
            retryTick,
            onPatch: (patch) => patchTab(tab.id, patch),
            onStreamReady: () => refreshDevices(1500),
          }),
        ),
        // 「通过 IP 连接」浮层：贴在设备下拉框正下方、固定宽度（不跟下拉框变宽）；Esc 关闭、Enter 提交。
        // 没有遮罩：点下拉框或浮层之外（document mousedown）关闭。
        connectOpen && connectAnchor
          ? h(
              'div',
              {
                ref: connectDialogRef,
                role: 'dialog',
                'aria-label': '连接 ADB 设备',
                onClick: (event) => event.stopPropagation(),
                onKeyDown: (event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation()
                    closeConnectDialog()
                    return
                  }
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    submitConnect()
                  }
                },
                style: {
                  position: 'absolute',
                  left: connectAnchor.left,
                  top: connectAnchor.top,
                  width: connectAnchor.width,
                  zIndex: 70,
                  background: C.surface2,
                  border: '1px solid ' + C.border,
                  borderRadius: 10,
                  boxShadow: '0 6px 24px rgba(0, 0, 0, 0.28)',
                  padding: 12,
                  boxSizing: 'border-box',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                },
              },
                h('div', { style: { fontSize: 13, fontWeight: 600 } }, '连接 ADB 设备'),
                h(
                  'div',
                  { style: { fontSize: 11, color: C.sub, marginBottom: 4 } },
                  '输入设备的 IP 地址，走 adb connect 接入',
                ),
                h('div', { style: { fontSize: 11, color: C.sub } }, '设备地址'),
                h('input', {
                  ref: connectInputRef,
                  value: connectAddress,
                  placeholder: '192.168.3.102:5555',
                  spellCheck: false,
                  autoComplete: 'off',
                  disabled: connectBusy,
                  onChange: (event) => setConnectAddress(event.target.value),
                  style: {
                    ...inputStyle,
                    width: '100%',
                    height: 30,
                    fontSize: 12.5,
                    fontFamily: C.mono,
                  },
                }),
                h(
                  'div',
                  { style: { fontSize: 10.5, color: C.sub, lineHeight: '15px', marginTop: 2 } },
                  '手机与电脑需在同一局域网；USB 连过可先 adb tcpip 5555，或手机打开「无线调试」。省略端口时默认 5555。',
                ),
                connectError
                  ? h(
                      'div',
                      {
                        style: {
                          marginTop: 4,
                          padding: '5px 8px',
                          borderRadius: 6,
                          border: '1px solid ' + C.border,
                          background: C.surface,
                          color: C.error,
                          fontSize: 10.5,
                          lineHeight: '15px',
                          fontFamily: C.mono,
                          wordBreak: 'break-all',
                        },
                      },
                      connectError,
                    )
                  : null,
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      justifyContent: 'flex-end',
                      gap: 8,
                      marginTop: 8,
                    },
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: closeConnectDialog,
                      disabled: connectBusy,
                      style: {
                        padding: '4px 12px',
                        borderRadius: 7,
                        border: '1px solid ' + C.border,
                        background: 'transparent',
                        color: C.text,
                        fontSize: 11.5,
                        lineHeight: '17px',
                        cursor: connectBusy ? 'not-allowed' : 'pointer',
                        opacity: connectBusy ? 0.5 : 1,
                      },
                    },
                    '取消',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: submitConnect,
                      disabled: connectBusy,
                      style: {
                        padding: '4px 12px',
                        borderRadius: 7,
                        border: '1px solid ' + C.accent,
                        background: C.accent,
                        // 品牌色在暗色主题是近白（#f9fafb）、亮色主题是近黑（#0f1115），
                        // 文字取反色才能保证对比度，不能固定白字。
                        color: 'light-dark(#f9fafb, #0f1115)',
                        fontWeight: 500,
                        fontSize: 11.5,
                        lineHeight: '17px',
                        cursor: connectBusy ? 'not-allowed' : 'pointer',
                        opacity: connectBusy ? 0.6 : 1,
                      },
                    },
                    connectBusy ? '连接中…' : '连接',
                  ),
                ),
            )
          : null,
        // hover 提示浮层：在面板内绝对定位（pointerEvents none，不挡鼠标），带阴影，样式跟随主题。
        tip
          ? h(
              'div',
              {
                ref: tipElRef,
                role: 'tooltip',
                style: {
                  position: 'absolute',
                  left: tip.left,
                  right: tip.right,
                  top: tip.bottom,
                  maxWidth: tip.maxWidth,
                  zIndex: 80,
                  pointerEvents: 'none',
                  background: C.surface2,
                  border: '1px solid ' + C.border,
                  borderRadius: 6,
                  boxShadow: '0 6px 16px rgba(0, 0, 0, 0.28)',
                  padding: '4px 8px',
                  fontSize: 11,
                  lineHeight: '16px',
                  color: C.text,
                  fontFamily: C.mono,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                },
              },
              tip.text,
            )
          : null,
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
                // 与会话头按钮同一套紧视窗图形：better-sidebar 给页签图标传 16，画出来正好也是 16 宽。
                icon: (size) => LogcatHeaderCatIcon(size),
                single: true,
                component: (tabProps) => h(LogcatPanel, tabProps),
              })
              // 会话头 utilities 的 Logcat 图标按钮（与工作流插件的按钮同一行；点击打开右侧栏 Logcat 页签）
              const endHeader = ctx.slots.inject('conversation.session.header.utilities', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.session.header.utilities',
                    id: 'dsh-logcat-open',
                    priority: 2,
                    inject: (sessionId) => ({ sessionId }),
                  },
                  (props) => h(LogcatHeaderButton, { better: better, sessionId: props && props.sessionId }),
                ),
              )
              return () => {
                try {
                  endHeader()
                } catch (_error) {
                  // 重复卸载忽略
                }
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
    exports.LogcatHeaderButton = LogcatHeaderButton
    exports.LogcatTabVisibility = LogcatTabVisibility
    exports.LogcatSlotTabVisibility = LogcatSlotTabVisibility
    exports.isLogcatTabVisible = isLogcatTabVisible
    exports.setLogcatPanelVisible = setLogcatPanelVisible
    exports.formatLine = formatLine
    exports.formatMeta = formatMeta
    exports.applyFilter = applyFilter
    exports.createViewStore = createViewStore
    exports.expandTruncatedCopyText = expandTruncatedCopyText
    exports.estimateLineBytes = estimateLineBytes
    exports.filterIsActive = filterIsActive
    exports.VIEW_BUDGET_BYTES = VIEW_BUDGET_BYTES
    exports.parseLogcatQuery = parseLogcatQuery
    exports.buildFilterSuggestions = buildFilterSuggestions
    exports.FILTER_HISTORY_PREFIX = FILTER_HISTORY_PREFIX
    exports.FILTER_HISTORY_MAX = FILTER_HISTORY_MAX
    exports.normalizeFilterHistory = normalizeFilterHistory
    exports.loadFilterHistory = loadFilterHistory
    exports.saveFilterHistory = saveFilterHistory
    exports.addFilterHistory = addFilterHistory
    exports.toggleFilterFavorite = toggleFilterFavorite
    exports.removeFilterHistory = removeFilterHistory
    exports.buildFilterDropdown = buildFilterDropdown
    exports.windowRange = windowRange
    exports.truncateLines = truncateLines
    exports.trimLinesToBytes = trimLinesToBytes
    exports.colWidths = colWidths
    exports.createAudit = createAudit
    exports.nextBackoff = nextBackoff
    exports.createPausedBuffer = createPausedBuffer
    exports.createFrameCoalescer = createFrameCoalescer
    exports.subscribeSharedStream = subscribeSharedStream
    exports.buildStreamUrl = buildStreamUrl
    exports.normalizeLevel = normalizeLevel
    exports.levelForFilter = levelForFilter
    exports.requestJson = requestJson
    exports.fetchDevices = fetchDevices
    exports.parseImportedLog = parseImportedLog
    exports.trimImportedLines = trimImportedLines
    exports.withAutoSerial = withAutoSerial
    exports.tabInsertIndex = tabInsertIndex
    exports.moveTabToIndex = moveTabToIndex
    exports.filterRestoredTabs = filterRestoredTabs
    exports.loadSavedPanelState = loadSavedPanelState
    exports.logcatWidthSignature = logcatWidthSignature
    return module.exports
  },
})

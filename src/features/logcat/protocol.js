/**
 * Sidecar 契约 v1 的帧与行映射（纯函数，无 I/O）。
 *
 * Rust 核的 `stream` 模式输出的是「一行一条日志」的 NDJSON（见
 * `crates/logcat-core/src/main.rs` 的 parse_line / stream），而面板契约 §3.1 要的是
 * 批量 `lines` 帧。宿主在这里把核的行对象映射成契约行，并把批量/尾缓冲的常量集中一处，
 * 让 `stream.js` 只做组装、`lib/index.js` 只做接线。
 */

/** hello.contract 的固定值（契约 §7）。 */
export const CONTRACT_VERSION = 'v1'

/** 宿主尾缓冲上限（契约 §5：backfill 最近 ≤2000 行）。 */
export const MAX_TAIL_LINES = 2000

/** 单帧行数上限（契约 §3.1：单帧上限 1000 行）。 */
export const MAX_FRAME_LINES = 1000

/** 批量 flush 节奏：~50ms 或累计 500 行（契约 §3.1）。 */
export const FLUSH_INTERVAL_MS = 50
export const FLUSH_LINES = 500

/** 慢消费者阈值（契约 §5：bufferedAmount > 4MB 丢帧并累加 dropped）。 */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024

const pad = (value, width = 2) => String(value).padStart(width, '0')

/**
 * threadtime 形态的时间戳（`MM-DD HH:MM:SS.mmm`，本地时间，不做时区换算）。
 * 只用于核给出 `raw` 行（没有解析出时间戳）时补一个可显示的 `t`。
 * @param {Date} date
 * @returns {string}
 */
export function formatThreadTime(date) {
  return (
    `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.` +
    `${pad(date.getMilliseconds(), 3)}`
  )
}

/** 核的 level 名称 → 契约 §3.1 的单字符。 */
const LEVEL_LETTERS = {
  verbose: 'V',
  debug: 'D',
  info: 'I',
  warn: 'W',
  warning: 'W',
  error: 'E',
  fatal: 'F',
  assert: 'A',
  silent: 'S',
  unknown: 'I',
}

const LEVEL_CHARS = new Set(['V', 'D', 'I', 'W', 'E', 'F', 'S', 'A'])

/**
 * 把核的 level（名称或已映射的单字符）统一成契约允许的字母。
 * 未知值退化为 `I`：宁可显示也不丢行（契约只增不改字段）。
 * @param {unknown} level
 * @returns {string}
 */
export function levelLetter(level) {
  if (typeof level === 'number') return 'I'
  if (typeof level !== 'string') return 'I'
  if (level.length === 1 && LEVEL_CHARS.has(level.toUpperCase())) return level.toUpperCase()
  return LEVEL_LETTERS[level.toLowerCase()] ?? 'I'
}

/**
 * 核行 → 契约 §3.1 行。
 *
 * 核的两种输出：
 *   - `{id,time,pid,tid,level,tag,msg}`：threadtime 解析成功的行；
 *   - `{id,level:"unknown",raw}`：没匹配 threadtime 的兜底行（没有 pid/tid/时间）。
 * 兜底行没有结构化字段，用当前时间、0 pid/tid 和 `logcat-core` 标签占位，
 * 保证面板拿到的一行始终有 `t/pid/tid/level/tag/msg` 六个字段。
 *
 * @param {Record<string, unknown>} coreLine 核输出的一行对象
 * @param {Date} [now] 兜底行使用的时间
 * @returns {{ t: string, pid: number, tid: number, level: string, tag: string, msg: string }}
 */
export function toContractLine(coreLine, now = new Date()) {
  const line = coreLine ?? {}
  if (typeof line.raw === 'string') {
    return {
      t: formatThreadTime(now),
      pid: 0,
      tid: 0,
      level: 'I',
      tag: 'logcat-core',
      msg: line.raw,
    }
  }
  return {
    t:
      typeof line.time === 'string'
        ? line.time
        : typeof line.t === 'string'
          ? line.t
          : formatThreadTime(now),
    pid: Number.isInteger(line.pid) ? line.pid : 0,
    tid: Number.isInteger(line.tid) ? line.tid : 0,
    level: levelLetter(line.level),
    tag: typeof line.tag === 'string' ? line.tag : '',
    // 核按设备进程表补的应用包名/进程名（可选字段，契约只增不改）。
    app: typeof line.app === 'string' ? line.app : '',
    msg: typeof line.msg === 'string' ? line.msg : '',
  }
}

/**
 * 解析核 stdout 的一行 NDJSON；非法行返回 null 由调用方记日志后忽略。
 * @param {string} text
 * @returns {Record<string, unknown> | null}
 */
export function parseCoreLine(text) {
  const source = String(text).trim()
  if (!source) return null
  try {
    const parsed = JSON.parse(source)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

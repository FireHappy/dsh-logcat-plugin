/**
 * 日志流宿主侧适配：spawn `logcat-core stream --serial <S>`，把核的逐行 NDJSON
 * 组装成契约 §3.1 的批量 `lines` 帧，并维护宿主尾缓冲（≤2000 行）与 seq。
 *
 * 一条 hub = 一个 serial 的流（串行化单例由 lib/index.js 的 Map 保证）：
 *   - 第一个 WS 订阅者出现时 spawn 核（懒启动，面板没连就不占 adb）；
 *   - 新订阅者先收 hello（contract/streamId/latestSeq/backfill），再收 lines；
 *   - `clear()` 只清宿主尾缓冲并广播 `cleared`，不 spawn `logcat-core clear`（不动设备）；
 *   - `stop()` 杀子进程、清定时器；dispose 由 lib/index.js 的 fiber effect 调。
 *
 * 本模块不处理 HTTP/WebSocket 升级与鉴权，只面对 `ws` 形状的对象（send/on/off/readyState）。
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { createInterface } from 'node:readline'

import {
  CONTRACT_VERSION,
  FLUSH_INTERVAL_MS,
  FLUSH_LINES,
  MAX_BUFFERED_BYTES,
  MAX_FRAME_LINES,
  MAX_TAIL_LINES,
  parseCoreLine,
  toContractLine,
} from './protocol.js'

/**
 * @typedef {object} StreamHub
 * @property {(ws: object) => () => void} subscribe 挂一个新 WS 订阅者，返回取消函数
 * @property {(ws: object) => void} unsubscribe 移除订阅者（清理 message 监听）
 * @property {() => boolean} clear 清宿主尾缓冲并广播 cleared
 * @property {() => boolean} restart 手动重连：杀核并立即重启（保留 tail 续读）
 * @property {() => boolean} reset 重置：清尾缓冲后杀核重启（不带 --since，从头重读）
 * @property {() => void} stop 杀子进程并清定时器（幂等）
 * @property {() => {streamId: string, serial: string, state: string, seq: number, subscribers: number}} stats
 */

/**
 * @param {{
 *   spawnImpl?: typeof import('node:child_process').spawn,
 *   corePath: string,
 *   serial: string,
 *   streamId?: string,
 *   logger?: { info?: Function, warn?: Function, error?: Function },
 *   now?: () => Date,
 *   flushMs?: number,
 *   flushLines?: number,
 *   maxFrameLines?: number,
 *   tailLimit?: number,
 *   maxBufferedBytes?: number,
 * }} options
 * @returns {StreamHub}
 */
export function createStreamHub(options) {
  const {
    spawnImpl = nodeSpawn,
    corePath,
    serial,
    streamId = 's1',
    logger,
    now = () => new Date(),
    flushMs = FLUSH_INTERVAL_MS,
    flushLines = FLUSH_LINES,
    maxFrameLines = MAX_FRAME_LINES,
    tailLimit = MAX_TAIL_LINES,
    maxBufferedBytes = MAX_BUFFERED_BYTES,
  } = options ?? {}

  /** @type {Set<object>} */
  const subscribers = new Set()
  /** @type {Map<object, (data: unknown, isBinary?: boolean) => void>} */
  const messageHandlers = new Map()

  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null
  /** @type {import('node:readline').Interface | null} */
  let reader = null
  /** @type {NodeJS.Timeout | null} */
  let flushTimer = null

  /** 待 flush 的契约行（按到达顺序）。 */
  let pending = []
  /** 宿主尾缓冲：最近 ≤tailLimit 行，供 hello.backfill 使用。 */
  let tail = []
  /** 该流内最后一行序号，从 1 开始（契约 §3.1）。 */
  let seq = 0
  /** 宿主因背压累计丢弃的行数（契约 §3.1 的 dropped，累计值）。 */
  let dropped = 0
  /** idle | connecting | streaming | stopped | error */
  let state = 'idle'
  /** 核意外退出后的静默重启计时器与连续失败次数。 */
  let restartTimer = null
  let restartDelay = 1000
  let consecutiveFailures = 0
  /** 静默重启上限：超过后广播错误，交给面板重连兜底。 */
  const MAX_SILENT_RESTARTS = 8
  /** 看门狗：超过该时长没有新日志就重启核（adb 连接卡死的自愈）。 */
  const WATCHDOG_IDLE_MS = 30_000
  const WATCHDOG_TICK_MS = 10_000
  let watchdogTimer = null
  let lastIngestAt = 0
  /** 诊断用：核心重启次数、从 stdout 读到的字节数、最近一行到达时间。 */
  let restarts = 0
  let bytesRead = 0
  let linesRead = 0
  let lastLineAt = 0

  const log = (level, message) => {
    try {
      logger?.[level]?.(message)
    } catch {
      // 日志失败不影响数据通道
    }
  }

  /** @param {object} ws @param {unknown} frame */
  function send(ws, frame) {
    // 1 === WebSocket.OPEN（数值避免依赖 ws 实例常量，mock 也能用）
    if (ws?.readyState !== 1 || typeof ws.send !== 'function') return false
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  /** @param {unknown} frame */
  function broadcast(frame) {
    for (const ws of subscribers) send(ws, frame)
  }

  /**
   * 杀掉核及其 adb 子进程。
   *
   * 核以 `detached: true` 启动，自成进程组；对它发负 pid 信号会同时结束
   * `adb logcat` 子进程。不这么做的话核被 SIGTERM 终止时 adb 会变孤儿，
   * 孤儿持续占用设备端日志读取器，累积后新连接就收不到数据（面板「一直断」）。
   */
  function killCoreTree(proc, signal) {
    if (!proc) return false
    if (typeof proc.pid === 'number' && proc.pid > 0) {
      try {
        process.kill(-proc.pid, signal)
        return true
      } catch {
        // 进程组不存在（或平台不支持负 pid）：退回单进程
      }
    }
    try {
      proc.kill?.(signal)
      return true
    } catch {
      return false
    }
  }

  function trimTail() {
    if (tail.length > tailLimit) tail = tail.slice(tail.length - tailLimit)
  }

  /**
   * 把待发队列按单帧上限切块后 flush。
   * 每次 flush 可能发出多帧（突发大量行时），每帧 seq 是该帧最后一行的序号。
   */
  function flush() {
    if (pending.length === 0) return
    while (pending.length > 0) {
      const chunk = pending.splice(0, maxFrameLines)
      tail.push(...chunk)
      trimTail()
      // 该帧最后一行的序号 = 已收总行数 - 尚未 flush 的行数（多帧 flush 时逐帧推进）。
      const frameSeq = seq - pending.length
      let anySkipped = false
      for (const ws of subscribers) {
        if (ws?.readyState !== 1) continue
        if (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > maxBufferedBytes) {
          // 慢消费者：跳过本帧，累计 dropped（下一帧带出）。
          anySkipped = true
          continue
        }
        send(ws, { type: 'lines', streamId, seq: frameSeq, lines: chunk, dropped })
      }
      if (anySkipped) dropped += chunk.length
    }
  }

  function ensureFlushTimer() {
    if (flushTimer !== null) return
    flushTimer = setInterval(flush, flushMs)
    flushTimer.unref?.()
  }

  function clearFlushTimer() {
    if (flushTimer === null) return
    clearInterval(flushTimer)
    flushTimer = null
  }

  /**
   * 看门狗：adb 连接卡死时（进程活着但不再输出）主动重启核。
   * 设备长时间安静也会触发一次重连（下次 adb logcat 会带出历史缓冲），属可接受的代价。
   */
  function ensureWatchdog() {
    if (watchdogTimer !== null) return
    if (lastIngestAt === 0) lastIngestAt = Date.now()
    watchdogTimer = setInterval(() => {
      if (state !== 'streaming' || child === null) return
      if (Date.now() - lastIngestAt < WATCHDOG_IDLE_MS) return
      log('warn', `logcat-core[${serial}]: no log output for ${WATCHDOG_IDLE_MS}ms; restarting stream`)
      lastIngestAt = Date.now()
      killCoreTree(child, 'SIGTERM')
    }, WATCHDOG_TICK_MS)
    watchdogTimer.unref?.()
  }

  function clearWatchdog() {
    if (watchdogTimer === null) return
    clearInterval(watchdogTimer)
    watchdogTimer = null
  }

  /** @param {string} line */
  function ingest(line) {
    // 收到任何行 = 流已恢复健康：重置连续失败计数与重启退避。
    consecutiveFailures = 0
    restartDelay = 1000
    lastIngestAt = Date.now()
    lastLineAt = lastIngestAt
    linesRead += 1
    const parsed = parseCoreLine(line)
    if (parsed === null) {
      log('warn', `dsh-logcat-plugin: ignoring malformed logcat-core line: ${String(line).slice(0, 200)}`)
      return
    }
    if (parsed.type === 'error') {
      // 核的 error 帧（契约 §3.4）原样转发并补 streamId。
      broadcast({
        type: 'error',
        code: typeof parsed.code === 'string' ? parsed.code : 'unexpected_eof',
        message: typeof parsed.message === 'string' ? parsed.message : 'logcat-core error',
        streamId,
      })
      state = 'error'
      return
    }
    if (parsed.type === 'lines' && Array.isArray(parsed.lines)) {
      // 兼容核未来直接按契约 §3.1 批量输出的情况。
      for (const line of parsed.lines) {
        seq += 1
        pending.push(toContractLine(line, now()))
      }
    } else {
      seq += 1
      pending.push(toContractLine(parsed, now()))
    }
    if (pending.length >= flushLines) flush()
  }

  /** 懒启动核；重复调用幂等。 */
  function start() {
    if (child !== null || state === 'stopped') return
    state = 'connecting'
    let spawned
    try {
      // 契约 §1：不用 shell；stderr 是诊断，宿主只记日志不解析。
      const args = ['stream', '--serial', serial]
      // 断点续读：核重启时从宿主最后收到的日志时间续读，避免设备历史行重复灌入。
      const last = tail.length > 0 ? tail[tail.length - 1] : null
      if (last && typeof last.t === 'string' && last.t.length > 0) {
        args.push('--since', last.t)
      }
      spawned = spawnImpl(corePath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        // 独立进程组：核退出/被杀时可以按负 pid 连带结束 adb 子进程。
        detached: true,
      })
    } catch (error) {
      state = 'error'
      broadcast({
        type: 'error',
        code: 'adb_start_failed',
        message: error instanceof Error ? error.message : String(error),
        streamId,
      })
      return
    }

    child = spawned
    restarts += 1
    restartDelay = 1000
    const thisChild = spawned
    let thisReader = null
    spawned.stderr?.on?.('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (text) log('warn', `logcat-core[${serial}]: ${text}`)
    })
    spawned.on?.('error', (error) => {
      // 旧核的迟到事件不能影响当前核（否则会把新核的 reader/child 搞乱）。
      if (child !== thisChild) return
      // spawn 失败（如二进制缺失）不保证触发 close，这里兜底。
      state = 'error'
      broadcast({
        type: 'error',
        code: 'adb_start_failed',
        message: error instanceof Error ? error.message : String(error),
        streamId,
      })
    })
    spawned.on?.('close', (code, signal) => {
      // 旧核的迟到 close：此时 child 已指向新核，直接忽略，绝不能 close 新核的 reader。
      if (child !== thisChild) return
      // stop() 主动杀的进程不当作异常。
      if (state === 'stopped') return
      flush()
      clearFlushTimer()
      thisReader?.close?.()
      if (reader === thisReader) reader = null
      child = null
      // 正常退出（adb 自己结束）且没人订阅：停流即可。
      if (code === 0 && subscribers.size === 0) {
        state = 'stopped'
        return
      }

      // 核退出（设备掉线/重启、adb 被 kill、被看门狗重启等）：只要还有订阅者，
      // 就在后台静默重启核——WS 不断、面板无感；连续失败超过上限才广播错误兜底。
      state = 'error'
      if (subscribers.size === 0) {
        state = 'stopped'
        return
      }
      consecutiveFailures += 1
      if (consecutiveFailures <= MAX_SILENT_RESTARTS) {
        scheduleRestart()
        return
      }
      broadcast({
        type: 'error',
        code: 'unexpected_eof',
        message: `logcat-core kept exiting${signal ? ` (${signal})` : ''} after ${consecutiveFailures} restarts`,
        streamId,
      })
      for (const ws of subscribers) {
        try {
          ws.close?.(1008, 'stream ended')
        } catch {
          // 已关闭的 socket 忽略
        }
      }
      state = 'stopped'
    })

    /** 静默重启核：退避 1s→2s→…封顶 30s，订阅者离开即取消。 */
    function scheduleRestart() {
      if (restartTimer !== null) return
      restartDelay = Math.min(restartDelay * 2, 30_000)
      restartTimer = setTimeout(() => {
        restartTimer = null
        if (state === 'stopped' || subscribers.size === 0) return
        start()
      }, restartDelay)
      restartTimer.unref?.()
    }

    if (spawned.stdout) {
      spawned.stdout.on('data', (chunk) => {
        bytesRead += chunk.length
      })
      thisReader = createInterface({ input: spawned.stdout })
      reader = thisReader
      thisReader.on('line', ingest)
    }
    state = 'streaming'
    lastIngestAt = Date.now()
    ensureFlushTimer()
    ensureWatchdog()
  }

  /**
   * 新订阅者：先 hello（带当前 seq + 尾缓冲），再确保核已启动。
   * @param {object} ws
   * @returns {() => void} 取消订阅
   */
  function subscribe(ws) {
    if (state === 'stopped') {
      // hub 一旦 stop 不再接受新连接（lib 会从 Map 移除后重建）。
      return () => {}
    }
    send(ws, {
      type: 'hello',
      contract: CONTRACT_VERSION,
      streamId,
      serial,
      latestSeq: seq,
      backfill: tail.slice(),
    })
    subscribers.add(ws)

    const onMessage = (data, isBinary) => {
      if (isBinary) return
      let message
      try {
        message = JSON.parse(data.toString('utf8'))
      } catch {
        return
      }
      if (message?.type === 'ping') send(ws, { type: 'pong' })
      // `pause` 是面板侧行为（契约 §5），宿主忽略。
    }
    messageHandlers.set(ws, onMessage)
    ws?.on?.('message', onMessage)

    start()
    return () => unsubscribe(ws)
  }

  /** @param {object} ws */
  function unsubscribe(ws) {
    subscribers.delete(ws)
    const onMessage = messageHandlers.get(ws)
    if (onMessage !== undefined) {
      ws?.off?.('message', onMessage)
      messageHandlers.delete(ws)
    }
  }

  /** 清宿主尾缓冲（含待 flush 的旧行）并广播 cleared；不碰设备。 */
  function clear() {
    tail = []
    pending = []
    broadcast({ type: 'cleared', streamId })
    return true
  }

  /**
   * 手动重连：杀掉当前核，让它立刻重启（保留 tail，重启时用 `--since` 续读，
   * 不会把设备历史重复灌一遍）。手动动作不计入「连续失败」预算，
   * 连点几次重连不会被当成核在反复崩溃而断流。
   * @returns {boolean} 是否受理（hub 已 stop 则不受理，调用方需要重建 hub）
   */
  function restart() {
    if (state === 'stopped') return false
    consecutiveFailures = 0
    restartDelay = 0
    if (child === null) {
      // 处于退避等待或尚未启动：直接拉起。
      start()
      return true
    }
    killCoreTree(child, 'SIGTERM')
    return true
  }

  /**
   * 重置（对齐 AS 的 Restart logcat）：清空宿主尾缓冲与待发队列（订阅者会收到
   * `cleared`），再杀掉核重启；因为 tail 已空，重启不再带 `--since`，新核会从
   * 设备缓冲**从头**重新读一遍。
   * @returns {boolean} 是否受理（hub 已 stop 则不受理）
   */
  function reset() {
    if (state === 'stopped') return false
    clear()
    consecutiveFailures = 0
    restartDelay = 0
    if (child === null) {
      start()
      return true
    }
    killCoreTree(child, 'SIGTERM')
    return true
  }

  /** 杀子进程、清定时器；幂等。 */
  function stop() {
    state = 'stopped'
    if (restartTimer !== null) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    const wasRunning = child !== null
    clearFlushTimer()
    clearWatchdog()
    pending = []
    reader?.close?.()
    reader = null
    subscribers.clear()
    messageHandlers.clear()

    const proc = child
    child = null
    if (proc === null) return
    if (wasRunning) {
      let exited = false
      proc.once?.('close', () => {
        exited = true
      })
      killCoreTree(proc, 'SIGTERM')
      // 契约 §1：5s 未退再 SIGKILL（仍然按进程组，确保 adb 一起走）。
      const killer = setTimeout(() => {
        if (exited) return
        killCoreTree(proc, 'SIGKILL')
      }, 5000)
      killer.unref?.()
    }
  }

  return {
    subscribe,
    unsubscribe,
    clear,
    restart,
    reset,
    stop,
    stats: () => ({
      streamId,
      serial,
      state,
      seq,
      subscribers: subscribers.size,
      // 诊断：面板「没数据」时先看这些——idleMs 很大说明宿主根本没收到行，
      // bytesRead 在涨而 idleMs 也涨说明核在写、宿主没读；restarts 说明看门狗在杀核。
      idleMs: lastIngestAt === 0 ? null : Date.now() - lastIngestAt,
      lastLineAt: lastLineAt === 0 ? null : new Date(lastLineAt).toISOString(),
      restarts,
      bytesRead,
      linesRead,
      pid: child === null ? null : child.pid ?? null,
    }),
  }
}

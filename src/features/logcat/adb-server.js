/**
 * adb server 卡死自愈（刷新 / reset 时用）。
 *
 * 背景：本机 USB 读线程卡在 IOUSBInterfaceClass::ReadPipe 时，adb server 的
 * `handle_host_request → kick_all_transports → std::thread::join` 会一直阻塞，
 * 之后所有 adb 命令（adb devices / adb connect / logcat 子进程）都不返回。
 * 面板表现为「设备列表读取失败」与「adb connect timed out after 4000ms」。
 * 这时不能等 adb，也不能用 `adb kill-server`（同样会卡在 join 上），只能：
 *
 *   1. `adb devices` 3s 探针：超时或 daemon 级错误 → 认定 server 卡死；
 *   2. `lsof -nP -iTCP:5037 -sTCP:LISTEN -t` 找到 5037 的监听进程，
 *      `ps -p <pid> -o comm=` 确认 basename 是 `adb`（不是 adb 不杀）；
 *   3. SIGKILL；
 *   4. `adb start-server`（8s 超时）；
 *   5. 再 `adb devices` 复验。
 *
 * 设备级失败（设备 offline/unauthorized、adb connect 失败、设备列表为空）不会
 * 走到这里 —— 只有探针本身挂了才恢复。
 */

import { spawn as nodeSpawn } from 'node:child_process'

import { runProcess } from './devices.js'

/** adb server 默认监听端口。 */
export const ADB_SERVER_PORT = 5037

/** 探针 `adb devices` 的超时：健康时 ~20ms，3s 不回即认定 server 卡死。 */
export const ADB_PROBE_TIMEOUT_MS = 3_000

/** `adb start-server` 的超时。 */
export const ADB_START_SERVER_TIMEOUT_MS = 8_000

/** `lsof` / `ps` 这类本地查询的超时。 */
export const ADB_INSPECT_TIMEOUT_MS = 2_000

/** 杀完旧 server 后给内核一点时间释放 5037 端口。 */
export const ADB_RESTART_SETTLE_MS = 150

/**
 * adb 客户端在 server 不健康时打印的 daemon 级错误。
 * 注意 `daemon not running; starting now` 是正常自启提示，不能算失败。
 */
const DAEMON_ERROR_PATTERN = new RegExp(
  [
    'cannot connect to daemon',
    'failed to start daemon',
    'daemon still not running',
    "server didn't ACK",
    'protocol fault',
    'could not install \\*smartsocket\\* listener',
    'could not install .* listener',
    'cannot bind .*:5037',
    "server version .* doesn't match this client",
    'adb server is out of date',
  ].join('|'),
  'i',
)

/** 取错误文本（与宿主 handler 统一口径）。 */
function errorTextOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 输出里第一条命中 daemon 错误模式的行。 */
function daemonErrorLine(text) {
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length > 0 && DAEMON_ERROR_PATTERN.test(trimmed)) return trimmed
  }
  return ''
}

/**
 * 探针：跑一次 `adb devices`（3s 超时）。
 *
 * @param {typeof import('node:child_process').spawn} spawnImpl
 * @param {{ adbPath?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, kind: 'ok' | 'timeout' | 'daemon_error' | 'adb_missing', message: string }>}
 */
export async function probeAdbServer(spawnImpl, options = {}) {
  const { adbPath = 'adb', timeoutMs = ADB_PROBE_TIMEOUT_MS } = options
  const run = await runProcess(spawnImpl, adbPath, ['devices'], { timeoutMs })
  if (run.error !== undefined) {
    const missing = run.error?.code === 'ENOENT'
    return {
      ok: false,
      kind: missing ? 'adb_missing' : 'timeout',
      message: run.error.message,
    }
  }
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
  const daemonLine = daemonErrorLine(output)
  if (daemonLine.length > 0) {
    return { ok: false, kind: 'daemon_error', message: daemonLine }
  }
  if (run.code !== 0) {
    return {
      ok: false,
      kind: 'daemon_error',
      message: `adb devices exited with code ${run.code}`,
    }
  }
  return { ok: true, kind: 'ok', message: '' }
}

/**
 * 找 5037 端口的监听 pid（lsof `-t` 只输出 pid）。
 * lsof 无结果时退出码是 1（不是错误）→ 返回空数组。
 *
 * @param {typeof import('node:child_process').spawn} spawnImpl
 * @param {string} lsofPath
 * @param {number} port
 * @returns {Promise<number[]>}
 */
async function findListenerPids(spawnImpl, lsofPath, port) {
  const run = await runProcess(
    spawnImpl,
    lsofPath,
    ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
    { timeoutMs: ADB_INSPECT_TIMEOUT_MS },
  )
  if (run.error !== undefined || run.code !== 0) return []
  const pids = new Set()
  for (const line of String(run.stdout ?? '').split('\n')) {
    const pid = Number.parseInt(line.trim(), 10)
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids]
}

/**
 * 确认 pid 的命令名是 adb，然后 SIGKILL。不是 adb 不杀。
 *
 * @param {typeof import('node:child_process').spawn} spawnImpl
 * @param {number} pid
 * @param {{ psPath: string, killImpl: (pid: number, signal: string) => void }} options
 * @returns {Promise<{ pid: number, killed: boolean, reason: string, comm?: string }>}
 */
async function killAdbPid(spawnImpl, pid, { psPath, killImpl }) {
  const run = await runProcess(spawnImpl, psPath, ['-p', String(pid), '-o', 'comm='], {
    timeoutMs: ADB_INSPECT_TIMEOUT_MS,
  })
  if (run.error !== undefined || run.code !== 0) {
    return { pid, killed: false, reason: 'ps_failed' }
  }
  const comm = String(run.stdout ?? '').trim()
  if (comm.length === 0) return { pid, killed: false, reason: 'unknown' }
  const base = comm.split('/').pop()?.toLowerCase() ?? ''
  if (base !== 'adb') return { pid, killed: false, reason: 'not_adb', comm }
  try {
    killImpl(pid, 'SIGKILL')
    return { pid, killed: true, reason: 'killed', comm }
  } catch (error) {
    if (error?.code === 'ESRCH') return { pid, killed: false, reason: 'gone', comm }
    return { pid, killed: false, reason: 'kill_failed', comm, message: errorTextOf(error) }
  }
}

/** 默认的 kill 实现：process.kill。 */
function defaultKill(pid, signal) {
  process.kill(pid, signal)
}

/** 默认的等待实现。 */
function defaultSleep(ms) {
  // 注意：这里不能 timer.unref()。真机演练时若事件循环里只剩这个定时器
  // （例如独立的 node 脚本里），unref 会让进程提前退出，恢复流程被半途掐断。
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 恢复卡死的 adb server：杀 5037 监听 → `adb start-server` → 复验。
 *
 * @param {typeof import('node:child_process').spawn} spawnImpl
 * @param {{
 *   adbPath?: string,
 *   lsofPath?: string,
 *   psPath?: string,
 *   port?: number,
 *   probeTimeoutMs?: number,
 *   startServerTimeoutMs?: number,
 *   killImpl?: (pid: number, signal: string) => void,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   logger?: { warn?: (message: string) => void },
 * }} [options]
 * @returns {Promise<{ recovered: boolean, killed: number[], started: boolean, message: string, probe: object, attempts: object[] }>}
 */
export async function recoverAdbServer(spawnImpl = nodeSpawn, options = {}) {
  const {
    adbPath = 'adb',
    lsofPath = '/usr/sbin/lsof',
    psPath = 'ps',
    port = ADB_SERVER_PORT,
    probeTimeoutMs = ADB_PROBE_TIMEOUT_MS,
    startServerTimeoutMs = ADB_START_SERVER_TIMEOUT_MS,
    killImpl = defaultKill,
    sleepImpl = defaultSleep,
    logger,
  } = options

  const pids = await findListenerPids(spawnImpl, lsofPath, port)
  const attempts = []
  for (const pid of pids) {
    const attempt = await killAdbPid(spawnImpl, pid, { psPath, killImpl })
    attempts.push(attempt)
    if (attempt.killed) {
      logger?.warn?.(`dsh-logcat-plugin: adb server（pid ${pid}）无响应，已 SIGKILL`)
    } else if (attempt.reason === 'not_adb') {
      logger?.warn?.(`dsh-logcat-plugin: 端口 ${port} 的监听进程 ${pid} 不是 adb（${attempt.comm}），不杀`)
    }
  }
  const killed = attempts.filter((attempt) => attempt.killed).map((attempt) => attempt.pid)
  if (killed.length > 0) await sleepImpl(ADB_RESTART_SETTLE_MS)

  const start = await runProcess(spawnImpl, adbPath, ['start-server'], {
    timeoutMs: startServerTimeoutMs,
  })
  const started = start.error === undefined && start.code === 0

  const probe = await probeAdbServer(spawnImpl, { adbPath, timeoutMs: probeTimeoutMs })
  const recovered = probe.ok
  let message = recovered ? 'adb server 已重启' : probe.message
  if (!recovered && probe.kind === 'adb_missing') message = probe.message
  if (!recovered && !started && start.error !== undefined) message = start.error.message
  return { recovered, killed, attempts, started, probe, message }
}

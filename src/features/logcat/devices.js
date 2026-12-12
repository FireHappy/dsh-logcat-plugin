/**
 * 设备列表适配：spawn Rust 核的 `devices` 子命令，解析核输出，补齐 adb 信息。
 *
 * 核的 `devices` 输出是单行 JSON 数组（契约 §3.2 的核心字段，不含 adb）：
 *   [{"serial":"…","state":"device","model":"…","product":"…"}]
 * 宿主返回给面板的形状是契约 §4 的 `{ok:true, adb:{path,version}, devices}`；
 * adb 路径/版本来自 `adb version` 的 `Installed as …` 与版本行。若核以后按 §3.2
 * 输出 `{"type":"devices","adb":…,"list":[…]}`，这里也兼容并优先采用核给的 adb。
 *
 * 本模块只做进程与解析，不处理 HTTP/admission（那部分在 lib/index.js 接线）。
 */

import { spawn as nodeSpawn } from 'node:child_process'

/** `devices` 子进程的超时：正常情况下 adb devices 秒回，超时按核失败处理。 */
export const DEVICES_TIMEOUT_MS = 15_000

/** `adb version` 的超时：只用于补 adb 信息，失败不应拖慢设备列表。 */
export const ADB_VERSION_TIMEOUT_MS = 5_000

/**
 * 跑一个短命令并收集 stdout/stderr。
 * @param {typeof import('node:child_process').spawn} spawnImpl
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ code?: number | null, signal?: string | null, stdout?: string, stderr?: string, error?: Error }>}
 */
export function runProcess(spawnImpl, command, args, { timeoutMs = DEVICES_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let timer
    let child

    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(value)
    }

    try {
      // 契约 §1：不用 shell，路径含空格也安全。
      child = spawnImpl(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish({ error: error instanceof Error ? error : new Error(String(error)) })
      return
    }

    timer = setTimeout(() => {
      try {
        child?.kill?.('SIGKILL')
      } catch {
        // 子进程已退出则忽略
      }
      finish({ error: new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs}ms`) })
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on?.('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on?.('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.on?.('error', (error) => finish({ error }))
    child.on?.('close', (code, signal) => finish({ code, signal, stdout, stderr }))
  })
}

/**
 * 核输出 → `{devices, adb}`。兼容裸数组与契约 §3.2 对象两种形状。
 * @param {string} text 核 stdout
 * @returns {{ devices: Array<{serial: string, state: string, model: string, product?: string}>, adb?: {path: string, version: string} }}
 */
export function parseDevicesOutput(text) {
  const source = String(text).trim()
  if (!source) throw new Error('empty devices output')
  const parsed = JSON.parse(source)

  if (Array.isArray(parsed)) {
    return { devices: parsed.map(normalizeDevice) }
  }
  if (parsed !== null && typeof parsed === 'object' && (parsed.type === 'devices' || Array.isArray(parsed.list))) {
    return {
      devices: Array.isArray(parsed.list) ? parsed.list.map(normalizeDevice) : [],
      adb: normalizeAdb(parsed.adb),
    }
  }
  throw new Error('expected a JSON array of devices')
}

/**
 * 只保留契约 §3.2 的字段；缺失字段补稳定的空值，避免面板拿到 undefined。
 * @param {unknown} device
 */
function normalizeDevice(device) {
  const value = device ?? {}
  const result = {
    serial: typeof value.serial === 'string' ? value.serial : String(value.serial ?? ''),
    state: typeof value.state === 'string' ? value.state : 'unknown',
    model: typeof value.model === 'string' ? value.model : '',
  }
  // product 是可选字段：核给了就透传（可能是空串），没给就不造。
  if (typeof value.product === 'string') result.product = value.product
  return result
}

/**
 * @param {unknown} adb
 * @returns {{ path: string, version: string } | undefined}
 */
function normalizeAdb(adb) {
  if (adb === null || typeof adb !== 'object') return undefined
  return {
    path: typeof adb.path === 'string' ? adb.path : '',
    version: typeof adb.version === 'string' ? adb.version : '',
  }
}

/**
 * 解析 `adb version` 输出：
 *   Android Debug Bridge version 1.0.41
 *   Version 33.0.1-8253317
 *   Installed as /path/to/adb
 * @param {string} text
 * @returns {{ path: string, version: string }}
 */
export function parseAdbVersion(text) {
  const source = String(text)
  const path = /^Installed as (.+)$/m.exec(source)?.[1]?.trim() ?? ''
  const version = /^Android Debug Bridge version (\S+)/m.exec(source)?.[1]?.trim() ?? ''
  return { path, version }
}

/**
 * 读 adb 信息；`adb` 不在 PATH 或输出异常时返回空字段（设备列表照常返回）。
 * @param {typeof import('node:child_process').spawn} spawnImpl
 * @param {string} adbPath
 * @param {number} timeoutMs
 * @returns {Promise<{ path: string, version: string }>}
 */
async function readAdbInfo(spawnImpl, adbPath, timeoutMs) {
  const run = await runProcess(spawnImpl, adbPath, ['version'], { timeoutMs })
  if (run.error !== undefined || run.code !== 0) return { path: '', version: '' }
  return parseAdbVersion(run.stdout ?? '')
}

/**
 * 设备列表服务：每次 `list()` 都 spawn 一次核（列表要反映当前连接状态）。
 * `list()` 永不抛错，失败统一返回 `{ok:false, code, message}` 供 HTTP 层写 JSON。
 *
 * @param {{
 *   spawnImpl?: typeof import('node:child_process').spawn,
 *   corePath: string,
 *   adbPath?: string,
 *   timeoutMs?: number,
 *   adbTimeoutMs?: number,
 *   logger?: { warn?: (message: string) => void },
 * }} options
 */
export function createDevicesService(options) {
  const {
    spawnImpl = nodeSpawn,
    corePath,
    adbPath = 'adb',
    timeoutMs = DEVICES_TIMEOUT_MS,
    adbTimeoutMs = ADB_VERSION_TIMEOUT_MS,
    logger,
  } = options ?? {}

  return {
    /**
     * @returns {Promise<{ ok: true, adb: {path: string, version: string}, devices: Array<object> }
     *   | { ok: false, code: 'core_missing' | 'core_failed', message: string }>}
     */
    async list() {
      const run = await runProcess(spawnImpl, corePath, ['devices'], { timeoutMs })

      if (run.error !== undefined) {
        const missing = run.error?.code === 'ENOENT'
        const message = `logcat-core devices failed: ${run.error.message}`
        logger?.warn?.(`dsh-logcat-plugin: ${message}`)
        return { ok: false, code: missing ? 'core_missing' : 'core_failed', message }
      }

      if (run.code !== 0) {
        const detail = (run.stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? ''
        const message = `logcat-core devices exited with code ${run.code}${detail ? `: ${detail}` : ''}`
        logger?.warn?.(`dsh-logcat-plugin: ${message}`)
        return { ok: false, code: 'core_failed', message }
      }

      let parsed
      try {
        parsed = parseDevicesOutput(run.stdout ?? '')
      } catch (error) {
        const message = `invalid devices output from logcat-core: ${error instanceof Error ? error.message : String(error)}`
        logger?.warn?.(`dsh-logcat-plugin: ${message}`)
        return { ok: false, code: 'core_failed', message }
      }

      const adb = parsed.adb ?? (await readAdbInfo(spawnImpl, adbPath, adbTimeoutMs))
      return { ok: true, adb, devices: parsed.devices }
    },
  }
}

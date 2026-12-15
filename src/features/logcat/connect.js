/**
 * 网络调试设备接入：地址校验 + `adb connect`。
 *
 * 面板「通过 IP 连接…」把用户输入的地址交给宿主；宿主校验后 spawn 一次
 * `adb connect host[:port]`（默认端口 5555），把 adb 原始输出回给面板。
 * 本模块只做纯逻辑与进程，不处理 HTTP/admission（那部分在 lib/index.js 接线）。
 *
 * 安全：地址必须完整匹配 IPv4 / 主机名 + 可选端口，杜绝把用户输入拼进
 * shell —— 这里不用 shell，参数是独立 argv，校验只防脏输入与误用（如带协议头）。
 */

import { spawn as nodeSpawn } from 'node:child_process'

/** 连接超时：Wi-Fi adb 握手慢时给足时间，超过即按失败返回。 */
export const CONNECT_TIMEOUT_MS = 10_000

/** adb connect 省略端口时的默认端口。 */
export const DEFAULT_ADB_PORT = 5555

/** IPv4 单段：0–255（不允许前导零以外的形态，前导零直接交给主机名分支处理会失败，这里放行 "010" 会歧义，故限制）。 */
const IPV4_PART = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

/** 主机名单段：字母数字，可含内部连字符，不含首尾连字符，≤63。 */
const HOST_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/

/**
 * 校验并规范化连接地址。
 *
 * 输入 `host` 或 `host:port`；输出 `host:port`（省略端口补 5555）。
 * 只支持 IPv4 / 主机名；IPv6、协议头、空格、非法端口一律拒绝并给出原因。
 *
 * @param {unknown} input
 * @returns {{ ok: true, address: string } | { ok: false, message: string }}
 */
export function normalizeConnectAddress(input) {
  if (typeof input !== 'string') {
    return { ok: false, message: 'address must be a string' }
  }
  const raw = input.trim()
  if (raw.length === 0) {
    return { ok: false, message: 'address is empty' }
  }
  if (raw.length > 260) {
    return { ok: false, message: 'address is too long' }
  }
  if (raw.includes('://')) {
    return { ok: false, message: 'address must not contain a scheme (e.g. adb://)' }
  }

  const colons = (raw.match(/:/g) || []).length
  if (colons > 1) {
    return { ok: false, message: 'IPv6 is not supported here; use an IPv4 address or hostname' }
  }

  const [host, portText] = colons === 1 ? raw.split(':') : [raw, undefined]
  if (host.length === 0) {
    return { ok: false, message: 'address is missing host' }
  }
  if (host.length > 253) {
    return { ok: false, message: 'host is too long' }
  }

  const ipv4Parts = host.split('.')
  const looksLikeIpv4 = ipv4Parts.length === 4 && ipv4Parts.every((part) => /^\d+$/.test(part))
  if (looksLikeIpv4) {
    if (!ipv4Parts.every((part) => IPV4_PART.test(part))) {
      return { ok: false, message: `invalid IPv4 address: ${host}` }
    }
  } else {
    const labels = host.split('.')
    if (!labels.every((label) => HOST_LABEL.test(label))) {
      return { ok: false, message: `invalid hostname: ${host}` }
    }
    // 形如 "192.168.3" 的短地址按主机名也能过，这里明确提示用户补全端口或 IP。
    if (/^\d+(\.\d+){1,3}$/.test(host) && labels.length < 4) {
      return { ok: false, message: `incomplete IPv4 address: ${host}` }
    }
  }

  let port = DEFAULT_ADB_PORT
  if (portText !== undefined) {
    if (!/^\d{1,5}$/.test(portText)) {
      return { ok: false, message: `invalid port: ${portText}` }
    }
    port = Number(portText)
    if (port < 1 || port > 65535) {
      return { ok: false, message: `port out of range: ${portText}` }
    }
  }

  return { ok: true, address: `${host}:${port}` }
}

/**
 * 执行一次 `adb connect <address>`。
 *
 * 成功判定：exit code 0 且输出不含 adb 的失败文案（adb 对 `failed to connect`
 * 有时仍返回 0，不能只看退出码）。`message` 始终是 adb 原始输出（trim 后），
 * 供面板原样展示；超时/无法启动则给人类可读原因。
 *
 * @param {typeof import('node:child_process').spawn} spawnImpl
 * @param {string} address 已规范化的 `host:port`
 * @param {{ adbPath?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, code: 'ok' | 'connect_failed' | 'timeout', message: string }>}
 */
export function connectDevice(spawnImpl, address, options) {
  const { adbPath = 'adb', timeoutMs = CONNECT_TIMEOUT_MS } = options ?? {}
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(value)
    }

    let output = ''
    let child
    try {
      child = spawnImpl(adbPath, ['connect', address], { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish({ ok: false, code: 'connect_failed', message: errorTextOf(error) })
      return
    }

    timer = setTimeout(() => {
      try {
        child?.kill?.('SIGKILL')
      } catch {
        // 子进程已退出则忽略
      }
      finish({
        ok: false,
        code: 'timeout',
        message: `adb connect ${address} timed out after ${timeoutMs}ms`,
      })
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on?.('data', (chunk) => {
      output += chunk.toString('utf8')
    })
    child.stderr?.on?.('data', (chunk) => {
      output += chunk.toString('utf8')
    })
    child.once?.('error', (error) => {
      finish({ ok: false, code: 'connect_failed', message: errorTextOf(error) })
    })
    child.once?.('close', (code) => {
      const text = output.trim()
      const failedText = /(failed|unable|cannot|refused|timed out)/i.test(text)
      const ok = code === 0 && !failedText
      finish({
        ok,
        code: ok ? 'ok' : 'connect_failed',
        message: text.length > 0 ? text : `adb connect ${address} exited with code ${code}`,
      })
    })
  })
}

/** 错误对象 → 可读文本（与宿主 handler 统一口径）。 */
function errorTextOf(error) {
  return error instanceof Error ? error.message : String(error)
}

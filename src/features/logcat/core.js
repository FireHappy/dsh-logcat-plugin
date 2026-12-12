/**
 * Rust 日志核二进制的默认位置。
 *
 * 核与插件同仓，开发期直接跑 `crates/logcat-core/target/release/logcat-core`；
 * `npm run build:core` 产出。可用环境变量 `DSH_LOGCAT_CORE` 覆盖（部署/调试）。
 */

import { fileURLToPath } from 'node:url'

/** release 构建的默认相对路径（相对本文件）。 */
const DEFAULT_CORE_RELATIVE = '../../../crates/logcat-core/target/release/logcat-core'

/**
 * @returns {string} 日志核可执行文件的绝对路径
 */
export function defaultCorePath() {
  const override = process.env.DSH_LOGCAT_CORE
  if (typeof override === 'string' && override.length > 0) return override
  const suffix = process.platform === 'win32' ? '.exe' : ''
  return fileURLToPath(new URL(`${DEFAULT_CORE_RELATIVE}${suffix}`, import.meta.url))
}

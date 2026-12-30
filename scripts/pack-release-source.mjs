#!/usr/bin/env node
/**
 * 生成 GitHub Release 用的「干净源码包」zip。
 *
 * GitHub 对 tag 自动生成的 Source code zip 是 tag 所在 commit 的全树（含 agent-workflow/、docs/、
 * assets/、test/ 等开发资料），无法裁剪。发版时用本脚本按 package.json 的 `files` 白名单
 * （与 npm 包同一份清单）打 zip，挂到 GitHub Release 的 assets 上即可。
 *
 * 用法：
 *   node scripts/pack-release-source.mjs [--out <zip 路径>] [--dry-run]
 * 默认输出：dist/dsh-logcat-plugin-<version>-src.zip
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 白名单里的路径只允许仓库内的正常相对路径。 */
export function isSafePackPath(p) {
  if (typeof p !== 'string' || p === '' || p.includes('\0') || p.includes('\\')) return false
  if (isAbsolute(p) || /^[A-Za-z]:/.test(p)) return false
  return !p.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
}

/** 取 npm 的 `files` 白名单（`npm pack --dry-run --json` 的真实清单）并校验。 */
export function packFiles(root) {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  if (r.error) throw new Error(`无法运行 npm：${r.error.message}`)
  if (r.status !== 0) throw new Error(`npm pack --dry-run 失败：${(r.stderr || r.stdout || '').trim().slice(-500)}`)
  const start = r.stdout.indexOf('[')
  if (start < 0) throw new Error('npm pack --dry-run 未输出 JSON')
  let data
  try {
    data = JSON.parse(r.stdout.slice(start))
  } catch (err) {
    throw new Error(`解析 npm pack 输出失败：${err.message}`)
  }
  const entry = Array.isArray(data) ? data[0] : data
  const files = (Array.isArray(entry?.files) ? entry.files : []).map(f => f?.path).filter(Boolean)
  if (!entry?.name || !entry?.version) throw new Error('npm pack 输出缺少 name/version')
  if (files.length === 0) throw new Error('npm 白名单为空')
  for (const f of files) {
    if (!isSafePackPath(f)) throw new Error(`npm 白名单里有不安全的路径：${JSON.stringify(f)}`)
    if (!existsSync(join(root, f))) throw new Error(`npm 白名单里的文件不存在：${f}`)
  }
  const core = 'crates/logcat-core/target/release/logcat-core'
  if (!files.includes(core)) throw new Error(`预编译日志核不在 npm 白名单里（先构建：npm run build:core）`)
  return { name: entry.name, version: entry.version, files }
}

/** 用系统 `zip -@` 按清单打包（保持仓库内相对路径，无额外目录层）。 */
export function writeZip(root, files, outPath) {
  mkdirSync(dirname(outPath), { recursive: true })
  // zip -@ 是「更新」已有归档：先删掉旧文件，避免重复打包到同一路径时残留已不在白名单里的条目。
  rmSync(outPath, { force: true })
  const r = spawnSync('zip', ['-q', '-X', '-@', outPath], {
    cwd: root, input: files.join('\n') + '\n', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  if (r.error) throw new Error(`无法运行 zip：${r.error.message}`)
  if (r.status !== 0) throw new Error(`zip 失败（exit ${r.status}）：${(r.stderr || '').trim().slice(-500)}`)
  return statSync(outPath).size
}

function main() {
  const args = process.argv.slice(2)
  let out = null
  let dryRun = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--out') {
      out = args[++i]
      if (!out) throw new Error('--out 需要路径参数')
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/pack-release-source.mjs [--out <zip 路径>] [--dry-run]')
      return
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  const { name, version, files } = packFiles(ROOT)
  if (dryRun) {
    for (const f of files) console.log(f)
    console.log(`${files.length} files (dry-run)`)
    return
  }
  const zipPath = resolve(out ?? join(ROOT, 'dist', `${name}-${version}-src.zip`))
  const size = writeZip(ROOT, files, zipPath)
  console.log(`wrote ${zipPath} (${files.length} files, ${(size / 1024).toFixed(1)} KB)`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (err) {
    console.error(`release:src 失败：${err.message}`)
    process.exit(1)
  }
}

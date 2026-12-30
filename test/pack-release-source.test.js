/**
 * release:src：按 package.json 的 files 白名单打「干净源码包」zip（GitHub Release asset）。
 * 覆盖：白名单路径校验、zip 内容、与 npm pack 真实清单一致、不含开发资料与 .ts 源文件。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { isSafePackPath } from '../scripts/pack-release-source.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../scripts/pack-release-source.mjs', import.meta.url))
const CORE = join(ROOT, 'crates/logcat-core/target/release/logcat-core')

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' })
}

test('isSafePackPath 只接受仓库内的正常相对路径', () => {
  assert.equal(isSafePackPath('lib/index.js'), true)
  assert.equal(isSafePackPath('src/features/logcat/adb-server.js'), true)
  for (const bad of ['', '/etc/passwd', '../x', 'a/../b', 'a//b', './a', 'a\\b', 'a\0b', null, 42]) {
    assert.equal(isSafePackPath(bad), false, String(bad))
  }
})

test('package.json files 白名单不含 src 下的 .ts 源文件', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.ok(Array.isArray(pkg.files))
  assert.equal(pkg.files.includes('src'), false)
  assert.equal(pkg.files.some(f => f.endsWith('.ts')), false)
  assert.equal(pkg.scripts['release:src'], 'node scripts/pack-release-source.mjs')
})

test('release:src 生成与 npm 白名单一致的 zip（不含开发资料）', { skip: !existsSync(CORE) && '需要先 npm run build:core' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'logcat-release-src-'))
  const zipPath = join(dir, 'src.zip')
  try {
    const r = run(['--out', zipPath])
    assert.equal(r.status, 0, r.stderr || r.stdout)
    assert.match(r.stdout, /wrote .*src\.zip \(\d+ files, [\d.]+ KB\)/)

    const list = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    assert.equal(list.status, 0, list.stderr)
    const entries = list.stdout.trim().split('\n').filter(Boolean)

    // 关键运行文件必须在（含预编译日志核）
    for (const f of [
      'package.json', 'lib/index.js', 'lib/client.js', 'icon.svg', 'cordis.patch.yml',
      'README.md', 'CHANGELOG.md',
      'src/features/logcat/adb-server.js',
      'crates/logcat-core/target/release/logcat-core',
    ]) {
      assert.ok(entries.includes(f), `zip 缺少 ${f}`)
    }
    // 开发资料不在包内
    for (const e of entries) {
      for (const prefix of ['agent-workflow/', 'assets/', 'docs/', 'test/', 'scripts/', 'dist/', 'node_modules/']) {
        assert.equal(e.startsWith(prefix), false, `zip 不应包含 ${e}`)
      }
      assert.equal(e.endsWith('.ts'), false, `zip 不应包含 TS 源文件 ${e}`)
    }
    // 与 npm pack 的真实白名单一致
    const dry = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    })
    assert.equal(dry.status, 0, dry.stderr || dry.stdout)
    const packFiles = JSON.parse(dry.stdout.slice(dry.stdout.indexOf('[')))[0].files.map(f => f.path).sort()
    assert.deepEqual([...entries].sort(), packFiles)
    assert.ok(entries.length < 30, `npm 包不应该带全仓库文件（实际 ${entries.length} 个）`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release:src 重复打包到同一 --out 路径时不留旧条目', { skip: !existsSync(CORE) && '需要先 npm run build:core' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'logcat-release-src-stale-'))
  const zipPath = join(dir, 'src.zip')
  try {
    // 先造一个含额外条目的旧 zip（zip -@ 默认是更新而不是重建）
    writeFileSync(join(dir, 'stale.txt'), 'old')
    const old = spawnSync('zip', ['-q', zipPath, 'stale.txt'], { cwd: dir, encoding: 'utf8' })
    assert.equal(old.status, 0, old.stderr)
    const r = run(['--out', zipPath])
    assert.equal(r.status, 0, r.stderr || r.stdout)
    const list = spawnSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    assert.equal(list.status, 0, list.stderr)
    const entries = list.stdout.trim().split('\n').filter(Boolean)
    assert.equal(entries.includes('stale.txt'), false, '旧 zip 的条目不应残留')
    assert.ok(entries.includes('package.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release:src 未知参数报错退出 1', () => {
  const r = run(['--verboze'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /release:src 失败/)
})

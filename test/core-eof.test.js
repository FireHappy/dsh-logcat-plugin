import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const core = resolve('crates/logcat-core/target/release/logcat-core')

// adb 客户端关闭 stdout 但进程不退出：核必须结束这条流，不能永久卡 child.wait()。
test('logcat-core: adb stdout EOF 后即使子进程仍活着也退出', { skip: !existsSync(core) && '需要先 cargo build --release' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logcat-core-eof-'))
  const expected = realpathSync(dir)
  assert.equal(realpathSync(dir), expected)
  const adb = join(dir, 'adb')
  const fixture = `#!/usr/bin/env python3
import os,sys,time
args=sys.argv[1:]
if args==['devices','-l']:
 print('List of devices attached')
 print('FAKE:5555\\tdevice model:TEST transport_id:7')
elif args[:3]==['-s','FAKE:5555','logcat']:
 print('12-13 13:00:00.000   101   101 I Fake: before-eof',flush=True)
 os.close(1)
 time.sleep(90)
elif args[:5]==['-s','FAKE:5555','shell','ps','-A']:
 print('PID NAME')
else:
 sys.exit(2)
`
  writeFileSync(adb, fixture)
  chmodSync(adb, 0o755)
  let child
  try {
    const result = await new Promise((done, fail) => {
      child = spawn(core, ['stream', '--serial', 'FAKE:5555'], {
        env: { ...process.env, PATH: dir + ':' + process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += chunk.toString() })
      child.stderr.on('data', chunk => { stderr += chunk.toString() })
      const timer = setTimeout(() => fail(new Error('core waited for still-live adb after stdout EOF')), 5000)
      child.on('error', fail)
      child.on('close', code => { clearTimeout(timer); done({ code, stdout, stderr }) })
    })
    assert.match(result.stdout, /before-eof/)
    assert.match(result.stderr, /stdout reached EOF but process still alive/)
    assert.notEqual(result.code, 0, 'unexpected EOF must request host restart')
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL')
    assert.equal(realpathSync(dir), expected, 'before deleting, verify exact test fixture directory')
    rmSync(expected, { recursive: true, force: true })
  }
})

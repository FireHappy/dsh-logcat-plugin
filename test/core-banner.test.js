import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const core = resolve('crates/logcat-core/target/release/logcat-core')

// adb logcat 每进入一个缓冲区都会打印 `--------- beginning of main/system/crash`。
// 它不是日志：不能封成 tag=logcat-core 的假行，也不能被当成堆栈续行拼进上一条 msg。
test('logcat-core: 丢弃 --------- beginning of 横幅，不影响真实日志', { skip: !existsSync(core) && '需要先 cargo build --release' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logcat-core-banner-'))
  const expected = realpathSync(dir)
  assert.equal(realpathSync(dir), expected)
  const adb = join(dir, 'adb')
  const fixture = `#!/usr/bin/env python3
import sys,time
args=sys.argv[1:]
out=sys.stdout.buffer
if args==['devices','-l']:
    print('List of devices attached')
    print('FAKE:5555\\tdevice model:TEST transport_id:9')
elif args[:3]==['-s','FAKE:5555','logcat']:
    out.write(b'--------- beginning of main\\n')
    out.write(b'--------- beginning of system\\n')
    out.write(b'12-13 18:00:00.000   101   101 I Fake: first-real\\n')
    out.write(b'--------- beginning of crash\\n')
    out.write(b'12-13 18:00:00.001   101   101 I Fake: second-real\\n')
    out.write(b'12-13 18:00:00.002   101   101 I Fake: tail-line\\n')
    out.flush()
    time.sleep(20)
elif args[:5]==['-s','FAKE:5555','shell','ps','-A']:
    print('PID NAME')
else:
    sys.exit(2)
`
  writeFileSync(adb, fixture)
  chmodSync(adb, 0o755)
  let child
  try {
    const seen = await new Promise((done, fail) => {
      child = spawn(core, ['stream', '--serial', 'FAKE:5555'], {
        env: { ...process.env, PATH: dir + ':' + process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let text = ''
      child.stdout.on('data', (chunk) => {
        text += chunk.toString('utf8')
        if (text.includes('second-real')) {
          child.kill('SIGKILL')
          done(text)
        }
      })
      child.on('error', fail)
      setTimeout(() => {
        child.kill('SIGKILL')
        fail(new Error('未在预期时间内收到 second-real'))
      }, 8000)
    })
    assert.equal(/beginning of/.test(seen), false, '横幅行不得出现在输出里')
    assert.match(seen, /first-real/)
    assert.match(seen, /second-real/)
    assert.equal(/\}\n\{\"time\":\"12-13 18:00:00\.000\"[^\n]*beginning/.test(seen), false)
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL')
    assert.equal(realpathSync(dir), expected, '删除前确认是本测试的临时目录')
    rmSync(expected, { recursive: true, force: true })
  }
})

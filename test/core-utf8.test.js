import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const core = resolve('crates/logcat-core/target/release/logcat-core')

// 设备日志里存在含非法 UTF-8 字节的行（实测 dump 18624 行里有 1 行）。
// 核必须跳过这种行的坏字节继续读，不能把解码错误当 EOF 退出——
// 否则宿主会拿同一个 --since 无限重启，面板冻结在固定时间点。
test('logcat-core: 非法 UTF-8 行之后仍然继续输出后续日志', { skip: !existsSync(core) && '需要先 cargo build --release' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logcat-core-utf8-'))
  const expected = realpathSync(dir)
  assert.equal(realpathSync(dir), expected)
  const adb = join(dir, 'adb')
  const fixture = `#!/usr/bin/env python3
import os,sys,time
args=sys.argv[1:]
out=sys.stdout.buffer
if args==['devices','-l']:
 print('List of devices attached')
 print('FAKE:5555\\tdevice model:TEST transport_id:9')
elif args[:3]==['-s','FAKE:5555','logcat']:
 out.write(b'12-13 17:00:00.000   101   101 I Fake: before-bad\\n')
 out.write(b'12-13 17:00:00.001   101   101 D [ANTI_EXPANSION]: mKey\\xff\\xfeEnd:179714\\n')
 out.write(b'12-13 17:00:00.002   101   101 I Fake: after-bad\\n')
 out.write(b'12-13 17:00:00.003   101   101 I Fake: tail-flush\\n')
 out.flush()
 time.sleep(30)
else:
 if args[:5]==['-s','FAKE:5555','shell','ps','-A']:
  print('PID NAME')
 sys.exit(2)
`
  writeFileSync(adb, fixture)
  chmodSync(adb, 0o755)
  let child
  try {
    const lines = await new Promise((done, fail) => {
      child = spawn(core, ['stream', '--serial', 'FAKE:5555'], {
        env: { ...process.env, PATH: dir + ':' + process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const seen = []
      child.stdout.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (line.trim()) seen.push(line)
        }
        if (seen.some((line) => line.includes('after-bad'))) {
          child.kill('SIGKILL')
          done(seen)
        }
      })
      child.on('error', fail)
      setTimeout(() => {
        child.kill('SIGKILL')
        fail(new Error('core stopped at invalid UTF-8 line and never emitted after-bad'))
      }, 8000)
    })
    const text = lines.join('\n')
    assert.match(text, /before-bad/)
    assert.match(text, /after-bad/, '坏字节之后的行必须继续输出')
    assert.match(text, /mKey/, '坏字节所在行仍要保留（替换坏字节，不丢整行）')
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL')
    assert.equal(realpathSync(dir), expected, '删除前确认是本测试的临时目录')
    rmSync(expected, { recursive: true, force: true })
  }
})

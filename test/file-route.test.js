import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFileHandler } from '../lib/index.js'

/**
 * 调一次 handler，等它 end() 后返回 { status, headers, json }。
 * 请求默认带本机 Host（无 connection 服务时走 Host 回退鉴权）。
 */
function callHandler(handler, { url = '/remote/logcat/file', method = 'GET', host = '127.0.0.1:51234' } = {}) {
  return new Promise((resolve) => {
    const req = { url, method, headers: host ? { host } : {} }
    const res = {
      status: 0,
      headers: {},
      body: '',
      writeHead(status, headers) {
        this.status = status
        this.headers = headers || {}
      },
      end(payload) {
        this.body = String(payload ?? '')
        resolve({ status: this.status, headers: this.headers, json: this.body ? JSON.parse(this.body) : null })
      },
    }
    Promise.resolve(handler(req, res))
  })
}

test('createFileHandler：读取临时文件 → 200 {ok,name,text}', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-logcat-file-'))
  try {
    const file = join(dir, 'sample.log')
    writeFileSync(file, '12-15 03:49:19.018  541 1234 I ActivityManager: hello\n', 'utf8')
    const handler = createFileHandler(undefined)
    const result = await callHandler(handler, { url: '/remote/logcat/file?path=' + encodeURIComponent(file) })
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, true)
    assert.equal(result.json.name, 'sample.log')
    assert.match(result.json.text, /ActivityManager: hello/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createFileHandler：文件不存在 / 不是文件 → 404 file_not_found', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-logcat-file-'))
  try {
    const missing = join(dir, 'nope.log')
    const absent = await callHandler(createFileHandler(undefined), {
      url: '/remote/logcat/file?path=' + encodeURIComponent(missing),
    })
    assert.equal(absent.status, 404)
    assert.equal(absent.json.code, 'file_not_found')

    const asDirectory = await callHandler(createFileHandler(undefined), {
      url: '/remote/logcat/file?path=' + encodeURIComponent(dir),
    })
    assert.equal(asDirectory.status, 404)
    assert.equal(asDirectory.json.code, 'file_not_found')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createFileHandler：相对路径 / 空 path → 400 bad_path（不碰文件系统）', async () => {
  let touched = 0
  const handler = createFileHandler(undefined, {
    statImpl: async () => {
      touched += 1
      return { isFile: () => true, size: 1 }
    },
    readFileImpl: async () => 'x',
  })
  for (const url of ['/remote/logcat/file', '/remote/logcat/file?path=', '/remote/logcat/file?path=relative.log']) {
    const result = await callHandler(handler, { url })
    assert.equal(result.status, 400, url)
    assert.equal(result.json.code, 'bad_path', url)
  }
  assert.equal(touched, 0)
})

test('createFileHandler：超过上限 → 413 file_too_large；非 GET → 405 allow GET', async () => {
  const handler = createFileHandler(undefined, {
    statImpl: async () => ({ isFile: () => true, size: 10 * 1024 * 1024 }),
    readFileImpl: async () => 'never',
    maxBytes: 1024,
  })
  const tooBig = await callHandler(handler, { url: '/remote/logcat/file?path=' + encodeURIComponent('/tmp/big.log') })
  assert.equal(tooBig.status, 413)
  assert.equal(tooBig.json.code, 'file_too_large')

  const post = await callHandler(handler, {
    url: '/remote/logcat/file?path=' + encodeURIComponent('/tmp/big.log'),
    method: 'POST',
  })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET')
})

test('createFileHandler：宿主鉴权拒绝 → 401 / 403', async () => {
  const denied = {
    requestRejection: () => 401,
  }
  const handler = createFileHandler(denied)
  const unauthorized = await callHandler(handler, { url: '/remote/logcat/file?path=/tmp/a.log' })
  assert.equal(unauthorized.status, 401)
  assert.equal(unauthorized.json.code, 'unauthorized')

  const forbidden = await callHandler(createFileHandler({ requestRejection: () => 403 }), {
    url: '/remote/logcat/file?path=/tmp/a.log',
    host: 'evil.example:80',
  })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.json.code, 'forbidden')
})

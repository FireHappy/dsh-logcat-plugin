#!/usr/bin/env node
/**
 * 面板热路径基准（不依赖设备/Electron）。
 *
 * 复刻 lib/client.js 里每帧都会跑的三段逻辑：
 *   1. lines.concat(incoming) + truncateLines（L1183-L1186 / L465-L470）
 *   2. applyFilter 全量扫描（L319-L341）
 *   3. decorateLines 每行 spread 新对象（L1079-L1085）
 * 以及宿主 stream.js 的 flush() splice 切块（L167-L187）。
 *
 * 用法：node test/perf-bench.mjs [--lines 10000] [--frames 100] [--incoming 500]
 */

const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const index = args.indexOf('--' + name)
  return index >= 0 && args[index + 1] ? Number(args[index + 1]) : fallback
}

const MAX_LINES = 10000
const TOTAL = arg('lines', MAX_LINES)
const FRAMES = arg('frames', 100)
const INCOMING = arg('incoming', 500)

const LEVELS = ['V', 'D', 'I', 'W', 'E', 'F']
const TAGS = ['ActivityManager', 'ServiceManager', 'DeviceIdleController', 'Choreographer', 'HansCommunication']
const MSGS = 'Tried to add a service that already exists. Sleeping for a while before retrying to start the service.'

function makeLine(i) {
  const level = LEVELS[i % LEVELS.length]
  return {
    t: '2026-12-13 17:03:%02d.%03d'.replace('%02d', String(i % 60).padStart(2, '0')).replace('%03d', String(i % 1000).padStart(3, '0')),
    pid: 1000 + (i % 400),
    tid: 2000 + (i % 900),
    level,
    tag: TAGS[i % TAGS.length],
    app: i % 3 === 0 ? 'system_server' : 'com.example.app',
    msg: MSGS,
    _id: i,
  }
}

function levelForFilter(level) {
  const map = { V: 'V', D: 'D', I: 'I', W: 'W', E: 'E', F: 'F', A: 'E', assert: 'E' }
  const key = typeof level === 'string' ? level.toUpperCase() : ''
  return map[key] || 'V'
}

function applyFilter(lines, enabled, terms) {
  const out = []
  for (const line of lines) {
    if (!line || typeof line !== 'object') continue
    if (!enabled.has(levelForFilter(line.level))) continue
    if (terms.length > 0) {
      let matched = true
      for (const term of terms) {
        const hay = (line.tag || '') + '\u0000' + (line.msg || '') + '\u0000' + String(line.pid || '')
        if (!term.negated && !hay.includes(term.value)) { matched = false; break }
      }
      if (!matched) continue
    }
    out.push(line)
  }
  return out
}

function truncateLines(lines, max) {
  const list = Array.isArray(lines) ? lines : []
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_LINES
  if (list.length <= limit) return list
  return list.slice(list.length - limit)
}

function decorateLines(incoming, counter) {
  return incoming.map((line) => {
    counter.value += 1
    return { ...line, _id: counter.value }
  })
}

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000

let lines = Array.from({ length: TOTAL }, (_, i) => makeLine(i))
const enabled = new Set(LEVELS)
const counter = { value: TOTAL }
const incomingBase = Array.from({ length: INCOMING }, (_, i) => makeLine(TOTAL + i))

// 预热
for (let i = 0; i < 5; i += 1) {
  const incoming = decorateLines(incomingBase, counter)
  lines = truncateLines(lines.concat(incoming), MAX_LINES)
  applyFilter(lines, enabled, [])
}

const samples = []
let filterOut = 0
for (let frame = 0; frame < FRAMES; frame += 1) {
  const start = now()
  const incoming = decorateLines(incomingBase, counter)
  lines = truncateLines(lines.concat(incoming), MAX_LINES)
  filterOut = applyFilter(lines, enabled, []).length
  samples.push(now() - start)
}

samples.sort((a, b) => a - b)
const avg = samples.reduce((sum, v) => sum + v, 0) / samples.length
const p50 = samples[Math.floor(samples.length * 0.5)]
const p95 = samples[Math.floor(samples.length * 0.95)]

console.log(JSON.stringify({
  scenario: 'client frame path (concat + truncate + applyFilter)',
  lines: TOTAL,
  incomingPerFrame: INCOMING,
  frames: FRAMES,
  avgMs: +avg.toFixed(2),
  p50Ms: +p50.toFixed(2),
  p95Ms: +p95.toFixed(2),
  worstMs: +samples[samples.length - 1].toFixed(2),
  filteredRows: filterOut,
  budget50ms: +(avg / 50 * 100).toFixed(1) + '% of a 50ms frame interval',
}, null, 2))

// flush() 的 splice 切块成本
const maxFrameLines = 1000
for (const pendingCount of [1000, 3000, 10000]) {
  let pending = Array.from({ length: pendingCount }, (_, i) => ({ i }))
  const start = now()
  let sent = 0
  while (pending.length > 0) {
    const chunk = pending.splice(0, maxFrameLines)
    sent += chunk.length
  }
  const spliceMs = now() - start

  pending = Array.from({ length: pendingCount }, (_, i) => ({ i }))
  const start2 = now()
  let offset = 0
  while (offset < pending.length) {
    const chunk = pending.slice(offset, offset + maxFrameLines)
    offset += chunk.length
  }
  pending.length = 0
  const sliceMs = now() - start2
  console.log(JSON.stringify({ pendingCount, spliceMs: +spliceMs.toFixed(3), sliceMs: +sliceMs.toFixed(3), sent }))
}

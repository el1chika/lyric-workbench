import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { DOMImplementation } from '@xmldom/xmldom'
import { buildSync } from 'esbuild'
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { resolveSongView } from '../src/lib/assignVersions.ts'
import { overlayDraftAssignmentsOnSong } from '../src/lib/memberDraft.ts'

const require = createRequire(import.meta.url)
const stats = song => require('../src/lib/assignStats.ts').computeAssignStats(song)
const audit = song => require('../src/lib/assignAudit.ts').auditAssignments(song)
const tok = (surface, assign, reading) => ({ surface, assign, reading })
const a = tok('字', ['a']), b = tok('字', ['b']), both = tok('字', ['b', 'a'])
const all = tok('字', ['ALL']), gap = tok('字'), punctuation = tok('　…、! ')
function songOf(...rows) {
  return {
    id: 'song', language: 'zh', comments: [],
    members: [{ id: 'a', name: '甲', color: '#faa' }, { id: 'b', name: '乙', color: '#afa' }],
    sections: [{ id: 's', code: '1A', label: '主歌', kind: 'verse', lines: rows.map((row, i) => ({
      id: `line${i}`, code: `L${String(i + 1).padStart(2, '0')}`,
      tokens: row.map((item, j) => ({ ...item, id: `t${i}-${j}` })),
    })) }],
  }
}
function timed(...times) {
  const song = songOf(...times.map(() => [a]))
  song.sections[0].lines.forEach((line, i) => { line.timestamp = times[i] })
  return song
}
const issues = (song, code) => audit(song).filter(i => i.code === code)

test('four equal buckets have a single denominator; member participation and sections do not double count lines', () => {
  const song = songOf([a, both], [all], [gap], [punctuation])
  const first = song.sections[0]
  song.sections.push({ ...first, id: 'second', code: '1B', lines: first.lines.splice(1) })
  const original = structuredClone(song)
  const result = stats(song)
  assert.equal(result.totalUnits, 4)
  assert.deepEqual(result.units, { solo: 1, multi: 1, all: 1, unassigned: 1 })
  assert.deepEqual(result.percent, { solo: 25, multi: 25, all: 25, unassigned: 25 })
  const participation = m => [m.memberId, m.soloUnits, m.multiUnits, m.allUnits, m.lineCount]
  assert.deepEqual(result.members.map(participation), [['a', 1, 1, 1, 2], ['b', 0, 1, 1, 2]])
  assert.deepEqual(result.sections[0].members.map(participation), [['a', 1, 1, 0, 1], ['b', 0, 1, 0, 1]])
  assert.deepEqual(result.sections[1].units, { solo: 0, multi: 0, all: 1, unassigned: 1 })
  audit(song)
  assert.deepEqual(song, original)
  assert.deepEqual(stats(songOf([punctuation])).percent, { solo: 0, multi: 0, all: 0, unassigned: 0 })
})

test('Japanese readings, Chinese characters and English words ignore punctuation, whitespace and non-lyrics', () => {
  for (const [language, word, expected] of [
    [undefined, tok('空', ['a'], 'そ ら！'), 2], ['ja', tok('光', ['a'], 'ひかり'), 3],
    ['zh', tok('白，天！', ['a'], 'ignored'), 2], ['en', tok("Don't stop, go-go!", ['a']), 3],
  ]) {
    const song = { ...songOf([word, punctuation, tok(' ', ['a']), tok('！', ['ghost'], 'fake')]), language }
    assert.equal(stats(song).totalUnits, expected)
    assert.deepEqual(audit(song).map(i => i.code), ['no-solo'])
  }
})

test('estimates require 50% valid cues, use only adjacent increasing bounds and cap long gaps', () => {
  assert.equal(stats(timed(0, 10, NaN, -1, Infinity)).estimatedSeconds, undefined)
  assert.equal(stats(timed(0, 2, undefined, undefined)).estimatedSeconds, 2)
  assert.equal(stats(timed(0, 5, 3, 3, 30, undefined, 50)).estimatedSeconds, 17)
  assert.equal(stats(timed(8, 1)).estimatedSeconds, undefined)
  const song = timed(0, 6)
  song.audioTracks = [{ isDefault: true, durationSec: 9.5 }]
  assert.equal(stats(song).estimatedSeconds, 9.5)
  const split = songOf([a, b, all, gap], [a])
  split.sections[0].lines[0].timestamp = 0
  split.sections[0].lines[1].timestamp = 8
  assert.deepEqual(stats(split).members.map(m => m.estimatedSeconds), [4, 4])
})

test('audit ignores punctuation and empty rows, reports local holes and folds consecutive unassigned lines', () => {
  const song = songOf([a, punctuation], [gap, punctuation, all], [gap], [gap], [punctuation], [gap])
  const report = audit(song)
  assert.deepEqual(report.filter(i => i.code === 'partial').map(i => [i.lineId, i.severity]), [['line1', 'warn']])
  const ranges = issues(song, 'unassigned')
  assert.deepEqual(ranges.map(i => [i.lineId, i.severity]), [['line2', 'info'], ['line5', 'info']])
  assert.match(ranges[0].title, /L03.*L04.*2 行/)
  assert.equal(new Set(report.map(i => i.id)).size, report.length)
  for (const issue of report) assert.ok(issue.id && issue.title && issue.detail && issue.lineId && issue.code)
  assert.deepEqual(audit(songOf([punctuation], [])), [])
})

test('uninterrupted solo needs four full lines without any breath mark', () => {
  const run = songOf([a], [a, punctuation], [a], [a], [b])
  assert.deepEqual(issues(run, 'breath').map(i => [i.lineId, i.severity]), [['line0', 'warn']])
  run.sections[0].lines[1].tokens[1].marks = ['breath']
  assert.deepEqual(issues(run, 'breath'), [])
  assert.deepEqual(issues(songOf([a], [a], [a], [a, gap], [a], [a], [a]), 'breath'), [])
})

test('switch warnings count four changes, not four tokens, and compare unordered membership', () => {
  const song = songOf([a, b, a, b], [a, b, punctuation, a, all, both], [a, both, tok('他', ['a', 'b']), all, a])
  assert.deepEqual(issues(song, 'switches').map(i => [i.lineId, i.severity]), [['line1', 'warn']])
})

test('zero solos and ALL-only participation are explicit; imbalance starts at 2.5× and excludes ALL', () => {
  assert.match(issues(songOf([a, all]), 'no-solo')[0].detail, /仅.*ALL/)
  assert.equal(issues(songOf([a, both]), 'no-solo').length, 1)
  assert.deepEqual(issues(songOf([a]), 'imbalance'), [])
  assert.equal(issues(songOf([a, a, a, a, a, b, b, all, all]), 'imbalance').length, 1)
  assert.deepEqual(issues(songOf([a, a, a, a, b, b]), 'imbalance'), [])
})

test('reversed timestamps compare against previous valid cue; missing cues group only in partially timed songs', () => {
  const song = timed(0, 8, undefined, NaN, 5, 5, -1)
  assert.deepEqual(issues(song, 'reversed-time').map(i => [i.lineId, i.severity]), [['line4', 'error']])
  assert.deepEqual(issues(song, 'missing-time').map(i => i.lineId), ['line2', 'line6'])
  assert.deepEqual(issues(timed(undefined, NaN), 'missing-time'), [])
})

test('stale IDs are discarded, ALL takes precedence, and both corruptions remain actionable', () => {
  const song = songOf([tok('字', ['gone'])], [tok('字', ['a', 'ALL'])], [tok('字', ['b', 'gone', 'b'])])
  assert.deepEqual(stats(song).units, { solo: 1, multi: 0, all: 1, unassigned: 1 })
  assert.deepEqual(issues(song, 'unknown-member').map(i => [i.lineId, i.severity]), [['line0', 'warn'], ['line2', 'warn']])
  assert.deepEqual(issues(song, 'mixed-all').map(i => [i.lineId, i.severity]), [['line1', 'warn']])
})

// Mount the real editor. Intercept only the two engine exports to count calls through to production.
const bundle = buildSync({
  stdin: { resolveDir: process.cwd(), contents: `export {default as Editor} from './src/components/EditorView'; export {Studio} from './src/components/ui'` },
  bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic',
  loader: { '.css': 'empty' }, external: ['../lib/assignStats', '../lib/assignAudit'],
}).outputFiles[0].text
function mount(t, song, width, roles = {}) {
  const calls = { stats: 0, audit: 0 }, jumps = [], mod = {}
  new Function('require', 'module', bundle)(path => {
    if (path === '../lib/assignStats') return { computeAssignStats: s => { calls.stats++; return stats(s) } }
    if (path === '../lib/assignAudit') return { auditAssignments: s => { calls.audit++; return audit(s) } }
    return require(path)
  }, mod)
  const { Studio, Editor } = mod.exports
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.innerWidth = width
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: width, HTMLIFrameElement: class {} })
  globalThis.document = new DOMImplementation().createDocument('http://www.w3.org/1999/xhtml', 'div', null)
  const host = document.documentElement
  Object.assign(host.constructor.prototype, { addEventListener() {}, removeEventListener() {}, focus() {} })
  document.addEventListener = () => {}
  const create = document.createElement.bind(document)
  document.createElement = tag => {
    const element = Object.assign(create(tag), { style: {} })
    if (tag === 'select') element.options = element.getElementsByTagName('option')
    return element
  }
  let dispatch
  host.addEventListener = (name, fn, capture) => { if (!capture && name === 'click') dispatch = fn }
  const root = createRoot(host)
  t.after(() => act(() => root.unmount()))
  let value = { song, rawSong: song, selected: song.sections[0].lines[0], stamped: {}, mode: 'edit',
    jump: id => jumps.push(id), isReadOnlyMember: true, ...roles }
  function render(patch) {
    value = { ...value, ...patch }
    act(() => root.render(h(Studio.Provider, { value }, h(Editor, { open: assert.fail }))))
  }
  render({})
  const panel = () => host.getElementsByTagName('aside')[0]
  const click = text => {
    const target = Array.from(host.getElementsByTagName('button')).find(b =>
      b.textContent.includes(text) || b.getAttribute('title')?.includes(text))
    assert.ok(target, `Missing ${text} in ${host.textContent}`)
    act(() => dispatch({ type: 'click', target, button: 0 }))
  }
  return { calls, jumps, render, panel, click }
}

test('closed and line-property panels never invoke either engine, even when editing; only active results recompute', t => {
  const ui = mount(t, songOf([a]), 1400, { canEditLight: true, isReviewer: true, isReadOnlyMember: false })
  assert.match(ui.panel().textContent, /时间码/)
  ui.render({ song: songOf([b]) })
  assert.deepEqual(ui.calls, { stats: 0, audit: 0 })
  ui.click('歌割统计')
  ui.render({ playingLine: 'line0' })
  assert.deepEqual(ui.calls, { stats: 1, audit: 0 })
  ui.click('体检')
  assert.deepEqual(ui.calls, { stats: 1, audit: 1 })
  ui.click('收起')
  ui.render({ song: songOf([gap]) })
  assert.deepEqual(ui.calls, { stats: 1, audit: 1 })
})

test('read-only inspection offers no edit controls, mobile section and audit jumps dismiss the overlay', t => {
  const ui = mount(t, songOf([a], [gap]), 1100)
  assert.ok(!ui.panel())
  ui.click('歌割统计')
  assert.doesNotMatch(ui.panel().textContent, /行属性|打点|添加批注|编辑行/)
  for (const tag of ['input', 'select', 'textarea']) assert.equal(ui.panel().getElementsByTagName(tag).length, 0)
  ui.click('主歌')
  assert.ok(!ui.panel())
  ui.click('歌割统计')
  ui.click('体检')
  ui.click('L02')
  assert.deepEqual(ui.jumps, ['line0', 'line1'])
  assert.ok(!ui.panel())
})

test('a mounted member panel follows preview and draft overlays without changing the original assignments', t => {
  const song = songOf([a])
  song.activeAssignVersionId = 'base'
  song.assignVersions = [{ id: 'other', name: '另版', assignments: { 't0-0': ['ALL'] }, marks: {} }]
  const preview = resolveSongView(song, 'other')
  const draft = overlayDraftAssignmentsOnSong(preview, {})
  const ui = mount(t, song, 1400, { canEditAssignOnly: true, isReadOnlyMember: false })
  assert.ok(ui.panel())
  assert.doesNotMatch(ui.panel().textContent, /行属性|时间码/)
  assert.match(ui.panel().textContent, /独唱\s*1\s*100%/)
  ui.render({ song: preview, isPreviewVersion: true, viewAssignVersionId: 'other' })
  assert.match(ui.panel().textContent, /ALL\s*1\s*100%/)
  ui.render({ song: draft })
  assert.match(ui.panel().textContent, /未分配\s*1\s*100%/)
  ui.click('体检')
  assert.match(ui.panel().textContent, /L01.*未分配/)
  ui.render({ song })
  assert.doesNotMatch(ui.panel().textContent, /未分配/)
  assert.deepEqual(song.sections[0].lines[0].tokens[0].assign, ['a'])
})

test('audit formats reversed timestamps cleanly, skips punctuation-only lines for missing-time, and trims blank readings', () => {
  const song = songOf(
    [{ surface: '夢', reading: '   ', assign: ['a'] }],
    [{ surface: '…' }],
    [{ surface: '光', assign: ['a'] }],
  )
  song.language = 'ja'
  song.sections[0].lines[0].timestamp = 15.1234567
  song.sections[0].lines[1].timestamp = undefined
  song.sections[0].lines[2].timestamp = 12.3456789
  const s = stats(song)
  assert.equal(s.totalUnits, 2)
  assert.equal(s.members.find(m => m.memberId === 'a').soloUnits, 2)
  const issues = audit(song)
  assert.equal(issues.some(i => i.code === 'missing-time'), false)
  const reversed = issues.find(i => i.code === 'reversed-time')
  assert.ok(reversed)
  assert.doesNotMatch(reversed.detail, /12\.3456789|15\.1234567/)
  assert.match(reversed.detail, /00:12\.346/)
  assert.match(reversed.detail, /00:15\.123/)
})

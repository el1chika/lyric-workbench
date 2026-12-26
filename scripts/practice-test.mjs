import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { DOMImplementation } from '@xmldom/xmldom'
import { buildSync } from 'esbuild'
import { act, createElement as h, useContext } from 'react'

// React probes input event support at module load, before mounting the transport slider.
globalThis.document = { oninput: null, createElement: () => ({ style: {} }) }
globalThis.window = { document: globalThis.document }
const { createRoot } = await import('react-dom/client')

const token = (surface, ...assign) => ({ id: surface, surface, assign })
const line = (id, timestamp, ...tokens) => ({ id, code: id, timestamp, tokens })
const fixture = () => ({
  id: 'song', groupId: 'g', title: '练习', language: 'zh',
  members: ['b', 'a', 'c'].map(id => ({ id, name: id, color: '#eee' })),
  sections: [
    { id: 's1', code: '1A', label: '主歌', lines: [
      line('L1', 0, token('开', 'b')), line('L2', 1.25, token('甲', 'a')),
      line('L3', 4, token('合', 'a', 'b'), token('他', 'b')),
      line('L4', 6, token('你', 'b'), token('！', 'a'), token(' ', 'a')),
    ] },
    { id: 's2', code: '1B', label: '副歌', lines: [
      line('L5', 8, token('齐', 'ALL')), line('L6', 11, token('再', 'a')),
      line('L7', undefined, token('尾', 'b')),
    ] },
  ],
  comments: [], audioTracks: [{ id: 'x', label: '主轨' }, { id: 'y', label: '伴奏' }],
})
const member = { role: 'member', id: 'user', memberBindings: [{ groupId: 'g', memberId: 'a' }] }
const practice = () => import('../src/lib/practice.ts')

test('focus matches solo, shared words and optional ALL, never punctuation or whitespace alone', async () => {
  const { isMemberToken, isMemberLine } = await practice()
  const lines = fixture().sections.flatMap(s => s.lines)
  assert.deepEqual(lines.map(l => isMemberLine(l, 'a')), [false, true, true, false, true, true, false])
  assert.equal(isMemberLine(lines[4], 'a', false), false)
  assert.deepEqual(lines[2].tokens.map(t => isMemberToken(t, 'a')), [true, false])
  assert.equal(isMemberToken(token('好', 'ALL'), ''), false)
})

test('personal lyrics keep a single preceding line across sections, without duplicates or phantom rows', async () => {
  const { practiceRows } = await practice()
  const song = fixture(), before = structuredClone(song)
  const rows = includeAll => practiceRows(song, 'a', includeAll).map(r => [r.line.id, r.isLeadIn])
  assert.deepEqual(rows(true), [['L1', true], ['L2', false], ['L3', false], ['L4', true], ['L5', false], ['L6', false]])
  assert.deepEqual(rows(false), [['L1', true], ['L2', false], ['L3', false], ['L5', true], ['L6', false]])
  assert.deepEqual(practiceRows(song, 'c', false), [])
  assert.deepEqual(song, before)
})

test('cue follows the next sung line only and never interrupts a current personal line', async () => {
  const { cueNext } = await practice()
  const song = fixture()
  assert.equal(cueNext(song, 'L1', 'a')?.id, 'L2')
  assert.equal(cueNext(song, 'L2', 'a'), undefined)
  assert.equal(cueNext(song, 'L4', 'a', false), undefined)
  assert.equal(cueNext(song, undefined, 'a'), undefined)
  song.sections[0].lines.splice(1, 0, line('gap', undefined, token('…')))
  assert.equal(cueNext(song, 'L1', 'a')?.id, 'L2')
})

test('navigation traverses adjacent and distant personal lines in either direction, with clamped pre-roll', async () => {
  const { nextMemberLine, computePrerollStart } = await practice()
  const song = fixture()
  const go = (id, direction) => nextMemberLine(song, id, 'a', direction, false)?.id
  assert.deepEqual(['L1', 'L2', 'L3', 'L6'].map(id => go(id, 1)), ['L2', 'L3', 'L6', undefined])
  assert.deepEqual(['L7', 'L6', 'L3', 'L2'].map(id => go(id, -1)), ['L6', 'L3', 'L2', undefined])
  assert.equal(computePrerollStart(1.25), 0)
  assert.equal(computePrerollStart(9.125), 7.125)
  assert.equal(computePrerollStart(9.125, 3), 6.125)
})

test('loop bounds use full-song order, skip invalid/equal following times and allow real track end', async () => {
  const { computeLoopBounds } = await practice()
  const song = fixture()
  assert.deepEqual(computeLoopBounds(song, 'L1', 'L1', 12), { start: 0, end: 1.25 })
  assert.deepEqual(computeLoopBounds(song, 'L2', 'L4', 12), { start: 0.25, end: 8 })
  assert.deepEqual(computeLoopBounds(song, 'L6', 'L7', 12), { start: 10, end: 12 })
  song.sections[0].lines.splice(2, 0, line('gap', NaN), line('same', 1.25), line('earlier', 1))
  assert.deepEqual(computeLoopBounds(song, 'L2', 'L2', 12), { start: 0.25, end: 4 })
})

test('reject missing, inverted, sub-300ms and out-of-track loops instead of spinning the player', async () => {
  const { computeLoopBounds } = await practice()
  const song = fixture()
  for (const [first, last, duration] of [
    ['L7', 'L7', 12], ['L6', 'L6', 0], ['L6', 'L6', Infinity], ['L6', 'L6', 11],
    ['L3', 'L2', 12], ['L2', 'L3', 5], ['L6', 'L6', 9], ['absent', 'L1', 12],
  ]) assert.equal(computeLoopBounds(song, first, last, duration), null)
  song.sections[0].lines[1].timestamp = 0.2
  assert.equal(computeLoopBounds(song, 'L1', 'L1', 12), null)
  song.sections[0].lines[1].timestamp = 5
  assert.equal(computeLoopBounds(song, 'L2', 'L3', 12), null)
})

test('only uniquely bound members default to self; group-scoped bindings sort first without mutating song', async () => {
  const { resolveDefaultFocusMemberId, sortedPracticeMembers } = await practice()
  const song = fixture()
  const resolve = user => resolveDefaultFocusMemberId(song, user)
  assert.equal(resolve(member), 'a')
  for (const role of ['reviewer', 'group_admin', 'super_admin']) assert.equal(resolve({ ...member, role }), '')
  assert.equal(resolve(null), '')
  assert.equal(resolve({ ...member, memberBindings: [{ groupId: 'other', memberId: 'a' }] }), '')
  const multi = { ...member, memberBindings: [...member.memberBindings, { groupId: 'g', memberId: 'c' }] }
  assert.equal(resolve(multi), '')
  assert.deepEqual(sortedPracticeMembers(song, multi).map(m => m.id), ['a', 'c', 'b'])
  assert.deepEqual(song.members.map(m => m.id), ['b', 'a', 'c'])
})

// Exercise real React event handlers and context, replacing only the library, unrelated views and browser media.
function mount(t, song = fixture()) {
  const bundle = buildSync({
    stdin: { contents: `export {default as App} from './src/App'; export {Studio} from './src/components/ui'`, resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false, jsx: 'automatic', loader: { '.css': 'empty' },
    external: ['./lib/useLibrary', ...['Modals', 'Sidebar', 'EditorView', 'ReviewView', 'ShareView', 'SheetExportView', 'TopBar'].map(n => `./components/${n}`)],
  })
  const module = {}, require = createRequire(import.meta.url)
  const lib = { ready: true, db: { settings: { llm: {} } }, currentUser: member, canEditLight: true, isReadOnlyMember: true,
    change: updater => updater(lib.song) }
  let studio, setMode
  new Function('require', 'module', bundle.outputFiles[0].text)(path => {
    if (path === './lib/useLibrary') return { useLibrary: () => lib, share: null }
    if (path === './components/TopBar') return props => { studio = useContext(Studio); setMode = props.setMode; return null }
    if (path.startsWith('./components/')) return () => null
    return require(path)
  }, module)
  const { App, Studio } = module.exports
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem() {} } })
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: 800, HTMLIFrameElement: class {}, setTimeout: () => 0 })
  globalThis.requestAnimationFrame = callback => callback()
  globalThis.document = new DOMImplementation().createDocument('http://www.w3.org/1999/xhtml', 'div', null)
  const host = document.documentElement
  globalThis.Element = host.constructor
  Object.assign(Element.prototype, { addEventListener() {}, removeEventListener() {}, scrollIntoView() {} })
  document.addEventListener = () => {}
  document.body = { classList: { toggle() {}, remove() {} } }
  document.querySelector = () => null
  const create = document.createElement.bind(document)
  document.createElement = tag => {
    const el = Object.assign(create(tag), { style: {} })
    if (tag === 'select') el.options = el.getElementsByTagName('option')
    if (tag === 'audio') {
      Object.defineProperty(el, 'src', { get() { return this.getAttribute('src') || '' } })
      Object.assign(el, { duration: 15, currentTime: 0, readyState: 1, play: async () => { el.paused = false }, paused: true })
      const mediaEvents = {}
      el.addEventListener = (name, handler, capture) => { if (!capture) mediaEvents[name] = handler }
      el.emit = type => act(() => mediaEvents[type]({ type, target: el }))
    }
    return el
  }
  const listeners = {}
  host.addEventListener = (name, listener, capture) => { if (!capture) listeners[name] = listener }
  const root = createRoot(host)
  t.after(() => act(() => root.unmount()))
  const render = next => { lib.song = lib.rawSong = next; act(() => root.render(h(App))) }
  render(song)
  assert.equal(studio.mode, 'review')
  act(() => setMode('booth'))
  const dispatch = (type, target) => act(() => listeners[type]({ type, target, button: 0 }))
  const click = text => {
    const button = Array.from(host.getElementsByTagName('button')).find(b => b.textContent.includes(text))
    assert.ok(button, `missing button: ${text}`)
    dispatch('click', button)
  }
  const byTitle = title => Array.from(host.getElementsByTagName('button')).find(b => b.getAttribute('title')?.startsWith(title))
  return { host, render, click, dispatch, byTitle, get studio() { return studio } }
}

test('practice navigation, line/section loops and stamping use the real player without changing the song', t => {
  const song = fixture(), before = structuredClone(song)
  const ui = mount(t, song)
  const audio = ui.studio.audio.current
  ui.click('仅看我的词')
  assert.doesNotMatch(ui.host.textContent, /尾/)
  ui.click('下一处')
  assert.equal(ui.studio.selected.id, 'L2')
  assert.equal(audio.currentTime, 0)
  assert.equal(audio.paused, false)
  ui.click('下一处')
  assert.equal(audio.currentTime, 2)
  ui.click('循环此句')
  assert.equal(audio.currentTime, 0.25)
  assert.equal(ui.studio.loopRange.end, 4)
  ui.click('循环此段')
  assert.equal(ui.studio.loopRange.end, 8)
  ui.click('打点模式')
  assert.match(ui.host.textContent, /尾/)
  assert.equal(ui.studio.loopRange, null)
  ui.click('打点模式')
  assert.doesNotMatch(ui.host.textContent, /尾/)
  assert.deepEqual(song, before)
})

test('invalid loops never play; track switch, active track deletion, seeking outside and song changes cancel loops', t => {
  const song = fixture(), ui = mount(t, song)
  const loop = (a, b) => { let result; act(() => { result = ui.studio.setLoopRange(a, b) }); return result }
  for (const [a, b] of [[-1, 1], [0, NaN], [1, 1.1], [1, Infinity], [10, 16]]) assert.equal(loop(a, b), false)
  assert.equal(ui.studio.audio.current.paused, true)
  assert.equal(loop(2, 5), true)
  const tracks = Array.from(ui.host.getElementsByTagName('select')).find(el => el.getAttribute('aria-label') === '切换音轨')
  tracks.value = 'y'
  ui.dispatch('change', tracks)
  assert.equal(ui.studio.loopRange, null)
  assert.equal(loop(2, 5), true)
  ui.render({ ...song, audioTracks: song.audioTracks.slice(0, 1) })
  assert.equal(ui.studio.loopRange, null)
  assert.equal(loop(2, 5), true)
  act(() => window.dispatchEvent(Object.assign(new Event('keydown'), { code: 'ArrowRight', key: 'ArrowRight' })))
  assert.equal(ui.studio.loopRange, null)
  assert.equal(loop(2, 5), true)
  ui.studio.audio.current.emit('loadedmetadata')
  const progress = Array.from(ui.host.getElementsByTagName('input')).find(el => el.getAttribute('aria-label') === '播放进度')
  progress.value = '3'
  ui.dispatch('input', progress)
  assert.equal(ui.studio.audio.current.currentTime, 3)
  assert.equal(ui.studio.loopRange.end, 5)
  progress.value = '5.01'
  ui.dispatch('input', progress)
  assert.equal(ui.studio.loopRange, null)
  assert.equal(loop(2, 5), true)
  ui.render({ ...song, id: 'other' })
  assert.equal(ui.studio.loopRange, null)
  ui.render({ ...song, audioTracks: [] })
  assert.equal(loop(0, 1), false)
  ui.click('下一处')
  assert.equal(ui.studio.selected.id, 'L2')
  assert.equal(ui.studio.audio.current.paused, true)
})

test('manual A/B accepts exactly 300ms, then loading a local source clears the range', t => {
  const ui = mount(t), audio = ui.studio.audio.current
  audio.emit('loadedmetadata')
  audio.currentTime = 2
  ui.dispatch('click', ui.byTitle('设定 A'))
  audio.currentTime = 2.3
  ui.dispatch('click', ui.byTitle('设定 B'))
  assert.equal(ui.studio.loopRange?.end, 2.3)
  assert.equal(audio.currentTime, 2)
  const file = Array.from(ui.host.getElementsByTagName('input')).find(el => el.type === 'file')
  file.files = [new File(['synthetic'], 'local.mp3')]
  ui.dispatch('change', file)
  assert.match(audio.src, /^blob:/)
  assert.equal(ui.studio.loopRange, null)
})

test('a filtered practice session cannot accidentally stamp hidden rows with the global shortcut', t => {
  const song = fixture(), ui = mount(t, song)
  const stamp = () => act(() => window.dispatchEvent(Object.assign(new Event('keydown'), { key: 't', code: 'KeyT' })))
  ui.studio.audio.current.currentTime = 3
  ui.click('仅看我的词')
  stamp()
  assert.equal(song.sections[0].lines[0].timestamp, 0)
  ui.click('打点模式')
  stamp()
  assert.equal(song.sections[0].lines[0].timestamp, 3)
  assert.equal(ui.studio.selected.id, 'L2')
})

test('booth normal mode blocks T stamping and hides AudioBar stamp button until stamping mode is enabled', t => {
  const song = fixture(), ui = mount(t, song)
  const stamp = () => act(() => window.dispatchEvent(Object.assign(new Event('keydown'), { key: 't', code: 'KeyT' })))
  const stampBtn = () => Array.from(ui.host.getElementsByTagName('button')).find(b =>
    b.getAttribute('class')?.includes('stamp'))
  ui.studio.audio.current.currentTime = 3
  assert.equal(ui.studio.canStampNow, false)
  assert.equal(stampBtn(), undefined)
  stamp()
  assert.equal(song.sections[0].lines[0].timestamp, 0)
  ui.click('打点模式')
  assert.equal(ui.studio.canStampNow, true)
  assert.ok(stampBtn())
  stamp()
  assert.equal(song.sections[0].lines[0].timestamp, 3)
  assert.equal(ui.studio.selected.id, 'L2')
  ui.click('打点模式')
  assert.equal(ui.studio.canStampNow, false)
  assert.equal(stampBtn(), undefined)
})

test('focus rendering distinguishes uniform/mixed tokens and counts only matching open comments', t => {
  const song = fixture()
  song.comments = [{}, { targetMemberIds: ['a'] }, { targetMemberIds: ['b'] }, { status: 'resolved' }, { assignVersionId: 'other' }]
    .map((note, i) => ({ id: `c${i}`, lineId: 'L2', status: 'open', ...note }))
  const ui = mount(t, song)
  const textOf = name => Array.from(ui.host.getElementsByTagName('span')).filter(el => el.getAttribute('class')?.includes(name)).map(el => el.textContent)
  assert.deepEqual(textOf('focusSelf'), ['甲', '合', '齐', '再'])
  assert.ok(textOf('focusDim').includes('他'))
  assert.deepEqual(textOf('practiceNotes'), ['2 条批注'])
  ui.click('含 ALL')
  assert.deepEqual(textOf('focusSelf'), ['甲', '合', '再'])
  ui.click('打点模式')
  assert.deepEqual(textOf('focusSelf'), [])
  assert.deepEqual(textOf('focusDim'), [])
})

test('untimed and out-of-track phrases only select, and a hidden playing line is safe', t => {
  const song = fixture()
  song.sections[0].lines[1].timestamp = undefined
  song.sections[0].lines[2].timestamp = 20
  const ui = mount(t, song), audio = ui.studio.audio.current
  ui.click('下一处')
  assert.equal(ui.studio.selected.id, 'L2')
  ui.click('下一处')
  assert.equal(ui.studio.selected.id, 'L3')
  assert.equal(audio.paused, true)
  ui.click('仅看我的词')
  ui.click('含 ALL')
  audio.emit('play')
  assert.match(ui.host.textContent, /准备进唱 · L2/)
  audio.currentTime = 6
  audio.emit('timeupdate')
  assert.equal(ui.studio.playingLine, 'L4')
  assert.doesNotMatch(ui.host.textContent, /准备进唱|你！/)
})

test('loop start survives browser frame-aligned seeking before A, while external out-of-range seeking still clears it', t => {
  const ui = mount(t), audio = ui.studio.audio.current
  audio.emit('loadedmetadata')
  let ok
  act(() => { ok = ui.studio.setLoopRange(2, 5, '循环测试', 'sec:s1') })
  assert.equal(ok, true)
  audio.currentTime = 1.98
  audio.emit('seeking')
  audio.emit('seeked')
  assert.deepEqual(ui.studio.loopRange, { start: 2, end: 5, label: '循环测试', key: 'sec:s1' })
  audio.currentTime = 1.5
  audio.emit('seeking')
  assert.equal(ui.studio.loopRange, null)
})

test('mid-song navigation follows playingLine when untouched, keeps pre-roll anchor on repeated clicks, and resets when playback advances', t => {
  const ui = mount(t), audio = ui.studio.audio.current
  audio.emit('loadedmetadata')
  audio.currentTime = 6.2
  audio.emit('play')
  audio.emit('timeupdate')
  assert.equal(ui.studio.playingLine, 'L4')
  ui.click('上一处')
  assert.equal(ui.studio.selected.id, 'L3')
  assert.equal(audio.currentTime, 2)
  // Pre-roll at t=2 places playingLine on L2, yet clicking next immediately must still advance from L3 to L5 (skipping L4).
  audio.emit('timeupdate')
  assert.equal(ui.studio.playingLine, 'L2')
  ui.click('下一处')
  assert.equal(ui.studio.selected.id, 'L5')
  // Once playback naturally moves onward to L6, navigation follows L6 rather than the stale anchor.
  audio.currentTime = 11.2
  audio.emit('timeupdate')
  assert.equal(ui.studio.playingLine, 'L6')
  ui.click('上一处')
  assert.equal(ui.studio.selected.id, 'L5')
})

test('duplicate section codes keep distinct loop button states and clicking an out-of-range cue clears loop immediately', t => {
  const song = fixture()
  song.sections[1].code = '1A'
  const ui = mount(t, song), audio = ui.studio.audio.current
  audio.emit('loadedmetadata')
  const sectionLoops = () => Array.from(ui.host.getElementsByTagName('button')).filter(b =>
    b.getAttribute('class')?.includes('practiceLoop') && b.parentNode?.tagName === 'header')
  assert.equal(sectionLoops().length, 2)
  ui.dispatch('click', sectionLoops()[0])
  assert.equal(sectionLoops()[0].getAttribute('aria-pressed'), 'true')
  assert.equal(sectionLoops()[1].getAttribute('aria-pressed'), 'false')
  // Clicking line L5 (t=8, outside the first section loop [0, 8)) clears the active loop synchronously.
  const l5Body = Array.from(ui.host.getElementsByTagName('div')).find(el => el.getAttribute('id') === 'row-L5')?.firstChild
  assert.ok(l5Body)
  ui.dispatch('click', l5Body)
  assert.equal(ui.studio.loopRange, null)
  assert.equal(audio.currentTime, 8)
})

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { resolveObjectURL } from 'node:buffer'
import test from 'node:test'
import { DOMImplementation } from '@xmldom/xmldom'
import { buildSync } from 'esbuild'
import { act, createElement as h } from 'react'
import { parseStructureByRules } from '../server/structure.js'

// React checks input event support when the client module is first loaded.
globalThis.document = { oninput: null, createElement: () => ({ style: {} }) }
globalThis.window = { document: globalThis.document }
const { createRoot } = await import('react-dom/client')

// Mount the actual import dialog; only the network and browser APIs are substituted.
const bundle = buildSync({
  stdin: { contents: `export {WorkbenchModals} from './src/components/Modals'; export {Studio} from './src/components/ui'; export {formatLrcTime} from './src/lib/kana'; export {exportLrc} from './src/lib/export'`, resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false, jsx: 'automatic',
  external: ['../lib/useLibrary'],
})
const module = {}
const require = createRequire(import.meta.url)
new Function('require', 'module', bundle.outputFiles[0].text)(path => path === '../lib/useLibrary' ? { share: null } : require(path), module)
const { WorkbenchModals, Studio } = module.exports
test('LRC preview and export keep milliseconds without rounding into the next minute', () => {
  const { formatLrcTime } = module.exports
  assert.equal(formatLrcTime(59.999), '[00:59.999]')
  assert.equal(formatLrcTime(60.12), '[01:00.12]')
  assert.equal(formatLrcTime(0), '[00:00.00]')
})
const sample = '[ti:测试歌名]\n[ar:测试歌手]\n[bpm:125]\n[00:00.00]Hello\n[00:00.00]你好\n[00:12.345]Good morning\n[00:12.345]早上好'

function mount(t, existingSong) {
  const db = { groups: [{ id: 'g', name: '团体', members: [] }], songs: [], settings: { llm: {} }, customDict: [] }
  const studio = { song: existingSong ?? { groupId: 'g' }, db, commit: update => update(db), change: update => update(existingSong), notify() {} }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.window = Object.assign(new EventTarget(), { HTMLIFrameElement: class {} })
  globalThis.document = new DOMImplementation().createDocument('http://www.w3.org/1999/xhtml', 'div', null)
  const host = document.documentElement
  globalThis.Element = host.constructor
  Object.assign(Element.prototype, { addEventListener() {}, removeEventListener() {}, showModal() {}, close() {}, focus() {} })
  document.addEventListener = () => {}
  const create = document.createElement.bind(document)
  document.createElement = tag => {
    const element = Object.assign(create(tag), { style: {} })
    if (tag === 'select') element.options = element.getElementsByTagName('option')
    return element
  }
  const handlers = {}
  host.addEventListener = (name, listener, capture) => { if (!capture) handlers[name] = listener }
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    const body = JSON.parse(init.body)
    if (path === '/api/parse-file') return Response.json({text: Buffer.from(body.contentBase64, 'base64').toString()})
    if (path === '/api/llm-structure') {
      try {
        return Response.json(parseStructureByRules(body.lyrics, body.translation))
      } catch (err) {
        return Response.json({ error: err.message, code: err.name === 'LrcAlignmentError' ? 'LRC_ALIGNMENT' : undefined }, { status: err instanceof RangeError ? 413 : 400 })
      }
    }
    if (path === '/api/tokenize') return Response.json({ lines: body.lines.map(surface => [{ surface }]) })
    throw Error(`Unexpected request: ${path}`)
  })
  const root = createRoot(host)
  t.after(() => act(() => root.unmount()))
  const state = { type: existingSong ? 'structure' : 'import' }
  act(() => root.render(h(Studio.Provider, { value: studio }, h(WorkbenchModals, { state, close() {}, choose() {} }))))
  const find = (tag, pred) => Array.from(host.getElementsByTagName(tag)).find(pred)
  const file = find('input', input => input.type === 'file')
  const dispatch = async (type, target) => {
    assert.ok(target, host.textContent)
    await act(async () => handlers[type]({ type, target, button: 0 }))
  }
  return { host, db, file,
    upload: async text => {
      file.files = [new File([text], 'track.lrc')]
      await dispatch('change', file)
    },
    click: text => dispatch('click', find('button', b => b.textContent.includes(text))),
    removeFirst: () => dispatch('click', find('button', b => b.getAttribute('title') === '删除此行')),
    type: (element, value) => {
      element.value = value
      return dispatch('input', element)
    },
    save: () => dispatch('click', host.getElementsByTagName('footer')[0].lastChild),
  }
}

test('file chooser accepts .lrc and the preview shows zero and millisecond timecodes', async t => {
  const ui = mount(t)
  assert.match(ui.file.getAttribute('accept'), /\.lrc\b/)
  await ui.upload(sample)
  await ui.click('智能整理')
  assert.match(ui.host.textContent, /00:00\.00/)
  assert.match(ui.host.textContent, /00:12\.345/)
})

test('pasted LRC honors a manual title and editable preview translations without shifting time', async t => {
  const ui = mount(t)
  const inputs = () => Array.from(ui.host.getElementsByTagName('input'))
  const title = inputs().find(input => input.getAttribute('placeholder') === '输入歌名')
  title.type = 'text'
  await ui.type(title, '人工歌名')
  await ui.type(ui.host.getElementsByTagName('textarea')[0], sample)
  await ui.click('智能整理')
  const translated = inputs().find(input => input.getAttribute('aria-label') === '中文译文')
  assert.ok(translated, ui.host.textContent)
  translated.type = 'text'
  await ui.type(translated, '手动校对')
  await ui.save()
  const [song] = ui.db.songs
  assert.equal(song.title, '人工歌名')
  assert.deepEqual(song.sections.flatMap(s => s.lines.map(l => [l.timestamp, l.translation])), [[0, '手动校对'], [12.345, '早上好']])
})

test('clearing a typed title lets a subsequent upload refill metadata title', async t => {
  const ui = mount(t)
  const title = Array.from(ui.host.getElementsByTagName('input')).find(input => input.getAttribute('placeholder') === '输入歌名')
  title.type = 'text'
  await ui.type(title, '临时')
  await ui.type(title, '')
  await ui.upload(sample)
  await ui.save()
  assert.equal(ui.db.songs[0].title, '测试歌名')
})

test('alignment errors do not suggest retrying with offline rules', async t => {
  const ui = mount(t)
  const [rawBox, cnBox] = Array.from(ui.host.getElementsByTagName('textarea'))
  await ui.type(rawBox, '[00:01]Uno\n[00:02]Dos')
  await ui.type(cnBox, '[00:03]不匹配')
  await ui.click('智能整理')
  assert.match(ui.host.textContent, /译文与原词的行数或时间码不匹配/)
  assert.doesNotMatch(ui.host.textContent, /改用离线规则整理|离线规则整理/)
})

test('a replacement upload refreshes automatic metadata instead of keeping the first file title', async t => {
  const ui = mount(t)
  await ui.upload(sample)
  await ui.upload('[ti:新歌名]\n[00:00]新的原文')
  await ui.save()
  const [song] = ui.db.songs
  assert.deepEqual([song.title, song.subtitle, song.bpm], ['新歌名', '团体', undefined])
})

test('timing-only files give an actionable error rather than creating an empty song', async t => {
  const ui = mount(t)
  await ui.upload('[ti:空歌词]\n[00:01.00]\n[00:12.34]')
  await ui.save()
  assert.equal(ui.db.songs.length, 0)
  assert.match(ui.host.textContent, /未识别到有效歌词/)
})

test('applying pasted LRC to an existing song warns about a replaced cue and preserves untouched cues', async t => {
  const song = { id: 'song', language: 'en', members: [], comments: [], sections: [
    { id: 's', code: '1A', label: 'Verse 1', kind: 'verse', lines: [
      { id: 'l1', code: 'L01', timestamp: 15, tokens: [{ id: 't1', surface: 'Hello' }] },
      { id: 'l2', code: 'L02', timestamp: 20.123, tokens: [{ id: 't2', surface: 'Good morning' }] },
    ] },
  ] }
  const ui = mount(t, song)
  await ui.type(ui.host.getElementsByTagName('textarea')[0], '[00:00]Hello\nGood morning')
  await ui.click('生成整理方案')
  assert.match(ui.host.textContent, /00:15\.00\s*→\s*00:00\.00/)
  assert.equal(song.sections[0].lines[0].timestamp, 15)
  await ui.save()
  assert.deepEqual(song.sections.flatMap(s => s.lines.map(l => [l.id, l.timestamp])), [['l1', 0], ['l2', 20.123]])
})

test('the trial file imports its repeated bilingual chorus at both intended times', async t => {
  const ui = mount(t)
  await ui.upload(await readFile(new URL('../examples/lrc-bilingual-demo.lrc', import.meta.url), 'utf8'))
  await ui.click('智能整理')
  await ui.save()
  const [song] = ui.db.songs
  assert.ok(song, ui.host.textContent)
  const lines = song.sections.flatMap(s => s.lines)
  assert.deepEqual(lines.map(l => l.timestamp), [0, 3.125, 6.5, 9.75, 14, 18.25, 21.999])
  assert.equal(song.language, 'ja')
  assert.ok(lines.every(l => l.translation))
  assert.deepEqual([lines[3].translation, lines[5].translation], ['喊一二，一起跳吧', '喊一二，一起跳吧'])
  assert.notEqual(lines[3].id, lines[5].id)
})

test('deleting a preview line does not shift the earlier time onto its successor', async t => {
  const ui = mount(t)
  await ui.upload(sample)
  await ui.click('智能整理')
  await ui.removeFirst()
  await ui.save()
  const rows = ui.db.songs[0].sections.flatMap(s => s.lines)
  assert.deepEqual(rows.map(l => [l.timestamp, l.translation]), [[12.345, '早上好']])
})

test('exporting and re-importing keeps repeated lines and millisecond boundaries', async t => {
  const ui = mount(t)
  await ui.upload('[ti:往返]\n[00:00][00:59.999]Repeat\n[00:12.34]Next')
  await ui.save()
  let blob
  document.body = ui.host
  Element.prototype.click = function () { blob = resolveObjectURL(this.href) }
  Element.prototype.remove = function () { this.parentNode.removeChild(this) }
  module.exports.exportLrc(ui.db.songs[0])
  const exported = await blob.text()
  assert.match(exported, /\[00:59\.999\]Repeat/)
  await ui.upload(exported)
  await ui.click('智能整理')
  await ui.save()
  assert.equal(ui.db.songs.length, 2)
  assert.deepEqual(ui.db.songs[0].sections.flatMap(s => s.lines.map(l => [l.timestamp, l.tokens[0].surface])),
    [[0, 'Repeat'], [12.34, 'Next'], [59.999, 'Repeat']])
})

for (const organize of [false, true]) {
  test(`${organize ? 'organized' : 'direct'} import commits clean lines, exact times, paired translations and song metadata`, async t => {
    const ui = mount(t)
    await ui.upload(sample)
    if (organize) await ui.click('智能整理')
    await ui.save()
    const [song] = ui.db.songs
    assert.ok(song, ui.host.textContent)
    assert.deepEqual([song.title, song.subtitle, song.bpm, song.language, song.groupId], ['测试歌名', '测试歌手', 125, 'en', 'g'])
    assert.deepEqual(song.sections.flatMap(s => s.lines.map(l => [l.timestamp, l.tokens.map(t => t.surface).join(''), l.translation])),
      [[0, 'Hello', '你好'], [12.345, 'Good morning', '早上好']])
  })
}

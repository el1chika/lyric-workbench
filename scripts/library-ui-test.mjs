import assert from 'node:assert/strict'
import { resolveObjectURL } from 'node:buffer'
import { createRequire } from 'node:module'
import test from 'node:test'
import { DOMImplementation } from '@xmldom/xmldom'
import { buildSync } from 'esbuild'
import { act, createElement as h, useContext } from 'react'
import { createRoot } from 'react-dom/client'

// Mount the real App, TopBar and dialog against synthetic sessions, without network or storage.
const bundle = buildSync({
  stdin: { contents: `export {default as App} from './src/App'; export {Studio, Modal} from './src/components/ui'`, resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false, jsx: 'automatic',
  external: ['./lib/useLibrary', './components/Modals', ...['Sidebar', 'EditorView', 'ReviewView', 'ShareView', 'BoothView', 'SheetExportView', 'AudioBar'].map(name => `./components/${name}`)],
})
let lib, studio, dialog
const module = {}
const require = createRequire(import.meta.url)
new Function('require', 'module', bundle.outputFiles[0].text)((path) => {
  if (path === './lib/useLibrary') return { useLibrary: () => lib, share: null }
  if (path === './components/EditorView') return () => { studio = useContext(Studio); return null }
  if (path === './components/Modals') return { WorkbenchModals: props => {
    dialog = props
    return h(Modal, { title: '设置', close: props.close })
  } }
  if (path.startsWith('./components/')) return () => null
  return require(path)
}, module)
const { App, Studio, Modal } = module.exports

function mount(t, overrides = {}) {
  const song = { id: 's', title: '旧歌', sections: [], members: [], comments: [], shareToken: 'secret' }
  const db = { songs: [song], groups: [], settings: { llm: { endpoint: 'mock', apiKey: 'secret' } }, customDict: [] }
  lib = { authMode: 'users', ready: true, currentUser: { id: 'a', displayName: '甲', role: 'group_admin' },
    db, song, rawSong: song, status: '已保存', loggingOut: false, signingOut: false, ...overrides }
  // xmldom supplies the document tree; bridge only the DOM events needed for React's delegated clicks.
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: 800, HTMLIFrameElement: class {} })
  globalThis.document = new DOMImplementation().createDocument('http://www.w3.org/1999/xhtml', 'div', null)
  const host = document.documentElement
  globalThis.Element = host.constructor
  Object.assign(Element.prototype, { addEventListener() {}, removeEventListener() {}, showModal() {}, close() {}, focus() {} })
  document.addEventListener = () => {}
  document.querySelector = () => null
  const create = document.createElement.bind(document)
  document.createElement = tag => {
    const element = Object.assign(create(tag), { style: {} })
    if (tag === 'select') element.options = element.getElementsByTagName('option')
    return element
  }
  let click
  host.addEventListener = (name, listener, capture) => { if (name === 'click' && !capture) click = listener }
  const root = createRoot(host)
  t.after(() => act(() => root.unmount()))
  const render = patch => { lib = { ...lib, ...patch }; act(() => root.render(h(App))) }
  render({})
  const button = text => Array.from(host.getElementsByTagName('button')).find(b => b.textContent.includes(text))
  return { host, render, button, click: text => act(() => click({ type: 'click', target: button(text), button: 0 })) }
}

test('logout locks both entry points while draining, then freezes the workspace during sign-out', t => {
  const { host, render, button, click } = mount(t, { loggingOut: true })
  click('甲')
  assert.ok(button('退出登录').hasAttribute('disabled'))
  assert.ok(!host.firstChild.hasAttribute('inert'))
  render({ song: null, rawSong: null })
  assert.ok(button('退出登录').hasAttribute('disabled'))
  render({ signingOut: true })
  assert.ok(host.firstChild.hasAttribute('inert'))
  render({ signingOut: false, loggingOut: false })
  assert.ok(!button('退出登录').hasAttribute('disabled'))
  assert.ok(!host.firstChild.hasAttribute('inert'))
})

test('multiplayer conflicts show pending items and explicit discard instead of local-only recovery', t => {
  const { host, render, button } = mount(t)
  render({ conflict: lib.db, conflictDetail: '未保存：旧歌、词库' })
  assert.match(host.textContent, /未保存：旧歌、词库/)
  assert.doesNotMatch(host.textContent, /另存为新歌|本机备份|备份草稿/)
  assert.ok(button('下载'))
  assert.match(button('服务器版本').textContent, /放弃.*全部/)
  render({ authMode: 'local', currentUser: null })
  assert.ok(button('另存为新歌'))
  assert.ok(button('备份草稿'))
})

test('conflict download contains the local draft without share, audio or LLM credentials', async t => {
  const { host, render, click } = mount(t)
  const conflict = {
    ...lib.db,
    songs: [{ ...lib.song, title: '本地修改', audioTracks: [{ url: 'secret' }] }],
    groups: [{ id: 'g', llm: { apiKey: 'secret' } }],
  }
  render({ conflict })
  let downloaded
  document.body = host
  const create = document.createElement
  document.createElement = tag => {
    const element = create(tag)
    if (tag === 'a') {
      element.click = () => { downloaded = resolveObjectURL(element.href) }
      element.remove = () => host.removeChild(element)
    }
    return element
  }
  click('下载')
  const json = await downloaded.text()
  assert.equal(JSON.parse(json).songs[0].title, '本地修改')
  assert.doesNotMatch(json, /secret/)
})

test('expired session hides song title and clears open dialogs and credentials even after same-account login', t => {
  const { host, render } = mount(t)
  act(() => studio.openSettings())
  act(() => dialog.setKey('old-key', 'mock'))
  assert.equal(studio.apiKey, 'old-key')
  assert.equal(host.getElementsByTagName('dialog').length, 1)
  render({ login: true })
  assert.doesNotMatch(document.title, /旧歌/)
  render({ login: false })
  assert.equal(host.getElementsByTagName('dialog').length, 0)
  assert.equal(studio.apiKey, '')
})

test('sign-out freezes modal dialogs and ignores global edit shortcuts', t => {
  let undos = 0
  const { host, render } = mount(t, { canEditFull: true, undo: () => undos++ })
  const shortcut = () => window.dispatchEvent(Object.assign(new Event('keydown'), { ctrlKey: true, key: 'z' }))
  shortcut()
  assert.equal(undos, 1)
  render({ loggingOut: true, signingOut: true })
  shortcut()
  assert.equal(undos, 1)
  act(() => studio.openSettings())
  assert.ok(host.getElementsByTagName('dialog')[0].hasAttribute('inert'))
})

test('a direct account change resets transient editor state, including late dialog callbacks', t => {
  const { host, render } = mount(t)
  act(() => studio.openSettings())
  act(() => dialog.setKey('old-key', 'mock'))
  render({ currentUser: { ...lib.currentUser, id: 'b' } })
  act(() => dialog.setKey('late-key', 'mock'))
  assert.equal(host.getElementsByTagName('dialog').length, 0)
  assert.equal(studio.apiKey, '')
})

// node --test scripts/paint-cache-test.mjs — no browser, server or real library.
import assert from 'node:assert/strict'
import test from 'node:test'
import { cachePaint, clearPaint, restorePaint } from '../src/lib/paintCache.ts'

const key = 'lyric_workbench_local_db_v1'
let reload = 0
const reloadTab = () => import(`../src/lib/paintCache.ts?reload=${++reload}`)

function storage() {
  const data = new Map()
  return {
    data, limit: Infinity,
    get length() { return data.size },
    key: i => [...data.keys()][i] ?? null,
    getItem: k => data.get(k) ?? null,
    removeItem: k => data.delete(k),
    setItem(k, v) {
      const next = new Map(data).set(k, String(v))
      if ([...next.values()].join('').length > this.limit) throw new DOMException('full', 'QuotaExceededError')
      data.set(k, String(v))
    },
  }
}

function install(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true })
  t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name])
}

function fixture(t, pending) {
  install(t, 'sessionStorage', storage())
  install(t, 'localStorage', storage())
  const db = {
    rev: 7, version: 1, groups: [], customDict: [],
    settings: { reviewerName: 'tester', llm: { endpoint: '', model: '', apiKey: '' } },
    songs: ['a', 'b', 'c'].map(id => ({
      id, groupId: 'g', title: id, members: [], comments: [], createdAt: '2026', updatedAt: '2026',
      sections: [{ id: 's', code: '1A', label: 'verse', kind: 'verse', lines: [
        { id: 'l', code: 'L01', tokens: [{ id: 't', surface: '字', assign: [] }] },
      ] }],
    })),
  }
  if (pending) db.customDict.push({ surface: '草稿', reading: 'そうこう' })
  const serialized = JSON.stringify({ db, pending })
  if (pending) sessionStorage.setItem(key + '_pending', serialized)
  else localStorage.setItem(key, serialized)
  clearPaint(serialized)
  return { db, serialized }
}

const token = song => song.sections[0].lines[0].tokens[0]
function paint(db, index, member, pending = [], cache = cachePaint) {
  const song = structuredClone(db.songs[index])
  token(song).assign = [member]
  db.songs[index] = song
  return cache(db, song, pending)
}

test('pending paint survives reload with the original revision, even if another tab replaced the shared snapshot before painting', async t => {
  const { db } = fixture(t)
  const other = { db: { ...structuredClone(db), rev: 8, songs: [] } }
  localStorage.setItem(key, JSON.stringify(other))
  db.songs[2].toJSON = () => assert.fail('serialized an unrelated song')
  assert.equal(paint(db, 0, 'A'), true)
  assert.equal(paint(db, 1, 'B'), true)
  db.songs[1].toJSON = () => assert.fail('serialized a previous delta')
  assert.equal(paint(db, 0, 'C', ['c1']), true)
  assert.equal(localStorage.getItem(key), JSON.stringify(other))
  const fresh = await reloadTab()
  const restored = fresh.restorePaint(other)
  assert.equal(restored.db.rev, 7)
  assert.deepEqual(restored.db.songs.map(s => token(s).assign), [['C'], ['B'], []])
  assert.deepEqual(restored.pending, ['c1'])
  assert.equal(other.db.songs.length, 0)
  assert.equal(paint(restored.db, 2, 'D', ['c1'], fresh.cachePaint), true)
  assert.deepEqual((await reloadTab()).restorePaint(undefined).db.songs.map(s => token(s).assign), [['C'], ['B'], ['D']])
})

test('a full same-tab draft remains the baseline without charging session quota twice', async t => {
  const { db, serialized } = fixture(t, ['c0'])
  sessionStorage.limit = serialized.length + 650
  assert.equal(paint(db, 0, 'A', ['c0', 'c1']), true)
  const draft = JSON.parse(sessionStorage.getItem(key + '_pending'))
  const restored = (await reloadTab()).restorePaint(draft)
  assert.deepEqual(restored.db.customDict, [{ surface: '草稿', reading: 'そうこう' }])
  assert.deepEqual(token(restored.db.songs[0]).assign, ['A'])
  assert.deepEqual(restored.pending, ['c0', 'c1'])
  assert.deepEqual(token(draft.db.songs[0]).assign, [])
})

test('an offline legacy snapshot can start a journal; secrets stay out of the private fallback and deltas', async t => {
  const { db } = fixture(t)
  clearPaint()
  db.settings.llm.apiKey = 'secret-llm'
  db.songs[0].shareToken = 'secret-share'
  db.songs[2].shareToken = 'secret-other'
  db.groups.push({ id: 'g', members: [], llm: { apiKey: 'secret-group' } })
  const fresh = await reloadTab()
  const offline = fresh.restorePaint({ db })
  db.songs[2].toJSON = () => assert.fail('serialized offline library during the first stroke')
  assert.equal(paint(offline.db, 0, 'A', [], fresh.cachePaint), true)
  assert.doesNotMatch([...sessionStorage.data.values()].join(''), /secret-/)
  assert.equal(db.settings.llm.apiKey, 'secret-llm')
  const restored = (await reloadTab()).restorePaint(undefined)
  assert.deepEqual(restored.pending, [])
  assert.deepEqual(token(restored.db.songs[0]).assign, ['A'])
  assert.equal(restored.db.settings.llm.apiKey, '')
})

test('fresh tabs do not replay drafts; clearing after a full snapshot or logout prevents stale replay', async t => {
  const { db, serialized } = fixture(t)
  const sameTab = sessionStorage
  assert.equal(paint(db, 0, 'A'), true)
  globalThis.sessionStorage = storage()
  const clean = JSON.parse(serialized)
  assert.deepEqual((await reloadTab()).restorePaint(clean), clean)
  globalThis.sessionStorage = sameTab
  clearPaint(serialized)
  assert.deepEqual(restorePaint(clean), clean)
  assert.equal(paint(db, 1, 'B'), true)
  assert.deepEqual(restorePaint(clean).db.songs.map(s => token(s).assign), [[], ['B'], []])
  clearPaint()
  assert.equal(sessionStorage.data.size, 0)
  assert.equal(restorePaint(undefined), undefined)
})

test('quota failure reports false, keeps the last committed paint and allows retry', async t => {
  const { db, serialized } = fixture(t)
  sessionStorage.limit = 0
  assert.equal(paint(db, 0, 'A'), false)
  assert.deepEqual(restorePaint(JSON.parse(serialized)), JSON.parse(serialized))
  sessionStorage.limit = Infinity
  assert.equal(paint(db, 0, 'A'), true)
  sessionStorage.limit = [...sessionStorage.data.values()].join('').length
  assert.equal(paint(db, 0, 'too large'), false)
  // The song itself fits, but updating replay metadata fails; restore both old values.
  assert.equal(paint(db, 0, 'B', ['longer comment list']), false)
  assert.deepEqual(restorePaint(undefined).pending, [])
  assert.deepEqual(token((await reloadTab()).restorePaint(undefined).db.songs[0]).assign, ['A'])
  sessionStorage.limit = Infinity
  assert.equal(paint(db, 0, 'retry'), true)
  assert.deepEqual(token(restorePaint(undefined).db.songs[0]).assign, ['retry'])
})

test('inaccessible storage and malformed journal data do not prevent reading an ordinary snapshot', t => {
  const { db, serialized } = fixture(t)
  const clean = JSON.parse(serialized)
  assert.equal(paint(db, 1, 'B'), true)
  for (const k of sessionStorage.data.keys()) sessionStorage.setItem(k, '{')
  assert.deepEqual(restorePaint(clean), clean)
  sessionStorage.setItem('unrelated', 'keep')
  clearPaint()
  assert.deepEqual([...sessionStorage.data], [['unrelated', 'keep']])
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error('blocked') } })
  assert.equal(paint(db, 0, 'A'), false)
  assert.deepEqual(restorePaint(clean), clean)
  assert.doesNotThrow(clearPaint)
})

// Exercise the real hook and API boundary, including fetchDB's revision check.
test('local hook keeps the old tab draft as a conflict instead of replaying onto a newer server', async t => {
  const { makeDB, mountLibrary } = await import('./library-harness.mjs')
  const first = await mountLibrary(t, { role: 'local' })
  const { localStorage, sessionStorage } = first
  const db = makeDB()
  db.rev++
  db.songs[1].title = 'Changed elsewhere'
  const second = await mountLibrary(t, { role: 'local', db, localStorage })
  first.lib.paintSong(song => { token(song).assign = ['m1'] }, 'drag')
  assert.equal(token(second.lib.db.songs[0]).assign, undefined)
  const recovered = await mountLibrary(t, { role: 'local', db, localStorage, sessionStorage })
  assert.equal(recovered.lib.db.rev, 8)
  assert.equal(recovered.lib.conflict.rev, 7)
  assert.equal(recovered.lib.conflict.songs[1].title, 'Song b')
  assert.deepEqual(token(recovered.lib.conflict.songs[0]).assign, ['m1'])
  assert.equal(recovered.requests.some(r => r.method === 'PUT'), false)
})

test('local hook reports a failed cache write and does not replay after a successful save', async t => {
  const { mountLibrary } = await import('./library-harness.mjs')
  const sessionStorage = storage()
  const first = await mountLibrary(t, { role: 'local', sessionStorage })
  sessionStorage.limit = 0
  first.lib.paintSong(song => { token(song).assign = ['m1'] }, 'drag')
  assert.match(first.lib.status, /缓存失败/)
  sessionStorage.limit = Infinity
  first.lib.paintSong(song => { token(song).assign = ['m2'] }, 'drag')
  const { localStorage } = first
  const recovered = await mountLibrary(t, { role: 'local', localStorage, sessionStorage })
  await recovered.settle()
  assert.deepEqual(token(recovered.server.db.songs[0]).assign, ['m2'])
  assert.equal(recovered.requests.filter(r => r.method === 'PUT').length, 1)
  const clean = await mountLibrary(t, { role: 'local', db: recovered.server.db, localStorage, sessionStorage })
  assert.equal(clean.requests.some(r => r.method === 'PUT'), false)
  assert.ok(!clean.lib.conflict)
})

test('a failed full-draft write prevents paint from claiming recovery against a stale baseline', async t => {
  const { mountLibrary } = await import('./library-harness.mjs')
  const sessionStorage = storage()
  const h = await mountLibrary(t, { role: 'local', sessionStorage })
  h.lib.paintSong(song => { token(song).assign = ['m1'] }, 'one')
  const previous = [...sessionStorage.data]
  sessionStorage.limit = 0
  h.lib.commit(db => { db.songs[1].title = 'not yet cached' })
  sessionStorage.limit = Infinity
  h.lib.paintSong(song => { token(song).assign = ['m2'] }, 'two')
  assert.match(h.lib.status, /缓存失败/)
  assert.deepEqual([...sessionStorage.data], previous)
  h.lib.commit(db => { db.songs[1].title = 'now cached' })
  h.lib.paintSong(song => { token(song).assign = ['ALL'] }, 'three')
  assert.doesNotMatch(h.lib.status, /缓存失败/)
  const recovered = await mountLibrary(t, { role: 'local', localStorage: h.localStorage, sessionStorage })
  assert.equal(recovered.lib.db.songs[1].title, 'now cached')
  assert.deepEqual(token(recovered.lib.db.songs[0]).assign, ['ALL'])
})

test('successful paint on another song does not hide an earlier missed delta', t => {
  const { db } = fixture(t)
  sessionStorage.limit = 0
  assert.equal(paint(db, 0, 'A'), false)
  sessionStorage.limit = Infinity
  assert.equal(paint(db, 1, 'B'), false)
  assert.equal(paint(db, 0, 'A'), true)
  assert.deepEqual(restorePaint(undefined).db.songs.map(s => token(s).assign), [['A'], ['B'], []])
})

for (const action of ['audio', 'order']) {
  test(`local ${action} response and painting keep a recoverable private draft at the acknowledged revision`, async t => {
    const { mountLibrary } = await import('./library-harness.mjs')
    const h = await mountLibrary(t, { role: 'local' })
    let finish
    if (action === 'audio') {
      h.lib.applyAudioTracks('a', [], ++h.server.db.rev)
    } else {
      h.once('PUT', '/api/library/order', () => Response.json({ ok: true, rev: ++h.server.db.rev }))
      finish = h.lib.reorderLibraryAction({ songOrderByGroup: { g: ['b', 'a'] } })
    }
    h.lib.paintSong(song => { token(song).assign = ['m1'] }, 'drag')
    await finish
    const { sessionStorage, localStorage } = h
    assert.equal(token(JSON.parse(localStorage.getItem('lyric_workbench_local_db_v1')).db.songs[0]).assign, undefined)
    const recovered = await mountLibrary(t, { role: 'local', db: h.server.db, sessionStorage, localStorage })
    assert.deepEqual(token(recovered.lib.db.songs[0]).assign, ['m1'])
    assert.equal(recovered.lib.conflict, undefined)
  })
}

test('confirmed paint never replays when only shared cache is full', async t => {
  const { mountLibrary } = await import('./library-harness.mjs')
  const localStorage = storage()
  const h = await mountLibrary(t, { role: 'local', localStorage })
  h.lib.paintSong(song => { token(song).assign = ['m1'] }, 'drag')
  localStorage.limit = 0
  assert.equal(await h.lib.flush(), true)
  const recovered = await mountLibrary(t, { role: 'local', db: h.server.db, sessionStorage: h.sessionStorage, localStorage })
  assert.equal(Boolean(recovered.lib.conflict), false)
  assert.deepEqual(token(recovered.lib.db.songs[0]).assign, ['m1'])
})

test('full shared cache does not disable the next private stroke after a confirmed save', async t => {
  const { mountLibrary } = await import('./library-harness.mjs')
  const localStorage = storage()
  const h = await mountLibrary(t, { role: 'local', localStorage })
  h.lib.paintSong(song => { token(song).assign = ['m1'] }, 'drag')
  localStorage.limit = 0
  assert.equal(await h.lib.flush(), true)
  h.lib.paintSong(song => { token(song).assign = ['m2'] }, 'next')
  const recovered = await mountLibrary(t, { role: 'local', db: h.server.db, sessionStorage: h.sessionStorage, localStorage })
  assert.deepEqual(token(recovered.lib.db.songs[0]).assign, ['m2'])
})

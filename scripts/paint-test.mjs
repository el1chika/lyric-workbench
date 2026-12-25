// node --test scripts/paint-test.mjs — real library hook, synthetic songs only.
import assert from 'node:assert/strict'
import test from 'node:test'
import { paintRange, tokensInRange } from '../src/lib/paint.ts'
import { makeSong, mountLibrary } from './library-harness.mjs'

const tokens = song => song.sections.flatMap(section => section.lines.flatMap(line => line.tokens))
const colors = song => tokens(song).map(token => token.assign)

for (const role of ['group_admin', 'local', 'super_admin']) {
  test(`paint touches only active song (${role})`, async t => {
    const h = await mountLibrary(t, { role })
    h.lib.choose('b')
    const { db, rawSong: original } = h.lib
    const before = structuredClone(original)
    const other = tokens(db.songs[0])[0]
    const surface = other.surface
    let reads = 0
    // Both structuredClone and JSON.stringify would read this unrelated lyric.
    Object.defineProperty(other, 'surface', { enumerable: true, get() { reads++; return surface } })

    const start = { id: 'l1', i: 0 }
    const end = { id: 'l1', i: 2 }
    h.lib.paintSong(song => paintRange(song, { word: true, to: start }, ['m1']), 'drag')
    const first = h.lib.rawSong
    assert.deepEqual(colors(first), [['m1'], undefined, undefined])
    assert.notEqual(first, original)
    assert.equal(reads, 0, 'crossing one token must not read another song’s lyrics')
    assert.equal(h.lib.db.songs[0], db.songs[0])
    h.lib.paintSong(song => paintRange(song, { word: true, from: start, to: end }, ['m1']), 'drag')
    assert.deepEqual(colors(h.lib.song), [['m1'], ['m1'], ['m1']])
    assert.deepEqual(colors(first), [['m1'], undefined, undefined])
    assert.deepEqual(original, before)
    assert.equal(h.lib.db.songs[0], db.songs[0])
    assert.equal(reads, 0)

    h.lib.undo()
    assert.deepEqual(colors(h.lib.song), [undefined, undefined, undefined])
    assert.equal(h.lib.canUndo, false)
    h.lib.undo(true)
    assert.deepEqual(colors(h.lib.song), [['m1'], ['m1'], ['m1']])
    assert.equal(h.lib.canRedo, false)
  })
}

test('Shift range includes both endpoints across sections in either direction; line mode ignores token index', () => {
  const song = makeSong()
  song.sections.push({ ...song.sections[0], id: 's2', lines: [
    { id: 'empty', code: 'L02', tokens: [] },
    { id: 'l3', code: 'L03', tokens: [{ id: 't4', surface: '丁' }, { id: 't5', surface: '戊' }] },
  ] })
  const a = { id: 'l1', i: 1 }, b = { id: 'l3', i: 0 }
  const ids = (word, to, from) => tokensInRange(song, { word, to, from }).map(t => t.id)
  assert.deepEqual(ids(true, a, b), ['t2', 't3', 't4'])
  assert.deepEqual(ids(true, b, a), ['t2', 't3', 't4'])
  assert.deepEqual(ids(false, a, b), ['t1', 't2', 't3', 't4', 't5'])
  assert.deepEqual(ids(false, { id: 'l3', i: NaN }), ['t4', 't5'])
  assert.deepEqual(ids(true, b, { id: 'removed', i: 1 }), ['t4'])
  assert.deepEqual(ids(true, { id: 'empty', i: 0 }, a), [])
})

test('multi-member paint and eraser sync only the active version, preserving vocal marks', () => {
  const song = makeSong()
  const active = song.assignVersions[0]
  const other = { ...active, id: 'v2', assignments: { t2: ['ALL'] }, marks: { t2: ['sustain'] } }
  song.assignVersions.unshift(other)
  const before = structuredClone(other)
  tokens(song)[1].marks = ['breath']
  const to = { id: 'l1', i: 1 }
  paintRange(song, { word: false, to }, ['m1', 'm2'])
  assert.deepEqual(colors(song), [['m1', 'm2'], ['m1', 'm2'], ['m1', 'm2']])
  assert.notEqual(tokens(song)[0].assign, tokens(song)[1].assign)
  assert.deepEqual(active.assignments.t2, ['m1', 'm2'])
  paintRange(song, { word: true, to }, [])
  assert.deepEqual(colors(song), [['m1', 'm2'], undefined, ['m1', 'm2']])
  assert.deepEqual(active.assignments, { t1: ['m1', 'm2'], t3: ['m1', 'm2'] })
  assert.deepEqual(active.marks, { t2: ['breath'] })
  assert.deepEqual(other, before)
})

test('paint autosaves only the selected song 400 ms after the last crossing', async t => {
  const h = await mountLibrary(t, { role: 'group_admin' })
  const puts = () => h.requests.filter(r => r.method === 'PUT')
  const from = { id: 'l1', i: 0 }, to = { id: 'l1', i: 1 }
  h.lib.paintSong(song => paintRange(song, { word: true, to: from }, ['ALL']), 'drag')
  h.tick(300)
  h.lib.paintSong(song => paintRange(song, { word: true, from, to }, ['ALL']), 'drag')
  h.tick(399)
  await h.settle()
  assert.equal(puts().length, 0)
  h.tick(1)
  await h.settle()
  assert.deepEqual(puts().map(r => r.path), ['/api/songs/a'])
  assert.deepEqual(puts()[0].body.assignVersions[0].assignments, { t1: ['ALL'], t2: ['ALL'] })
})

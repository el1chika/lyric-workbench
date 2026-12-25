import assert from 'node:assert/strict'
import test from 'node:test'
import { makeSong, mountLibrary } from './library-harness.mjs'

const songPath = '/api/songs/a', dictPath = '/api/custom-dict'
const entry = { surface: '山', reading: 'やま' }
const comment = { id: 'c1', lineId: 'GLOBAL', category: 'other', status: 'open', body: 'check', createdAt: '2026-01-01T00:00:00Z' }
const writes = h => h.requests.filter(r => ['PUT', 'DELETE'].includes(r.method))
const revisions = h => writes(h).map(r => r.headers.get('x-library-rev'))
const rename = h => h.lib.change(s => { s.title = 'local' })
const offline = () => { throw new TypeError('offline') }

test('scoped writes use original baseline: only the other song changed, retry once and retain new guest comments', async t => {
  const h = await mountLibrary(t)
  rename(h)
  h.server.db.songs[1].title = 'theirs'
  const guestTime = '2026-01-02T00:00:00.000Z'
  h.server.db.songs[0].comments.push({ ...comment, createdAt: guestTime })
  h.server.db.songs[0].updatedAt = guestTime
  h.server.db.rev++
  const saved = await h.lib.flush()
  assert.deepEqual(revisions(h), ['7', '8'])
  assert.equal(saved, true)
  assert.deepEqual(h.server.db.songs.map(s => s.title), ['local', 'theirs'])
  assert.deepEqual(h.lib.rawSong.comments.map(c => c.id), ['c1'])
})

for (const scenario of ['same song', 'deleted song', 'new ID collision', 'dictionary']) {
  test(`scoped writes use original baseline: ${scenario} pauses with the unsaved edit`, async t => {
    const h = await mountLibrary(t)
    const db = h.server.db
    if (scenario === 'dictionary') {
      h.lib.commit(d => d.customDict.push(entry))
      db.customDict.push({ ...entry, reading: 'さん' })
    } else if (scenario === 'new ID collision') {
      h.lib.commit(d => d.songs.push({ ...makeSong('c'), title: 'local' }))
      db.songs.push({ ...makeSong('c'), title: 'theirs' })
    } else {
      rename(h)
      if (scenario === 'deleted song') db.songs.shift()
      else db.songs[0].title = 'theirs'
    }
    db.rev++
    const remote = structuredClone(db)
    assert.equal(await h.lib.flush(), false)
    assert.deepEqual(revisions(h), ['7'])
    assert.ok(h.lib.conflict)
    const draft = h.lib.conflict
    if (scenario === 'dictionary') assert.deepEqual(draft.customDict, [entry])
    else assert.ok(draft.songs.some(s => s.title === 'local'))
    assert.equal(await h.lib.flush(), false)
    assert.equal(writes(h).length, 1)
    assert.deepEqual(h.server.db, remote)
    assert.equal(h.emit('beforeunload').defaultPrevented, true)
  })
}

test('a second conflict stops the cross-song retry even if a third write would succeed', async t => {
  const h = await mountLibrary(t)
  rename(h)
  h.server.db.rev++
  h.once('PUT', songPath, (_, next) => next())
  h.once('PUT', songPath, (_, next) => { h.server.db.rev++; return next() })
  assert.equal(await h.lib.flush(), false)
  assert.deepEqual(revisions(h), ['7', '8'])
  assert.ok(h.lib.conflict)
})

test('partial save: a failed dictionary write does not replay the acknowledged song', async t => {
  const h = await mountLibrary(t)
  h.lib.change((s, db) => { s.title = 'accepted'; db.customDict.push(entry) })
  // Force a successful first response even on an old client missing its precondition.
  h.once('PUT', songPath, ({ body }) => {
    const { knownComments, ...song } = body
    h.server.db.songs[0] = song
    return Response.json({ rev: ++h.server.db.rev, song, added: [] })
  })
  h.once('PUT', dictPath, offline)
  assert.equal(await h.lib.flush(), false)
  assert.deepEqual(h.lib.db.customDict, [entry])
  assert.equal(h.emit('beforeunload').defaultPrevented, true)
  const saved = await h.lib.flush()
  assert.deepEqual(writes(h).map(r => r.path), [songPath, dictPath, dictPath])
  assert.equal(saved, true)
  assert.deepEqual(revisions(h), ['7', '8', '8'])
  assert.deepEqual(h.server.db.customDict, [entry])
  assert.equal(h.emit('beforeunload').defaultPrevented, false)
})

test('partial revision: a comment response cannot authorize overwriting an unseen whole-library edit', async t => {
  const h = await mountLibrary(t, { role: 'super_admin' })
  rename(h)
  h.server.db.songs[1].title = 'unseen'
  h.server.db.rev++
  await h.lib.saveCommentAction('a', comment)
  const saved = await h.lib.flush()
  assert.equal(h.server.db.songs[1].title, 'unseen')
  assert.equal(saved, false)
  assert.ok(h.lib.conflict)
  assert.equal(h.lib.conflict.songs[0].title, 'local')
})

test('partial revision: rebasing song A must not silently authorize an older queued edit of B', async t => {
  const h = await mountLibrary(t)
  h.lib.commit(db => { db.songs[0].title = 'local A'; db.songs[1].title = 'local B' })
  h.server.db.songs[1].title = 'remote B'
  h.server.db.rev++
  assert.equal(await h.lib.flush(), false)
  assert.deepEqual(h.server.db.songs.map(s => s.title), ['local A', 'remote B'])
  assert.equal(h.lib.conflict?.songs[1].title, 'local B')
})

test('delete uses the original revision and never deletes a remotely edited song', async t => {
  const h = await mountLibrary(t)
  h.server.db.songs[0].title = 'remote'
  h.server.db.rev++
  await h.lib.deleteSongAction('a').catch(() => {})
  assert.deepEqual(revisions(h), ['7'])
  assert.equal(h.server.db.songs[0].title, 'remote')
  assert.equal(h.lib.rawSong.id, 'a')
})

test('a failed DELETE preserves a queued song change for retry', async t => {
  const h = await mountLibrary(t)
  rename(h)
  h.once('DELETE', songPath, offline)
  await h.lib.deleteSongAction('a').catch(() => {})
  assert.equal(h.lib.rawSong.title, 'local')
  assert.equal(await h.lib.flush(), true)
  assert.equal(h.server.db.songs[0].title, 'local')
  assert.deepEqual(writes(h).map(r => r.method), ['DELETE', 'PUT'])
})

test('group member synchronization cannot discard changes after a failed flush', async t => {
  const h = await mountLibrary(t)
  rename(h)
  h.once('PUT', songPath, offline)
  await h.lib.saveGroupAction(h.lib.db.groups[0], false, true).catch(() => {})
  assert.deepEqual(writes(h).map(r => r.path), [songPath])
  assert.equal(h.lib.rawSong.title, 'local')
})

test('428 preserves a recoverable draft and directs the user to update instead of blindly retrying', async t => {
  const h = await mountLibrary(t)
  rename(h)
  h.once('PUT', songPath, () => Response.json({ error: 'missing revision' }, { status: 428 }))
  assert.equal(await h.lib.flush(), false)
  assert.equal(h.lib.rawSong.title, 'local')
  assert.match([h.lib.error, h.lib.status, h.lib.conflictDetail, ...h.alerts].join(' '), /刷新|更新|重新加载/)
  assert.equal(h.emit('beforeunload').defaultPrevented, true)
})

test('accepting the server version in users mode never persists either full library in browser storage', async t => {
  const h = await mountLibrary(t, { role: 'super_admin' })
  rename(h)
  h.server.db.songs[0].title = 'server'
  h.server.db.rev++
  assert.equal(await h.lib.flush(), false)
  assert.ok(h.lib.conflict)
  await h.lib.keepServer()
  assert.equal(h.lib.rawSong.title, 'server')
  assert.equal(h.lib.conflict, undefined)
  assert.deepEqual([...h.localStorage.writes, ...h.sessionStorage.writes].map(w => w.key), [])
})

for (const operation of ['order', 'restore', 'comment', 'group']) {
  test(`confirmed ${operation} changes are part of the baseline on a later cross-song retry`, async t => {
    const h = await mountLibrary(t)
    const remote = h.server.db
    const a = remote.songs[0]
    if (operation === 'order') {
      h.once('PUT', '/api/library/order', () => {
        a.order = 1; remote.songs[1].order = 0
        return Response.json({ ok: true, rev: ++remote.rev })
      })
      await h.lib.reorderLibraryAction({ songOrderByGroup: { g: ['b', 'a'] } })
    } else if (operation === 'restore') {
      a.title = 'restored'
      h.lib.applySongFromServer(structuredClone(a), ++remote.rev)
    } else if (operation === 'group') {
      a.members.pop()
      await h.lib.saveGroupAction(remote.groups[0], false, true)
    } else {
      await h.lib.saveCommentAction('a', { ...comment, authorUserId: 'alice' })
    }
    remote.songs[1].title = 'someone else'; remote.rev++
    rename(h)
    assert.equal(await h.lib.flush(), true)
    assert.equal(remote.songs[0].title, 'local')
    assert.equal(remote.songs[1].title, 'someone else')
  })
}

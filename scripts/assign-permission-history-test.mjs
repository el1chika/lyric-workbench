import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAssignHistoryStore, hashAssignments } from '../server/assignHistory.js'

const password = 'test-password-assign'
const time = '2025-01-01T00:00:00.000Z'
const group = 'assign-group', otherGroup = 'other-group'
const members = [{ id: 'a', name: 'A', color: '#ffaa00' }, { id: 'b', name: 'B', color: '#99ccff' }]
const vocalComment = { id: 'comment', lineId: 'line', body: 'Original comment', category: 'vocal', status: 'open', createdAt: time }
const privateComment = { ...vocalComment, id: 'private', body: 'Private comment', targetMemberIds: ['b'] }
const tokens = (song) => song.sections[0].lines[0].tokens
const version = (id, assignments, marks = {}) => ({ id, name: id, assignments, marks, createdAt: time, updatedAt: time })
const legacySong = (id, groupId = group) => ({
  id, groupId, title: 'Song', notes: 'Original notes', createdAt: time, updatedAt: time, members,
  sections: [{ id: 'section', code: 'A', label: 'Verse', kind: 'verse', lines: [{ id: 'line', code: 'A1', tokens: [
    { id: 't1', surface: '歌', assign: ['a'], reading: 'うた', romaji: 'uta', marks: ['breath'] },
    { id: 't2', surface: '声', assign: ['b'] },
    { id: 'old', surface: '旧', assign: ['b'], marks: ['sustain'] },
  ] }] }],
  comments: [vocalComment, privateComment],
})
const explicitSong = (id, groupId = group) => ({
  ...legacySong(id, groupId), activeAssignVersionId: 'main', assignVersions: [
    version('main', { t1: ['a'], t2: ['b'], old: ['b'] }, { t1: ['breath'], old: ['sustain'] }),
    version('side', { t1: ['b'] }, { t2: ['break'] }),
  ],
})

async function isolatedDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-assign-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

test('assignment permission and history HTTP routes', async (t) => {
  const dir = await isolatedDir(t)
  const previous = { ...process.env }
  Object.assign(process.env, {
    AUTH_MODE: 'users', PORT: '0', LYRIC_HOST: '127.0.0.1', COOKIE_SECURE: 'false', ADMIN_TOKEN: '',
    INIT_ADMIN_USER: 'root_admin', INIT_ADMIN_PASS: password, LYRIC_DATA_DIR: dir,
  })
  let server
  t.after(async () => {
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    process.env = previous
  })
  const app = await import('../server/index.js')
  server = app.server
  const { url } = await app.serverReady
  async function api(method, path, cookie, body, expected = 200) {
    const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }
    const response = await fetch(`${url}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const data = await response.json()
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data).slice(0, 700)}`)
    return { data, cookie: response.headers.get('Set-Cookie')?.split(';')[0] }
  }
  const login = (username) => api('POST', '/auth/login', null, { username, password })
  const root = (await login('root_admin')).cookie
  for (const id of [group, otherGroup]) await api('POST', '/groups', root, { id, name: id, members }, 201)
  const newUser = async (actor, username, role, options = {}, expected = 201) => (await api('POST', '/users', actor, {
    username, password, role, groupIds: [group], ...options,
  }, expected)).data.user
  await newUser(root, 'manager', 'group_admin', { canAssignLyrics: true })
  const manager = (await login('manager')).cookie
  const memberUser = await newUser(manager, 'member', 'member', { memberBindings: [{ groupId: group, memberId: 'a' }] })
  const deniedUser = await newUser(root, 'denied', 'member', { canAssignLyrics: false })
  const otherUser = await newUser(root, 'other', 'member', { groupIds: [otherGroup], canAssignLyrics: true })
  const reviewUser = await newUser(manager, 'review', 'reviewer', { canAssignLyrics: true })
  const [member, denied, other, reviewer] = await Promise.all(['member', 'denied', 'other', 'review'].map(async (name) => (await login(name)).cookie))
  const storedSong = async (id) => (await api('GET', '/db', root)).data.songs.find((song) => song.id === id)
  const updateUser = async (actor, id, body, expected = 200) => (await api('PATCH', `/users/${id}`, actor, body, expected)).data.user
  const save = async (id, actor, body, expected = 200) => (await api('PATCH', `/songs/${id}/member-assignments`, actor, body, expected)).data
  const history = async (id, actor, query = '', expected = 200) => (await api('GET', `/songs/${id}/assign-history${query}`, actor, undefined, expected)).data
  const manual = async (id, actor, body, expected = 201) => (await api('POST', `/songs/${id}/assign-history/snapshots`, actor, body, expected)).data.snapshot
  const restore = async (id, actor, snapId, body, expected = 200) => (await api('POST', `/songs/${id}/assign-history/${snapId}/restore`, actor, body, expected)).data
  const deleteSnapshot = (id, actor, snapId, expected = 200) => api('DELETE', `/songs/${id}/assign-history/${snapId}`, actor, undefined, expected)
  const historyFile = (id) => join(dir, 'assign-history', `${id}.json`)

  await t.test('only scoped managers can grant permission, without replacing sessions', async () => {
    assert.equal(memberUser.canAssignLyrics, false)
    assert.equal(deniedUser.canAssignLyrics, false)
    assert.equal(Object.hasOwn(reviewUser, 'canAssignLyrics'), false)
    assert.equal(Object.hasOwn((await api('GET', '/auth/me', manager)).data.user, 'canAssignLyrics'), false)
    await api('PUT', '/songs/song-a', root, explicitSong('song-a'))
    await api('PUT', '/songs/song-b', root, explicitSong('song-b', otherGroup))
    await save('song-a', member, { assignments: {} }, 403)
    await save('song-a', denied, { assignments: {} }, 403)
    await save('song-a', reviewer, { assignments: {} }, 403)
    await save('song-a', null, { assignments: {} }, 401)
    await updateUser(manager, otherUser.id, { canAssignLyrics: false }, 403)
    await updateUser(manager, memberUser.id, { canAssignLyrics: true, role: 'group_admin' }, 403)
    await updateUser(manager, memberUser.id, { canAssignLyrics: true, groupIds: [group, otherGroup] }, 403)
    await updateUser(member, memberUser.id, { canAssignLyrics: true }, 403)
    await newUser(manager, 'cross', 'member', { groupIds: [otherGroup], canAssignLyrics: true }, 403)
    await newUser(manager, 'elevated', 'group_admin', { canAssignLyrics: true }, 403)
    await newUser(root, 'invalid', 'member', { canAssignLyrics: 'true' }, 400)
    await updateUser(root, memberUser.id, { canAssignLyrics: null }, 400)
    assert.equal((await updateUser(root, memberUser.id, { canAssignLyrics: true })).canAssignLyrics, true)
    assert.equal((await updateUser(manager, memberUser.id, { canAssignLyrics: false })).canAssignLyrics, false)
    await save('song-a', member, { assignments: {} }, 403)
    await updateUser(manager, memberUser.id, { canAssignLyrics: true })
    assert.equal((await updateUser(manager, memberUser.id, { displayName: 'Vocal Editor' })).canAssignLyrics, true)
    assert.equal((await api('GET', '/auth/me', member)).data.user.canAssignLyrics, true)
    const movedRole = await updateUser(root, otherUser.id, { canAssignLyrics: true, role: 'reviewer' })
    assert.equal(Object.hasOwn(movedRole, 'canAssignLyrics'), false)
    assert.equal((await updateUser(root, otherUser.id, { role: 'member' })).canAssignLyrics, false)
    const accounts = JSON.parse(await readFile(join(dir, 'users.json'), 'utf8'))
    assert.equal(accounts.find(({ id }) => id === memberUser.id).canAssignLyrics, true)
    assert.equal(Object.hasOwn(accounts.find(({ id }) => id === reviewUser.id), 'canAssignLyrics'), false)
  })

  await t.test('member can change only assignments and can read only scoped history', async () => {
    const first = await save('song-a', member, { assignments: { t1: ['a', 'b', 'a'], t2: ['ALL'], old: [] }, note: '  duet  ',
      notes: 'spoof', sections: [], comments: [], marks: { t1: ['break'] }, activeAssignVersionId: 'side' })
    assert.equal(first.changedCount, 3)
    assert.equal(first.versionId, 'main')
    assert.equal(first.snapshot.label, 'duet')
    assert.equal(first.snapshot.authorName, 'Vocal Editor')
    assert.equal(first.snapshot.authorUserId, memberUser.id)
    assert.equal(first.snapshot.authorRole, 'member')
    assert.deepEqual(first.snapshot.assignments, { t1: ['a', 'b'], t2: ['ALL'] })
    assert.deepEqual(first.snapshot.tokenSurfaces, { t1: '歌', t2: '声', old: '旧' })
    assert.equal(Object.hasOwn(first.song, 'notes'), false)
    assert.deepEqual(first.song.comments, [vocalComment])
    assert.deepEqual(tokens(first.song), [
      { id: 't1', surface: '歌', assign: ['a', 'b'], reading: 'うた', romaji: 'uta', marks: ['breath'] },
      { id: 't2', surface: '声', assign: ['ALL'] }, { id: 'old', surface: '旧', marks: ['sustain'] },
    ])
    const main = await history('song-a', member, '?versionId=main')
    assert.equal(main.canManage, false)
    assert.deepEqual(main.snapshots.map(({ kind }) => kind), ['auto', 'baseline'])
    assert.deepEqual(main.snapshots[1].assignments, { t1: ['a'], t2: ['b'], old: ['b'] })
    assert.equal((await history('song-a', denied)).canManage, false)
    assert.equal((await history('song-a', manager)).canManage, true)
    assert.equal((await history('song-a', reviewer)).canManage, false)
    await history('song-b', member, '', 403)
    await history('song-a', other, '', 401) // The role change above invalidated this old cookie, not assignment toggles.
    await history('song-a', member, '?versionId=main&versionId=side', 400)
    const noOp = await save('song-a', member, { assignments: { t1: ['b', 'a'], t2: ['ALL'] } })
    assert.equal(noOp.changedCount, 0)
    assert.equal(noOp.rev, first.rev)
    assert.deepEqual(noOp.song, first.song)
    assert.equal(Object.hasOwn(noOp, 'snapshot'), false)
    const side = await save('song-a', member, { versionId: 'side', assignments: { t1: ['ALL'] }, note: 'side one' })
    const side2 = await save('song-a', member, { versionId: 'side', assignments: { t2: ['b'] }, note: 'side two' })
    assert.notEqual(side.snapshot.id, side2.snapshot.id)
    assert.equal(side2.song.activeAssignVersionId, 'main')
    assert.deepEqual(tokens(side2.song).map(({ assign }) => assign), [['a', 'b'], ['ALL'], undefined])
    assert.deepEqual(side2.song.assignVersions[1].assignments, { t2: ['b'] })
    assert.deepEqual(side2.song.assignVersions[1].marks, { t2: ['break'] })
    assert.deepEqual((await history('song-a', root, '?versionId=side')).snapshots.map(({ kind }) => kind), ['auto', 'auto', 'baseline'])
    const stored = await storedSong('song-a')
    assert.deepEqual(stored.comments, [vocalComment, privateComment])
    assert.equal(stored.notes, 'Original notes')

    for (const invalid of [
      { assignments: [] }, { assignments: { t1: 'a' } }, { assignments: { t1: ['ghost'] } }, { assignments: { missing: [] } },
      { assignments: { t1: [null] } }, { assignments: { t1: ['ALL', 'a'] } }, { assignments: { t1: ['ALL', 'a'] }, force: true },
      { assignments: {}, note: 'x'.repeat(121) }, { assignments: {}, note: false },
      { assignments: {}, force: 1 }, { assignments: {}, baseAssignmentsHash: 1 }, { assignments: {}, baseVersionUpdatedAt: null },
    ]) await save('song-a', member, invalid, 400)
    await save('song-a', member, { assignments: {}, versionId: 'missing' }, 404)
    await save('song-b', member, { assignments: {} }, 403)
    assert.deepEqual(await storedSong('song-a'), stored)

    for (const [method, route, body] of [
      ['PUT', '/songs/song-a', stored], ['DELETE', '/songs/song-a'], ['DELETE', `/groups/${group}`],
      ['POST', '/songs/song-a/comments', {}], ['PATCH', '/songs/song-a/comments/comment', {}],
      ['DELETE', '/songs/song-a/comments/comment'], ['PATCH', '/songs/song-a/reviewer-edits', {}],
    ]) await api(method, route, member, body, 403)
    for (const actor of [member, reviewer]) {
      await manual('song-a', actor, { label: 'no' }, 403)
      await restore('song-a', actor, side.snapshot.id, {}, 403)
      await deleteSnapshot('song-a', actor, side.snapshot.id, 403)
    }
    await updateUser(root, memberUser.id, { canAssignLyrics: false })
    await save('song-a', member, { assignments: {} }, 403)
    assert.equal((await api('GET', '/auth/me', member)).data.user.canAssignLyrics, false)
    await updateUser(manager, memberUser.id, { canAssignLyrics: true })
  })

  await t.test('long legacy saves, stale assignment conflicts, and forced saves', async () => {
    const long = legacySong('long-song')
    const added = Array.from({ length: 1900 }, (_, i) => ({ id: `extra-token-${String(i).padStart(26, '0')}`, surface: '歌' }))
    tokens(long).push(...added)
    const { data: created } = await api('PUT', '/songs/long-song', root, long)
    const diskBefore = await readFile(join(dir, 'db.json'), 'utf8')
    const noOp = await save('long-song', member, { assignments: { t1: ['a'], t2: ['b'], old: ['b'] } })
    assert.equal(noOp.rev, created.rev)
    assert.equal(noOp.changedCount, 0)
    assert.equal(noOp.versionId, 'default')
    assert.equal(Object.hasOwn(noOp.song, 'assignVersions'), false)
    assert.equal(await readFile(join(dir, 'db.json'), 'utf8'), diskBefore)
    await save('long-song', member, { versionId: 'wrong', assignments: {} }, 404)
    const payload = { assignments: Object.fromEntries(added.map(({ id }) => [id, ['a']])) }
    assert.ok(JSON.stringify(payload).length > 64 * 1024)
    const result = await save('long-song', member, payload)
    assert.equal(result.song.activeAssignVersionId, 'default')
    assert.equal(result.changedCount, added.length + 3)
    assert.deepEqual(result.song.assignVersions[0].marks, { t1: ['breath'], old: ['sustain'] })
    assert.deepEqual((await history('long-song', member, '?versionId=default')).snapshots[1].assignments, { t1: ['a'], t2: ['b'], old: ['b'] })

    const initial = { t1: ['a', 'b'], t2: ['ALL'] }
    const baseAssignmentsHash = createHash('sha256').update(JSON.stringify(initial)).digest('hex')
    const before = await storedSong('song-a')
    await api('PATCH', '/songs/song-a/reviewer-edits', reviewer, { tokenEdits: [{ lineId: 'line', tokenId: 't1', marks: ['break'] }] })
    const adminSave = await save('song-a', manager, { assignments: { t1: ['b'] }, baseAssignmentsHash, baseVersionUpdatedAt: before.assignVersions[0].updatedAt })
    const conflict = await save('song-a', member, { assignments: { t2: ['ALL'] }, baseAssignmentsHash }, 409)
    assert.equal(conflict.code, 'ASSIGN_CONFLICT')
    assert.equal(conflict.rev, adminSave.rev)
    assert.deepEqual(conflict.song.assignVersions[0].assignments, { t1: ['b'] })
    assert.equal(Object.hasOwn(conflict.song, 'notes'), false)
    const timestampConflict = await save('song-a', member, { assignments: {}, baseVersionUpdatedAt: before.assignVersions[0].updatedAt }, 409)
    assert.equal(timestampConflict.code, 'ASSIGN_CONFLICT')
    const forced = await save('song-a', member, { assignments: { t2: ['ALL'] }, baseAssignmentsHash, force: true })
    assert.deepEqual(forced.song.assignVersions[0].assignments, { t2: ['ALL'] })
    assert.deepEqual(tokens(forced.song)[0].marks, ['break'])
  })

  await t.test('stale drafts conflict after retokenizing and member removal, then force prunes vanished IDs', async () => {
    const id = 'retokenized-song'
    const initial = explicitSong(id)
    await api('PUT', `/songs/${id}`, root, initial)
    const draft = {
      assignments: { old: ['a'], t1: ['a', 'b'], t2: ['b'] },
      baseAssignmentsHash: hashAssignments(initial.assignVersions[0].assignments),
      baseVersionUpdatedAt: initial.assignVersions[0].updatedAt,
    }
    const { data: baseline } = await api('GET', '/db', manager)
    const edited = baseline.songs.find((song) => song.id === id)
    tokens(edited)[0].assign = ['ALL']
    delete tokens(edited)[1].assign
    tokens(edited).pop()
    edited.members = [members[0]]
    edited.comments = [vocalComment]
    const { data: updated } = await api('PUT', `/songs/${id}`, manager, { ...edited, rev: baseline.rev })
    const conflict = await save(id, member, draft, 409)
    assert.equal(conflict.code, 'ASSIGN_CONFLICT')
    assert.equal(conflict.rev, updated.rev)
    assert.deepEqual(tokens(conflict.song).map(({ id }) => id), ['t1', 't2'])
    assert.deepEqual(conflict.song.members.map(({ id }) => id), ['a'])
    await save(id, member, { assignments: draft.assignments }, 400)
    const forced = await save(id, member, { ...draft, force: true })
    assert.deepEqual(forced.song.assignVersions[0].assignments, { t1: ['a'] })
    assert.deepEqual(tokens(forced.song).map(({ assign }) => assign), [['a'], undefined])
  })

  await t.test('coalescing respects manual snapshots; rollback backs up and skips removed tokens', async () => {
    const id = 'history-song'
    const route = `/songs/${id}`
    await api('PUT', route, root, legacySong(id))
    const edit = async (callback, actor = root) => {
      const song = await storedSong(id)
      callback(song)
      return api('PUT', route, actor, song)
    }
    await edit((song) => {
      // Initialize a differently named version; active tokens beat a stale version map.
      song.assignVersions = [version('main', { t1: ['a'], t2: ['b'], old: ['b'] })]
      song.activeAssignVersionId = 'main'
      tokens(song)[0].assign = ['b']
    })
    const initialHistory = (await history(id, root)).snapshots
    assert.deepEqual(initialHistory.map(({ kind }) => kind), ['auto', 'baseline'])
    const [initialAuto, initialBaseline] = initialHistory
    assert.deepEqual(initialBaseline.assignments, { t1: ['a'], t2: ['b'], old: ['b'] })
    await edit((song) => { tokens(song)[0].assign = ['a', 'b'] })
    const afterCoalescing = (await history(id, root)).snapshots
    assert.deepEqual(afterCoalescing.map(({ id }) => id), [initialAuto.id, initialBaseline.id])
    assert.ok(afterCoalescing[0].updatedAt > initialAuto.updatedAt)
    assert.equal(afterCoalescing[0].createdAt, initialAuto.createdAt)
    assert.deepEqual(afterCoalescing[0].assignments.t1, ['a', 'b'])
    await edit((song) => { tokens(song)[0].assign = ['b', 'a', 'b'] })
    assert.deepEqual((await history(id, root)).snapshots, afterCoalescing)
    await edit((song) => { tokens(song)[0].assign = ['a'] })
    assert.deepEqual((await history(id, root)).snapshots, [initialBaseline])
    await edit((song) => { tokens(song)[0].assign = ['a', 'b'] })

    await manual(id, root, { label: '' }, 400)
    await manual(id, root, { label: 'x'.repeat(121) }, 400)
    await manual(id, manager, { label: 'exists?', versionId: 'missing' }, 404)
    await manual('song-b', manager, { label: 'cross-group' }, 403)
    const pinned = await manual(id, manager, { label: '  take one  ' })
    const duplicate = await manual(id, root, { label: 'take two', versionId: 'main' })
    assert.equal(pinned.label, 'take one')
    assert.deepEqual(pinned.assignments, duplicate.assignments)
    assert.notEqual(pinned.id, duplicate.id)
    await edit((song) => {
      tokens(song)[0].assign = ['ALL']
      tokens(song).pop()
      song.members = [members[0]]
      song.comments = song.comments.filter(({ targetMemberIds }) => !targetMemberIds?.includes('b'))
    })
    const afterManual = (await history(id, root)).snapshots
    assert.deepEqual(afterManual.map(({ kind }) => kind), ['auto', 'manual', 'manual', 'auto', 'baseline'])
    assert.equal(afterManual[0].tokenSurfaces.old, '旧')
    assert.equal(afterManual[1].id, duplicate.id)
    await deleteSnapshot(id, root, afterManual[0].id)
    assert.equal((await history(id, root)).snapshots.some(({ id }) => id === afterManual[0].id), false)
    await restore(id, root, pinned.id, { targetVersionId: 'missing' }, 404)
    await restore(id, root, 'missing', undefined, 404)
    const current = await storedSong(id)
    const restored = await restore(id, manager, pinned.id)
    assert.equal(restored.appliedTokens, 1)
    assert.equal(restored.skippedTokens, 1)
    assert.equal(restored.targetVersionId, 'main')
    assert.equal(restored.snapshot.restoredFromId, pinned.id)
    assert.equal(restored.snapshot.label, '回滚至：take one')
    assert.deepEqual(restored.snapshot.assignments, { t1: ['a'] })
    assert.deepEqual(tokens(restored.song), [{ ...tokens(current)[0], assign: ['a'] }, { id: 't2', surface: '声' }])
    assert.deepEqual(restored.song.comments, current.comments)
    assert.equal(restored.song.notes, current.notes)
    assert.deepEqual(restored.song.assignVersions[0].marks, current.assignVersions[0].marks)
    const rolledBack = (await history(id, root)).snapshots
    assert.deepEqual(rolledBack.slice(0, 2).map(({ kind }) => kind), ['restore', 'baseline'])
    assert.equal(rolledBack[1].label, '回滚前自动备份')
    assert.deepEqual(rolledBack[1].assignments, { t1: ['ALL'], t2: ['b'] })
    await deleteSnapshot(id, manager, duplicate.id)
    await deleteSnapshot(id, manager, duplicate.id, 404)
    assert.equal(JSON.parse(await readFile(historyFile(id), 'utf8')).version, 1)
    const { data: beforeDelete } = await api('GET', '/db', manager)
    await api('DELETE', route, manager, { rev: beforeDelete.rev })
    await assert.rejects(stat(historyFile(id)), { code: 'ENOENT' })
    await history(id, root, '', 404)
  })

  await t.test('committed writes succeed if history is corrupted or cannot be written', async (caseTest) => {
    const id = 'history-io', route = `/songs/${id}`
    await api('PUT', route, root, explicitSong(id))
    const pinned = await manual(id, root, { label: 'Before the failure' })
    const different = await storedSong(id)
    tokens(different)[0].assign = ['ALL']
    await api('PUT', route, root, different)

    const rename = fs.renameSync
    const blocked = caseTest.mock.method(fs, 'renameSync', (source, destination) => {
      if (destination === historyFile(id)) throw Object.assign(new Error('Test history write failure'), { code: 'EIO' })
      return rename(source, destination)
    })
    const restored = await restore(id, root, pinned.id, { targetVersionId: 'main' })
    assert.deepEqual(tokens(restored.song)[0].assign, ['a'])
    assert.deepEqual(tokens(await storedSong(id))[0].assign, ['a'])
    assert.equal((await history(id, root)).snapshots.some(({ id }) => id === restored.snapshot.id), false)
    blocked.mock.restore()

    await writeFile(historyFile(id), '{broken json')
    await history(id, root, '', 500)
    await api('PUT', route, root, different)
    assert.deepEqual(tokens(await storedSong(id))[0].assign, ['ALL'])
    const saved = await save(id, manager, { assignments: { t1: ['b'] } })
    assert.equal(saved.changedCount, 3)
    assert.deepEqual(tokens(await storedSong(id))[0].assign, ['b'])
    assert.equal(Object.hasOwn(saved, 'snapshot'), false)
    const { data: beforeDelete } = await api('GET', '/db', manager)
    await api('DELETE', route, manager, { rev: beforeDelete.rev })
    await assert.rejects(stat(historyFile(id)), { code: 'ENOENT' })
    assert.equal(await storedSong(id), undefined)
  })

  await t.test('full-library writes and group sync record changes and clean up removed songs', async () => {
    const id = 'sync-song'
    await api('PUT', `/songs/${id}`, root, explicitSong(id))
    const sync = (await api('PUT', `/groups/${group}`, manager, { members: [members[0]], syncSongs: true })).data
    const synced = sync.songs.find((song) => song.id === id)
    assert.ok(synced.assignVersions.every((row) => row.updatedAt > time))
    const stale = await save(id, member, { assignments: { t1: ['ALL'] }, versionId: 'side', baseVersionUpdatedAt: time }, 409)
    assert.equal(stale.code, 'ASSIGN_CONFLICT')
    const pruned = (await history(id, root)).snapshots
    assert.equal(pruned.length, 4)
    assert.deepEqual(pruned.find((row) => row.kind === 'auto' && row.assignVersionId === 'side').assignments, {})
    const { data: db } = await api('GET', '/db', root)
    tokens(db.songs.find((song) => song.id === id))[0].assign = ['ALL']
    db.songs = db.songs.filter((song) => song.id !== 'song-a')
    await api('PUT', '/db', root, db)
    await assert.rejects(stat(historyFile('song-a')), { code: 'ENOENT' })
    assert.deepEqual((await history(id, root, '?versionId=main')).snapshots[0].assignments, { t1: ['ALL'] })
    await api('DELETE', `/groups/${group}`, root)
    for (const songId of [id, 'long-song']) await assert.rejects(stat(historyFile(songId)), { code: 'ENOENT' })
  })
})

test('store restores alternate versions, removed versions, and legacy songs safely', async (t) => {
  const dir = await isolatedDir(t)
  const store = createAssignHistoryStore(dir)
  const actor = { id: 'local_admin', displayName: 'Local', role: 'super_admin' }
  const song = explicitSong('restore-versions')
  const before = structuredClone(song)
  const pinned = store.createManualSnapshot(song, 'main', 'main take', actor)
  const alternate = store.restoreSnapshot(song, pinned.id, actor, 'side')
  assert.equal(alternate.targetVersionId, 'side')
  assert.equal(song.activeAssignVersionId, 'main')
  assert.deepEqual(song.assignVersions[1].assignments, pinned.assignments)
  assert.deepEqual(song.assignVersions[1].marks, before.assignVersions[1].marks)
  assert.deepEqual(song.sections, before.sections)
  song.activeAssignVersionId = 'side'
  song.assignVersions.shift()
  assert.throws(() => store.restoreSnapshot(song, pinned.id, actor), { status: 404, message: '目标歌割版本已删除，请指定要恢复到的现有版本' })
  song.assignVersions[0].updatedAt = new Date(Date.now() + 100_000).toISOString()
  const oldVersionTime = song.assignVersions[0].updatedAt
  const removed = store.restoreSnapshot(song, pinned.id, actor, 'side')
  assert.equal(removed.targetVersionId, 'side')
  assert.ok(song.assignVersions[0].updatedAt > oldVersionTime)
  assert.deepEqual(tokens(song).map(({ assign }) => assign), [['a'], ['b'], ['b']])
  delete song.assignVersions
  delete song.activeAssignVersionId
  tokens(song)[0].assign = ['ALL']
  const legacy = store.restoreSnapshot(song, pinned.id, actor, 'default')
  assert.equal(legacy.targetVersionId, 'default')
  assert.equal(song.activeAssignVersionId, 'default')
  assert.deepEqual(song.assignVersions[0].marks, { t1: ['breath'], old: ['sustain'] })
  assert.deepEqual(tokens(song), tokens(before))
  const backup = store.listHistory(song.id, 'default')[1]
  assert.equal(backup.kind, 'baseline')
  assert.equal(backup.label, '回滚前自动备份')
  store.deleteSnapshot(song.id, legacy.snapshot.id)
  const preEdit = structuredClone(song)
  tokens(song)[0].assign = ['b']
  store.recordAutoDiffForSong(preEdit, song, actor)
  assert.ok(store.listHistory(song.id, 'default').some((row) => row.id === backup.id && row.kind === 'baseline'))
})

test('store retains manual snapshots, canonicalizes assignments, and contains unsafe song IDs', async (t) => {
  const dir = await isolatedDir(t)
  const store = createAssignHistoryStore(dir)
  const actor = { id: 'local_admin', displayName: 'Local', role: 'super_admin' }
  const id = '../outside'
  const song = legacySong(id)
  const pinned = store.createManualSnapshot(song, undefined, 'keep me', actor)
  for (let i = 0; i < 120; i++) {
    const before = structuredClone(song)
    tokens(song)[0].assign = [i % 2 ? 'a' : 'b']
    store.recordMemberAssignmentSave(before, song, 'default', actor)
  }
  let entries = store.listHistory(id)
  assert.equal(entries.length, 120)
  assert.equal(entries.at(-1).id, pinned.id)
  assert.deepEqual(await readdir(dir), ['assign-history'])
  const names = await readdir(join(dir, 'assign-history'))
  assert.deepEqual(names, [`h_${createHash('sha256').update(id).digest('hex')}.json`])
  assert.equal(hashAssignments({ z: ['b', 'a', 'b'], a: ['ALL'], skipped: [] }), hashAssignments({ a: ['ALL'], z: ['a', 'b'] }))
  for (let i = 0; i < 120; i++) store.createManualSnapshot(song, 'default', `pinned ${i}`, actor)
  entries = store.listHistory(id)
  assert.equal(entries.length, 120)
  assert.ok(entries.every(({ kind }) => kind === 'manual'))
  assert.ok(entries.every(({ id }) => id !== pinned.id))
  store.deleteSongHistory(id)
  assert.deepEqual(store.listHistory(id), [])
  assert.deepEqual(await readdir(join(dir, 'assign-history')), [])
})

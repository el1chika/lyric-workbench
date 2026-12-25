import assert from 'node:assert/strict'
import test from 'node:test'
import { makeDB, makeUser, mountLibrary } from './library-harness.mjs'

const logoutPath = '/api/auth/logout', songPath = '/api/songs/a'
const writes = h => h.requests.filter(r => r.method !== 'GET')
const paths = h => writes(h).map(r => r.path)
const edit = (h, title = 'private edit') => h.lib.change(s => { s.title = title })
const offline = () => { throw new TypeError('offline') }
const expired = () => Response.json({ error: 'session expired' }, { status: 401 })
const notice = h => [h.lib.status, h.lib.error, ...h.alerts].join(' ')

for (const [role, path] of [['super_admin', '/api/db'], ['group_admin', songPath]]) {
  test(`logout drains outstanding saves: ${role} immediate double logout sends a single PUT before POST`, async t => {
    const h = await mountLibrary(t, { role })
    edit(h)
    await Promise.all([h.lib.logout(), h.lib.logout()])
    assert.deepEqual(writes(h).map(r => [r.method, r.path]), [['PUT', path], ['POST', logoutPath]])
    assert.equal(h.server.db.songs[0].title, 'private edit')
    assert.equal(h.lib.login, true)
    assert.equal(h.lib.currentUser, null)
    assert.equal(h.lib.db.songs.length, 0)
    assert.equal(h.emit('beforeunload').defaultPrevented, false)
  })

  test(`logout drains outstanding saves: ${role} waits for in-flight edit and its newer replacement`, async t => {
    const h = await mountLibrary(t, { role })
    const release = h.hold('PUT', path)
    edit(h, 'first')
    const saving = h.lib.flush()
    await h.settle()
    edit(h, 'newer')
    assert.equal(h.lib.rawSong.title, 'newer')
    const exiting = h.lib.logout()
    await h.settle()
    assert.deepEqual(paths(h), [path])
    assert.equal(h.lib.loggingOut, true)
    release()
    await Promise.all([saving, exiting])
    assert.deepEqual(paths(h), [path, path, logoutPath])
    assert.deepEqual(writes(h).slice(0, 2).map(r => (r.body.songs?.[0] ?? r.body).title), ['first', 'newer'])
    assert.equal(h.server.db.songs[0].title, 'newer')
    assert.equal(h.lib.login, true)
  })

  test(`expired account draft isolation: ${role} pauses writes, hides edits and restores only after reauthentication`, async t => {
    const h = await mountLibrary(t, { role })
    edit(h)
    h.once('PUT', path, expired)
    assert.equal(await h.lib.flush(), false)
    assert.equal(h.lib.login, true)
    assert.equal(h.lib.ready, false)
    assert.equal(h.lib.currentUser, null)
    assert.equal(h.lib.db.songs.length, 0)
    assert.equal(h.emit('beforeunload').defaultPrevented, true)
    h.tick(21000); h.emit('focus'); await h.settle()
    assert.deepEqual(paths(h), [path])
    await h.lib.loginWithPassword('alice', 'synthetic')
    assert.equal(h.lib.currentUser?.id, 'alice')
    assert.equal(h.lib.rawSong?.title, 'private edit')
    assert.equal(await h.lib.flush(), true)
    assert.equal(h.server.db.songs[0].title, 'private edit')
    assert.equal(h.emit('beforeunload').defaultPrevented, false)
    assert.deepEqual([...h.localStorage.writes, ...h.sessionStorage.writes], [])
  })
}

for (const failure of ['offline save', 'save conflict', 'offline logout', 'HTTP logout error']) {
  test(`logout aborts cleanly on ${failure}`, async t => {
    const h = await mountLibrary(t, { role: 'super_admin' })
    edit(h)
    if (failure === 'offline save') h.once('PUT', '/api/db', offline)
    if (failure === 'save conflict') { h.server.db.rev++; h.server.db.songs[0].title = 'remote' }
    if (failure === 'offline logout') h.once('POST', logoutPath, offline)
    if (failure === 'HTTP logout error') h.once('POST', logoutPath, () => Response.json({ error: 'failed' }, { status: 500 }))
    await h.lib.logout()
    assert.equal(h.lib.currentUser?.id, 'alice')
    assert.equal(h.lib.rawSong.title, 'private edit')
    assert.equal(h.lib.ready, true)
    assert.equal(h.lib.loggingOut, false)
    assert.match(notice(h), /退出|失败|冲突|重试|离线/)
    if (failure.includes('save')) {
      assert.deepEqual(paths(h), ['/api/db'])
      assert.equal(h.emit('beforeunload').defaultPrevented, true)
    } else {
      assert.deepEqual(paths(h), ['/api/db', logoutPath])
      await h.lib.logout()
      assert.deepEqual(paths(h), ['/api/db', logoutPath, logoutPath])
      assert.equal(h.lib.login, true)
    }
  })
}

test('edits cannot slip through during the actual logout request', async t => {
  const h = await mountLibrary(t)
  const release = h.hold('POST', logoutPath)
  const done = h.lib.logout()
  await h.settle()
  assert.deepEqual(paths(h), [logoutPath])
  edit(h)
  assert.equal(h.lib.rawSong.title, 'Song a')
  release(); await done
  h.tick(1000); await h.settle()
  assert.deepEqual(paths(h), [logoutPath])
})

test('expired account draft isolation: same account with new same-song revision must conflict', async t => {
  const h = await mountLibrary(t)
  edit(h)
  h.once('PUT', songPath, expired)
  assert.equal(await h.lib.flush(), false)
  h.server.db.rev++
  h.server.db.songs[0].title = 'remote'
  await h.lib.loginWithPassword('alice', 'synthetic')
  assert.equal(await h.lib.flush(), false)
  assert.equal(h.lib.conflict?.songs[0].title, 'private edit')
  assert.equal(h.server.db.songs[0].title, 'remote')
})

for (const situation of ['different user', 'downgraded role', 'lost group']) {
  test(`expired account draft isolation: no access or replay after ${situation}`, async t => {
    const h = await mountLibrary(t)
    edit(h)
    h.once('PUT', songPath, expired)
    assert.equal(await h.lib.flush(), false)
    assert.equal(h.lib.login, true)
    if (situation === 'different user') h.server.user = makeUser('group_admin', 'bob')
    if (situation === 'downgraded role') h.server.user = makeUser('reviewer')
    if (situation === 'lost group') {
      h.server.user.groupIds = ['other']
      h.server.db.groups = []; h.server.db.songs = []
    }
    await h.lib.loginWithPassword(h.server.user.username, 'synthetic')
    assert.equal(h.lib.currentUser?.id, h.server.user.id)
    assert.equal(h.lib.ready, true)
    assert.deepEqual(h.lib.db.songs, h.server.db.songs)
    assert.equal(h.lib.conflict, undefined)
    assert.equal(h.lib.canUndo, false)
    await h.lib.flush(); h.tick(1000); await h.settle()
    assert.deepEqual(paths(h), [songPath, '/api/auth/login'])
    if (situation === 'different user') assert.ok(h.confirms.length, 'switching accounts requires a discard prompt')
    assert.deepEqual([...h.localStorage.writes, ...h.sessionStorage.writes], [])
  })
}

test('expired account draft isolation: a late comment response cannot repopulate the new session', async t => {
  const h = await mountLibrary(t)
  const release = h.hold('POST', '/api/songs/a/comments')
  const pending = h.lib.saveCommentAction('a', { id: 'old', lineId: 'GLOBAL', body: 'private', category: 'other', status: 'open', createdAt: '2026-01-01T00:00:00Z' })
  h.once('GET', '/api/db/rev', expired)
  h.emit('focus'); await h.settle()
  assert.equal(h.lib.login, true)
  h.server.user = makeUser('group_admin', 'bob')
  h.server.db = makeDB()
  await h.lib.loginWithPassword('bob', 'synthetic')
  release(); await pending.catch(() => {})
  assert.equal(h.lib.currentUser.id, 'bob')
  assert.deepEqual(h.lib.db, h.server.db)
})

for (const mode of ['stored', 'memory only', 'publishing']) {
  test(`member draft logout: ${mode}`, async t => {
    const h = await mountLibrary(t, { role: 'member' })
    if (mode === 'memory only') h.localStorage.setItem = () => { throw Error('quota') }
    h.lib.updateMemberDraftAssignments(map => { map.t1 = ['m1'] })
    assert.equal(h.lib.memberDraft.dirtyCount, 1)
    if (mode === 'stored') {
      assert.ok(h.lib.memberDraft.savedAt)
      await h.lib.logout()
      assert.deepEqual(paths(h), [logoutPath])
      assert.equal(h.lib.login, true)
      await h.lib.loginWithPassword('alice', 'synthetic')
      assert.equal(h.lib.memberDraft.dirtyCount, 1)
      return
    }
    const release = h.hold('PATCH', '/api/songs/a/member-assignments')
    const pending = mode === 'publishing' ? h.lib.saveMemberDraftAction() : undefined
    if (pending) assert.equal(h.lib.memberDraft.saving, true)
    await h.lib.logout()
    assert.equal(paths(h).includes(logoutPath), false)
    assert.equal(h.lib.memberDraft.dirtyCount, 1)
    assert.match(notice(h), /草稿|提交|保存中|退出/)
    assert.equal(h.emit('beforeunload').defaultPrevented, true)
    release(); await pending
  })
}

test('logout draining a slow PUT must either block later input or save it before the POST', async t => {
  const h = await mountLibrary(t, { role: 'super_admin' })
  const release = h.hold('PUT', '/api/db')
  edit(h, 'first')
  const done = h.lib.logout()
  await h.settle()
  assert.deepEqual(paths(h), ['/api/db'])
  edit(h, 'after logout began')
  const visible = h.lib.rawSong.title
  assert.ok(['first', 'after logout began'].includes(visible))
  release(); await done
  assert.equal(h.server.db.songs[0].title, visible)
  assert.equal(paths(h).at(-1), logoutPath)
  assert.equal(h.lib.login, true)
})

test('expired account draft isolation: after partial success only the unsaved dictionary is resumed', async t => {
  const h = await mountLibrary(t)
  const dictPath = '/api/custom-dict'
  const entry = { surface: '山', reading: 'やま' }
  h.lib.change((song, db) => { song.title = 'accepted'; db.customDict.push(entry) })
  h.once('PUT', dictPath, expired)
  assert.equal(await h.lib.flush(), false)
  assert.equal(h.lib.login, true)
  assert.equal(h.server.db.songs[0].title, 'accepted')
  assert.deepEqual(h.server.db.customDict, [])
  await h.lib.loginWithPassword('alice', 'synthetic')
  assert.equal(await h.lib.flush(), true)
  assert.deepEqual(paths(h), [songPath, dictPath, '/api/auth/login', dictPath])
  assert.deepEqual(h.server.db.customDict, [entry])
})

test('declining an account switch keeps the expired draft available for its original owner', async t => {
  const h = await mountLibrary(t, { confirm: () => false })
  edit(h)
  h.once('PUT', songPath, expired)
  assert.equal(await h.lib.flush(), false)
  assert.equal(h.lib.login, true)
  h.server.user = makeUser('group_admin', 'bob')
  await h.lib.loginWithPassword('bob', 'synthetic').catch(() => {})
  assert.ok(h.confirms.length)
  assert.equal(h.lib.currentUser, null)
  assert.equal(h.lib.login, true)
  assert.equal(h.emit('beforeunload').defaultPrevented, true)
  h.server.user = makeUser()
  await h.lib.loginWithPassword('alice', 'synthetic')
  assert.equal(h.lib.rawSong.title, 'private edit')
  assert.equal(await h.lib.flush(), true)
  assert.equal(h.server.db.songs[0].title, 'private edit')
})

for (const reason of ['offline', 'gateway']) {
  test(`uncertain auth mode never downloads a user library into local cache (${reason})`, async t => {
    const h = await mountLibrary(t, { expectLoadFailure: true, fetch(req, next) {
      if (req.path !== '/api/auth/me') return next()
      return reason === 'offline' ? offline() : Response.json({}, { status: 502 })
    } })
    assert.equal(h.lib.ready, false)
    assert.equal(h.requests.some(r => r.path === '/api/db'), false)
    assert.equal(h.localStorage.writes.length, 0)
  })
}

test('an expired group draft cannot display or export songs no longer visible after reauthentication', async t => {
  const h = await mountLibrary(t)
  edit(h)
  h.once('PUT', songPath, expired)
  await h.lib.flush()
  h.server.db.songs.shift()
  h.server.db.rev++
  await h.lib.loginWithPassword('alice', 'synthetic')
  assert.deepEqual(h.lib.db.songs.map(s => s.id), ['b'])
  assert.ok(!h.lib.conflict?.songs.some(s => s.id === 'a'))
  assert.ok(h.alerts.length || h.lib.conflictDetail)
})

test('write requests state which signed-in account owns this tab', async t => {
  const h = await mountLibrary(t)
  edit(h)
  await h.lib.flush()
  await h.lib.logout()
  assert.deepEqual(writes(h).map(r => r.headers.get('x-workbench-user')), ['alice', 'alice'])
})

for (const removed of ['song', 'version']) {
  test(`member is warned and may exit if a volatile draft loses its ${removed}`, async t => {
    const h = await mountLibrary(t, { role: 'member' })
    h.localStorage.setItem = () => { throw Error('quota') }
    h.lib.updateMemberDraftAssignments(map => { map.t1 = ['m1'] })
    if (removed === 'song') h.server.db.songs.shift()
    else {
      const song = h.server.db.songs[0]
      song.assignVersions[0].id = 'replacement'
      song.activeAssignVersionId = 'replacement'
    }
    h.server.db.rev++
    h.emit('focus'); await h.settle()
    assert.ok(h.alerts.length, 'unavailable draft must not disappear silently')
    assert.equal(h.emit('beforeunload').defaultPrevented, false)
    await h.lib.logout()
    assert.equal(h.lib.login, true)
  })
}

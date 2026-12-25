import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSecretStore, SECRET_FILE_NAME } from '../server/secrets.js'

const password = 'test-password-46'
const options = { AUTH_MODE: 'users', PORT: '0', LYRIC_HOST: '127.0.0.1', COOKIE_SECURE: 'auto', INIT_ADMIN_USER: 'root_admin', INIT_ADMIN_PASS: password, ADMIN_TOKEN: 'not-an-auth-cookie', ALLOW_LOCAL_LLM: 'true', LLM_ENDPOINT: '', LLM_MODEL: '', LLM_API_KEY: '' }

async function isolatedDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-auth-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('first startup in users mode rejects missing and weak bootstrap credentials', async (t) => {
  const dir = await isolatedDir(t)
  for (const init of ['', 'short']) {
    const child = spawnSync(process.execPath, ['server/index.js'], { timeout: 10000, encoding: 'utf8', env: { ...process.env, ...options, LYRIC_DATA_DIR: dir, INIT_ADMIN_PASS: init } })
    assert.equal(child.status, 1, child.error?.message)
    assert.match(child.stderr, /requires INIT_ADMIN_USER.*INIT_ADMIN_PASS/)
  }
})

test('legacy global secret upgrades to encrypted v2 and scope entries cannot be swapped', async (t) => {
  const dir = await isolatedDir(t)
  const local = createSecretStore(dir, { allowDpapi: false })
  const endpoint = 'https://example.com/v1'
  local.writeSecret('local-legacy-secret', endpoint)
  const users = createSecretStore(dir, { allowDpapi: false, scoped: true })
  assert.equal(users.readSecret().apiKey, 'local-legacy-secret')
  users.writeSecret('scoped-secret', endpoint, 'group:a')
  assert.equal(users.readSecret().apiKey, 'local-legacy-secret')
  assert.equal(users.readSecret('group:a').apiKey, 'scoped-secret')
  const file = join(dir, SECRET_FILE_NAME)
  const v2 = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(v2.version, 2)
  assert.deepEqual(users.listScopes().sort(), ['global', 'group:a'])
  users.clearSecret('group:a')
  assert.equal(users.readSecret().apiKey, 'local-legacy-secret')
  assert.equal(users.readSecret('group:a').apiKey, '')
  const { writeFile } = await import('node:fs/promises')
  v2.scopes['group:other'] = v2.scopes['group:a']
  v2.scopes['group:a'] = v2.scopes.global
  await writeFile(file, JSON.stringify(v2))
  assert.equal(users.readSecret('group:other').apiKey, '')
  assert.equal(users.readSecret('group:a').apiKey, '')
})

test('users mode sessions, RBAC, private comments, atomic edits and scoped LLM', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-users-server-'))
  const previous = { ...process.env }
  Object.assign(process.env, options, { LYRIC_DATA_DIR: dir })
  let server
  const requests = []
  const upstream = http.createServer((req, res) => {
    req.resume()
    requests.push({ path: req.url, key: req.headers.authorization })
    const endpoint = `http://127.0.0.1:${upstream.address().port}/global`
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [{ id: 'test-model' }] } : {
      model: 'test-model', choices: [{ message: { content: `OK ${endpoint} ${req.headers.authorization}` } }],
    }))
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    await Promise.all([upstream, server].filter((socket) => socket?.listening).map((socket) => new Promise((resolve) => socket.close(resolve))))
    process.env = previous
    await rm(dir, { recursive: true, force: true })
  })
  await once(upstream, 'listening')
  const app = await import('../server/index.js')
  server = app.server
  await app.serverReady
  const base = `http://127.0.0.1:${server.address().port}/api`
  async function api(method, path, cookie, body, expected = 200, headers = {}) {
    const response = await fetch(base + path, {
      method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const data = await response.json()
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}`)
    return { data, cookie: response.headers.get('Set-Cookie')?.split(';')[0], headers: response.headers }
  }
  const login = (username, bodyPassword = password, headers) => api('POST', '/auth/login', null, { username, password: bodyPassword }, 200, headers)
  const anon = await api('GET', '/auth/me')
  assert.deepEqual(anon.data, { authMode: 'users', user: null })
  await api('GET', '/db', null, undefined, 401, { Authorization: 'Bearer not-an-auth-cookie' })
  const rootLogin = await login('ROOT_admin')
  const root = rootLogin.cookie
  assert.match(rootLogin.headers.get('Set-Cookie'), /^lyric_sid=[\w-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=1209600$/)
  assert.match((await login('root_admin', password, { 'X-Forwarded-Proto': 'https' })).headers.get('Set-Cookie'), /; Secure$/)
  const rootId = rootLogin.data.user.id
  const accounts = await readFile(join(dir, 'users.json'), 'utf8')
  const sessionFile = await readFile(join(dir, 'sessions.json'), 'utf8')
  assert.ok(!accounts.includes(password) && !sessionFile.includes(root.slice('lyric_sid='.length)))
  assert.ok(!Object.hasOwn(rootLogin.data.user, 'passwordHash'))
  await api('DELETE', `/users/${rootId}`, root, undefined, 403)
  await api('PATCH', `/users/${rootId}`, root, { disabled: true }, 409)

  const members = [{ id: 'a', name: 'A', color: '#ffdddd' }, { id: 'b', name: 'B', color: '#ddffff' }]
  const group = 'grp-a', other = 'grp-b'
  for (const id of [group, other]) await api('POST', '/groups', root, { id, name: id, members }, 201)
  const create = async (username, role, groupIds, memberId, actor = root, code = 201) => (await api('POST', '/users', actor, { username, role, groupIds, password, ...(memberId ? { memberBindings: [{ groupId: groupIds[0], memberId }] } : {}) }, code)).data.user
  const manager = await create('manager', 'group_admin', [group])
  const supervisor = (await login('manager')).cookie
  // A different tab may have replaced the shared session cookie between edits.
  await api('POST', '/auth/logout', supervisor, undefined, 401, { 'x-workbench-user': rootId })
  await api('GET', '/db', supervisor, undefined, 200, { 'x-workbench-user': manager.id })
  await api('GET', '/db', root, undefined, 401, { 'x-workbench-user': manager.id })
  const reviewer = await create('reviewer', 'reviewer', [group], undefined, supervisor)
  const review = (await login('reviewer')).cookie
  const allReviewer = await create('review_all', 'reviewer', [])
  const globalReview = (await login('review_all')).cookie
  const memberA = await create('member_a', 'member', [group], 'a', supervisor)
  await create('member_b', 'member', [group], 'b', supervisor)
  const a = (await login('member_a')).cookie
  const b = (await login('member_b')).cookie
  await create('bad_group', 'group_admin', [group], undefined, supervisor, 403)
  await create('bad_empty', 'reviewer', [], undefined, supervisor, 403)
  await create('bad_cross', 'member', [other], undefined, supervisor, 403)
  const seen = (await api('GET', '/users', supervisor)).data.users
  assert.deepEqual(seen.map(({ username }) => username), ['reviewer', 'member_a', 'member_b'])
  await api('PATCH', `/users/${reviewer.id}`, supervisor, { role: 'group_admin' }, 403)
  await api('PATCH', `/users/${reviewer.id}`, supervisor, { groupIds: [group, other] }, 403)
  await api('PATCH', `/users/${allReviewer.id}`, supervisor, { displayName: 'No' }, 403)
  await api('DELETE', `/users/${manager.id}`, supervisor, undefined, 403)
  await api('GET', '/users', review, undefined, 403)
  await api('PUT', '/db', supervisor, {}, 403)
  await api('POST', '/groups', supervisor, {}, 403)

  const time = new Date().toISOString()
  const song = { id: 'song-a', groupId: group, title: 'Song', notes: 'private-notes', createdAt: time, updatedAt: time, members,
    sections: [{ id: 'section', code: 'A', label: 'A', kind: 'verse', lines: [{ id: 'line', code: 'A1', tokens: [{ id: 'tok', surface: '歌', assign: ['a'] }] }] }],
    comments: [], activeAssignVersionId: 'version', assignVersions: [{ id: 'version', name: 'Original', createdAt: time, updatedAt: time, assignments: { tok: ['a'] }, marks: {} }],
  }
  const initial = (await api('GET', '/db', supervisor)).data
  await api('PUT', '/songs/song-a', supervisor, { ...song, rev: initial.rev })
  await api('PUT', '/songs/song-b', root, { ...song, id: 'song-b', groupId: other })
  await api('PUT', '/songs/song-b', supervisor, { ...song, id: 'song-b' }, 403)
  await api('PUT', '/songs/song-a', supervisor, { ...song, groupId: other }, 403)
  await api('DELETE', '/songs/song-b', supervisor, undefined, 403)
  await api('PUT', '/library/order', supervisor, { groupIds: [group] }, 403)
  await api('PUT', '/library/order', supervisor, { songOrderByGroup: { [other]: ['song-b'] } }, 403)
  await api('PUT', '/library/order', supervisor, { songOrderByGroup: { [group]: ['song-a'] } })
  const beforeDict = (await api('GET', '/db', supervisor)).data
  await api('PUT', '/custom-dict', supervisor, { customDict: [{ surface: '歌', reading: 'うた' }], rev: beforeDict.rev })
  await api('PUT', '/custom-dict', review, { customDict: [] }, 403)
  await t.test('group_admin requires a write baseline', async () => {
    const read = async () => (await api('GET', '/db', supervisor)).data
    const before = await read()
    const stale = { 'x-library-rev': String(before.rev - 1) }
    const edited = { ...song, title: 'Unconfirmed edit' }
    for (const [method, path, body] of [
      ['PUT', '/songs/song-a', edited],
      ['DELETE', '/songs/song-a'],
      ['PUT', '/custom-dict', { customDict: [] }],
    ]) {
      const missing = await api(method, path, supervisor, body, 428)
      assert.match(missing.data.error, /刷新/)
      await api(method, path, supervisor, body, 400, { 'x-library-rev': 'bad' })
      await api(method, path, supervisor, { ...body, rev: null }, 400)
      const conflict = await api(method, path, supervisor, body, 409, stale)
      assert.equal(conflict.data.rev, before.rev)
    }
    await api('PUT', '/songs/song-b', supervisor, { ...edited, id: 'song-b' }, 403, stale)
    await api('DELETE', '/songs/song-b', supervisor, undefined, 403, stale)
    assert.deepEqual(await read(), before)

    const draft = { ...song, id: 'baseline-song' }
    const path = `/songs/${draft.id}`
    await api('PUT', path, supervisor, draft, 428)
    const created = (await api('PUT', path, supervisor, draft, 200, { 'x-library-rev': String(before.rev) })).data
    assert.equal(created.rev, before.rev + 1)
    await api('PUT', path, supervisor, { ...draft, title: 'Duplicate', rev: before.rev }, 409)
    const current = await read()
    assert.equal(current.rev, created.rev)
    assert.equal(current.songs.find(({ id }) => id === draft.id).title, draft.title)
    const deleted = (await api('DELETE', path, supervisor, undefined, 200, { 'x-library-rev': String(current.rev) })).data
    await api('PUT', path, supervisor, { ...draft, rev: current.rev }, 409)
    assert.deepEqual(await read(), { ...before, rev: deleted.rev })
  })
  for (const cookie of [review, a]) await api('POST', '/songs/song-a/share', cookie, {}, 403)
  const token = (await api('POST', '/songs/song-a/share', supervisor, {})).data.shareToken
  const addNote = async (cookie, body, targets, expected = 201) => (await api('POST', '/songs/song-a/comments', cookie, { lineId: 'line', body, targetMemberIds: targets, authorUserId: 'spoof' }, expected)).data.comment
  const results = await Promise.all([
    addNote(review, 'only-A-private', ['a']), addNote(supervisor, 'public-comment'), addNote(review, 'delete-me'),
    api('PATCH', '/songs/song-a/reviewer-edits', review, { tokenEdits: [{ lineId: 'line', tokenId: 'tok', reading: 'うた', marks: ['breath'] }] }),
    api('PATCH', '/songs/song-a/reviewer-edits', review, { lineTimestamps: [{ lineId: 'line', timestamp: 4 }] }),
  ])
  const [privateComment, publicComment, remove] = results
  assert.equal(privateComment.authorUserId, reviewer.id)
  await addNote(review, 'fake target', ['absent'], 400)
  await addNote(a, 'member-write', undefined, 403)
  await api('DELETE', `/songs/song-a/comments/${publicComment.id}`, review, undefined, 403)
  await api('PATCH', `/songs/song-a/comments/${publicComment.id}`, review, { body: 'changed' }, 403)
  await api('PATCH', `/songs/song-a/comments/${publicComment.id}`, review, { status: 'resolved' })
  await api('PATCH', `/songs/song-a/comments/${privateComment.id}`, review, { body: 'only-A-private-revised' })
  await api('DELETE', `/songs/song-a/comments/${remove.id}`, review)
  const seenA = (await api('GET', '/db', a)).data
  const seenB = (await api('GET', '/db', b)).data
  const view = (await api('GET', `/share/${token}`)).data.song
  assert.deepEqual(seenA.songs.map(({ id }) => id), ['song-a'])
  assert.deepEqual(seenA.groups.map(({ id }) => id), [group])
  assert.equal(seenA.songs[0].comments.length, 2)
  assert.equal(seenA.songs[0].sections[0].lines[0].timestamp, 4)
  assert.equal(seenA.songs[0].sections[0].lines[0].tokens[0].reading, 'うた')
  assert.deepEqual(seenA.songs[0].assignVersions[0].marks.tok, ['breath'])
  assert.ok(!('notes' in seenA.songs[0]) && !('shareToken' in seenA.songs[0]))
  assert.ok(!JSON.stringify(seenB).includes('only-A-private') && !JSON.stringify(view).includes('only-A-private'))
  assert.ok(!('audioTracks' in view))
  assert.ok(!('shareToken' in (await api('GET', '/db', review)).data.songs[0]))
  assert.equal((await api('GET', '/db', globalReview)).data.songs.length, 2)

  const endpoint = `http://127.0.0.1:${upstream.address().port}`
  const { data: db } = await api('GET', '/db', root)
  db.settings.llm = { endpoint: `${endpoint}/global`, model: 'test-model' }
  await api('PUT', '/db', root, db)
  await api('PUT', '/llm-key', root, { apiKey: 'global-scope-key', endpoint: `${endpoint}/global` })
  await api('PUT', '/llm-key', supervisor, { apiKey: 'never', endpoint }, 403)
  await api('DELETE', `/llm-key?groupId=${other}`, supervisor, undefined, 403)
  await api('POST', '/llm-test', supervisor, { groupId: other }, 403)
  await api('POST', '/llm-test', a, { groupId: group }, 403)
  await api('POST', '/llm-test', review, { groupId: group }, 403)
  await api('POST', '/llm-review', globalReview, { lines: ['歌'] }, 403)
  const fallback = (await api('POST', '/llm-test', supervisor, { groupId: group })).data
  assert.deepEqual(requests.at(-1), { path: '/global/chat/completions', key: 'Bearer global-scope-key' })
  assert.doesNotMatch(JSON.stringify(fallback), /global-scope-key|127\.0\.0\.1|test-model/)
  const masked = (await api('GET', '/db', supervisor)).data.settings.llm
  assert.deepEqual(masked, { endpoint: '', model: '', apiKey: '', hasApiKey: false, hasStoredKey: false, hasGlobalFallback: true })
  await api('GET', '/llm-logs', supervisor, undefined, 403)
  await api('PUT', `/groups/${group}`, supervisor, { llm: { endpoint: `${endpoint}/group`, model: 'group-model', apiKey: 'never-in-db' } })
  await api('PUT', '/llm-key', supervisor, { groupId: group, endpoint: `${endpoint}/group`, apiKey: 'group-scope-key' })
  await api('POST', '/llm-models', supervisor, { groupId: group })
  assert.deepEqual(requests.at(-1), { path: '/group/models', key: 'Bearer group-scope-key' })
  const count = requests.length
  await api('POST', '/llm-test', supervisor, { groupId: group, llm: { endpoint: `${endpoint}/global` } }, 400)
  assert.equal(requests.length, count)
  for (const filename of ['db.json', 'db.json.bak', SECRET_FILE_NAME]) assert.doesNotMatch(await readFile(join(dir, filename), 'utf8'), /never-in-db|global-scope-key|group-scope-key/)
  await api('DELETE', `/llm-key?groupId=${group}`, supervisor)
  await api('POST', '/llm-test', supervisor, { groupId: group })
  assert.deepEqual(requests.at(-1), { path: '/global/chat/completions', key: 'Bearer global-scope-key' })
  const synced = (await api('PUT', `/groups/${group}`, supervisor, { members: [members[1]], syncSongs: true })).data.songs[0]
  assert.equal(synced.comments.length, 1)
  assert.deepEqual(synced.assignVersions[0].assignments.tok, [])

  const stale = (await api('POST', '/songs/song-a/comments', review, { lineId: 'line', tokenIds: ['tok'], assignVersionId: 'version', body: 'Historical note' }, 201)).data.comment
  const savedSong = (await api('GET', '/db', root)).data.songs.find(({ id }) => id === 'song-a')
  await api('PUT', '/songs/song-a', root, { ...savedSong, sections: [], assignVersions: [], activeAssignVersionId: undefined })
  const amended = (await api('PATCH', `/songs/song-a/comments/${stale.id}`, review, { body: 'Edited historical note' })).data.comment
  assert.equal(amended.body, 'Edited historical note')
  assert.deepEqual([amended.lineId, amended.tokenIds, amended.assignVersionId], ['line', ['tok'], 'version'])

  const nextPassword = 'updated-test-password'
  const updated = await api('POST', '/auth/password', a, { currentPassword: password, newPassword: nextPassword })
  await api('GET', '/db', a, undefined, 401)
  await api('GET', '/db', updated.cookie)
  const anotherSession = (await login('member_a', nextPassword)).cookie
  await api('PATCH', `/users/${memberA.id}`, supervisor, { disabled: true })
  for (const cookie of [updated.cookie, anotherSession]) await api('GET', '/db', cookie, undefined, 401)
  const loggedOut = await api('POST', '/auth/logout', b)
  assert.match(loggedOut.headers.get('Set-Cookie'), /Max-Age=0/)
  await api('GET', '/db', b, undefined, 401)
  for (let i = 0; i < 10; i++) await api('POST', '/auth/login', null, { username: 'root_admin', password: 'wrong-password' }, 401)
  const limited = await api('POST', '/auth/login', null, { username: 'root_admin', password }, 429)
  assert.ok(Number(limited.headers.get('Retry-After')) > 0)
})

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

// Load only the three handlers. No server startup, filesystem DB or HTTP listener.
const source = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
const admin = '/api/songs/:id/share'
const view = '/api/share/:token'
const comment = view + '/comments'
function fixture(MAX_LIBRARY_JSON_BYTES = 15 * 1024 * 1024) {
  let db = {
    rev: 17,
    songs: [{
      id: 'one', title: 'Draft', notes: 'Private note', extra: 'Private metadata', members: [],
      sections: [{ id: 'section', lines: [
        { id: 'line-a', tokens: [{ id: 'token-a', surface: '青', extra: 'Private token metadata' }] },
        { id: 'line-b', tokens: [{ id: 'token-b', surface: '春' }] },
      ] }],
      comments: [],
    }, { id: 'two', comments: [] }],
  }
  let writes = 0
  const routes = new Map()
  const register = (path, ...handlers) => routes.set(path, handlers.at(-1))
  const readDB = () => structuredClone(db)
  function writeDB(value) {
    writes++
    db = structuredClone(value)
  }
  const context = { app: { get: register, post: register }, Buffer, crypto, MAX_LIBRARY_JSON_BYTES, readDB, writeDB }
  const projection = source.slice(source.indexOf('function pick('), source.indexOf("app.get('" + view + "'"))
  runInNewContext(projection, context)
  for (const path of [admin, view, comment]) {
    const start = source.indexOf("app." + (path === view ? 'get' : 'post') + "('" + path + "'")
    const end = source.indexOf('\n})', start)
    assert.ok(start >= 0 && end > start)
    runInNewContext(source.slice(start, end + 3), context)
  }
  function request(path, body, token, expected = 200) {
    let status = 200
    let result
    routes.get(path)({ params: { id: 'one', token }, body }, {
      status(code) { status = code; return this },
      json(value) { result = structuredClone(value) },
    })
    assert.equal(status, expected)
    return result
  }
  const share = (body, status) => request(admin, body, undefined, status).shareToken
  return { share, request, readDB, writeDB, writes: () => writes }
}

test('copy is stable, rotation and revocation invalidate both public routes', () => {
  const { share, request, readDB, writes } = fixture()
  const note = { lineId: 'GLOBAL', body: 'note' }
  function invalid(token) {
    request(view, {}, token, 404)
    request(comment, note, token, 404)
  }
  assert.equal(share({ action: 'status' }), null)
  assert.equal(writes(), 0)
  const first = share({})
  assert.match(first, /^[\w-]{16}$/)
  assert.equal(share({ action: 'copy', expectedToken: first }), first)
  assert.equal(share({}), first)
  assert.equal(writes(), 1)
  request(comment, note, first)
  const next = share({ action: 'regenerate', expectedToken: first })
  assert.notEqual(first, next)
  invalid(first)
  assert.equal(request(view, {}, next).song.comments.length, 1)
  assert.equal(share({ action: 'revoke', expectedToken: next }), null)
  invalid(next)
  assert.equal(share({ action: 'status' }), null)
  const db = readDB()
  assert.equal(db.rev, 17)
  assert.equal(db.songs[0].comments.length, 1)
  assert.equal(db.songs[0].title, 'Draft')
  assert.deepEqual(db.songs[1], { id: 'two', comments: [] })
  share({ action: 'create', expectedToken: null })
  invalid(first)
  invalid(next)
})

test('guest DTO keeps only public fields and comments must target tokens from their line', () => {
  const { share, request, readDB, writeDB } = fixture()
  const token = share({})
  const send = (lineId, tokenIds, code) => request(comment, { lineId, tokenIds, body: 'Note' }, token, code)
  assert.equal(send('GLOBAL', ['token-a'], 400).error, 'Invalid tokenIds')
  assert.equal(send('line-a', ['token-b'], 400).error, 'Invalid tokenIds')
  assert.equal(send('line-a', ['token-a', 'missing'], 400).error, 'Invalid tokenIds')
  assert.deepEqual(send('line-a', ['token-a'], 200).comment.tokenIds, ['token-a'])
  assert.deepEqual(send('GLOBAL', [], 200).comment.tokenIds, [])

  const db = readDB()
  db.songs[0].comments[0].privateMetadata = 'Private comment metadata'
  writeDB(db)
  const { song } = request(view, {}, token)
  assert.equal(song.title, 'Draft')
  assert.equal(song.comments[0].body, 'Note')
  assert.ok(!('shareToken' in song))
  assert.ok(!JSON.stringify(song).includes('Private'))
})

test('guest posting stops when the song reaches the total comment cap', () => {
  const { share, request, readDB, writeDB } = fixture()
  const token = share({})
  const db = readDB()
  db.songs[0].comments = Array.from({ length: 499 }, (_, i) => ({ id: String(i) }))
  writeDB(db)
  const note = { lineId: 'GLOBAL', body: 'Note' }
  request(comment, note, token)
  assert.match(request(comment, note, token, 409).error, /limit/i)
  assert.equal(readDB().songs[0].comments.length, 500)
})

test('guest posting cannot push the library beyond its editor save budget', () => {
  const { share, request, readDB, writes } = fixture(2000)
  const token = share({})
  const before = writes()
  const note = { lineId: 'GLOBAL', body: 'a'.repeat(1000) }
  assert.match(request(comment, note, token, 409).error, /Library size limit/)
  assert.equal(readDB().songs[0].comments.length, 0)
  assert.equal(writes(), before)
})

test('stale tabs cannot change a replacement link or reopen a revoked one', () => {
  const { share, writes } = fixture()
  const first = share({})
  const next = share({ regenerate: true })
  for (const action of ['copy', 'regenerate', 'revoke']) {
    share({ action, expectedToken: first }, 409)
  }
  share({ action: 'create', expectedToken: null }, 409)
  share({ action: 'unknown' }, 400)
  assert.equal(share({ action: 'status' }), next)
  assert.equal(writes(), 2)
  share({ action: 'revoke', expectedToken: next })
  share({ action: 'copy', expectedToken: next }, 409)
  share({ action: 'regenerate', expectedToken: next }, 409)
  assert.equal(writes(), 3)
  assert.equal(share({ action: 'status' }), null)
})

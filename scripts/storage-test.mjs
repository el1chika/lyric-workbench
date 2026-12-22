import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openLibrary } from '../server/storage.js'

function sampleSong(group, title = 'initial title') {
  const now = new Date().toISOString()
  return {
    id: 'song_test_1',
    groupId: group.id,
    title,
    members: group.members.map((m) => ({ ...m })),
    sections: [
      {
        id: 'sec_1',
        code: '1A',
        label: 'Verse 1',
        kind: 'verse',
        column: 1,
        lines: [{ id: 'L01', code: 'L01', tokens: [{ id: 't1', surface: '空', reading: 'そら', hasKanji: true }] }],
      },
    ],
    comments: [],
    createdAt: now,
    updatedAt: now,
  }
}

test('explicit recovery refuses a healthy DB and archives a damaged original', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-recovery-'))
  const library = await openLibrary(dir)
  t.after(async () => {
    library.close()
    await rm(dir, { recursive: true, force: true })
  })
  const db = library.readDB()
  db.songs.push(sampleSong(db.groups[0], 'initial title'))
  library.writeDB(db)
  const title = db.songs[0].title
  db.songs[0].title = 'new title'
  library.writeDB(db)
  assert.throws(library.restoreBackup, /可读取/)
  await writeFile(join(dir, 'db.json'), '{')
  assert.equal(library.restoreBackup(), db.songs.length)
  const recovered = library.readDB()
  assert.equal(recovered.songs[0].title, title)
  assert.ok(recovered.rev > db.rev)
  const archived = (await readdir(dir)).find(name => name.startsWith('db.json.damaged-'))
  assert.equal(await readFile(join(dir, archived), 'utf8'), '{')
})

test('valid JSON with a corrupt nested shape is recoverable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-shape-'))
  const library = await openLibrary(dir)
  t.after(async () => {
    library.close()
    await rm(dir, { recursive: true, force: true })
  })
  const db = library.readDB()
  db.songs.push(sampleSong(db.groups[0], 'shape title'))
  library.writeDB(db)
  library.writeDB(db)
  const first = (draft) => draft.songs[0]
  const cases = [null, [], 42, { ...db, groups: [null] }, { ...db, songs: [null] }]
  for (const mutate of [
    (draft) => { first(draft).sections = [null] },
    (draft) => { first(draft).sections[0].lines = [null] },
    (draft) => { first(draft).comments = [null] },
    (draft) => { draft.customDict = [{ surface: '新', reading: null }] },
    (draft) => { draft.settings.llm = 'broken' },
  ]) {
    const draft = structuredClone(db)
    mutate(draft)
    cases.push(draft)
  }
  const file = join(dir, 'db.json')
  for (const invalid of cases) {
    await writeFile(file, JSON.stringify(invalid))
    assert.throws(library.readDB, { code: 'DB_READ' })
    assert.equal(library.restoreBackup(), db.songs.length)
    assert.deepEqual(library.readDB().songs, db.songs)
  }
})

test('failed main replacement does not overwrite the previous backup', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-rename-'))
  const library = await openLibrary(dir)
  t.after(async () => {
    library.close()
    await rm(dir, { recursive: true, force: true })
  })
  const db = library.readDB()
  db.songs.push(sampleSong(db.groups[0], 'first main'))
  library.writeDB(db)
  db.songs[0].title = 'current main'
  library.writeDB(db)
  const file = join(dir, 'db.json')
  const backup = file + '.bak'
  const mainBefore = await readFile(file, 'utf8')
  const backupBefore = await readFile(backup, 'utf8')
  assert.notEqual(mainBefore, backupBefore)
  const originalRename = fs.renameSync
  const destinations = []
  const win = process.platform === 'win32'
  let failures = Infinity
  t.mock.method(fs, 'renameSync', (source, target) => {
    destinations.push(target)
    if (target.endsWith('db.json') && failures-- > 0) throw Object.assign(Error('busy'), { code: 'EBUSY' })
    return originalRename(source, target)
  })
  db.songs[0].title = 'replacement main'
  assert.throws(() => library.writeDB(db), { code: 'EBUSY' })
  assert.equal(await readFile(file, 'utf8'), mainBefore)
  assert.equal(await readFile(backup, 'utf8'), backupBefore)
  assert.deepEqual(destinations, Array(win ? 5 : 1).fill(destinations[0]))
  assert.ok(destinations[0].endsWith('db.json'))
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), [])
  destinations.length = 0
  failures = win ? 2 : 0
  library.writeDB(db)
  assert.equal(library.readDB().songs[0].title, 'replacement main')
  assert.equal(JSON.parse(await readFile(backup, 'utf8')).songs[0].title, 'current main')
  assert.equal(destinations.length, win ? 4 : 2)
  assert.ok(destinations.at(-1).endsWith('db.json.bak'))
})

test('exclusive writer, redacted backup, corruption guard and loopback proxy limits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-storage-'))
  Object.assign(process.env, {
    PORT: '0', LYRIC_DATA_DIR: dir, LYRIC_HOST: '127.0.0.1', LYRIC_TRUST_PROXY: 'loopback',
    ADMIN_TOKEN: '', LLM_ENDPOINT: '', LLM_API_KEY: '',
  })
  const { server } = await import('../server/index.js')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  if (!server.listening) await once(server, 'listening')
  await assert.rejects(openLibrary(dir), /已在使用/)
  const base = 'http://127.0.0.1:' + server.address().port + '/api/'
  const db = await (await fetch(base + 'db')).json()
  db.songs.push(sampleSong(db.groups[0], 'first'))
  const song = db.songs[0]
  db.settings.llm = { endpoint: 'https://example.invalid/v1', apiKey: 'fake-key-for-storage' }
  const save = () => fetch(base + 'db', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(db),
  })
  db.rev = (await (await save()).json()).rev
  const share = await fetch(base + 'songs/' + song.id + '/share', { method: 'POST' })
  const { shareToken } = await share.json()
  assert.ok(shareToken)
  const old = song.title
  song.title = 'second'
  assert.equal((await save()).status, 200)
  const backup = () => readFile(join(dir, 'db.json.bak'), 'utf8')
  const raw = await backup()
  assert.equal(JSON.parse(raw).songs[0].title, old)
  assert.ok(!raw.includes(shareToken) && !raw.includes(db.settings.llm.apiKey))
  const comment = ip => fetch(base + 'share/' + shareToken + '/comments', {
    method: 'POST', headers: { 'x-forwarded-for': ip },
  })
  for (let i = 0; i < 20; i++) assert.equal((await comment('192.0.2.1')).status, 400)
  assert.equal((await fetch(base + 'SHARE/' + shareToken + '/COMMENTS', {
    method: 'POST', headers: { 'x-forwarded-for': '192.0.2.1', 'content-type': 'application/json' }, body: '{',
  })).status, 429)
  assert.equal((await comment('192.0.2.2')).status, 400)
  const file = join(dir, 'db.json')
  await writeFile(file, '{')
  assert.equal((await save()).status, 500)
  assert.equal(await readFile(file, 'utf8'), '{')
  await rm(file)
  assert.equal((await fetch(base + 'db')).status, 500)
  assert.equal(await backup(), raw)
})

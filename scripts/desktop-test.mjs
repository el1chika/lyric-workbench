import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { probeUnixLock } from '../server/storage.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

test('build/icon.png and build/icon.ico have valid multi-resolution binary formats', async () => {
  const pngBuf = await readFile(path.join(ROOT, 'build', 'icon.png'))
  assert.ok(pngBuf.length > 1000, 'icon.png should be non-empty')
  assert.deepEqual(pngBuf.subarray(0, 8), PNG_SIGNATURE)
  assert.equal(pngBuf.subarray(12, 16).toString('ascii'), 'IHDR')
  assert.equal(pngBuf.readUInt32BE(16), 512)
  assert.equal(pngBuf.readUInt32BE(20), 512)
  assert.equal(pngBuf[24], 8) // 8-bit
  assert.equal(pngBuf[25], 6) // RGBA

  const icoBuf = await readFile(path.join(ROOT, 'build', 'icon.ico'))
  assert.ok(icoBuf.length > 1000, 'icon.ico should be non-empty')
  assert.equal(icoBuf.readUInt16LE(0), 0) // Reserved
  assert.equal(icoBuf.readUInt16LE(2), 1) // Icon type
  const count = icoBuf.readUInt16LE(4)
  assert.ok(count >= 5, `expected multiple ICO frames, got ${count}`)

  const sizes = []
  for (let i = 0; i < count; i++) {
    const base = 6 + i * 16
    const width = icoBuf[base] === 0 ? 256 : icoBuf[base]
    const height = icoBuf[base + 1] === 0 ? 256 : icoBuf[base + 1]
    assert.equal(width, height)
    sizes.push(width)
    const length = icoBuf.readUInt32LE(base + 8)
    const offset = icoBuf.readUInt32LE(base + 12)
    assert.ok(length > 24 && offset >= 6 + count * 16 && offset + length <= icoBuf.length)
    assert.deepEqual(icoBuf.subarray(offset, offset + 8), PNG_SIGNATURE)
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256])
})

test('electron main and preload scripts pass syntax check', () => {
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'electron', 'main.mjs')])
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'electron', 'preload.cjs')])
})

test('probeUnixLock detects live listener vs missing socket cleanly', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lyric-probe-'))
  const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\lyric-probe-' + process.pid + '-' + Date.now()
    : path.join(dir, '.writer.sock')
  const srv = net.createServer((socket) => socket.destroy())
  t.after(async () => {
    await new Promise((resolve) => (srv.listening ? srv.close(resolve) : resolve()))
    await rm(dir, { recursive: true, force: true })
  })

  assert.equal(await probeUnixLock(endpoint, 300), false)
  srv.listen({ path: endpoint, exclusive: true })
  await once(srv, 'listening')
  assert.equal(await probeUnixLock(endpoint, 300), true)
})

test('server supports ephemeral PORT=0, serverReady, and safe migrateDatabaseFromFile', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lyric-desktop-server-'))
  const migrationDir = await mkdtemp(path.join(tmpdir(), 'lyric-desktop-import-'))
  Object.assign(process.env, {
    PORT: '0',
    LYRIC_DATA_DIR: dir,
    LYRIC_HOST: '127.0.0.1',
    ADMIN_TOKEN: '',
    LLM_ENDPOINT: '',
    LLM_API_KEY: '',
  })

  const { server, serverReady, DATA_DIR, migrateDatabaseFromFile } = await import('../server/index.js')
  t.after(async () => {
    await new Promise((resolve) => {
      if (!server.listening) return resolve()
      server.close(resolve)
      server.closeAllConnections?.()
    })
    await rm(dir, { recursive: true, force: true })
    await rm(migrationDir, { recursive: true, force: true })
  })

  const ready = await serverReady
  assert.equal(path.resolve(DATA_DIR), path.resolve(dir))
  assert.equal(ready.host, '127.0.0.1')
  assert.ok(Number.isInteger(ready.port) && ready.port > 0 && ready.port <= 65535)
  assert.equal(ready.url, `http://127.0.0.1:${ready.port}`)

  const health = await fetch(`${ready.url}/api/health`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)

  // Save a local encrypted API key and create a share token on the initial song.
  const putKeyRes = await fetch(`${ready.url}/api/llm-key`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: 'local-kept-secret', endpoint: 'https://example.invalid/v1' }),
  })
  assert.equal(putKeyRes.status, 200)

  const initialDb = await (await fetch(`${ready.url}/api/db`)).json()
  assert.equal(initialDb.settings.llm.hasStoredKey, true)
  assert.equal(initialDb.songs.length, 0)
  const now = new Date().toISOString()
  initialDb.songs.push({
    id: 'song_desktop_1',
    groupId: initialDb.groups[0].id,
    title: 'Desktop Original Song',
    members: initialDb.groups[0].members.map((m) => ({ ...m })),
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
  })
  const saveInit = await fetch(`${ready.url}/api/db`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(initialDb),
  })
  assert.equal(saveInit.status, 200)
  initialDb.rev = (await saveInit.json()).rev
  const originalTitle = initialDb.songs[0].title
  const shareRes = await fetch(`${ready.url}/api/songs/${initialDb.songs[0].id}/share`, { method: 'POST' })
  const { shareToken } = await shareRes.json()
  assert.ok(shareToken)

  // Prepare valid external migration file with UTF-8 BOM, shareToken, and external credentials.
  const externalDb = structuredClone(initialDb)
  externalDb.songs[0].title = 'Migrated Song Title'
  externalDb.songs[0].shareToken = 'external-share-should-strip'
  externalDb.customDict = [{ surface: '夜空', reading: 'よぞら', note: 'imported' }]
  externalDb.settings.llm = {
    endpoint: 'https://migrated.example.invalid/v1',
    model: 'migrated-model',
    apiKey: 'external-plaintext-key',
    apiKeyEndpoint: 'https://migrated.example.invalid/v1',
  }
  const validSource = path.join(migrationDir, 'source.json')
  await writeFile(validSource, '\uFEFF' + JSON.stringify(externalDb, null, 2), 'utf8')

  const result = migrateDatabaseFromFile(validSource)
  assert.deepEqual(result, {
    songs: externalDb.songs.length,
    groups: externalDb.groups.length,
    customDict: 1,
  })

  const rawMain = await readFile(path.join(dir, 'db.json'), 'utf8')
  const rawBackup = await readFile(path.join(dir, 'db.json.bak'), 'utf8')
  assert.ok(!rawMain.includes('external-share-should-strip'))
  assert.ok(!rawMain.includes('external-plaintext-key'))
  assert.ok(!rawMain.includes('apiKeyEndpoint'))
  assert.ok(!rawBackup.includes(shareToken))
  assert.equal(JSON.parse(rawBackup).songs[0].title, originalTitle)

  const afterDb = await (await fetch(`${ready.url}/api/db`)).json()
  assert.equal(afterDb.songs[0].title, 'Migrated Song Title')
  assert.ok(afterDb.rev > initialDb.rev)
  assert.equal(afterDb.settings.llm.model, 'migrated-model')
  assert.equal(afterDb.settings.llm.hasStoredKey, true)
  assert.equal(afterDb.settings.llm.storedEndpointMatches, false)
  assert.equal(afterDb.settings.llm.apiKey, '')

  // Invalid migrations must throw and leave db.json untouched.
  const badJsonPath = path.join(migrationDir, 'bad.json')
  const badShapePath = path.join(migrationDir, 'bad-shape.json')
  await writeFile(badJsonPath, '{not json', 'utf8')
  await writeFile(badShapePath, JSON.stringify({ groups: [], songs: [null], customDict: [], settings: { llm: {} } }), 'utf8')
  const mainBeforeInvalid = fs.readFileSync(path.join(dir, 'db.json'), 'utf8')

  assert.throws(() => migrateDatabaseFromFile(badJsonPath), /JSON/)
  assert.throws(() => migrateDatabaseFromFile(badShapePath), /格式/)
  assert.throws(() => migrateDatabaseFromFile(path.join(migrationDir, 'missing.json')), /无法读取/)
  assert.equal(await readFile(path.join(dir, 'db.json'), 'utf8'), mainBeforeInvalid)
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const mp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(1900, 0x22)])
const audioBin = (name, args = ['-version']) => spawnSync(name, args, { timeout: 5000, windowsHide: true }).status === 0

function stereoWave() {
  const sampleRate = 48_000
  const frames = sampleRate / 4
  const raw = Buffer.alloc(44 + frames * 6)
  raw.write('RIFF', 0); raw.writeUInt32LE(raw.length - 8, 4); raw.write('WAVEfmt ', 8)
  raw.writeUInt32LE(16, 16); raw.writeUInt16LE(1, 20); raw.writeUInt16LE(2, 22)
  raw.writeUInt32LE(sampleRate, 24); raw.writeUInt32LE(sampleRate * 6, 28)
  raw.writeUInt16LE(6, 32); raw.writeUInt16LE(24, 34); raw.write('data', 36); raw.writeUInt32LE(raw.length - 44, 40)
  for (let i = 0; i < frames; i++) {
    const value = Math.round(Math.sin(i / sampleRate * 440 * 2 * Math.PI) * 0x2fffff)
    raw.writeIntLE(value, 44 + i * 6, 3)
    raw.writeIntLE(value, 47 + i * 6, 3)
  }
  return raw
}

function streamedOversize(url, cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST', headers: { Cookie: cookie, 'Transfer-Encoding': 'chunked', 'Content-Type': 'audio/mpeg', 'X-Audio-Filename': 'too-large.mp3' },
    }, (res) => {
      res.resume()
      res.once('end', () => resolve(res.statusCode))
      // 413 closes the connection while the upload may still have buffered writes.
      req.removeListener('error', reject)
      req.on('error', () => {})
    })
    req.on('error', reject)
    const chunk = Buffer.alloc(1024 * 1024)
    mp3.copy(chunk)
    void (async () => {
      try {
        for (let i = 0; i < 30; i++) {
          if (!req.write(chunk)) await once(req, 'drain')
        }
        req.end(Buffer.from([1]))
      } catch (error) {
        if (!req.res) reject(error)
      }
    })()
  })
}

test('streaming audio: upload, authorization, caps, byte ranges and disk cleanup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-audio-server-'))
  const previous = { ...process.env }
  const password = 'audio-test-password'
  Object.assign(process.env, { AUTH_MODE: 'users', LYRIC_DATA_DIR: dir, PORT: '0', LYRIC_HOST: '127.0.0.1', INIT_ADMIN_USER: 'root', INIT_ADMIN_PASS: password, COOKIE_SECURE: 'false', ADMIN_TOKEN: '' })
  let server
  t.after(async () => {
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    process.env = previous
    await rm(dir, { recursive: true, force: true })
  })
  const app = await import('../server/index.js')
  server = app.server
  await app.serverReady
  const url = `http://127.0.0.1:${server.address().port}/api`
  async function api(method, route, cookie, body, code = 200) {
    const res = await fetch(url + route, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const data = await res.json()
    assert.equal(res.status, code, `${method} ${route}: ${JSON.stringify(data)}`)
    return { data, cookie: res.headers.get('Set-Cookie')?.split(';')[0] }
  }
  const root = (await api('POST', '/auth/login', null, { username: 'root', password })).cookie
  const groupId = 'grp_default'
  async function account(username, role, groupIds) {
    await api('POST', '/users', root, { username, role, groupIds, password }, 201)
    return (await api('POST', '/auth/login', null, { username, password })).cookie
  }
  const manager = await account('manager', 'group_admin', [groupId])
  const member = await account('member', 'member', [groupId])
  const outside = await account('outside', 'member', ['elsewhere'])
  const useSong = 'demo-song'
  const route = `/songs/${useSong}/audio`
  const stamp = new Date().toISOString()
  await api('PUT', `/songs/${useSong}`, root, { id: useSong, title: 'Demo', groupId, members: [], sections: [], comments: [], createdAt: stamp, updatedAt: stamp })
  async function sendAudio(cookie, file, bytes, label, makeDefault = false) {
    const res = await fetch(url + route, {
      method: 'POST', headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': 'application/octet-stream', 'X-Audio-Filename': encodeURIComponent(file), 'X-Audio-Label': encodeURIComponent(label), ...(makeDefault ? { 'X-Audio-Default': '1' } : {}) }, body: bytes,
    })
    return { code: res.status, data: await res.json() }
  }
  const onDisk = (id) => join(dir, 'audio', useSong, `${id}.mp3`)
  assert.equal((await sendAudio(null, 'auth.mp3', mp3, 'No')).code, 401)
  assert.equal((await sendAudio(member, 'auth.mp3', mp3, 'No')).code, 403)
  assert.equal((await sendAudio(manager, 'fake.mp3', Buffer.alloc(123), 'Fake')).code, 400)
  assert.equal(await streamedOversize(url + route, manager), 413)
  const first = await sendAudio(manager, '导唱.mp3', mp3, '主轨')
  assert.equal(first.code, 201, JSON.stringify(first.data))
  const track = first.data.track
  assert.deepEqual([track.filename, track.label, track.sizeBytes, track.isDefault], ['导唱.mp3', '主轨', mp3.length, true])
  assert.equal((await stat(onDisk(track.id))).size, mp3.length)
  async function play(cookie, range, status, method = 'GET') {
    const response = await fetch(`${url}${route}/${track.id}`, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(range ? { Range: range } : {}) } })
    assert.equal(response.status, status)
    const bytes = Buffer.from(await response.arrayBuffer())
    return { bytes, headers: response.headers }
  }
  await play(null, 'bytes=0-1023', 401)
  await play(outside, 'bytes=0-1023', 403)
  const segment = await play(member, 'bytes=0-1023', 206)
  assert.deepEqual(segment.bytes, mp3.subarray(0, 1024))
  assert.equal(segment.headers.get('Content-Range'), `bytes 0-1023/${mp3.length}`)
  assert.equal(segment.headers.get('Content-Disposition'), 'inline')
  assert.equal(segment.headers.get('Content-Type'), 'audio/mpeg')
  assert.equal(segment.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(segment.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(segment.headers.get('Accept-Ranges'), 'bytes')
  assert.deepEqual((await play(member, 'bytes=-17', 206)).bytes, mp3.subarray(-17))
  assert.deepEqual((await play(member, 'bytes=17-', 206)).bytes, mp3.subarray(17))
  assert.deepEqual((await play(member, 'bytes=0-999999999999999999999', 206)).bytes, mp3)
  assert.deepEqual((await play(member, undefined, 200)).bytes, mp3)
  assert.deepEqual((await play(member, 'items=0-5', 200)).bytes, mp3)
  assert.equal((await play(member, 'bytes=0-9', 206, 'HEAD')).bytes.length, 0)
  for (const invalid of ['bytes=-0', 'bytes=999999-', 'bytes=7-3', 'bytes=0-1,5-7']) {
    assert.equal((await play(member, invalid, 416)).headers.get('Content-Range'), `bytes */${mp3.length}`)
  }
  const share = (await api('POST', `/songs/${useSong}/share`, manager, { action: 'create' })).data.shareToken
  assert.ok(!Object.hasOwn((await api('GET', `/share/${share}`)).data.song, 'audioTracks'))

  const ffmpeg = audioBin('ffmpeg')
  await t.test('24-bit 48 kHz stereo WAV transcodes at 256 kbps or reports missing ffmpeg', async () => {
    const wave = await sendAudio(manager, 'stereo-24bit.wav', stereoWave(), 'WAV', true)
    if (!ffmpeg) {
      assert.equal(wave.code, 503, JSON.stringify(wave.data))
      assert.match(wave.data.error, /ffmpeg/)
    } else {
      assert.equal(wave.code, 201, JSON.stringify(wave.data))
      const converted = wave.data.track
      assert.deepEqual([converted.bitrateKbps, converted.sampleRate, converted.channels], [256, 48_000, 2])
      assert.ok(converted.sizeBytes > 0 && converted.sizeBytes < stereoWave().length)
      const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=bit_rate,sample_rate,channels', '-of', 'json', onDisk(converted.id)], { timeout: 5000, encoding: 'utf8' })
      if (probe.status === 0) {
        const actual = JSON.parse(probe.stdout).streams[0]
        assert.deepEqual([Number(actual.bit_rate), Number(actual.sample_rate), actual.channels], [256_000, 48_000, 2])
      }
      assert.equal(wave.data.audioTracks.filter((item) => item.isDefault).length, 1)
      await api('DELETE', `${route}/${converted.id}`, manager)
      await assert.rejects(stat(onDisk(converted.id)), { code: 'ENOENT' })
    }
  })
  const tempDir = join(dir, 'audio', '.tmp')
  assert.deepEqual(await readdir(tempDir), [])
  for (let i = 0; i < 3; i++) assert.equal((await sendAudio(manager, `sample-${i}.mp3`, mp3, 'Label')).code, 201)
  const races = await Promise.all([sendAudio(manager, 'a.mp3', mp3, 'A'), sendAudio(manager, 'b.mp3', mp3, 'B')])
  assert.deepEqual(races.map(({ code }) => code).sort(), [201, 409])
  assert.equal((await sendAudio(manager, 'extra.mp3', mp3, 'Limit')).code, 409)
  assert.equal((await readdir(join(dir, 'audio', useSong))).length, 5)
  assert.deepEqual(await readdir(tempDir), [])
  const last = races.find(({ code }) => code === 201).data.track
  const selected = (await api('PATCH', `${route}/${last.id}`, manager, { label: 'Alternate', isDefault: true })).data
  assert.equal(selected.track.label, 'Alternate')
  assert.deepEqual(selected.audioTracks.filter((row) => row.isDefault).map(({ id }) => id), [last.id])
  await api('DELETE', `${route}/${last.id}`, member, undefined, 403)
  const remaining = (await api('DELETE', `${route}/${last.id}`, manager)).data.audioTracks
  assert.equal(remaining.filter((row) => row.isDefault).length, 1)
  await assert.rejects(stat(onDisk(last.id)), { code: 'ENOENT' })
  const { data: beforeDelete } = await api('GET', '/db', manager)
  await api('DELETE', `/songs/${useSong}`, manager, { rev: beforeDelete.rev })
  await assert.rejects(stat(join(dir, 'audio', useSong)), { code: 'ENOENT' })
})

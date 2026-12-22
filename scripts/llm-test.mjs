import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import dns from 'node:dns/promises'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { KEY_FILE_NAME, SECRET_FILE_NAME, createSecretStore } from '../server/secrets.js'

test('local LLM gateway', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-llm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  Object.assign(process.env, {
    LYRIC_DATA_DIR: dir, PORT: '0', LYRIC_HOST: '127.0.0.1', ALLOW_LOCAL_LLM: 'true',
    ADMIN_TOKEN: '', LLM_ENDPOINT: '', LLM_API_KEY: '', LLM_MODEL: '',
    NO_PROXY: '*',
  })
  const { server } = await import('../server/index.js')
  const close = (s) => new Promise((resolve) => {
    s.close(resolve)
    s.closeAllConnections()
  })
  t.after(() => close(server))
  if (!server.listening) await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port + '/api/llm-'
  const key = 'fake-llm-test-token'
  async function api(route, endpoint, status = 200, method = endpoint ? 'POST' : 'GET', model = 'demo') {
    const res = await fetch(base + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: endpoint ? JSON.stringify({ llm: { endpoint, apiKey: key, model }, lines: ['青'], lyrics: '青' }) : undefined,
    })
    const data = await res.json()
    assert.equal(res.status, status, JSON.stringify(data))
    return data
  }

  // Deterministic dual-stack answers even on hosts with only one localhost entry.
  const loopbacks = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]
  let answers = loopbacks
  let lookups = 0
  t.mock.method(dns, 'lookup', async (host, options) => {
    assert.equal(options.all, true)
    lookups++
    if (host === 'localhost') return answers
    const literal = loopbacks.find((r) => r.address === host)
    assert.ok(literal)
    return [literal]
  })
  const calls = []
  async function gateway(address, port = 0) {
    const s = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      calls.push([address, req.method, req.url, req.headers.host, req.headers.authorization, body])
      if (req.url.startsWith('/reset/')) return req.socket.destroy()
      if (req.url.startsWith('/redirect/')) {
        res.writeHead(307, { Location: '/unexpected' })
        return res.end()
      }
      if (req.url.startsWith('/bad-json/')) return res.end(`invalid-private-snippet ${key}`)
      if (req.url.startsWith('/error-envelope/')) {
        return res.end(JSON.stringify({ error: { message: key }, choices: [], data: [] }))
      }
      if (req.url.startsWith('/wrong-envelope/')) return res.end(JSON.stringify({ models: [] }))
      if (req.url.startsWith('/bad-content/')) {
        return res.end(JSON.stringify({ choices: [{ message: { content: `[{"secret": ${key}}]` } }] }))
      }
      if (req.url.startsWith('/log-check/')) {
        return res.end(JSON.stringify({ model: `clean\r\n\x1b${key}`, choices: [{ message: { content: 'OK' } }] }))
      }
      res.end(JSON.stringify(req.method === 'GET'
        ? { data: [{ id: 'z' }, { id: 'a' }, { id: 'z' }] }
        : { choices: [{ message: { content: 'OK' } }] }))
    })
    s.listen({ host: address, port, ipv6Only: address === '::1' })
    await once(s, 'listening')
    t.after(() => close(s))
    return s.address().port
  }

  const v4 = await gateway('127.0.0.1')
  const v6 = await gateway('::1')
  for (const [host, port, ip] of [
    ['localhost', v4, '127.0.0.1'], ['localhost', v6, '::1'],
    ['127.0.0.1', v4, '127.0.0.1'], ['[::1]', v6, '::1'],
  ]) {
    const authority = host + ':' + port
    const endpoint = 'http://' + authority + '/v1/'
    const before = lookups
    const chat = await api('test', endpoint)
    const models = await api('models', endpoint)
    assert.equal(lookups - before, 2)
    assert.equal(chat.reply, 'OK')
    assert.deepEqual(models.models, ['a', 'z'])
    assert.equal(chat.resolvedIp, ip)
    assert.equal(models.resolvedIp, ip)
    assert.deepEqual(calls.map((c) => c.slice(0, 5)), [
      [ip, 'POST', '/v1/chat/completions', authority, 'Bearer ' + key],
      [ip, 'GET', '/v1/models', authority, 'Bearer ' + key],
    ])
    assert.equal(JSON.parse(calls[0][5]).model, 'demo')
    assert.equal(calls[1][5], '')
    calls.length = 0
    const { logs } = await api('logs')
    assert.deepEqual(logs.slice(0, 2).map((l) => [l.task, l.ok, l.resolvedIp]),
      [['models', true, ip], ['test', true, ip]])
    assert.ok(!JSON.stringify(logs).includes(key))
  }

  // Both listeners are live. A replay on either family would be observable.
  await gateway('::1', v4)
  const local = 'http://localhost:' + v4
  assert.equal((await api('test', local + '/redirect', 502)).httpStatus, 307)
  assert.equal((await api('test', local + '/reset', 502)).ok, false)
  assert.deepEqual(calls.map((c) => c[2]), ['/redirect/chat/completions', '/reset/chat/completions'])
  answers = [...loopbacks, { address: '127.0.0.2', family: 4 }]
  assert.equal((await api('test', local, 400)).ok, false)
  answers = loopbacks
  process.env.ALLOW_LOCAL_LLM = 'false'
  assert.equal((await api('test', local, 400)).ok, false)
  assert.equal(calls.length, 2)
  process.env.ALLOW_LOCAL_LLM = 'true'
  const emitted = []
  t.mock.method(console, 'warn', (...parts) => emitted.push(parts.join(' ')))
  t.mock.method(console, 'log', (...parts) => emitted.push(parts.join(' ')))
  for (const route of ['test', 'models', 'review', 'structure']) {
    for (const path of ['/error-envelope', '/wrong-envelope', '/bad-json']) {
      const result = await api(route, local + path, 502)
      assert.equal(result.ok, false)
      assert.match(result.error, path === '/bad-json' ? /上游响应不是有效 JSON/ : /上游响应格式无效/)
      assert.ok(!JSON.stringify(result).includes(key))
    }
  }
  const nestedParse = await api('review', local + '/bad-content', 502)
  assert.equal(nestedParse.error, '上游响应不是有效 JSON')
  await api('test', `arbitrary invalid URL ${key}`, 400, 'POST', `m\r\n\x1b${key}`)
  await api('test', local + `/log-check/${key}?private=${key}`)
  const { logs } = await api('logs')
  assert.equal(logs[1].target, 'invalid-url')
  assert.match(logs[0].target, /^localhost:\d+\/\[redacted\]\/\[redacted\]\/chat\/completions$/)
  assert.match(logs[0].model, /\[redacted\]/)
  for (const value of [JSON.stringify(logs), ...emitted]) {
    assert.doesNotMatch(value, /invalid-private-snippet|private=|arbitrary invalid URL|[\r\n\x1b]/)
    assert.ok(!value.includes(key))
  }
  await api('logs', undefined, 200, 'DELETE')
  assert.deepEqual((await api('logs')).logs, [])
})

test('secret store AES-256-GCM round-trip, tamper detection, and platform default', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-secret-unit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const secretKey = 'dummy-key-aes-unit-test-9f8e7d6c5b4a'
  const endpoint = 'https://api.example.com/v1'
  const store = createSecretStore(dir, { allowDpapi: false })
  assert.equal(store.hasSecretFile(), false)
  assert.deepEqual(store.readSecret(), { apiKey: '', apiKeyEndpoint: '', cipher: '' })

  const saved1 = store.writeSecret(secretKey, endpoint)
  assert.equal(saved1.cipher, 'aes-256-gcm')
  const raw1 = await readFile(join(dir, SECRET_FILE_NAME), 'utf8')
  assert.ok(!raw1.includes(secretKey))
  const env1 = JSON.parse(raw1)
  assert.equal(env1.version, 1)
  assert.equal(env1.cipher, 'aes-256-gcm')
  assert.equal(env1.endpoint, endpoint)
  assert.equal((await readFile(join(dir, KEY_FILE_NAME))).length, 32)
  assert.deepEqual(store.readSecret(), { apiKey: secretKey, apiKeyEndpoint: endpoint, cipher: 'aes-256-gcm' })

  // Fresh IV on every save
  store.writeSecret(secretKey, endpoint)
  const env2 = JSON.parse(await readFile(join(dir, SECRET_FILE_NAME), 'utf8'))
  assert.notEqual(env2.iv, env1.iv)

  // Tampering with endpoint (AAD), iv, tag, or ciphertext fails safely
  for (const mutate of [
    (e) => ({ ...e, endpoint: 'https://evil.example.com/v1' }),
    (e) => ({ ...e, data: Buffer.from('tampered-data').toString('base64') }),
    (e) => ({ ...e, tag: Buffer.alloc(16, 1).toString('base64') }),
    (e) => ({ ...e, iv: Buffer.alloc(12, 2).toString('base64') }),
  ]) {
    await writeFile(join(dir, SECRET_FILE_NAME), JSON.stringify(mutate(env2)))
    assert.deepEqual(store.readSecret(), { apiKey: '', apiKeyEndpoint: '', cipher: '' })
  }

  // Corrupt JSON and missing key file fail safely
  await writeFile(join(dir, SECRET_FILE_NAME), '{not-valid-json')
  assert.deepEqual(store.readSecret(), { apiKey: '', apiKeyEndpoint: '', cipher: '' })
  store.writeSecret(secretKey, endpoint)
  await rm(join(dir, KEY_FILE_NAME))
  assert.deepEqual(store.readSecret(), { apiKey: '', apiKeyEndpoint: '', cipher: '' })
  store.clearSecret()
  assert.equal(store.hasSecretFile(), false)

  // Platform default store (DPAPI on Windows when available, AES-256-GCM fallback otherwise)
  const defaultStore = createSecretStore(dir)
  const savedDefault = defaultStore.writeSecret(secretKey, endpoint)
  assert.ok(['dpapi', 'aes-256-gcm'].includes(savedDefault.cipher))
  const rawDefault = await readFile(join(dir, SECRET_FILE_NAME), 'utf8')
  assert.ok(!rawDefault.includes(secretKey))
  assert.deepEqual(defaultStore.readSecret(), {
    apiKey: secretKey,
    apiKeyEndpoint: endpoint,
    cipher: savedDefault.cipher,
  })
  defaultStore.clearSecret()
  assert.equal(defaultStore.hasSecretFile(), false)
  t.diagnostic(`platform=${process.platform} defaultCipher=${savedDefault.cipher}`)
})

async function spawnWorkbench(dataDir, extraEnv = {}) {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      LYRIC_DATA_DIR: dataDir,
      PORT: '0',
      LYRIC_HOST: '127.0.0.1',
      ALLOW_LOCAL_LLM: 'true',
      ADMIN_TOKEN: '',
      LLM_ENDPOINT: '',
      LLM_API_KEY: '',
      LLM_MODEL: '',
      NO_PROXY: '*',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('Server start timeout: ' + output))
    }, 15000)
    const onData = (chunk) => {
      output += chunk.toString('utf8')
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/)
      if (match) {
        clearTimeout(timer)
        resolve('http://127.0.0.1:' + match[1])
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Server exited early (${code}): ${output}`))
    })
  })
  const stop = async () => {
    if (child.exitCode !== null) return
    child.kill()
    await once(child, 'exit')
  }
  return { origin, stop }
}

test('local encrypted LLM key persistence across restart, auth, corruption, and legacy migration', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lyric-secret-e2e-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const secretKey = 'dummy-key-persist-restart-test-7c6b5a493827'
  const gatewayCalls = []
  const gateway = http.createServer((req, res) => {
    gatewayCalls.push([req.method, req.url, req.headers.authorization])
    req.resume()
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(req.method === 'GET'
      ? { data: [{ id: 'mock-model-1' }] }
      : { choices: [{ message: { content: 'OK' } }] }))
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(() => new Promise((resolve) => {
    gateway.close(resolve)
    gateway.closeAllConnections()
  }))
  const endpoint = `http://127.0.0.1:${gateway.address().port}/saved/v1`
  const otherEndpoint = `http://127.0.0.1:${gateway.address().port}/other/v1`

  async function reqJson(origin, route, { method = 'GET', body, headers = {}, status = 200 } = {}) {
    const res = await fetch(origin + '/api/' + route, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const data = await res.json()
    assert.equal(res.status, status, `${method} ${route} expected ${status} got ${res.status}: ${JSON.stringify(data)}`)
    return data
  }

  // Server #1: save endpoint and encrypted API key
  const s1 = await spawnWorkbench(dir)
  try {
    let db = await reqJson(s1.origin, 'db')
    db.settings.llm = { endpoint, model: 'mock-model-1', apiKey: '' }
    await reqJson(s1.origin, 'db', { method: 'PUT', body: db })

    for (const badBody of [
      { apiKey: '', endpoint },
      { apiKey: '   ', endpoint },
      { apiKey: 'a'.repeat(513), endpoint },
      { apiKey: 'dummy-bad\nkey', endpoint },
      { apiKey: 'dummy-bad\x1bkey', endpoint },
      { apiKey: secretKey, endpoint: 'ftp://example.com/v1' },
      { apiKey: secretKey, endpoint: 'not-a-url' },
    ]) {
      const bad = await reqJson(s1.origin, 'llm-key', { method: 'PUT', body: badBody, status: 400 })
      assert.ok(!JSON.stringify(bad).includes(secretKey))
    }

    const saved = await reqJson(s1.origin, 'llm-key', {
      method: 'PUT',
      body: { endpoint, apiKey: secretKey },
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.hasApiKey, true)
    assert.equal(saved.hasStoredKey, true)
    assert.equal(saved.storedEndpointMatches, true)
    assert.ok(['dpapi', 'aes-256-gcm'].includes(saved.cipher))
    assert.ok(!JSON.stringify(saved).includes(secretKey))

    // Trigger another PUT /api/db so db.json.bak is refreshed as well
    db = await reqJson(s1.origin, 'db')
    assert.equal(db.settings.llm.apiKey, '')
    assert.equal(db.settings.llm.hasApiKey, true)
    assert.equal(db.settings.llm.hasStoredKey, true)
    assert.equal(db.settings.llm.storedEndpointMatches, true)
    assert.ok(!JSON.stringify(db).includes(secretKey))
    await reqJson(s1.origin, 'db', { method: 'PUT', body: db })

    for (const filename of [SECRET_FILE_NAME, 'db.json', 'db.json.bak']) {
      const content = await readFile(join(dir, filename), 'utf8')
      assert.ok(!content.includes(secretKey), `${filename} must not contain plaintext API key`)
      if (filename !== SECRET_FILE_NAME) {
        assert.ok(!content.includes('apiKeyEndpoint'), `${filename} must not contain apiKeyEndpoint`)
      }
    }
    t.diagnostic(`e2e cipher=${saved.cipher}`)
  } finally {
    await s1.stop()
  }

  // Server #2: brand-new process on the same LYRIC_DATA_DIR loads key automatically
  const s2 = await spawnWorkbench(dir)
  try {
    const db = await reqJson(s2.origin, 'db')
    assert.equal(db.settings.llm.apiKey, '')
    assert.equal(db.settings.llm.hasApiKey, true)
    assert.equal(db.settings.llm.hasStoredKey, true)
    assert.equal(db.settings.llm.storedEndpointMatches, true)

    gatewayCalls.length = 0
    const testRes = await reqJson(s2.origin, 'llm-test', {
      method: 'POST',
      body: { llm: { endpoint, apiKey: '', model: 'mock-model-1' } },
    })
    assert.equal(testRes.ok, true)
    assert.equal(testRes.reply, 'OK')

    const modelsRes = await reqJson(s2.origin, 'llm-models', {
      method: 'POST',
      body: { llm: { endpoint, apiKey: '' } },
    })
    assert.equal(modelsRes.ok, true)
    assert.deepEqual(modelsRes.models, ['mock-model-1'])
    assert.deepEqual(gatewayCalls, [
      ['POST', '/saved/v1/chat/completions', 'Bearer ' + secretKey],
      ['GET', '/saved/v1/models', 'Bearer ' + secretKey],
    ])

    // Endpoint binding blocks sending saved key to a different endpoint
    await reqJson(s2.origin, 'llm-test', {
      method: 'POST',
      status: 400,
      body: { llm: { endpoint: otherEndpoint, apiKey: '', model: 'mock-model-1' } },
    })
    assert.equal(gatewayCalls.length, 2)

    // DELETE /api/llm-key removes secret file and disables saved key
    const cleared = await reqJson(s2.origin, 'llm-key', { method: 'DELETE' })
    assert.equal(cleared.ok, true)
    assert.equal(cleared.hasApiKey, false)
    assert.equal(cleared.hasStoredKey, false)
    assert.equal(cleared.storedEndpointMatches, false)
    assert.equal(existsSync(join(dir, SECRET_FILE_NAME)), false)
    const afterClear = await reqJson(s2.origin, 'db')
    assert.equal(afterClear.settings.llm.hasStoredKey, false)
    await reqJson(s2.origin, 'llm-test', {
      method: 'POST',
      status: 400,
      body: { llm: { endpoint, apiKey: '', model: 'mock-model-1' } },
    })
  } finally {
    await s2.stop()
  }

  // Server #3: corrupt .llm-secret.json fails safely without breaking GET /api/db
  await writeFile(join(dir, SECRET_FILE_NAME), '{corrupt-secret-json')
  const s3 = await spawnWorkbench(dir)
  try {
    const db = await reqJson(s3.origin, 'db')
    assert.equal(db.settings.llm.apiKey, '')
    assert.equal(db.settings.llm.hasApiKey, false)
    assert.equal(db.settings.llm.hasStoredKey, false)
    assert.equal(db.settings.llm.storedEndpointMatches, false)
  } finally {
    await s3.stop()
  }

  // Server #4: ADMIN_TOKEN gates PUT/DELETE /api/llm-key (case-insensitive)
  const adminToken = 'adm-secret-token-check'
  const s4 = await spawnWorkbench(dir, { ADMIN_TOKEN: adminToken })
  try {
    await reqJson(s4.origin, 'llm-key', { method: 'PUT', status: 401, body: { endpoint, apiKey: secretKey } })
    await reqJson(s4.origin, 'LLM-KEY', { method: 'DELETE', status: 401 })
    const authHeaders = { Authorization: 'Bearer ' + adminToken }
    await reqJson(s4.origin, 'llm-key', {
      method: 'PUT',
      headers: authHeaders,
      body: { endpoint, apiKey: secretKey },
    })
    await reqJson(s4.origin, 'llm-key', { method: 'DELETE', headers: authHeaders })
  } finally {
    await s4.stop()
  }

  // Server #5: legacy plaintext apiKey in db.json is read transparently and scrubbed on write
  const legacyKey = 'dummy-key-legacy-plaintext-11223344'
  const legacyDb = JSON.parse(await readFile(join(dir, 'db.json'), 'utf8'))
  const originalRev = legacyDb.rev
  legacyDb.settings.llm = { endpoint, model: 'mock-model-1', apiKey: legacyKey, apiKeyEndpoint: endpoint }
  await writeFile(join(dir, 'db.json'), JSON.stringify(legacyDb, null, 2))
  await rm(join(dir, SECRET_FILE_NAME), { force: true })
  const s5 = await spawnWorkbench(dir)
  try {
    const db = await reqJson(s5.origin, 'db')
    assert.equal(db.settings.llm.apiKey, '')
    assert.equal(db.settings.llm.hasApiKey, true)
    assert.equal(db.settings.llm.hasStoredKey, true)
    assert.equal(db.settings.llm.storedEndpointMatches, true)
    assert.ok(!JSON.stringify(db).includes(legacyKey))

    await reqJson(s5.origin, 'llm-key', { method: 'PUT', body: { endpoint, apiKey: secretKey } })
    const afterDb = await readFile(join(dir, 'db.json'), 'utf8')
    const afterBak = await readFile(join(dir, 'db.json.bak'), 'utf8')
    assert.ok(!afterDb.includes(legacyKey) && !afterDb.includes(secretKey))
    assert.ok(!afterBak.includes(legacyKey) && !afterBak.includes(secretKey))
    assert.equal(JSON.parse(afterDb).rev, originalRev)
  } finally {
    await s5.stop()
  }
})

import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const SECRET_FILE_NAME = '.llm-secret.json'
export const KEY_FILE_NAME = '.llm-secret.key'
const SECRET_VERSION = 1
const MAX_DPAPI_PAYLOAD = 16384
const BASE64_RE = /^[A-Za-z0-9+/]+=*$/

const EMPTY_SECRET = Object.freeze({ apiKey: '', apiKeyEndpoint: '', cipher: '' })

const DPAPI_PROTECT_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Security',
  '$b=[Console]::In.ReadToEnd().Trim()',
  "if(-not $b){throw 'empty'}",
  '$raw=[Convert]::FromBase64String($b)',
  '$enc=[System.Security.Cryptography.ProtectedData]::Protect($raw,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($enc))',
].join(';')

const DPAPI_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Security',
  '$b=[Console]::In.ReadToEnd().Trim()',
  "if(-not $b){throw 'empty'}",
  '$enc=[Convert]::FromBase64String($b)',
  '$raw=[System.Security.Cryptography.ProtectedData]::Unprotect($enc,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($raw))',
].join(';')

function runDpapi(script, inputBase64) {
  if (process.platform !== 'win32') return null
  try {
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: inputBase64,
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
    if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return null
    const out = res.stdout.trim()
    if (!out || out.length > MAX_DPAPI_PAYLOAD || !BASE64_RE.test(out)) return null
    return out
  } catch {
    return null
  }
}

function renameWithRetry(temp, target) {
  const win = process.platform === 'win32'
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(temp, target)
      return
    } catch (err) {
      if (!win || attempt === 5 || !['EPERM', 'EBUSY'].includes(err.code)) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 10)
    }
  }
}

export function writeAtomic(target, data) {
  const temp = target + '.' + crypto.randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true })
    renameWithRetry(temp, target)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

function isBase64(value) {
  return typeof value === 'string' && value.length > 0 && BASE64_RE.test(value)
}

function aadFor(version, endpoint, scope) {
  return Buffer.from(version === 1 ? `1:${endpoint}` : `2:${scope}:${endpoint}`, 'utf8')
}

const validScope = (scope) => typeof scope === 'string' && (scope === 'global' || (scope.startsWith('group:') && scope.length > 6))

export function createSecretStore(root, { allowDpapi = process.platform === 'win32', scoped = false } = {}) {
  const secretFile = path.join(root, SECRET_FILE_NAME)
  const keyFile = path.join(root, KEY_FILE_NAME)

  function hasSecretFile() {
    return fs.existsSync(secretFile)
  }

  function readKeyFile() {
    try {
      const key = fs.readFileSync(keyFile)
      return key.length === 32 ? key : null
    } catch {
      return null
    }
  }

  function ensureKeyFile() {
    const existing = readKeyFile()
    if (existing) return existing
    const generated = crypto.randomBytes(32)
    try {
      fs.writeFileSync(keyFile, generated, { flag: 'wx', mode: 0o600, flush: true })
      return generated
    } catch (err) {
      if (err.code === 'EEXIST') {
        const current = readKeyFile()
        if (current) return current
        writeAtomic(keyFile, generated)
        return generated
      }
      throw err
    }
  }

  function readEnvelope() {
    try {
      const envelope = JSON.parse(fs.readFileSync(secretFile, 'utf8'))
      return isPlainRecord(envelope) ? envelope : null
    } catch { return null }
  }

  function listScopes() {
    const envelope = readEnvelope()
    if (envelope?.version === 1) return ['global']
    return envelope?.version === 2 && isPlainRecord(envelope.scopes) ? Object.keys(envelope.scopes).filter(validScope) : []
  }

  function decrypt(parsed, version, scope) {
    try {
      if (
        !isPlainRecord(parsed) ||
        typeof parsed.endpoint !== 'string' ||
        !isBase64(parsed.data) ||
        parsed.data.length > MAX_DPAPI_PAYLOAD
      ) {
        return { ...EMPTY_SECRET }
      }

      if (parsed.cipher === 'dpapi') {
        if (!allowDpapi) return { ...EMPTY_SECRET }
        const rawB64 = runDpapi(DPAPI_UNPROTECT_SCRIPT, parsed.data)
        if (!rawB64) return { ...EMPTY_SECRET }
        const inner = JSON.parse(Buffer.from(rawB64, 'base64').toString('utf8'))
        if (
          !isPlainRecord(inner) ||
          inner.v !== version ||
          (version === 2 && inner.scope !== scope) ||
          inner.endpoint !== parsed.endpoint ||
          typeof inner.apiKey !== 'string'
        ) {
          return { ...EMPTY_SECRET }
        }
        const apiKey = inner.apiKey.trim()
        return apiKey ? { apiKey, apiKeyEndpoint: parsed.endpoint, cipher: 'dpapi' } : { ...EMPTY_SECRET }
      }

      if (parsed.cipher === 'aes-256-gcm') {
        if (!isBase64(parsed.iv) || !isBase64(parsed.tag)) return { ...EMPTY_SECRET }
        const key = readKeyFile()
        if (!key) return { ...EMPTY_SECRET }
        const iv = Buffer.from(parsed.iv, 'base64')
        const tag = Buffer.from(parsed.tag, 'base64')
        const ciphertext = Buffer.from(parsed.data, 'base64')
        if (iv.length !== 12 || tag.length !== 16 || !ciphertext.length) return { ...EMPTY_SECRET }
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAAD(aadFor(version, parsed.endpoint, scope))
        decipher.setAuthTag(tag)
        const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8').trim()
        return plain ? { apiKey: plain, apiKeyEndpoint: parsed.endpoint, cipher: 'aes-256-gcm' } : { ...EMPTY_SECRET }
      }

      return { ...EMPTY_SECRET }
    } catch {
      return { ...EMPTY_SECRET }
    }
  }

  function readSecret(scope = 'global') {
    if (!validScope(scope)) return { ...EMPTY_SECRET }
    const envelope = readEnvelope()
    if (envelope?.version === 1 && scope === 'global') return decrypt(envelope, 1, scope)
    if (envelope?.version === 2 && isPlainRecord(envelope.scopes) && Object.hasOwn(envelope.scopes, scope)) {
      return decrypt(envelope.scopes[scope], 2, scope)
    }
    return { ...EMPTY_SECRET }
  }

  function encrypt(cleanKey, cleanEndpoint, version, scope) {
    if (allowDpapi) {
      const payload = Buffer.from(
        JSON.stringify({ v: version, ...(version === 2 ? { scope } : {}), endpoint: cleanEndpoint, apiKey: cleanKey }),
        'utf8'
      ).toString('base64')
      const protectedB64 = runDpapi(DPAPI_PROTECT_SCRIPT, payload)
      if (protectedB64) {
        return { cipher: 'dpapi', endpoint: cleanEndpoint, data: protectedB64 }
      }
    }

    const key = ensureKeyFile()
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aadFor(version, cleanEndpoint, scope))
    const encrypted = Buffer.concat([cipher.update(cleanKey, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      cipher: 'aes-256-gcm',
      endpoint: cleanEndpoint,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    }
  }

  function writeEnvelope(envelope) {
    writeAtomic(secretFile, JSON.stringify(envelope, null, 2))
    const needsKey = envelope.version === 1 ? envelope.cipher === 'aes-256-gcm' :
      Object.values(envelope.scopes).some((entry) => entry?.cipher === 'aes-256-gcm')
    if (!needsKey) fs.rmSync(keyFile, { force: true })
  }

  function writeSecret(apiKey, endpoint = '', scope = 'global') {
    const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : ''
    const cleanEndpoint = typeof endpoint === 'string' ? endpoint.trim() : ''
    if (!cleanKey || !validScope(scope)) throw new Error('Invalid API key or scope')
    const previous = readEnvelope()
    // Preserve the original desktop format until a scoped write is needed.
    const version = scoped || scope !== 'global' || previous?.version === 2 ? 2 : SECRET_VERSION
    const entry = encrypt(cleanKey, cleanEndpoint, version, scope)
    if (version === 1) {
      writeEnvelope({ version, ...entry })
    } else {
      const scopes = previous?.version === 2 && isPlainRecord(previous.scopes) ? { ...previous.scopes } : {}
      if (scope !== 'global' && previous?.version === 1) {
        const legacy = decrypt(previous, 1, 'global')
        if (legacy.apiKey) scopes.global = encrypt(legacy.apiKey, legacy.apiKeyEndpoint, 2, 'global')
      }
      scopes[scope] = entry
      writeEnvelope({ version, scopes })
    }
    return { apiKey: cleanKey, apiKeyEndpoint: cleanEndpoint, cipher: entry.cipher }
  }

  function clearSecret(scope = 'global') {
    if (!validScope(scope)) throw new Error('Invalid API key scope')
    const previous = readEnvelope()
    if (previous?.version === 2 && isPlainRecord(previous.scopes)) {
      const scopes = { ...previous.scopes }
      delete scopes[scope]
      if (Object.keys(scopes).length) {
        writeEnvelope({ version: 2, scopes })
        return { ...EMPTY_SECRET }
      }
    } else if (scope !== 'global') {
      return { ...EMPTY_SECRET }
    }
    fs.rmSync(secretFile, { force: true })
    fs.rmSync(keyFile, { force: true })
    return { ...EMPTY_SECRET }
  }

  return { hasSecretFile, listScopes, readSecret, writeSecret, clearSecret }
}

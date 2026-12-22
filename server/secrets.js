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

function writeAtomic(target, data) {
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

function aadFor(version, endpoint) {
  return Buffer.from(`${version}:${endpoint}`, 'utf8')
}

export function createSecretStore(root, { allowDpapi = process.platform === 'win32' } = {}) {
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

  function readSecret() {
    if (!hasSecretFile()) return { ...EMPTY_SECRET }
    try {
      const parsed = JSON.parse(fs.readFileSync(secretFile, 'utf8'))
      if (
        !isPlainRecord(parsed) ||
        parsed.version !== SECRET_VERSION ||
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
          inner.v !== SECRET_VERSION ||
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
        decipher.setAAD(aadFor(parsed.version, parsed.endpoint))
        decipher.setAuthTag(tag)
        const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8').trim()
        return plain ? { apiKey: plain, apiKeyEndpoint: parsed.endpoint, cipher: 'aes-256-gcm' } : { ...EMPTY_SECRET }
      }

      return { ...EMPTY_SECRET }
    } catch {
      return { ...EMPTY_SECRET }
    }
  }

  function writeSecret(apiKey, endpoint = '') {
    const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : ''
    const cleanEndpoint = typeof endpoint === 'string' ? endpoint.trim() : ''
    if (!cleanKey) throw new Error('API Key 不能为空')

    if (allowDpapi) {
      const payload = Buffer.from(
        JSON.stringify({ v: SECRET_VERSION, endpoint: cleanEndpoint, apiKey: cleanKey }),
        'utf8'
      ).toString('base64')
      const protectedB64 = runDpapi(DPAPI_PROTECT_SCRIPT, payload)
      if (protectedB64) {
        const envelope = {
          version: SECRET_VERSION,
          cipher: 'dpapi',
          endpoint: cleanEndpoint,
          data: protectedB64,
        }
        writeAtomic(secretFile, JSON.stringify(envelope, null, 2))
        fs.rmSync(keyFile, { force: true })
        return { apiKey: cleanKey, apiKeyEndpoint: cleanEndpoint, cipher: 'dpapi' }
      }
    }

    const key = ensureKeyFile()
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aadFor(SECRET_VERSION, cleanEndpoint))
    const encrypted = Buffer.concat([cipher.update(cleanKey, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const envelope = {
      version: SECRET_VERSION,
      cipher: 'aes-256-gcm',
      endpoint: cleanEndpoint,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    }
    writeAtomic(secretFile, JSON.stringify(envelope, null, 2))
    return { apiKey: cleanKey, apiKeyEndpoint: cleanEndpoint, cipher: 'aes-256-gcm' }
  }

  function clearSecret() {
    fs.rmSync(secretFile, { force: true })
    fs.rmSync(keyFile, { force: true })
    return { ...EMPTY_SECRET }
  }

  return { hasSecretFile, readSecret, writeSecret, clearSecret }
}

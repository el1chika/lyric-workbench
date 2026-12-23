import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createSeedDB } from './seedData.js'
import { createSecretStore } from './secrets.js'

const isRecord = (value) => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))
const isString = (value) => typeof value === 'string'
const isStringList = (value) => Array.isArray(value) && value.every(isString)
const optional = (record, keys, validate = isString) => keys.every(key => record[key] === undefined || validate(record[key]))
const strings = (record, keys) => keys.every(key => isString(record[key]))
const listOf = (value, validate) => Array.isArray(value) && value.every(validate)
const isRevision = (value) => Number.isSafeInteger(value) && value >= 0
const isNumber = (value) => Number.isFinite(value)
const isBoolean = (value) => typeof value === 'boolean'

const validateMember = (member) => isRecord(member) && strings(member, ['id', 'name', 'color']) &&
  optional(member, ['shortName'])
export const validateGroup = (group) => isRecord(group) && strings(group, ['id', 'name', 'createdAt']) &&
  optional(group, ['description']) && listOf(group.members, validateMember) &&
  optional(group, ['llm'], (llm) => isRecord(llm) && optional(llm, ['endpoint', 'model']))
const validateToken = (token) => isRecord(token) && strings(token, ['id', 'surface']) &&
  optional(token, ['reading', 'romaji']) && optional(token, ['hasKanji', 'breakAfter'], isBoolean) &&
  optional(token, ['assign', 'marks'], isStringList)
const validateLine = (line) => isRecord(line) && strings(line, ['id', 'code']) &&
  listOf(line.tokens, validateToken) && optional(line, ['translation']) && optional(line, ['timestamp'], isNumber) &&
  optional(line, ['gapBefore', 'isEnglish'], isBoolean) &&
  optional(line, ['lineBreakAfter'], (value) => listOf(value, isRevision))
const validateSection = (section) => isRecord(section) && strings(section, ['id', 'code', 'label']) &&
  ['verse', 'prechorus', 'chorus', 'bridge', 'outro', 'other'].includes(section.kind) &&
  optional(section, ['column'], (value) => [1, 2, 3].includes(value)) && listOf(section.lines, validateLine)
export const validateComment = (comment) => isRecord(comment) && strings(comment, ['id', 'lineId', 'body', 'createdAt']) &&
  ['vocal', 'word', 'rhythm', 'mix', 'assign', 'other'].includes(comment.category) &&
  ['open', 'modified', 'resolved'].includes(comment.status) &&
  optional(comment, ['quote', 'suggestion', 'author', 'updatedAt', 'authorUserId', 'assignVersionId']) &&
  optional(comment, ['timestamp'], isNumber) && optional(comment, ['tokenIds', 'targetMemberIds'], isStringList)
const validateAssignVersion = (version) => isRecord(version) && strings(version, ['id', 'name', 'createdAt', 'updatedAt']) &&
  [version.assignments, version.marks].every((map) => isRecord(map) && Object.values(map).every(isStringList))
const validateTrack = (track) => isRecord(track) && strings(track, ['id', 'label', 'filename', 'uploadedAt']) &&
  [track.bitrateKbps, track.sizeBytes].every(isRevision) && optional(track, ['sampleRate', 'channels', 'durationSec'], isNumber) &&
  optional(track, ['isDefault'], isBoolean)

export function validateDictionaryEntry(entry) {
  return isRecord(entry) && strings(entry, ['surface', 'reading']) &&
    Boolean(entry.surface.trim() && entry.reading.trim()) && optional(entry, ['note'])
}

export function validateSongShape(song) {
  return isRecord(song) && strings(song, ['id', 'groupId', 'title', 'createdAt', 'updatedAt']) &&
    optional(song, ['subtitle', 'version', 'musicalKey', 'notes', 'shareToken']) && optional(song, ['bpm'], isNumber) &&
    optional(song, ['language'], (value) => ['ja', 'zh', 'en'].includes(value)) &&
    listOf(song.members, validateMember) && listOf(song.sections, validateSection) && listOf(song.comments, validateComment) &&
    optional(song, ['activeAssignVersionId']) && optional(song, ['order'], isNumber) &&
    optional(song, ['assignVersions'], (value) => listOf(value, validateAssignVersion)) &&
    optional(song, ['audioTracks'], (value) => listOf(value, validateTrack))
}

export function validateLibraryShape(db) {
  return isRecord(db) && optional(db, ['rev', 'version'], isRevision) &&
    listOf(db.groups, validateGroup) && listOf(db.songs, validateSongShape) &&
    listOf(db.customDict, validateDictionaryEntry) && isRecord(db.settings) &&
    optional(db.settings, ['reviewerName']) && isRecord(db.settings.llm) &&
    optional(db.settings.llm, ['endpoint', 'model', 'apiKey', 'apiKeyEndpoint'])
}

export function probeUnixLock(socketPath, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath)
    let settled = false
    const done = (alive) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(alive)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(true))
    socket.once('error', (err) => {
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'ENOENT')) done(false)
      else done(true)
    })
  })
}

// One writer per physical data directory, including dev servers on another port.
// The OS releases the named pipe / Linux abstract socket even after a crash.
export async function openLibrary(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const root = fs.realpathSync.native(directory)
  const win = process.platform === 'win32'
  const isUnixSocketFile = !win && process.platform !== 'linux'
  const key = createHash('sha256').update(win ? root.toLowerCase() : root).digest('hex').slice(0, 32)
  const address = win ? '\\\\.\\pipe\\lyric-' + key :
    process.platform === 'linux' ? '\0lyric-' + key : path.join(root, '.writer.sock')
  const busyMessage = '歌词库已在使用中，请先关闭使用同一数据目录的服务。'
  const listenOnLock = async () => {
    const server = net.createServer((socket) => socket.destroy())
    server.listen({ path: address, exclusive: true })
    try {
      await once(server, 'listening')
      return server
    } catch (err) {
      if (server.listening) server.close()
      throw err
    }
  }
  let lock
  try {
    lock = await listenOnLock()
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err
    if (!isUnixSocketFile) throw Error(busyMessage)
    const alive = await probeUnixLock(address)
    if (alive) throw Error(busyMessage)
    fs.rmSync(address, { force: true })
    try {
      lock = await listenOnLock()
    } catch (retryErr) {
      if (retryErr.code === 'EADDRINUSE') throw Error(busyMessage)
      throw retryErr
    }
  }
  lock.unref()
  const file = path.join(root, 'db.json')
  const backup = file + '.bak'
  const secretStore = createSecretStore(root, { scoped: process.env.AUTH_MODE === 'users' })
  const scopedCache = new Map()
  let secretCache = { apiKey: '', apiKeyEndpoint: '', cipher: '' }
  let hasLegacyPlaintextKey = false
  const tempPath = (target) => target + '.' + randomUUID() + '.tmp'
  function writeTemp(temp, db) {
    fs.writeFileSync(temp, JSON.stringify(db, null, 2), { flag: 'wx', mode: 0o600, flush: true })
  }
  function rename(temp, target) {
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(temp, target)
        return
      } catch (err) {
        if (!win || attempt === 5 || !['EPERM', 'EBUSY'].includes(err.code)) throw err
        // Windows scanners can briefly hold the destination open. Keep it in place.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 10)
      }
    }
  }
  function replace(target, db) {
    const temp = tempPath(target)
    try {
      writeTemp(temp, db)
      rename(temp, target)
    } finally {
      fs.rmSync(temp, { force: true })
    }
  }
  function parse(raw) {
    const db = JSON.parse(raw)
    if (!validateLibraryShape(db)) throw new SyntaxError('歌词库格式无效')
    db.rev ??= 0
    for (const song of db.songs) if (song.shareToken === 'bf-demo') delete song.shareToken
    return db
  }
  function readRawDbFile() {
    if (!fs.existsSync(file)) return null
    try {
      return parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }
  function loadSecretCache() {
    if (secretStore.hasSecretFile()) {
      hasLegacyPlaintextKey = false
      secretCache = secretStore.readSecret()
      for (const scope of secretStore.listScopes()) {
        if (scope !== 'global') scopedCache.set(scope, secretStore.readSecret(scope))
      }
      return
    }
    const legacy = readRawDbFile()
    const legacyKey = typeof legacy?.settings?.llm?.apiKey === 'string' ? legacy.settings.llm.apiKey.trim() : ''
    if (legacyKey) {
      hasLegacyPlaintextKey = true
      const legacyEndpoint = typeof legacy.settings.llm.apiKeyEndpoint === 'string'
        ? legacy.settings.llm.apiKeyEndpoint.trim()
        : (typeof legacy.settings.llm.endpoint === 'string' ? legacy.settings.llm.endpoint.trim() : '')
      secretCache = { apiKey: legacyKey, apiKeyEndpoint: legacyEndpoint, cipher: 'legacy' }
    } else {
      hasLegacyPlaintextKey = false
      secretCache = { apiKey: '', apiKeyEndpoint: '', cipher: '' }
    }
  }
  loadSecretCache()
  function readDB() {
    if (!fs.existsSync(file) && !fs.existsSync(backup)) {
      const seed = createSeedDB()
      seed.rev = Date.now()
      replace(file, seed)
      return seed
    }
    try {
      return parse(fs.readFileSync(file, 'utf8'))
    } catch {
      // Never seed over lost data, log raw JSON, or silently reactivate old credentials.
      throw Object.assign(Error('数据库读取失败，请检查 db.json 和 db.json.bak'), { code: 'DB_READ' })
    }
  }
  function stripSecretFields(db) {
    const { endpoint, model } = db.settings.llm
    return {
      ...db,
      groups: db.groups.map((group) => group.llm ? { ...group, llm: { endpoint: group.llm.endpoint, model: group.llm.model } } : group),
      settings: {
        ...db.settings,
        llm: { endpoint, model, apiKey: '' },
      },
    }
  }
  function redact(db) {
    const clean = stripSecretFields(db)
    for (const song of clean.songs) delete song.shareToken
    return clean
  }
  function writeDB(db) {
    if (!secretStore.hasSecretFile() && hasLegacyPlaintextKey && secretCache.apiKey) {
      secretCache = secretStore.writeSecret(secretCache.apiKey, secretCache.apiKeyEndpoint)
      hasLegacyPlaintextKey = false
    }
    const previous = redact(readDB())
    const clean = stripSecretFields(db)
    const backupTemp = tempPath(backup)
    const mainTemp = tempPath(file)
    try {
      writeTemp(backupTemp, previous)
      writeTemp(mainTemp, clean)
      // Keep the last recoverable backup intact until the new main DB is committed.
      rename(mainTemp, file)
      rename(backupTemp, backup)
    } finally {
      try {
        fs.rmSync(backupTemp, { force: true })
      } finally {
        fs.rmSync(mainTemp, { force: true })
      }
    }
  }
  function scrubLegacyKeyInDb() {
    if (!hasLegacyPlaintextKey) return
    hasLegacyPlaintextKey = false
    const current = readRawDbFile()
    if (!current) return
    const llm = current.settings?.llm
    if (llm && (Boolean(llm.apiKey) || Object.hasOwn(llm, 'apiKeyEndpoint'))) {
      writeDB(current)
    }
  }
  function readLlmSecret(scope = 'global') {
    return { ...(scope === 'global' ? secretCache : scopedCache.get(scope) ?? { apiKey: '', apiKeyEndpoint: '', cipher: '' }) }
  }
  function writeLlmSecret(apiKey, endpoint = '', scope = 'global') {
    if (scope !== 'global' && hasLegacyPlaintextKey && secretCache.apiKey) {
      secretCache = secretStore.writeSecret(secretCache.apiKey, secretCache.apiKeyEndpoint)
    }
    const saved = secretStore.writeSecret(apiKey, endpoint, scope)
    if (scope === 'global') secretCache = saved
    else scopedCache.set(scope, saved)
    scrubLegacyKeyInDb()
    return { ...saved }
  }
  function clearLlmSecret(scope = 'global') {
    const saved = secretStore.clearSecret(scope)
    if (scope === 'global') {
      secretCache = saved
      scrubLegacyKeyInDb()
    } else {
      scopedCache.delete(scope)
    }
    return { ...saved }
  }
  function restoreBackup() {
    if (fs.existsSync(file)) {
      try {
        parse(fs.readFileSync(file, 'utf8'))
        throw Error('当前歌词库可读取，已取消恢复。')
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err
      }
    }
    let restored
    try {
      restored = redact(parse(fs.readFileSync(backup, 'utf8')))
    } catch {
      throw Error('没有可用的 db.json.bak，已取消恢复。')
    }
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.damaged-' + randomUUID(), fs.constants.COPYFILE_EXCL)
    restored.rev = Math.max(Date.now(), restored.rev + 2)
    replace(file, restored)
    return restored.songs.length
  }
  return { readDB, writeDB, restoreBackup, readLlmSecret, writeLlmSecret, clearLlmSecret, close: () => lock.close() }
}

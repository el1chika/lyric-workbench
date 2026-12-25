import express from 'express'
import { decodeRtfBuffer } from './rtf.js'
import {
  llmConfig,
  parseLlmEnvelope,
  resolveEndpoint,
  requestReview,
  recordLlmLog,
  getLlmLogs,
  clearLlmLogs,
  safeTargetLabel,
  isTimeoutError,
  describeNetworkError,
} from './llm.js'
import { parseSectionHeader, parseStructureByRules, buildStructurePrompt, sanitizeLlmStructure } from './structure.js'
import { LrcAlignmentError, parseLrc } from './lrc.js'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import { inflateRawSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import kuromoji from 'kuromoji'
import mammoth from 'mammoth'
import { openLibrary, validateComment, validateDictionaryEntry, validateGroup, validateLibraryShape, validateSongShape } from './storage.js'
import {
  canAccessGroup, canEditAssignOnly, canEditSongFull, canEditSongLight, canManageAssignHistory, canViewAssignHistory,
  canManageAudio, filterDbForUser, filterSongForUser, openAuth,
} from './auth.js'
import { createAssignHistoryStore, diffSummary, extractSongVersionMap, hashAssignments, normalizeAssignments, sameAssignments } from './assignHistory.js'
import { createAudioStore, isSafeAudioId, MAX_TRACKS, streamAudioFile } from './audio.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
export const DATA_DIR = process.env.LYRIC_DATA_DIR || path.join(ROOT, 'data')
const DIST_DIR = path.join(ROOT, 'dist')
const PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 3210

const {
  readDB,
  writeDB,
  readLlmSecret,
  writeLlmSecret,
  clearLlmSecret,
  close: releaseLibrary,
} = await openLibrary(DATA_DIR)
let auth
try { auth = openAuth(DATA_DIR) } catch (error) {
  releaseLibrary()
  throw error
}
const audio = createAudioStore(DATA_DIR)
const assignHistory = createAssignHistoryStore(DATA_DIR)
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isManager = (user) => ['super_admin', 'group_admin'].includes(user?.role)
const forbidden = (res) => res.status(403).json({ error: 'Forbidden' })
const httpError = (status, message) => Object.assign(new Error(message), { status, publicMessage: message })

function afterAssignmentCommit(action, writeHistory) {
  // History is independent of the library. A failed history write cannot undo a committed library edit.
  try {
    return writeHistory()
  } catch (error) {
    console.error(`[assignment history] Failed to ${action}`, error)
    return undefined
  }
}

export function migrateDatabaseFromFile(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) {
    throw new Error('无效的歌词库文件路径')
  }
  let raw
  try {
    raw = fs.readFileSync(sourcePath, 'utf8')
  } catch (err) {
    throw new Error(`无法读取所选文件：${err.message}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('所选文件不是有效的 JSON 格式')
  }
  if (!validateLibraryShape(parsed)) {
    throw new Error('所选文件不是有效的歌词库 db.json 格式')
  }
  const current = readDB()
  const songs = parsed.songs.map((song) => {
    const { shareToken: _shareToken, audioTracks: _audioTracks, ...rest } = song
    return rest
  })
  const llm = parsed.settings.llm
  const next = {
    ...parsed,
    rev: Math.max(Date.now(), current.rev + 2),
    songs,
    settings: {
      ...parsed.settings,
      llm: {
        endpoint: typeof llm.endpoint === 'string' ? llm.endpoint.trim() : '',
        model: typeof llm.model === 'string' ? llm.model : '',
        apiKey: '',
      },
    },
  }
  writeDB(next)
  return {
    songs: next.songs.length,
    groups: next.groups.length,
    customDict: next.customDict.length,
  }
}

// --- Japanese Tokenizer (kuromoji, lazy-loaded once) ---
let tokenizerPromise = null
function getTokenizer() {
  if (!tokenizerPromise) {
    const unpackedRoot = ROOT.includes('app.asar')
      ? ROOT.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked')
      : ROOT
    const unpackedDic = path.join(unpackedRoot, 'node_modules', 'kuromoji', 'dict')
    const dicPath = fs.existsSync(unpackedDic) ? unpackedDic : path.join(ROOT, 'node_modules', 'kuromoji', 'dict')
    tokenizerPromise = new Promise((resolve, reject) => {
      kuromoji.builder({ dicPath }).build((err, tokenizer) => {
        if (err) {
          tokenizerPromise = null
          reject(err)
        } else {
          resolve(tokenizer)
        }
      })
    })
  }
  return tokenizerPromise
}

function kataToHira(str) {
  return String(str || '').replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
}

function hasKanji(str) {
  return /[\u3005\u3007\u3400-\u9fff\uf900-\ufaff\u{20000}-\u{323af}]/u.test(str)
}

function tokenizeZhSingleChar(line) {
  const tokens = []
  const chunks = String(line || '').match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[ \t]+|[\s\S]/gu) || []
  for (const surface of chunks) {
    tokens.push(hasKanji(surface) ? { surface, hasKanji: true } : { surface })
  }
  return tokens
}

function tokenizeEnglishLine(line) {
  const tokens = []
  const chunks = String(line || '').match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[ \t]+|[\s\S]/gu) || []
  for (const surface of chunks) {
    tokens.push(hasKanji(surface) ? { surface, hasKanji: true } : { surface })
  }
  return tokens
}

function tokenizeLineWithDict(line, tokenizer, dictMap, phrases) {
  const rawTokens = tokenizer.tokenize(line)
  const result = []

  for (let i = 0; i < rawTokens.length; i++) {
    const tk = rawTokens[i]
    const surface = tk.surface_form
    const baseReading = tk.reading ? kataToHira(tk.reading) : ''
    const dictHit = dictMap.get(surface)
    const kanji = hasKanji(surface)

    const token = {
      surface,
      ...(kanji ? { hasKanji: true } : {}),
    }

    if (dictHit) {
      token.reading = dictHit
    } else if (kanji && baseReading && baseReading !== kataToHira(surface)) {
      token.reading = baseReading
    } else if (tk.pos === '助詞') {
      if (surface === 'は') token.romaji = 'wa'
      else if (surface === 'へ') token.romaji = 'e'
      else if (surface === 'を') token.romaji = 'o'
    }
    result.push(token)
  }

  // Search exact phrases longest-first, but merge only at token boundaries.
  if (phrases.length === 0 || result.length < 2) return result
  const offsets = [0]
  for (const token of result) offsets.push(offsets.at(-1) + token.surface.length)
  const boundaries = new Map(offsets.map((offset, i) => [offset, i]))
  const merged = new Map()
  const source = result.map((token) => token.surface).join('')
  for (const { surface, reading } of phrases) {
    for (let pos = source.indexOf(surface); pos !== -1; pos = source.indexOf(surface, pos + 1)) {
      const start = boundaries.get(pos)
      const end = boundaries.get(pos + surface.length)
      if (start === undefined || end === undefined || end - start < 2 || merged.has(start)) continue
      for (let i = start + 1; i < end; i++) boundaries.delete(offsets[i])
      merged.set(start, { end, token: { surface, reading, hasKanji: hasKanji(surface) } })
    }
  }
  const tokens = []
  for (let i = 0; i < result.length;) {
    const phrase = merged.get(i)
    tokens.push(phrase?.token ?? result[i])
    i = phrase?.end ?? i + 1
  }
  return tokens
}

const app = express()
app.disable('x-powered-by')
// Opt in only when Caddy is the only trusted peer on loopback.
if (process.env.LYRIC_TRUST_PROXY === 'loopback') app.set('trust proxy', 'loopback')
const smallBody = express.json({ limit: '64kb' })
const mediumBody = express.json({ limit: '512kb' })
const MAX_LIBRARY_JSON_BYTES = 15 * 1024 * 1024
const largeBody = express.json({ limit: MAX_LIBRARY_JSON_BYTES })
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  const token = process.env.ADMIN_TOKEN
  const read = ['GET', 'HEAD'].includes(req.method)
  const guestComment = req.method === 'POST' && /^\/share\/[^/]+\/comments\/?$/i.test(req.path)
  const publicRoute = guestComment || (read && /^\/(?:health|share\/[^/]+)\/?$/i.test(req.path))
  const openAuthRoute = (read && /^\/auth\/me\/?$/i.test(req.path)) ||
    (req.method === 'POST' && /^\/auth\/(?:login|logout)\/?$/i.test(req.path))
  req.user = auth.authenticate(req)
  // Cookies are shared between tabs. A tab may reject a changed identity, never grant one.
  const expectedUser = req.get('x-workbench-user')
  if (!publicRoute && expectedUser !== undefined && expectedUser !== req.user?.id) {
    return res.status(401).json({ error: '登录账号已改变，请重新登录', authMode: auth.mode })
  }
  if (auth.mode === 'users' && !publicRoute && !openAuthRoute && !req.user) {
    return res.status(401).json({ error: 'Login required', authMode: 'users' })
  }
  if (auth.mode === 'local' && token && !publicRoute && !openAuthRoute) {
    const matches = (value) => {
      if (!value) return false
      const bytes = Buffer.from(value)
      const expected = Buffer.from(token)
      return bytes.length === expected.length && crypto.timingSafeEqual(bytes, expected)
    }
    if (
      !matches(req.get('x-admin-token')) &&
      !matches(req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1])
    ) {
      return res.status(401).json({ error: 'Admin token required' })
    }
  }
  if (req.method === 'POST' && /^\/songs\/[^/]+\/audio\/?$/i.test(req.path)) return next()
  const parser = /^\/(?:db|parse-file|songs\/[^/]+|groups(?:\/[^/]+)?|custom-dict)\/?$/i.test(req.path)
    ? largeBody
    : /^\/(?:llm-structure|songs\/[^/]+\/member-assignments)\/?$/i.test(req.path)
      ? mediumBody
      : smallBody
  if (guestComment) return limitComments(req, res, () => parser(req, res, next))
  parser(req, res, next)
})

const commentRequests = new Map()
function limitComments(req, res, next) {
  const now = Date.now()
  const recent = (commentRequests.get(req.ip) || []).filter((t) => t > now - 60000)
  if (recent.length >= 20) {
    res.set('Retry-After', String(Math.ceil((recent[0] + 60000 - now) / 1000)))
    return res.status(429).json({ error: 'Too many comments' })
  }
  recent.push(now)
  commentRequests.set(req.ip, recent)
  next()
}
const cleanup = setInterval(() => {
  for (const [ip, times] of commentRequests)
    if (times.at(-1) <= Date.now() - 60000) commentRequests.delete(ip)
}, 60000)
cleanup.unref()

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() })
})

app.get('/api/auth/me', (req, res) => res.json({ authMode: auth.mode, user: auth.mode === 'users' ? req.user : null }))
app.post('/api/auth/login', (req, res) => {
  if (auth.mode !== 'users') return res.status(404).json({ error: 'User authentication is disabled' })
  res.json({ ok: true, user: auth.login(req, res) })
})
app.post('/api/auth/logout', (req, res) => {
  if (auth.mode === 'users') auth.logout(req, res)
  res.json({ ok: true })
})
app.post('/api/auth/password', (req, res) => {
  if (auth.mode !== 'users') return res.status(404).json({ error: 'User authentication is disabled' })
  auth.changePassword(req, res)
  res.json({ ok: true })
})

const usersOnly = (_req, res, next) => auth.mode === 'users' ? next() : res.status(404).json({ error: 'User authentication is disabled' })
app.get('/api/users', usersOnly, (req, res) => res.json({ users: auth.listUsers(req.user) }))
app.post('/api/users', usersOnly, (req, res) => res.status(201).json({ ok: true, user: auth.createUser(req.user, req.body) }))
app.patch('/api/users/:id', usersOnly, (req, res) => res.json({ ok: true, user: auth.updateUser(req.user, req.params.id, req.body) }))
app.delete('/api/users/:id', usersOnly, (req, res) => {
  auth.deleteUser(req.user, req.params.id)
  res.json({ ok: true })
})

const groupScope = (id) => `group:${id}`
function savedLlmSettings(db = readDB(), groupId) {
  const llm = groupId === undefined ? db.settings.llm : db.groups.find((group) => group.id === groupId)?.llm
  const secret = readLlmSecret(groupId === undefined ? 'global' : groupScope(groupId))
  const endpoint = typeof llm?.endpoint === 'string' ? llm.endpoint.trim() :
    (groupId !== undefined && !llm ? secret.apiKeyEndpoint : '')
  const model = typeof llm?.model === 'string' ? llm.model : ''
  return {
    endpoint,
    model,
    apiKey: secret.apiKey || '',
    apiKeyEndpoint: secret.apiKey ? secret.apiKeyEndpoint : undefined,
  }
}

function keyStatus(llm, group = false) {
  return {
    hasApiKey: group ? Boolean(llm.apiKey && llm.endpoint && llm.apiKeyEndpoint === llm.endpoint) : Boolean(llmConfig({}, llm).apiKey),
    hasStoredKey: Boolean(llm.apiKey),
    storedEndpointMatches: Boolean(
      llm.apiKey && llm.endpoint && (llm.apiKeyEndpoint ?? llm.endpoint) === llm.endpoint
    ),
  }
}

function isValidLlmKey(value) {
  return Boolean(value) && value.length <= 512 && !/[\p{Cc}]/u.test(value)
}

function isValidLlmEndpoint(value) {
  if (!value) return true
  if (/[\p{Cc}]/u.test(value) || !/^https?:\/\//i.test(value)) return false
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host)
  } catch {
    return false
  }
}

app.get('/api/db/rev', (_req, res) => res.json({ rev: readDB().rev }))

function projectGroup(group, db) {
  const llm = savedLlmSettings(db, group.id)
  const config = { endpoint: llm.endpoint, model: llm.model, apiKey: '', ...keyStatus(llm, true) }
  return group.llm || config.hasStoredKey ? { ...group, llm: config } : group
}

// Full DB load
app.get('/api/db', (req, res) => {
  const db = readDB()
  const llm = savedLlmSettings(db)
  const status = keyStatus(llm)
  db.settings.llm = { endpoint: db.settings.llm.endpoint, model: db.settings.llm.model, apiKey: '', ...status,
    ...(auth.mode === 'users' ? { hasGlobalFallback: Boolean(llmConfig({}, llm).endpoint && status.hasApiKey) } : {}) }
  db.groups = db.groups.map((group) => projectGroup(group, db))
  res.json(auth.mode === 'users' ? filterDbForUser(db, req.user) : db)
})

function managedLlmScope(req) {
  if (!isManager(req.user)) throw httpError(403, 'Forbidden')
  const id = req.query.groupId ?? req.body?.groupId
  if (id === undefined) {
    if (req.user.role !== 'super_admin') throw httpError(403, 'Forbidden')
    return undefined
  }
  if (typeof id !== 'string' || !id) throw httpError(400, 'Invalid group ID')
  if (!canAccessGroup(req.user, id)) throw httpError(403, 'Forbidden')
  if (!readDB().groups.some((group) => group.id === id)) throw httpError(404, 'Group not found')
  return id
}

app.put('/api/llm-key', (req, res) => {
  const groupId = managedLlmScope(req)
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ ok: false, error: '无效的请求参数' })
  }
  const { apiKey, endpoint } = body
  if (typeof apiKey !== 'string') {
    return res.status(400).json({ ok: false, error: 'API Key 无效' })
  }
  if (endpoint !== undefined && typeof endpoint !== 'string') {
    return res.status(400).json({ ok: false, error: '端点地址无效' })
  }
  const trimmedKey = apiKey.trim()
  const trimmedEndpoint = typeof endpoint === 'string' ? endpoint.trim() : ''
  if (!isValidLlmKey(trimmedKey)) {
    return res.status(400).json({ ok: false, error: 'API Key 无效（不能为空、不超过 512 字符且不含控制字符）' })
  }
  if (!isValidLlmEndpoint(trimmedEndpoint)) {
    return res.status(400).json({ ok: false, error: '端点地址无效，请输入完整的 http:// 或 https:// 地址' })
  }
  const saved = writeLlmSecret(trimmedKey, trimmedEndpoint, groupId === undefined ? 'global' : groupScope(groupId))
  const effective = savedLlmSettings(readDB(), groupId)
  res.json({ ok: true, ...keyStatus(effective, groupId !== undefined), cipher: saved.cipher })
})

app.delete('/api/llm-key', (req, res) => {
  const groupId = managedLlmScope(req)
  clearLlmSecret(groupId === undefined ? 'global' : groupScope(groupId))
  const effective = savedLlmSettings(readDB(), groupId)
  res.json({ ok: true, ...keyStatus(effective, groupId !== undefined) })
})

const validKnownComments = (value) => value === undefined ||
  (Array.isArray(value) && value.every((id) => typeof id === 'string'))

function mergeComments(song, stored, known, added) {
  if (!stored) return
  const present = new Set(song.comments.map((comment) => comment.id))
  const snapshotTime = Date.parse(song.updatedAt)
  let merged = false
  for (const comment of stored.comments) {
    // With no deletion baseline, use the client's song timestamp as the snapshot cutoff.
    const unseen = known ? !known.has(comment.id) : !(Date.parse(comment.createdAt) <= snapshotTime)
    if (!present.has(comment.id) && unseen) {
      song.comments.push(comment)
      present.add(comment.id)
      added.push({ songId: song.id, comment })
      merged = true
    }
  }
  if ((known || merged) && stored.updatedAt > song.updatedAt) song.updatedAt = stored.updatedAt
}

function checkSongRevision(req, res, rev) {
  const header = req.get('x-library-rev')
  const headerRev = header === undefined ? undefined : /^\d+$/.test(header) ? Number(header) : NaN
  const bodyRev = req.body?.rev
  if (req.user.role === 'group_admin' && bodyRev === undefined && headerRev === undefined) {
    res.status(428).json({ error: '缺少曲库版本，请先备份未保存的修改，再刷新页面后重试。' })
    return false
  }
  if ([bodyRev, headerRev].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) {
    res.status(400).json({ error: 'Invalid library revision' })
    return false
  }
  if ([bodyRev, headerRev].some((value) => value !== undefined && value !== rev)) {
    res.status(409).json({ error: 'Library changed', rev })
    return false
  }
  return true
}

// Replace/save full DB (convenient for local-first workbench)
app.put('/api/db', (req, res) => {
  if (req.user.role !== 'super_admin') return forbidden(res)
  const body = req.body
  if (!validateLibraryShape(body) || !validKnownComments(body.knownComments)) {
    return res.status(400).json({ error: 'Invalid library' })
  }
  const previous = readDB()
  // Guest appends and link creation merge separately. Only editor writes advance rev.
  if (body.rev !== previous.rev) return res.status(409).json({ error: 'Library changed', rev: previous.rev })
  const llm = body.settings.llm
  const endpoint = typeof llm.endpoint === 'string' ? llm.endpoint.trim() : ''
  const model = typeof llm.model === 'string' ? llm.model : ''
  const replacement = typeof llm.apiKey === 'string' ? llm.apiKey.trim() : ''
  if (llm.clearApiKey !== true && replacement && !isValidLlmKey(replacement)) {
    return res.status(400).json({ error: 'Invalid API key' })
  }
  body.settings.llm = { endpoint, model, apiKey: '' }
  body.rev = previous.rev + 1
  const known = body.knownComments === undefined ? undefined : new Set(body.knownComments)
  delete body.knownComments
  const added = []
  const storedSongs = new Map(previous.songs.map((song) => [song.id, song]))
  for (const song of body.songs) {
    const stored = storedSongs.get(song.id)
    song.shareToken = stored?.shareToken
    song.audioTracks = stored?.audioTracks
    mergeComments(song, stored, known, added)
  }
  let savedSecret = readLlmSecret()
  if (llm.clearApiKey === true) {
    savedSecret = clearLlmSecret()
  } else if (replacement) {
    savedSecret = writeLlmSecret(replacement, endpoint)
  } else if (savedSecret.cipher === 'legacy' && savedSecret.apiKey) {
    savedSecret = writeLlmSecret(savedSecret.apiKey, savedSecret.apiKeyEndpoint)
  }
  writeDB(body)
  for (const song of body.songs) {
    const stored = storedSongs.get(song.id)
    if (stored) afterAssignmentCommit('record automatic snapshot', () => assignHistory.recordAutoDiffForSong(stored, song, req.user))
  }
  const remaining = new Set(body.songs.map((song) => song.id))
  for (const oldSong of previous.songs) if (!remaining.has(oldSong.id)) {
    afterAssignmentCommit('delete song history', () => assignHistory.deleteSongHistory(oldSong.id))
    audio.deleteSongAudioDir(oldSong.id)
  }
  const remainingGroups = new Set(body.groups.map((group) => group.id))
  for (const oldGroup of previous.groups) if (oldGroup.id && !remainingGroups.has(oldGroup.id)) clearLlmSecret(groupScope(oldGroup.id))
  const effectiveLlm = {
    endpoint,
    model,
    apiKey: savedSecret.apiKey || '',
    apiKeyEndpoint: savedSecret.apiKey ? savedSecret.apiKeyEndpoint : undefined,
  }
  res.json({ ok: true, rev: body.rev, added, ...keyStatus(effectiveLlm), savedAt: new Date().toISOString() })
})

// Song upsert
app.put('/api/songs/:id', (req, res) => {
  if (!isManager(req.user)) return forbidden(res)
  const body = req.body
  if (!validateSongShape(body) || body.id !== req.params.id || !validKnownComments(body.knownComments)) {
    return res.status(400).json({ error: 'Invalid song' })
  }
  const db = readDB()
  const { rev: _rev, knownComments, ...song } = body
  const idx = db.songs.findIndex((s) => s.id === req.params.id)
  const stored = db.songs[idx]
  if (!canEditSongFull(req.user, song) || (stored && !canEditSongFull(req.user, stored))) return forbidden(res)
  if (auth.mode === 'users' && !db.groups.some((group) => group.id === song.groupId)) return res.status(400).json({ error: 'Invalid song group' })
  if (!checkSongRevision(req, res, db.rev)) return
  if (auth.mode === 'users' && !song.comments.every((c) => validCommentTargets(c.targetMemberIds, song))) {
    return res.status(400).json({ error: 'Invalid targetMemberIds' })
  }
  const added = []
  mergeComments(song, stored, knownComments === undefined ? undefined : new Set(knownComments), added)
  const updatedAt = new Date().toISOString()
  if (!stored || updatedAt > stored.updatedAt) song.updatedAt = updatedAt
  else song.updatedAt = stored.updatedAt
  song.shareToken = stored?.shareToken
  song.audioTracks = stored?.audioTracks
  db.rev++
  if (idx >= 0) db.songs[idx] = song
  else db.songs.push(song)
  writeDB(db)
  if (stored) afterAssignmentCommit('record automatic snapshot', () => assignHistory.recordAutoDiffForSong(stored, song, req.user))
  res.json({ ok: true, rev: db.rev, song, added })
})

// Song delete
app.delete('/api/songs/:id', (req, res) => {
  if (!isManager(req.user)) return forbidden(res)
  const db = readDB()
  const song = db.songs.find((s) => s.id === req.params.id)
  if (song && !canEditSongFull(req.user, song)) return forbidden(res)
  if (!song && auth.mode === 'users') return res.status(404).json({ error: 'Song not found' })
  if (!checkSongRevision(req, res, db.rev)) return
  db.rev++
  db.songs = db.songs.filter((s) => s.id !== req.params.id)
  writeDB(db)
  if (song) {
    afterAssignmentCommit('delete song history', () => assignHistory.deleteSongHistory(song.id))
    audio.deleteSongAudioDir(song.id)
  }
  res.json({ ok: true, rev: db.rev })
})

function getScopedSong(db, id, user, authorize) {
  const song = db.songs.find((row) => row.id === id)
  if (!song) throw httpError(404, 'Song not found')
  if (!authorize(user, song)) throw httpError(403, 'Forbidden')
  return song
}

function touchSong(song) {
  const previous = Date.parse(song.updatedAt) || 0
  song.updatedAt = new Date(Math.min(8.64e15, Math.max(Date.now(), previous + 1))).toISOString()
  return song.updatedAt
}

function commitLibrary(db) {
  db.rev++
  writeDB(db)
  return db.rev
}

app.patch('/api/songs/:id/member-assignments', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, (user, row) => canEditAssignOnly(user, row) || canEditSongFull(user, row))
  const { assignments, note, versionId, baseVersionUpdatedAt, baseAssignmentsHash, force } = req.body ?? {}
  if (!isRecord(req.body) || !isRecord(assignments) || Object.getPrototypeOf(assignments) !== Object.prototype ||
    [versionId, baseVersionUpdatedAt, baseAssignmentsHash].some((value) => value !== undefined && typeof value !== 'string') ||
    (note !== undefined && (typeof note !== 'string' || note.length > 120)) ||
    (force !== undefined && typeof force !== 'boolean')) throw httpError(400, 'Invalid assignments')

  const entries = Object.entries(assignments)
  if (entries.some(([, members]) => !Array.isArray(members) || !members.every((id) => typeof id === 'string') ||
    (members.includes('ALL') && members.some((id) => id !== 'ALL')))) throw httpError(400, 'Invalid assignments')

  const versions = extractSongVersionMap(song)
  const current = versionId === undefined ? versions.get(song.activeAssignVersionId) ?? versions.values().next().value : versions.get(versionId)
  if (!current) throw httpError(404, 'Assignment version not found')
  const conflict = () => res.status(409).json({
    error: '该版本的歌割在你编辑期间已被他人更新', code: 'ASSIGN_CONFLICT', rev: db.rev, song: filterSongForUser(song, req.user),
  })
  const normalized = normalizeAssignments(assignments)
  const timestampChanged = baseVersionUpdatedAt !== undefined && current.updatedAt !== baseVersionUpdatedAt
  if (!force && (baseAssignmentsHash !== undefined ? baseAssignmentsHash !== hashAssignments(current.assignments) :
    timestampChanged && !sameAssignments(current.assignments, normalized))) return conflict()

  const tokens = song.sections.flatMap(({ lines }) => lines.flatMap(({ tokens }) => tokens))
  const tokenIds = new Set(tokens.map(({ id }) => id))
  const memberIds = new Set(['ALL', ...song.members.map(({ id }) => id)])
  if (!force && entries.some(([id, members]) => !tokenIds.has(id) || members.some((memberId) => !memberIds.has(memberId)))) {
    // Removing an unassigned token/member can leave the assignment hash unchanged.
    if (timestampChanged) return conflict()
    throw httpError(400, 'Invalid assignment token or member ID')
  }
  const next = force ? normalizeAssignments(Object.fromEntries(entries.filter(([id]) => tokenIds.has(id))
    .map(([id, members]) => [id, members.filter((memberId) => memberIds.has(memberId))]))) : normalized
  const { changedCount } = diffSummary(current.assignments, next)
  if (!changedCount) {
    return res.json({ ok: true, rev: db.rev, song: filterSongForUser(song, req.user), versionId: current.id, versionName: current.name, changedCount })
  }

  const prevSong = structuredClone(song)
  if (!song.assignVersions?.length) {
    const marks = normalizeAssignments(Object.fromEntries(tokens.map(({ id, marks }) => [id, marks])))
    song.assignVersions = [{ ...current, marks, createdAt: song.createdAt }]
    song.activeAssignVersionId = current.id
  }
  const target = song.assignVersions.find(({ id }) => id === current.id)
  target.assignments = next
  target.updatedAt = touchSong(song)
  if (target.id === song.activeAssignVersionId) {
    for (const token of tokens) token.assign = Object.hasOwn(next, token.id) ? next[token.id] : undefined
  }
  const rev = commitLibrary(db)
  const result = afterAssignmentCommit('record assignment save', () => assignHistory.recordMemberAssignmentSave(prevSong, song, target.id, req.user, note))
  res.json({ ok: true, rev, song: filterSongForUser(song, req.user), versionId: target.id, versionName: target.name, changedCount, snapshot: result?.snapshot })
})

app.get('/api/songs/:id/assign-history', (req, res) => {
  const song = getScopedSong(readDB(), req.params.id, req.user, canViewAssignHistory)
  const { versionId } = req.query
  if (versionId !== undefined && typeof versionId !== 'string') throw httpError(400, 'Invalid assignment version ID')
  res.json({ snapshots: assignHistory.listHistory(song.id, versionId), canManage: canManageAssignHistory(req.user, song) })
})

app.post('/api/songs/:id/assign-history/snapshots', (req, res) => {
  const song = getScopedSong(readDB(), req.params.id, req.user, canManageAssignHistory)
  const { versionId, label } = req.body ?? {}
  if (!isRecord(req.body) || (versionId !== undefined && typeof versionId !== 'string')) throw httpError(400, 'Invalid assignment snapshot')
  const snapshot = assignHistory.createManualSnapshot(song, versionId, label, req.user)
  res.status(201).json({ ok: true, snapshot })
})

app.post('/api/songs/:id/assign-history/:snapshotId/restore', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canManageAssignHistory)
  const { targetVersionId } = req.body ?? {}
  if ((req.body !== undefined && !isRecord(req.body)) || (targetVersionId !== undefined && typeof targetVersionId !== 'string')) {
    throw httpError(400, 'Invalid assignment version ID')
  }
  const { result, persist } = assignHistory.prepareRestoreSnapshot(song, req.params.snapshotId, req.user, targetVersionId)
  touchSong(song)
  const rev = commitLibrary(db)
  afterAssignmentCommit('record restored snapshot', persist)
  res.json({ ok: true, rev, song: filterSongForUser(song, req.user), ...result })
})

app.delete('/api/songs/:id/assign-history/:snapshotId', (req, res) => {
  const song = getScopedSong(readDB(), req.params.id, req.user, canManageAssignHistory)
  assignHistory.deleteSnapshot(song.id, req.params.snapshotId)
  res.json({ ok: true })
})

function groupPayload(input, id, previous) {
  const fields = input?.group ?? input
  if (!isRecord(fields)) throw httpError(400, 'Invalid group')
  const group = {
    id, name: fields.name ?? previous?.name,
    description: Object.hasOwn(fields, 'description') ? fields.description : previous?.description,
    members: fields.members ?? previous?.members,
    createdAt: previous?.createdAt ?? fields.createdAt ?? new Date().toISOString(),
    llm: previous?.llm,
  }
  if (fields.llm !== undefined) {
    if (!isRecord(fields.llm)) throw httpError(400, 'Invalid group LLM settings')
    const { endpoint = '', model = '' } = fields.llm
    if (typeof endpoint !== 'string' || !isValidLlmEndpoint(endpoint.trim()) || typeof model !== 'string') {
      throw httpError(400, 'Invalid group LLM settings')
    }
    group.llm = { endpoint: endpoint.trim(), model: model.trim() }
  }
  if (!validateGroup(group) || !group.name.trim() || new Set(group.members.map(({ id: memberId }) => memberId)).size !== group.members.length) {
    throw httpError(400, 'Invalid group')
  }
  return group
}

app.post('/api/groups', (req, res) => {
  if (req.user.role !== 'super_admin') return forbidden(res)
  const db = readDB()
  const id = (req.body?.group ?? req.body)?.id ?? crypto.randomUUID()
  if (typeof id !== 'string' || !id || id.length > 200) throw httpError(400, 'Invalid group ID')
  if (db.groups.some((group) => group.id === id)) throw httpError(409, 'Group already exists')
  const group = groupPayload(req.body, id)
  db.groups.push(group)
  res.status(201).json({ ok: true, rev: commitLibrary(db), group: projectGroup(group, db) })
})

function syncGroupSongs(db, group) {
  const members = new Set(group.members.map(({ id }) => id))
  function pruneAssignments(ids) { return ids.filter((id) => id === 'ALL' || members.has(id)) }
  const songs = db.songs.filter((song) => song.groupId === group.id)
  for (const song of songs) {
    song.members = group.members
    const updatedAt = touchSong(song)
    let liveAssignmentsChanged = false
    for (const section of song.sections) for (const line of section.lines) for (const token of line.tokens) {
      if (token.assign) {
        const next = pruneAssignments(token.assign)
        if (next.length !== token.assign.length) liveAssignmentsChanged = true
        token.assign = next
      }
    }
    for (const version of song.assignVersions ?? []) {
      let assignmentsChanged = false
      version.assignments = Object.fromEntries(Object.entries(version.assignments).map(([id, value]) => {
        const next = pruneAssignments(value)
        if (next.length !== value.length) assignmentsChanged = true
        return [id, next]
      }))
      if (version.id === song.activeAssignVersionId ? liveAssignmentsChanged : assignmentsChanged) version.updatedAt = updatedAt
    }
    // An empty recipient list means public. Never turn a formerly private comment public.
    song.comments = song.comments.filter((comment) => {
      if (!comment.targetMemberIds?.length) return true
      comment.targetMemberIds = comment.targetMemberIds.filter((id) => members.has(id))
      return comment.targetMemberIds.length > 0
    })
  }
  return songs
}

app.put('/api/groups/:id', (req, res) => {
  const { id } = req.params
  if (!isManager(req.user) || !canAccessGroup(req.user, id)) return forbidden(res)
  const db = readDB()
  const index = db.groups.findIndex((group) => group.id === id)
  if (index < 0) throw httpError(404, 'Group not found')
  const group = groupPayload(req.body, id, db.groups[index])
  db.groups[index] = group
  const previousSongs = req.body?.syncSongs === true ?
    new Map(db.songs.filter((song) => song.groupId === id).map((song) => [song.id, structuredClone(song)])) : undefined
  const songs = previousSongs ? syncGroupSongs(db, group) : undefined
  const rev = commitLibrary(db)
  for (const song of songs ?? []) {
    afterAssignmentCommit('record group sync snapshot', () => assignHistory.recordAutoDiffForSong(previousSongs.get(song.id), song, req.user))
  }
  res.json({ ok: true, rev, group: projectGroup(group, db), songs })
})

app.delete('/api/groups/:id', (req, res) => {
  if (req.user.role !== 'super_admin') return forbidden(res)
  const { id } = req.params
  const db = readDB()
  if (!db.groups.some((group) => group.id === id)) throw httpError(404, 'Group not found')
  const removed = db.songs.filter((song) => song.groupId === id)
  db.groups = db.groups.filter((group) => group.id !== id)
  db.songs = db.songs.filter((song) => song.groupId !== id)
  const rev = commitLibrary(db)
  clearLlmSecret(groupScope(id))
  for (const song of removed) {
    afterAssignmentCommit('delete song history', () => assignHistory.deleteSongHistory(song.id))
    audio.deleteSongAudioDir(song.id)
  }
  res.json({ ok: true, rev })
})

app.put('/api/custom-dict', (req, res) => {
  if (!isManager(req.user)) return forbidden(res)
  const { customDict } = req.body ?? {}
  if (!Array.isArray(customDict) || !customDict.every(validateDictionaryEntry)) throw httpError(400, 'Invalid custom dictionary')
  const db = readDB()
  if (!checkSongRevision(req, res, db.rev)) return
  db.customDict = customDict
  res.json({ ok: true, rev: commitLibrary(db), customDict })
})

function orderedSubset(list, ids) {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string') || new Set(ids).size !== ids.length) {
    throw httpError(400, 'Invalid order')
  }
  const index = new Map(list.map((row) => [row.id, row]))
  if (ids.some((id) => !index.has(id))) throw httpError(400, 'Invalid order ID')
  const requested = new Set(ids)
  return [...ids.map((id) => index.get(id)), ...list.filter((row) => !requested.has(row.id))]
}

app.put('/api/library/order', (req, res) => {
  if (!isManager(req.user)) return forbidden(res)
  if (!isRecord(req.body)) throw httpError(400, 'Invalid order')
  const { groupIds, songOrderByGroup } = req.body
  if (groupIds !== undefined && req.user.role !== 'super_admin') return forbidden(res)
  if (songOrderByGroup !== undefined && !isRecord(songOrderByGroup)) throw httpError(400, 'Invalid song order')
  const db = readDB()
  if (groupIds !== undefined) db.groups = orderedSubset(db.groups, groupIds)
  for (const [groupId, ids] of Object.entries(songOrderByGroup ?? {})) {
    if (!canAccessGroup(req.user, groupId)) return forbidden(res)
    if (!db.groups.some((group) => group.id === groupId)) throw httpError(400, 'Invalid group ID')
    const ordered = orderedSubset(db.songs.filter((song) => song.groupId === groupId), ids)
    ordered.forEach((song, index) => { song.order = index })
    // Preserve the positions of other groups' songs in the underlying array.
    let i = 0
    db.songs = db.songs.map((song) => song.groupId === groupId ? ordered[i++] : song)
  }
  res.json({ ok: true, rev: commitLibrary(db) })
})

const COMMENT_EDIT_FIELDS = ['body', 'suggestion', 'quote', 'category', 'timestamp', 'targetMemberIds']
function validCommentTargets(value, song) {
  return value === undefined || Array.isArray(value) && value.every((id) => typeof id === 'string' && song.members.some((member) => member.id === id))
}

function validCommentContent(comment) {
  return (comment.body.trim() || comment.suggestion?.trim()) && (comment.timestamp === undefined || comment.timestamp >= 0) &&
    ['body', 'suggestion', 'quote'].every((name) => (comment[name]?.length ?? 0) <= (name === 'body' ? 10_000 : 2000))
}

function validateScopedComment(comment, song) {
  const line = song.sections.flatMap((section) => section.lines).find((row) => row.id === comment.lineId)
  return validateComment(comment) && validCommentContent(comment) && (line || comment.lineId === 'GLOBAL') &&
    (!comment.tokenIds?.length || comment.tokenIds.every((id) => line?.tokens.some((token) => token.id === id))) &&
    validCommentTargets(comment.targetMemberIds, song) &&
    (comment.assignVersionId === undefined || song.assignVersions?.some(({ id }) => id === comment.assignVersionId))
}

app.post('/api/songs/:id/comments', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canEditSongLight)
  if (!isRecord(req.body)) throw httpError(400, 'Invalid comment')
  if (song.comments.length >= 500) throw httpError(409, 'Song comment limit reached')
  const fields = pick(req.body, [...COMMENT_EDIT_FIELDS, 'lineId', 'tokenIds', 'assignVersionId'])
  const comment = {
    body: '', category: 'other', ...fields, id: crypto.randomUUID(), status: 'open',
    author: auth.mode === 'users' ? req.user.displayName : (typeof req.body.author === 'string' ? req.body.author : '审校'),
    ...(auth.mode === 'users' ? { authorUserId: req.user.id } : {}), createdAt: touchSong(song),
  }
  if (!validateScopedComment(comment, song)) throw httpError(400, 'Invalid comment or targetMemberIds')
  song.comments.push(comment)
  res.status(201).json({ ok: true, rev: commitLibrary(db), comment })
})

app.patch('/api/songs/:id/comments/:commentId', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canEditSongLight)
  const index = song.comments.findIndex(({ id }) => id === req.params.commentId)
  if (index < 0) throw httpError(404, 'Comment not found')
  const current = song.comments[index]
  if (!isRecord(req.body)) throw httpError(400, 'Invalid comment')
  const own = req.user.role !== 'reviewer' || current.authorUserId === req.user.id
  const fields = [...COMMENT_EDIT_FIELDS, 'status']
  if (!own && Object.keys(req.body).some((key) => key !== 'status')) return forbidden(res)
  const updated = { ...current, ...pick(req.body, fields), updatedAt: touchSong(song) }
  if (updated.timestamp === null) delete updated.timestamp
  // Old/imported comments may still reference lines, tokens or versions which no
  // longer exist. PATCH cannot edit those links; do not revalidate them here.
  if (!validateComment(updated) || (Object.hasOwn(req.body, 'targetMemberIds') && !validCommentTargets(updated.targetMemberIds, song)) ||
    (Object.keys(req.body).some((key) => COMMENT_EDIT_FIELDS.includes(key)) && !validCommentContent(updated))) {
    throw httpError(400, 'Invalid comment or targetMemberIds')
  }
  song.comments[index] = updated
  res.json({ ok: true, rev: commitLibrary(db), comment: updated })
})

app.delete('/api/songs/:id/comments/:commentId', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canEditSongLight)
  const comment = song.comments.find(({ id }) => id === req.params.commentId)
  if (!comment) throw httpError(404, 'Comment not found')
  if (req.user.role === 'reviewer' && comment.authorUserId !== req.user.id) return forbidden(res)
  song.comments = song.comments.filter((row) => row !== comment)
  touchSong(song)
  res.json({ ok: true, rev: commitLibrary(db), songUpdatedAt: song.updatedAt })
})

const vocalMarks = new Set(['breath', 'break', 'sustain', 'emphasis', 'whisper'])
app.patch('/api/songs/:id/reviewer-edits', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canEditSongLight)
  if (!isRecord(req.body)) throw httpError(400, 'Invalid reviewer edits')
  const { tokenEdits = [], lineTimestamps = [] } = req.body
  if (!Array.isArray(tokenEdits) || !Array.isArray(lineTimestamps)) throw httpError(400, 'Invalid reviewer edits')
  const lines = new Map(song.sections.flatMap(({ lines }) => lines).map((line) => [line.id, line]))
  const version = song.assignVersions?.find(({ id }) => id === song.activeAssignVersionId)
  let marksChanged = false
  for (const edit of tokenEdits) {
    const token = lines.get(edit?.lineId)?.tokens.find(({ id }) => id === edit?.tokenId)
    if (!token || !isRecord(edit) || ['reading', 'romaji'].some((key) => edit[key] !== undefined && typeof edit[key] !== 'string') ||
      (edit.marks !== undefined && (!Array.isArray(edit.marks) || !edit.marks.every((mark) => vocalMarks.has(mark))))) throw httpError(400, 'Invalid token edit')
    for (const key of ['reading', 'romaji']) if (edit[key] !== undefined) token[key] = edit[key]
    if (edit.marks !== undefined) {
      token.marks = [...new Set(edit.marks)]
      if (version) {
        if (token.marks.length) Object.defineProperty(version.marks, token.id, { value: token.marks, enumerable: true, writable: true, configurable: true })
        else delete version.marks[token.id]
        marksChanged = true
      }
    }
  }
  for (const update of lineTimestamps) {
    const line = lines.get(update?.lineId)
    if (!line || (update.timestamp !== null && !(Number.isFinite(update.timestamp) && update.timestamp >= 0))) throw httpError(400, 'Invalid line timestamp')
    if (update.timestamp === null) delete line.timestamp
    else line.timestamp = update.timestamp
  }
  const updatedAt = touchSong(song)
  if (marksChanged) version.updatedAt = updatedAt
  res.json({ ok: true, rev: commitLibrary(db), song: filterSongForUser(song, req.user) })
})

function chooseDefault(tracks, selected) {
  const defaultId = selected ?? tracks.find((track) => track.isDefault)?.id ?? tracks[0]?.id
  for (const track of tracks) track.isDefault = track.id === defaultId
}

app.post('/api/songs/:id/audio', async (req, res) => {
  const id = req.params.id
  const before = getScopedSong(readDB(), id, req.user, canManageAudio)
  if ((before.audioTracks?.length ?? 0) >= MAX_TRACKS) throw httpError(409, 'Song audio track limit reached')
  const pending = await audio.receive(req, res, id)
  try {
    if (req.aborted || res.destroyed) return
    // Upload and transcoding take time: recheck session, song and cap on the latest DB.
    const user = auth.authenticate(req)
    if (!user) return res.status(401).json({ error: 'Login required', authMode: 'users' })
    const db = readDB()
    const song = getScopedSong(db, id, user, canManageAudio)
    if (song.createdAt !== before.createdAt) throw httpError(409, 'Song changed during upload')
    const audioTracks = song.audioTracks ??= []
    if (audioTracks.length >= MAX_TRACKS) throw httpError(409, 'Song audio track limit reached')
    const track = pending.track
    audioTracks.push(track)
    chooseDefault(audioTracks, track.isDefault ? track.id : undefined)
    pending.commit()
    let rev
    try {
      touchSong(song)
      rev = commitLibrary(db)
    } catch (error) {
      // The primary DB may already be committed if only the backup rename failed.
      if (!readDB().songs.find((row) => row.id === id)?.audioTracks?.some((row) => row.id === track.id)) audio.deleteTrackFile(id, track.id)
      throw error
    }
    res.status(201).json({ ok: true, rev, track, audioTracks, songUpdatedAt: song.updatedAt })
  } finally { pending.cleanup() }
})

function findTrack(song, id) {
  const track = song.audioTracks?.find((row) => row.id === id)
  if (!track || !isSafeAudioId(id)) throw httpError(404, 'Audio track not found')
  return track
}

app.patch('/api/songs/:id/audio/:trackId', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canManageAudio)
  const track = findTrack(song, req.params.trackId)
  if (!isRecord(req.body)) throw httpError(400, 'Invalid audio track')
  const { label, isDefault } = req.body
  if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 120 || /[\p{Cc}]/u.test(label))) throw httpError(400, 'Invalid audio label')
  if (isDefault !== undefined && typeof isDefault !== 'boolean') throw httpError(400, 'Invalid audio default flag')
  if (label !== undefined) track.label = label.trim()
  if (isDefault === true) chooseDefault(song.audioTracks, track.id)
  if (isDefault === false && track.isDefault) {
    track.isDefault = false
    const next = song.audioTracks.find((row) => row !== track)
    if (next) chooseDefault(song.audioTracks, next.id)
  }
  touchSong(song)
  res.json({ ok: true, rev: commitLibrary(db), track, audioTracks: song.audioTracks, songUpdatedAt: song.updatedAt })
})

app.delete('/api/songs/:id/audio/:trackId', (req, res) => {
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canManageAudio)
  const track = findTrack(song, req.params.trackId)
  song.audioTracks = song.audioTracks.filter((row) => row !== track)
  chooseDefault(song.audioTracks)
  touchSong(song)
  const rev = commitLibrary(db)
  audio.deleteTrackFile(song.id, track.id)
  res.json({ ok: true, rev, audioTracks: song.audioTracks, songUpdatedAt: song.updatedAt })
})

app.get('/api/songs/:id/audio/:trackId', async (req, res) => {
  const song = getScopedSong(readDB(), req.params.id, req.user, (user, row) => canAccessGroup(user, row.groupId))
  const track = findTrack(song, req.params.trackId)
  await streamAudioFile(req, res, audio.trackPath(song.id, track.id))
})

// Share token generator & lookup
function sharePermission(req, res, next) {
  if (!isManager(req.user)) return forbidden(res)
  const db = readDB()
  const song = getScopedSong(db, req.params.id, req.user, canEditSongFull)
  req.shareContext = { db, song }
  next()
}
app.post('/api/songs/:id/share', (req, res, next) => sharePermission(req, res, next), (req, res) => {
  const db = req.shareContext?.db ?? readDB()
  const song = req.shareContext?.song ?? db.songs.find((s) => s.id === req.params.id)
  if (!song) return res.status(404).json({ error: 'Song not found' })
  const { action = req.body?.regenerate === true ? 'regenerate' : 'create', expectedToken } = req.body ?? {}
  const current = song.shareToken ?? null
  if (action === 'status') return res.json({ shareToken: current })
  if (!['create', 'copy', 'regenerate', 'revoke'].includes(action)) {
    return res.status(400).json({ error: 'Invalid share action' })
  }
  if ((expectedToken !== undefined && expectedToken !== current) || (action === 'copy' && !current)) {
    return res.status(409).json({ error: 'Share link changed' })
  }
  if (action === 'revoke') {
    if (current !== null) {
      delete song.shareToken
      writeDB(db)
    }
    return res.json({ shareToken: null })
  }
  if (action === 'regenerate' || (action === 'create' && (!current || current.length < 16))) {
    song.shareToken = crypto.randomBytes(12).toString('base64url')
    writeDB(db)
  }
  res.json({ shareToken: song.shareToken })
})

function pick(record, keys) {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]))
}

function projectSharedSong(song) {
  return {
    ...pick(song, ['id', 'groupId', 'title', 'subtitle', 'version', 'language', 'bpm', 'musicalKey', 'createdAt', 'updatedAt']),
    members: song.members.map((member) => pick(member, ['id', 'name', 'color', 'shortName'])),
    sections: song.sections.map((section) => ({
      ...pick(section, ['id', 'code', 'label', 'kind', 'column']),
      lines: section.lines.map((line) => ({
        ...pick(line, ['id', 'code', 'translation', 'timestamp', 'gapBefore', 'isEnglish', 'lineBreakAfter']),
        tokens: line.tokens.map((token) => pick(token, ['id', 'surface', 'reading', 'romaji', 'hasKanji', 'marks', 'assign', 'breakAfter'])),
      })),
    })),
    ...(song.assignVersions ? { assignVersions: song.assignVersions.map((version) => pick(version, ['id', 'name', 'assignments', 'marks', 'createdAt', 'updatedAt'])), activeAssignVersionId: song.activeAssignVersionId } : {}),
    comments: song.comments.filter((comment) => !comment.targetMemberIds?.length).map((comment) => pick(comment, [
      'id', 'lineId', 'tokenIds', 'quote', 'category', 'status', 'suggestion', 'body', 'timestamp', 'author', 'createdAt', 'updatedAt', 'assignVersionId',
    ])),
  }
}

app.get('/api/share/:token', (req, res) => {
  const db = readDB()
  const song = db.songs.find((s) => s.shareToken === req.params.token)
  if (!song) return res.status(404).json({ error: 'Share link not found' })
  res.json({ song: projectSharedSong(song) })
})

app.post('/api/share/:token/comments', (req, res) => {
  const db = readDB()
  const song = db.songs.find((s) => s.shareToken === req.params.token)
  if (!song) return res.status(404).json({ error: 'Share link not found' })
  if (song.comments.length >= 500) return res.status(409).json({ error: 'Song comment limit reached' })
  const c = req.body
  const line = c?.lineId === 'GLOBAL' ? undefined :
    song.sections.flatMap((section) => section.lines).find((row) => row.id === c?.lineId)
  if (typeof c?.lineId !== 'string' || (c.lineId !== 'GLOBAL' && !line)) {
    return res.status(400).json({ error: 'Invalid lineId' })
  }
  if (c.timestamp !== undefined && (!Number.isFinite(c.timestamp) || c.timestamp < 0))
    return res.status(400).json({ error: 'Invalid timestamp' })
  const fields = {}
  for (const [name, max] of Object.entries({ body: 2000, suggestion: 300, quote: 200, author: 60 })) {
    const value = c[name] === undefined ? '' : c[name]
    if (typeof value !== 'string' || Array.from(value.trim()).length > max)
      return res.status(400).json({ error: 'Invalid ' + name })
    fields[name] = value.trim()
  }
  if (!fields.body && !fields.suggestion) return res.status(400).json({ error: 'Empty comment' })
  if (
    c.tokenIds !== undefined &&
    (!Array.isArray(c.tokenIds) ||
      c.tokenIds.length > 200 ||
      c.tokenIds.some((id) => typeof id !== 'string' || id.length > 100 || !line?.tokens.some((token) => token.id === id)))
  )
    return res.status(400).json({ error: 'Invalid tokenIds' })
  // Distinguish a guest append from a snapshot taken earlier in the same clock tick.
  const snapshotTime = Date.parse(song.updatedAt) || 0
  const createdAt = new Date(Math.min(8.64e15, Math.max(Date.now(), snapshotTime + 1))).toISOString()
  const comment = {
    ...fields,
    id: crypto.randomUUID(),
    lineId: c.lineId,
    tokenIds: c.tokenIds,
    timestamp: c.timestamp,
    author: fields.author || '审校',
    category: ['vocal', 'word', 'rhythm', 'mix', 'assign'].includes(c.category) ? c.category : 'other',
    status: 'open',
    createdAt,
  }
  song.comments.push(comment)
  if (createdAt > song.updatedAt) song.updatedAt = createdAt
  // Leave enough room for the editor's comment baseline and redacted key metadata.
  const knownComments = db.songs.flatMap((row) => row.comments.map(({ id }) => id))
  if (Buffer.byteLength(JSON.stringify({ ...db, knownComments })) > MAX_LIBRARY_JSON_BYTES - 1024) {
    return res.status(409).json({ error: 'Library size limit reached' })
  }
  writeDB(db)
  res.json({ ok: true, comment })
})

// Tokenize & furigana annotate lyrics with kuromoji + custom dictionary (or single-char/word split for zh/en)
app.post('/api/tokenize', async (req, res) => {
  try {
    const lines = req.body?.lines
    const language = req.body?.language ?? 'ja'
    if (!['ja', 'zh', 'en'].includes(language)) return res.status(400).json({ error: 'Invalid language' })
    const clean = (text) => !/[\u0000\ud800-\udfff]/u.test(text)
    if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string' || !clean(line)))
      return res.status(400).json({ error: 'Invalid lines' })
    if (lines.length > 500 || lines.some((line) => line.length > 2000) ||
        lines.reduce((n, line) => n + line.length, 0) > 50000)
      return res.status(413).json({ error: '最多 500 行、单行 2000 字符、总计 50000 字符' })
    if (language === 'zh' || language === 'en') {
      const split = language === 'zh' ? tokenizeZhSingleChar : tokenizeEnglishLine
      const tokenized = lines.map((line) => (line.trim() ? split(line) : []))
      return res.json({ lines: tokenized, engine: language === 'zh' ? 'zh-char' : 'en-word' })
    }
    const dict = req.body.customDict === undefined ? readDB().customDict : req.body.customDict
    if (!Array.isArray(dict)) return res.status(400).json({ error: 'Invalid dictionary' })
    if (dict.length > 2000) return res.status(413).json({ error: '常用词库最多 2000 条' })
    if (dict.some((entry) => !validateDictionaryEntry(entry) || !clean(entry.surface) || !clean(entry.reading)))
      return res.status(400).json({ error: 'Invalid dictionary' })
    if (dict.some(({ surface, reading }) => surface.length > 200 || reading.length > 200))
      return res.status(413).json({ error: '词条和读音各最多 200 字符' })
    const dictMap = new Map(dict.map(({ surface, reading }) => [surface, reading]))
    const unique = new Map()
    for (const entry of dict) {
      if (entry.surface.length > 1 && !unique.has(entry.surface)) unique.set(entry.surface, entry)
    }
    const phrases = [...unique.values()].sort((a, b) => b.surface.length - a.surface.length)
    const tokenizer = await getTokenizer()
    const tokenized = lines.map((line) => line.trim() ? tokenizeLineWithDict(line, tokenizer, dictMap, phrases) : [])
    res.json({ lines: tokenized, engine: 'kuromoji' })
  } catch (err) {
    console.error('[tokenize]', err)
    res.status(500).json({ error: 'Tokenizer failed: ' + err.message })
  }
})

const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_DOCX_EXPANSION = 20 * 1024 * 1024

function checkDocxArchive(buf) {
  const invalid = () => { throw new Error('Invalid DOCX archive') }
  // Read the same final EOCD marker as JSZip. Reject spanning, ZIP64 and inconsistent boundaries.
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0 || end + 22 > buf.length || end + 22 + buf.readUInt16LE(end + 20) !== buf.length) invalid()
  const count = buf.readUInt16LE(end + 10)
  const directory = buf.readUInt32LE(end + 16)
  if (buf.readUInt32LE(end + 4) !== 0 || buf.readUInt16LE(end + 8) !== count ||
      count === 0xffff || directory + buf.readUInt32LE(end + 12) !== end) invalid()
  let expanded = 0
  let offset = directory
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || buf.readUInt32LE(offset) !== 0x02014b50) invalid()
    const method = buf.readUInt16LE(offset + 10)
    const compressed = buf.readUInt32LE(offset + 20)
    const size = buf.readUInt32LE(offset + 24)
    const local = buf.readUInt32LE(offset + 42)
    offset += 46 + buf.readUInt16LE(offset + 28) + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32)
    if (offset > end || local + 30 > directory || buf.readUInt32LE(local) !== 0x04034b50) invalid()
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    if (start + compressed > directory) invalid()
    expanded += size
    if (expanded > MAX_DOCX_EXPANSION) throw Object.assign(Error('DOCX expands beyond 20 MiB'), { status: 413 })
    // Enforce actual inflation limits as well; a directory size field alone is not trustworthy.
    if (method === 8) {
      const { buffer, engine } = inflateRawSync(buf.subarray(start, start + compressed), {
        maxOutputLength: Math.max(size, 1), info: true,
      })
      if (buffer.length !== size || engine.bytesWritten !== compressed) invalid()
    } else if (method !== 0 || size !== compressed) invalid()
  }
  if (offset !== end) invalid()
}

function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(buf)
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(buf)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('shift_jis', { fatal: true }).decode(buf)
    } catch {
      return new TextDecoder('gb18030').decode(buf)
    }
  }
}

// Parse uploaded RTF / DOCX / TXT (base64 payload to avoid multer dependency)
app.post('/api/parse-file', async (req, res) => {
  try {
    const { filename = '', contentBase64 = '' } = req.body || {}
    if (typeof filename !== 'string' || typeof contentBase64 !== 'string' || !contentBase64 || /[^a-z0-9+/=]/i.test(contentBase64)) {
      return res.status(400).json({ error: 'Invalid file content' })
    }
    if (contentBase64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4)
      return res.status(413).json({ error: 'File exceeds 10 MiB' })
    const buf = Buffer.from(contentBase64, 'base64')
    if (!buf.length) return res.status(400).json({ error: 'Invalid file content' })
    if (buf.length > MAX_FILE_BYTES) return res.status(413).json({ error: 'File exceeds 10 MiB' })
    const ext = path.extname(filename).toLowerCase()

    let text = ''
    if (ext === '.rtf') {
      text = decodeRtfBuffer(buf)
    } else if (ext === '.docx') {
      checkDocxArchive(buf)
      const result = await mammoth.extractRawText({ buffer: buf })
      text = (result.value || '').trim()
    } else {
      text = decodeText(buf)
    }
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) return res.status(413).json({ error: 'Decoded text exceeds 10 MiB' })
    res.json({ text })
  } catch (err) {
    if (err.status === 413) return res.status(413).json({ error: err.message })
    res.status(400).json({ error: 'Failed to parse file' })
  }
})

const llmFailurePhase = (err, timedOut) => timedOut ? 'timeout' :
  err instanceof SyntaxError || err?.code === 'INVALID_LLM_ENVELOPE' ? 'parse' : 'network'
const chatContent = (data) => {
  const content = data.choices[0]?.message?.content
  return typeof content === 'string' ? content : ''
}

function llmAccess(req, res, next) {
  const groupId = req.body?.groupId
  if (!isManager(req.user)) return forbidden(res)
  if (groupId !== undefined) {
    if (typeof groupId !== 'string' || !groupId) throw httpError(400, 'Invalid group ID')
    if (!canAccessGroup(req.user, groupId)) return forbidden(res)
    if (auth.mode === 'users' && !readDB().groups.some((group) => group.id === groupId)) throw httpError(404, 'Group not found')
  }
  next()
}

function requestLlmConfig(req, res, input) {
  const db = readDB()
  const groupId = req.body?.groupId
  const global = savedLlmSettings(db)
  const globalConfig = llmConfig({}, global)
  const own = groupId === undefined ? null : savedLlmSettings(db, groupId)
  const admin = req.user.role === 'super_admin'
  const explicit = input.endpoint?.trim()
  const explicitKey = input.apiKey?.trim()
  // Older clients send the loaded global settings even for a group request; an unchanged
  // global endpoint without a temporary key is the default, not an override of the group.
  const overriding = Boolean(explicit && !(admin && !explicitKey && own && explicit === global.endpoint))
  let config
  let usingGlobal = false
  if (own?.endpoint && own.apiKey && own.apiKeyEndpoint === own.endpoint && !overriding && !explicitKey) {
    config = { ...own, model: own.model || process.env.LLM_MODEL || 'gpt-4o-mini' }
  } else if (own && (overriding || explicitKey)) {
    const endpoint = explicit || own.endpoint
    config = { endpoint, model: input.model?.trim() || own.model || 'gpt-4o-mini', apiKey: explicitKey || (endpoint === own.apiKeyEndpoint ? own.apiKey : '') }
    if (admin && endpoint === globalConfig.endpoint && !config.apiKey && globalConfig.apiKey && !own.endpoint && !own.apiKey) {
      config = llmConfig(input, global)
      usingGlobal = true
    }
  } else if (admin) {
    config = llmConfig(input, global)
    usingGlobal = true
  } else if (explicit || explicitKey) {
    // Never lend hidden shared credentials to a caller-supplied endpoint.
    config = { endpoint: explicit || '', model: input.model?.trim() || 'gpt-4o-mini', apiKey: explicitKey || '' }
  } else {
    config = globalConfig
    usingGlobal = true
  }
  if (auth.mode === 'users' && !admin) {
    const sentJson = res.json.bind(res)
    const forbiddenText = new Set([globalConfig.apiKey, globalConfig.endpoint, config.apiKey])
    try {
      const url = new URL(globalConfig.endpoint)
      forbiddenText.add(url.href)
      forbiddenText.add(url.host)
      forbiddenText.add(url.hostname)
    } catch { /* no valid global endpoint */ }
    const clean = (value) => {
      if (typeof value === 'string') {
        for (const secret of forbiddenText) if (secret) value = value.replaceAll(secret, '[redacted]')
        return value
      }
      if (Array.isArray(value)) return value.map(clean)
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), clean(item)]))
      return value
    }
    res.json = (body) => {
      const result = clean(body)
      if (isRecord(result) && usingGlobal) {
        delete result.model
        delete result.resolvedIp
      }
      return sentJson(result)
    }
  }
  return config
}

// LLM connection test & diagnostic logs
app.post('/api/llm-test', llmAccess, async (req, res) => {
  const started = Date.now()
  const { llm = {} } = req.body || {}
  if (
    !llm ||
    typeof llm !== 'object' ||
    Array.isArray(llm) ||
    ['apiKey', 'endpoint', 'model'].some((k) => llm[k] !== undefined && typeof llm[k] !== 'string')
  ) {
    return res.status(400).json({ ok: false, error: '无效的测试参数' })
  }
  const cfg = requestLlmConfig(req, res, llm)
  const targetLabel = safeTargetLabel(cfg.endpoint)
  const log = (entry) => recordLlmLog(entry, cfg.apiKey)
  if (!cfg.endpoint || !cfg.apiKey) {
    const entry = log({
      task: 'test',
      ok: false,
      phase: 'config',
      durationMs: Date.now() - started,
      model: cfg.model,
      target: targetLabel,
      error: '缺少端点地址或 API Key',
    })
    return res.status(400).json({ ok: false, error: entry.error, durationMs: entry.durationMs, phase: entry.phase })
  }

  const signal = AbortSignal.timeout(20000)
  let target
  try {
    target = await resolveEndpoint(cfg.endpoint, signal)
  } catch (err) {
    const timedOut = isTimeoutError(err, signal)
    const entry = log({
      task: 'test',
      ok: false,
      phase: timedOut ? 'timeout' : 'dns',
      durationMs: Date.now() - started,
      model: cfg.model,
      target: targetLabel,
      error: timedOut ? 'DNS 解析超时' : describeNetworkError(err),
    })
    return res.status(timedOut ? 504 : 400).json({
      ok: false,
      error: timedOut ? 'DNS 解析超时' : `端点校验失败：${entry.error}`,
      durationMs: entry.durationMs,
      phase: entry.phase,
    })
  }

  try {
    const upstream = await requestReview(
      target,
      cfg.apiKey,
      {
        model: cfg.model,
        temperature: 0,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      },
      signal
    )
    if (upstream.status) {
      const entry = log({
        task: 'test',
        ok: false,
        phase: 'http',
        httpStatus: upstream.status,
        durationMs: Date.now() - started,
        model: cfg.model,
        resolvedIp: target.record.address,
        target: safeTargetLabel(target.url.href),
        error: `HTTP ${upstream.status}`,
      })
      return res.status(502).json({
        ok: false,
        error: `模型服务返回 HTTP ${upstream.status}`,
        httpStatus: upstream.status,
        durationMs: entry.durationMs,
        phase: entry.phase,
      })
    }
    const data = parseLlmEnvelope(upstream.raw, 'choices')
    const reply = chatContent(data).replaceAll(cfg.apiKey, '[redacted]').trim().slice(0, 80)
    const entry = log({
      task: 'test',
      ok: true,
      phase: 'ok',
      httpStatus: 200,
      durationMs: Date.now() - started,
      model: data?.model || cfg.model,
      resolvedIp: target.record.address,
      responseChars: upstream.raw.length,
      target: safeTargetLabel(target.url.href),
    })
    res.json({
      ok: true,
      httpStatus: 200,
      durationMs: entry.durationMs,
      model: entry.model,
      resolvedIp: entry.resolvedIp,
      reply: reply || '（空响应，但接口返回 200）',
      phase: 'ok',
    })
  } catch (err) {
    const timedOut = isTimeoutError(err, signal)
    const phase = llmFailurePhase(err, timedOut)
    const entry = log({
      task: 'test',
      ok: false,
      phase,
      durationMs: Date.now() - started,
      model: cfg.model,
      resolvedIp: target.record.address,
      target: safeTargetLabel(target.url.href),
      error: timedOut ? '请求超时 (20s)' : describeNetworkError(err),
    })
    res.status(timedOut ? 504 : 502).json({
      ok: false,
      error: timedOut ? '连接测试超时 (20s)' : `连接失败（${phase}）：${entry.error}`,
      durationMs: entry.durationMs,
      phase,
    })
  }
})

// Fetch available model IDs from OpenAI-compatible GET /models
app.post('/api/llm-models', llmAccess, async (req, res) => {
  const started = Date.now()
  const { llm = {} } = req.body || {}
  if (
    !llm ||
    typeof llm !== 'object' ||
    Array.isArray(llm) ||
    ['apiKey', 'endpoint', 'model'].some((k) => llm[k] !== undefined && typeof llm[k] !== 'string')
  ) {
    return res.status(400).json({ ok: false, error: '无效的请求参数' })
  }
  const cfg = requestLlmConfig(req, res, llm)
  const targetLabel = safeTargetLabel(cfg.endpoint)
  const log = (entry) => recordLlmLog(entry, cfg.apiKey)
  if (!cfg.endpoint || !cfg.apiKey) {
    const entry = log({
      task: 'models',
      ok: false,
      phase: 'config',
      durationMs: Date.now() - started,
      target: targetLabel,
      error: '缺少端点地址或 API Key',
    })
    return res.status(400).json({ ok: false, error: entry.error, durationMs: entry.durationMs, phase: entry.phase })
  }

  const signal = AbortSignal.timeout(20000)
  let target
  try {
    target = await resolveEndpoint(cfg.endpoint, signal)
    const modelsUrl = new URL(target.url.href)
    modelsUrl.pathname = modelsUrl.pathname.replace(/\/chat\/completions$/, '/models')
    target = { url: modelsUrl, record: target.record }
  } catch (err) {
    const timedOut = isTimeoutError(err, signal)
    const entry = log({
      task: 'models',
      ok: false,
      phase: timedOut ? 'timeout' : 'dns',
      durationMs: Date.now() - started,
      target: targetLabel,
      error: timedOut ? 'DNS 解析超时' : describeNetworkError(err),
    })
    return res.status(timedOut ? 504 : 400).json({
      ok: false,
      error: timedOut ? 'DNS 解析超时' : `端点校验失败：${entry.error}`,
      durationMs: entry.durationMs,
      phase: entry.phase,
    })
  }

  try {
    const upstream = await requestReview(target, cfg.apiKey, undefined, signal, 'GET')
    if (upstream.status) {
      const entry = log({
        task: 'models',
        ok: false,
        phase: 'http',
        httpStatus: upstream.status,
        durationMs: Date.now() - started,
        resolvedIp: target.record.address,
        target: safeTargetLabel(target.url.href),
        error: `HTTP ${upstream.status}`,
      })
      return res.status(502).json({
        ok: false,
        error: `获取模型失败：HTTP ${upstream.status}`,
        httpStatus: upstream.status,
        durationMs: entry.durationMs,
        phase: entry.phase,
      })
    }
    const { data: list } = parseLlmEnvelope(upstream.raw, 'data')
    const models = [...new Set(list.map((m) => (typeof m === 'string' ? m : m?.id || m?.name))
      .filter((id) => typeof id === 'string' && id.trim() && !id.includes(cfg.apiKey)))].sort()
    const entry = log({
      task: 'models',
      ok: true,
      phase: 'ok',
      httpStatus: 200,
      durationMs: Date.now() - started,
      resolvedIp: target.record.address,
      responseChars: upstream.raw.length,
      target: safeTargetLabel(target.url.href),
    })
    res.json({ ok: true, models, durationMs: entry.durationMs, resolvedIp: entry.resolvedIp })
  } catch (err) {
    const timedOut = isTimeoutError(err, signal)
    const phase = llmFailurePhase(err, timedOut)
    const entry = log({
      task: 'models',
      ok: false,
      phase,
      durationMs: Date.now() - started,
      resolvedIp: target.record.address,
      target: safeTargetLabel(target.url.href),
      error: timedOut ? '获取模型超时 (20s)' : describeNetworkError(err),
    })
    res.status(timedOut ? 504 : 502).json({
      ok: false,
      error: timedOut ? '获取模型超时 (20s)' : `获取模型失败（${phase}）：${entry.error}`,
      durationMs: entry.durationMs,
      phase,
    })
  }
})

app.get('/api/llm-logs', (req, res) => {
  if (req.user.role !== 'super_admin') return forbidden(res)
  res.json({ logs: getLlmLogs() })
})

app.delete('/api/llm-logs', (req, res) => {
  if (req.user.role !== 'super_admin') return forbidden(res)
  clearLlmLogs()
  res.json({ ok: true })
})

// Optional OpenAI-compatible LLM review for tricky lyric readings
app.post('/api/llm-review', llmAccess, async (req, res) => {
  const started = Date.now()
  let logCtx = { task: 'review', model: '', target: '', resolvedIp: '' }
  let apiKey = ''
  const log = (entry) => recordLlmLog(entry, apiKey)
  const signal = AbortSignal.timeout(90000)
  try {
    const { lines = [], llm = {} } = req.body || {}
    if (
      !llm ||
      ['apiKey', 'endpoint', 'model'].some((k) => llm[k] !== undefined && typeof llm[k] !== 'string') ||
      !Array.isArray(lines) ||
      lines.some((l) => typeof l !== 'string')
    )
      return res.status(400).json({ error: 'Invalid review request' })
    const cfg = requestLlmConfig(req, res, llm)
    apiKey = cfg.apiKey
    logCtx = { task: 'review', model: cfg.model, target: safeTargetLabel(cfg.endpoint), resolvedIp: '' }
    if (!cfg.endpoint || !cfg.apiKey) return res.status(400).json({ error: '请配置此端点对应的 API Key' })
    let target
    try {
      target = await resolveEndpoint(cfg.endpoint, signal)
      logCtx.target = safeTargetLabel(target.url.href)
      logCtx.resolvedIp = target.record.address
    } catch (err) {
      const timedOut = isTimeoutError(err, signal)
      log({
        ...logCtx,
        ok: false,
        phase: timedOut ? 'timeout' : 'dns',
        durationMs: Date.now() - started,
        error: timedOut ? 'DNS 解析超时' : describeNetworkError(err),
      })
      if (timedOut) return res.status(504).json({ error: '复核请求超时' })
      return res.status(400).json({ error: '无效或不允许的模型端点' })
    }
    const prompt = [
      '你是日文歌词注音校对助手。请审阅以下日文歌词（已由本地词典初标假名），仅列出当前读音有误、确实需要修改的词（如 明日→あした、複合語连浊/训读错误等）。',
      '注意：若当前读音已经合理，或仅存在歌词特殊唱法可能（需要人工结合 Demo 复核）但没有确定的修改读音，请不要输出；每条建议的 suggested 必须与 current 不同。',
      '请严格返回 JSON 数组，不要多余文字，格式如下：',
      '[{"lineIndex":0,"surface":"明日","current":"みょうにち","suggested":"あした","reason":"歌词语境中通常读作あした而非みょうにち"}]',
      '',
      '歌词：',
      ...lines.map((l, i) => `[${i}] ${l}`),
    ].join('\n')

    const upstream = await requestReview(
      target,
      cfg.apiKey,
      {
        model: cfg.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: '你只输出合法 JSON 数组。' },
          { role: 'user', content: prompt },
        ],
      },
      signal
    )
    if (upstream.status) {
      log({
        ...logCtx,
        ok: false,
        phase: 'http',
        httpStatus: upstream.status,
        durationMs: Date.now() - started,
        error: `HTTP ${upstream.status}`,
      })
      return res.status(502).json({ ok: false, error: '模型服务请求失败', status: upstream.status })
    }
    const raw = chatContent(parseLlmEnvelope(upstream.raw, 'choices'))
    const jsonMatch = raw.match(/\[[\s\S]*\]/)
    const parsedSuggestions = jsonMatch ? JSON.parse(jsonMatch[0]) : []
    const normalizeReading = (value) => (typeof value === 'string' ? kataToHira(value).replace(/\s+/g, '') : '')
    const suggestions = Array.isArray(parsedSuggestions)
      ? parsedSuggestions.filter((item) => {
          if (!item || typeof item !== 'object') return false
          const surface = typeof item.surface === 'string' ? item.surface.trim() : ''
          const suggested = normalizeReading(item.suggested)
          if (!surface || !suggested) return false
          const current = normalizeReading(item.current)
          if (current && current === suggested) return false
          if (Number.isInteger(item.lineIndex) && typeof lines[item.lineIndex] === 'string') {
            const escaped = surface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            const match = lines[item.lineIndex].match(new RegExp(`${escaped}\\(([^)]+)\\)`))
            if (match && normalizeReading(match[1]) === suggested) return false
          }
          return true
        })
      : []
    log({
      ...logCtx,
      ok: true,
      phase: 'ok',
      httpStatus: 200,
      durationMs: Date.now() - started,
      responseChars: upstream.raw.length,
    })
    res.json({ suggestions })
  } catch (err) {
    const timedOut = isTimeoutError(err, signal)
    log({
      ...logCtx,
      ok: false,
      phase: llmFailurePhase(err, timedOut),
      durationMs: Date.now() - started,
      error: timedOut ? '请求超时 (90s)' : describeNetworkError(err),
    })
    if (timedOut) return res.status(504).json({ error: '复核请求超时 (90s)' })
    res.status(502).json({
      ok: false,
      error: llmFailurePhase(err, false) === 'parse' ? describeNetworkError(err) : '模型服务请求失败',
    })
  }
})

// AI-assisted (or offline rule-based) lyric section splitting, line breaking & JP-CN alignment
app.post('/api/llm-structure', llmAccess, async (req, res) => {
  const started = Date.now()
  let logCtx = { task: 'structure', model: '', target: '', resolvedIp: '' }
  let apiKey = ''
  const log = (entry) => recordLlmLog(entry, apiKey)
  const signal = AbortSignal.timeout(120000)
  try {
    const { lyrics = '', translation = '', mode = 'auto', llm = {} } = req.body || {}
    if (
      typeof lyrics !== 'string' ||
      typeof translation !== 'string' ||
      !['auto', 'llm', 'rules'].includes(mode) ||
      !llm ||
      typeof llm !== 'object' ||
      Array.isArray(llm) ||
      ['apiKey', 'endpoint', 'model'].some((k) => llm[k] !== undefined && typeof llm[k] !== 'string')
    ) {
      return res.status(400).json({ error: 'Invalid structure request' })
    }
    if (!lyrics.trim()) {
      return res.status(400).json({ error: '请输入日文歌词内容' })
    }
    const jpLines = lyrics.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim())
    const cnLines = translation.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim())
    if (jpLines.length > 500 || cnLines.length > 500 || lyrics.length + translation.length > 50000) {
      return res.status(413).json({ error: '最多 500 行、50000 字符' })
    }

    let prepared
    let offline
    try {
      prepared = parseLrc(lyrics, translation, parseSectionHeader)
      offline = parseStructureByRules(lyrics, translation, prepared)
    } catch (error) {
      if (error instanceof LrcAlignmentError) return res.status(400).json({ error: error.message, code: 'LRC_ALIGNMENT' })
      if (error instanceof RangeError) return res.status(413).json({ error: error.message })
      throw error
    }
    if (mode === 'rules' || !offline.sections.length) return res.json(offline)
    const locked = prepared.hasTiming ? offline : undefined

    const cfg = requestLlmConfig(req, res, llm)
    apiKey = cfg.apiKey
    logCtx = { task: 'structure', model: cfg.model, target: safeTargetLabel(cfg.endpoint), resolvedIp: '' }
    if (!cfg.endpoint || !cfg.apiKey) {
      return res.json({
        ...offline,
        notes: '未配置 AI 端点或 API Key，已使用离线规则整理。' + offline.notes,
      })
    }

    let target
    try {
      target = await resolveEndpoint(cfg.endpoint, signal)
      logCtx.target = safeTargetLabel(target.url.href)
      logCtx.resolvedIp = target.record.address
    } catch (err) {
      const timedOut = isTimeoutError(err, signal)
      log({
        ...logCtx,
        ok: false,
        phase: timedOut ? 'timeout' : 'dns',
        durationMs: Date.now() - started,
        error: timedOut ? 'DNS 解析超时' : describeNetworkError(err),
      })
      if (timedOut) return res.status(504).json({ error: '整理请求超时' })
      return res.status(400).json({ error: '无效或不允许的模型端点' })
    }

    const prompt = buildStructurePrompt(lyrics, translation, locked)
    const upstream = await requestReview(
      target,
      cfg.apiKey,
      {
        model: cfg.model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: '你是日文歌词整理助手，只输出严格合法的 JSON 对象，不要包含任何额外文字。',
          },
          { role: 'user', content: prompt },
        ],
      },
      signal
    )
    if (upstream.status) {
      log({
        ...logCtx,
        ok: false,
        phase: 'http',
        httpStatus: upstream.status,
        durationMs: Date.now() - started,
        error: `HTTP ${upstream.status}`,
      })
      return res.status(502).json({ ok: false, error: '模型服务请求失败', status: upstream.status })
    }
    const raw = chatContent(parseLlmEnvelope(upstream.raw, 'choices'))
    const sanitized = sanitizeLlmStructure(raw, locked)
    log({
      ...logCtx,
      ok: true,
      phase: 'ok',
      httpStatus: 200,
      durationMs: Date.now() - started,
      responseChars: upstream.raw.length,
    })
    res.json(sanitized)
  } catch (err) {
    const timedOut = isTimeoutError(err, signal)
    log({
      ...logCtx,
      ok: false,
      phase: llmFailurePhase(err, timedOut),
      durationMs: Date.now() - started,
      error: timedOut ? '请求超时 (120s)' : describeNetworkError(err),
    })
    if (timedOut) return res.status(504).json({ error: '整理请求超时 (120s)，可查看设置中的调用日志' })
    res.status(502).json({
      ok: false,
      error: llmFailurePhase(err, false) === 'parse' ? describeNetworkError(err) : '模型服务请求失败',
    })
  }
})
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }))
app.use('/api', (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err.publicMessage) return res.status(err.status).json({ error: err.publicMessage })
  if (err.code === 'DB_READ') return res.status(500).json({ error: err.message })
  const candidate = err.status ?? err.statusCode
  const status = Number.isInteger(candidate) && candidate >= 400 && candidate < 500 ? candidate : 500
  res.status(status).json({
    error: status === 413 ? 'Payload too large' : status === 400 ? 'Invalid request' :
      status === 415 ? 'Unsupported media type' : STATUS_CODES[status] || 'Request failed',
  })
})

// Serve built frontend in production
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR))
  app.get('/{*splat}', (_req, res) => {
    res.sendFile('index.html', { root: DIST_DIR })
  })
}

const LISTEN_HOST = process.env.LYRIC_HOST || '127.0.0.1'
let libraryReleased = false
function releaseOnce() {
  if (libraryReleased) return
  libraryReleased = true
  clearInterval(cleanup)
  releaseLibrary()
}

export const server = app.listen(PORT, LISTEN_HOST)
export const serverReady = new Promise((resolve, reject) => {
  const onListening = () => {
    server.off('error', onError)
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : PORT
    const rawHost = typeof addr === 'object' && addr ? addr.address : LISTEN_HOST
    const host = rawHost === '::' || rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost
    const urlHost = host.includes(':') ? `[${host}]` : host
    const url = `http://${urlHost}:${port}`
    console.log(`Lyric Workbench server running at ${url}`)
    resolve({ host, port, url })
  }
  const onError = (err) => {
    server.off('listening', onListening)
    releaseOnce()
    reject(err)
  }
  if (server.listening) onListening()
  else {
    server.once('listening', onListening)
    server.once('error', onError)
  }
})
server.on('close', releaseOnce)

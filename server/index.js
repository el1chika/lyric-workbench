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
import { parseStructureByRules, buildStructurePrompt, sanitizeLlmStructure } from './structure.js'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import { inflateRawSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import kuromoji from 'kuromoji'
import mammoth from 'mammoth'
import { openLibrary, validateDictionaryEntry, validateLibraryShape, validateSongShape } from './storage.js'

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
    const { shareToken: _shareToken, ...rest } = song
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
  if (token && !publicRoute) {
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
  const parser = /^\/(?:db|parse-file)\/?$/i.test(req.path)
    ? largeBody
    : /^\/llm-structure\/?$/i.test(req.path)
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

function savedLlmSettings(db = readDB()) {
  const endpoint = typeof db.settings.llm.endpoint === 'string' ? db.settings.llm.endpoint.trim() : ''
  const model = typeof db.settings.llm.model === 'string' ? db.settings.llm.model : ''
  const secret = readLlmSecret()
  return {
    endpoint,
    model,
    apiKey: secret.apiKey || '',
    apiKeyEndpoint: secret.apiKey ? secret.apiKeyEndpoint : undefined,
  }
}

function keyStatus(llm) {
  return {
    hasApiKey: Boolean(llmConfig({}, llm).apiKey),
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

// Full DB load
app.get('/api/db', (_req, res) => {
  const db = readDB()
  const llm = savedLlmSettings(db)
  db.settings.llm = { endpoint: db.settings.llm.endpoint, model: db.settings.llm.model, apiKey: '', ...keyStatus(llm) }
  res.json(db)
})

app.put('/api/llm-key', (req, res) => {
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
  const saved = writeLlmSecret(trimmedKey, trimmedEndpoint)
  const effective = savedLlmSettings()
  res.json({ ok: true, ...keyStatus(effective), cipher: saved.cipher })
})

app.delete('/api/llm-key', (_req, res) => {
  clearLlmSecret()
  const effective = savedLlmSettings()
  res.json({ ok: true, ...keyStatus(effective) })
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
  const body = req.body
  if (!validateSongShape(body) || body.id !== req.params.id || !validKnownComments(body.knownComments)) {
    return res.status(400).json({ error: 'Invalid song' })
  }
  const db = readDB()
  if (!checkSongRevision(req, res, db.rev)) return
  const { rev: _rev, knownComments, ...song } = body
  const idx = db.songs.findIndex((s) => s.id === req.params.id)
  const stored = db.songs[idx]
  const added = []
  mergeComments(song, stored, knownComments === undefined ? undefined : new Set(knownComments), added)
  const updatedAt = new Date().toISOString()
  if (!stored || updatedAt > stored.updatedAt) song.updatedAt = updatedAt
  else song.updatedAt = stored.updatedAt
  song.shareToken = stored?.shareToken
  db.rev++
  if (idx >= 0) db.songs[idx] = song
  else db.songs.push(song)
  writeDB(db)
  res.json({ ok: true, rev: db.rev, song, added })
})

// Song delete
app.delete('/api/songs/:id', (req, res) => {
  const db = readDB()
  if (!checkSongRevision(req, res, db.rev)) return
  db.rev++
  db.songs = db.songs.filter((s) => s.id !== req.params.id)
  writeDB(db)
  res.json({ ok: true, rev: db.rev })
})

// Share token generator & lookup
app.post('/api/songs/:id/share', (req, res) => {
  const db = readDB()
  const song = db.songs.find((s) => s.id === req.params.id)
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
    ...pick(song, ['id', 'groupId', 'title', 'subtitle', 'version', 'bpm', 'musicalKey', 'createdAt', 'updatedAt']),
    members: song.members.map((member) => pick(member, ['id', 'name', 'color', 'shortName'])),
    sections: song.sections.map((section) => ({
      ...pick(section, ['id', 'code', 'label', 'kind', 'column']),
      lines: section.lines.map((line) => ({
        ...pick(line, ['id', 'code', 'translation', 'timestamp', 'gapBefore', 'isEnglish', 'lineBreakAfter']),
        tokens: line.tokens.map((token) => pick(token, ['id', 'surface', 'reading', 'romaji', 'hasKanji', 'marks', 'assign', 'breakAfter'])),
      })),
    })),
    comments: song.comments.map((comment) => pick(comment, [
      'id', 'lineId', 'tokenIds', 'quote', 'category', 'status', 'suggestion', 'body', 'timestamp', 'author', 'createdAt', 'updatedAt',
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

// Tokenize & furigana annotate lyrics with kuromoji + custom dictionary
app.post('/api/tokenize', async (req, res) => {
  try {
    const lines = req.body?.lines
    const clean = (text) => !/[\u0000\ud800-\udfff]/u.test(text)
    if (!Array.isArray(lines) || lines.some((line) => typeof line !== 'string' || !clean(line)))
      return res.status(400).json({ error: 'Invalid lines' })
    if (lines.length > 500 || lines.some((line) => line.length > 2000) ||
        lines.reduce((n, line) => n + line.length, 0) > 50000)
      return res.status(413).json({ error: '最多 500 行、单行 2000 字符、总计 50000 字符' })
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

// LLM connection test & diagnostic logs
app.post('/api/llm-test', async (req, res) => {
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
  const cfg = llmConfig(llm, savedLlmSettings())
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
app.post('/api/llm-models', async (req, res) => {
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
  const cfg = llmConfig(llm, savedLlmSettings())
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

app.get('/api/llm-logs', (_req, res) => {
  res.json({ logs: getLlmLogs() })
})

app.delete('/api/llm-logs', (_req, res) => {
  clearLlmLogs()
  res.json({ ok: true })
})

// Optional OpenAI-compatible LLM review for tricky lyric readings
app.post('/api/llm-review', async (req, res) => {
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
    const cfg = llmConfig(llm, savedLlmSettings())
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
      '你是日文歌词注音校对助手。请审阅以下日文歌词（已由本地词典初标假名），仅列出可能读错、一词多音、或歌词中常见特殊唱法的词（如 明日→あした/あす、青春→せいしゅん/あおはる、寂しい→さみしい/さびしい、一日、風、空、何、君 等）。',
      '请严格返回 JSON 数组，不要多余文字，格式如下：',
      '[{"lineIndex":0,"surface":"青春","current":"せいしゅん","suggested":"せいしゅん","alternatives":["あおはる"],"reason":"歌词中常见特殊唱法，建议对照 Demo 确认"}]',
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
    const suggestions = jsonMatch ? JSON.parse(jsonMatch[0]) : []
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
app.post('/api/llm-structure', async (req, res) => {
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

    if (mode === 'rules') {
      return res.json(parseStructureByRules(lyrics, translation))
    }

    const cfg = llmConfig(llm, savedLlmSettings())
    apiKey = cfg.apiKey
    logCtx = { task: 'structure', model: cfg.model, target: safeTargetLabel(cfg.endpoint), resolvedIp: '' }
    if (!cfg.endpoint || !cfg.apiKey) {
      const offline = parseStructureByRules(lyrics, translation)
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

    const prompt = buildStructurePrompt(lyrics, translation)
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
    const sanitized = sanitizeLlmStructure(raw)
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
app.use('/api', (err, _req, res, _next) => {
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

import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as viteServer, normalizePath, resolveConfig } from 'vite'
import { sanitizeLlmStructure } from '../server/structure.js'
import assert from 'node:assert/strict'

// No production data, credentials, or external model requests.
const dir = await mkdtemp(join(tmpdir(), 'lyric-smoke-'))
Object.assign(process.env, {
  PORT: '0',
  LYRIC_HOST: '127.0.0.1',
  LYRIC_DATA_DIR: dir,
  ADMIN_TOKEN: '',
  ALLOW_LOCAL_LLM: 'false',
  LLM_ENDPOINT: '',
  LLM_API_KEY: randomUUID(),
})
const { server } = await import('../server/index.js')
const calls = []
const model = createServer((req, res) => {
  calls.push({ path: req.url, key: req.headers.authorization })
  req.resume()
  if (req.url.startsWith('/redirect')) {
    res.writeHead(302, { Location: '/unexpected' })
    res.end('private error')
  } else if (req.url.startsWith('/error')) {
    res.writeHead(401)
    res.end('private error')
  } else if (req.url.startsWith('/structure')) {
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                '```json\n{"sections":[{"code":"1A","label":"Aメロ","kind":"verse","column":1,"lines":[{"jp":"新しい季節は青春だ","cn":"新的季节是青春"}]},{"code":"1C","label":"サビ","kind":"chorus","column":2,"lines":[{"jp":"走れ 未来へ","cn":"奔向未来"}]}],"notes":"AI 已完成分段与对齐"}\n```',
            },
          },
        ],
      })
    )
  } else res.end(JSON.stringify({ choices: [{ message: { content: '[]' } }] }))
})
function close(s) {
  return new Promise((resolve, reject) => s.close((err) => (err ? reject(err) : resolve())))
}
try {
  if (!server.listening) await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  async function json(path, status = 200, body, headers = {}, method = body ? 'POST' : 'GET') {
    const res = await fetch(origin + '/api/' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    assert.equal(
      res.status,
      status,
      method + ' ' + path.split('/')[0] + ' expected ' + status + ' received ' + res.status
    )
    assert.match(res.headers.get('content-type'), /application\/json/)
    return res.json()
  }
  const put = (db, status = 200) => json('db', status, db, {}, 'PUT')
  assert.equal((await json('health')).ok, true)
  console.log('GET /api/health 200 ok=true')
  let db = await json('db')
  assert.equal(db.songs.length, 0)
  assert.equal(db.settings.llm.apiKey, '')
  console.log('GET /api/db 200 empty initial library, no seed song')
  const now = new Date().toISOString()
  const song = {
    id: 'song_smoke',
    groupId: db.groups[0].id,
    title: 'Smoke Song',
    notes: 'internal smoke note',
    members: db.groups[0].members.map((m) => ({ ...m })),
    sections: [
      {
        id: 'sec_1',
        code: '1A',
        label: 'Verse 1',
        kind: 'verse',
        column: 1,
        lines: [
          { id: 'L01', code: 'L01', tokens: [{ id: 'L01_t1', surface: '空', reading: 'そら', hasKanji: true }] },
          { id: 'L02', code: 'L02', tokens: [{ id: 'L02_t1', surface: '風', reading: 'かぜ', hasKanji: true }] },
        ],
      },
    ],
    comments: [
      {
        id: 'c_smoke_1',
        lineId: 'L01',
        category: 'vocal',
        status: 'open',
        body: 'initial note',
        createdAt: now,
      },
    ],
    createdAt: now,
    updatedAt: now,
  }
  db.songs.push(song)
  db.rev = (await put(db)).rev
  assert.deepEqual(await json('nonexistent', 404), { error: 'Not found' })
  console.log('GET /api/nonexistent 404 JSON')
  const input = '新しい季節は青春だ'
  const { engine, lines } = await json('tokenize', 200, { lines: [input] })
  assert.equal(lines[0].map((t) => t.surface).join(''), input)
  assert.equal(lines[0].find((t) => t.surface === '青春')?.reading, 'せいしゅん')
  console.log(
    'POST /api/tokenize 200 ' +
      engine +
      ' ' +
      lines[0].map((t) => t.surface + (t.reading ? '(' + t.reading + ')' : '')).join(' | ')
  )
  for (const line of ['\u0000', '\ud800', '\udfff']) await json('tokenize', 400, { lines: [line] })
  const extB = await json('tokenize', 200, { lines: ['𠀀'] })
  assert.deepEqual(extB.lines[0].map(({ surface, hasKanji }) => [surface, hasKanji]), [['𠀀', true]])
  await json('tokenize', 413, { lines: ['a'.repeat(2001)] })
  await json('tokenize', 413, { lines: [], customDict: Array(2001).fill({ surface: '字', reading: 'じ' }) })
  await json('tokenize', 400, { lines: [input], customDict: [null] })
  await json('tokenize', 413, { lines: [input], customDict: [{ surface: '青春', reading: 'あ'.repeat(201) }] })
  const phrase = await json('tokenize', 200, {
    lines: [input], customDict: [{ surface: '季節は', reading: 'きせつわ' }, { surface: 'は青春だ', reading: 'はあおはるだ' }],
  })
  assert.deepEqual(phrase.lines[0].map((token) => token.surface), ['新しい', '季節', 'は青春だ'])
  await json('tokenize', 413, { lines: Array(501).fill('a') })
  await json('tokenize', 413, { lines: ['a'.repeat(50001)] })
  await json('tokenize', 413, { lines: [], padding: 'a'.repeat(66000) })
  db.customDict.push({ surface: '青春', reading: 'あおはる' })
  db.rev = (await put(db)).rev
  assert.equal((await json('tokenize', 200, { lines: ['青春'] })).lines[0][0].reading, 'あおはる')
  assert.equal(
    (await json('tokenize', 200, { lines: ['青春'], customDict: [] })).lines[0][0].reading,
    'せいしゅん'
  )
  const zhTok = await json('tokenize', 200, { lines: ['一首恋音☆浪漫曲', "Baby 制造回忆"], language: 'zh' })
  assert.equal(zhTok.engine, 'zh-char')
  assert.deepEqual(zhTok.lines[0].map((t) => t.surface), ['一', '首', '恋', '音', '☆', '浪', '漫', '曲'])
  assert.ok(zhTok.lines[0].every((t) => t.reading === undefined && t.romaji === undefined))
  assert.deepEqual(zhTok.lines[1].map((t) => t.surface), ['Baby', ' ', '制', '造', '回', '忆'])
  const enTok = await json('tokenize', 200, { lines: ["Don't stop!"], language: 'en' })
  assert.equal(enTok.engine, 'en-word')
  assert.deepEqual(enTok.lines[0].map((t) => t.surface), ["Don't", ' ', 'stop', '!'])
  await json('tokenize', 400, { lines: ['hi'], language: 'fr' })
  console.log('PASS tokenizer caps, dictionary override, 64kb default, zh/en language split')
  const parse = async (name, content) =>
    (
      await json('parse-file', 200, {
        filename: name,
        contentBase64: Buffer.from(content).toString('base64'),
      })
    ).text
  const rtf = String.raw`{\rtf1\ansi\ansicpg936{\fonttbl{\f0\fcharset128 Arial;}}{\header ignored}{\footer ignored}{\*\custom hidden {nested}}{\pict 00}{\fldinst hidden}\pard \'d6\'d0\'ce\'c4\uc2\u26085\'c8\'d5{\uc0\u26412}\u35486??!}`
  assert.equal(await parse('test.rtf', rtf), '中文日本語!')
  assert.equal(await parse('test.rtf', String.raw`{\rtf1\u26085?{\uc2\u26412\'a0\'b0}\u35486?}`), '日本語')
  assert.equal(await parse('test.rtf', String.raw`{\rtf1\ansi caf\'e9\emdash\ldblquote hi\rdblquote\endash\lquote x\rquote\bullet}`), 'café—“hi”–‘x’•')
  assert.equal(await parse('test.rtf', String.raw`{\rtf1\ansi\ansicpg1252{\fonttbl{\f0\fcharset128 Arial;}}caf\'e9}`), 'café')
  assert.equal(await parse('test.txt', '\uFEFF' + 'a'.repeat(70000)), 'a'.repeat(70000))
  assert.equal(await parse('test.txt', '\uFEFF日本\ufffd'), '日本\ufffd')
  const utf16 = Buffer.from('\uFEFF日本語歌词', 'utf16le')
  assert.equal(await parse('test.txt', utf16), '日本語歌词')
  assert.equal(await parse('test.txt', utf16.swap16()), '日本語歌词')
  assert.equal((await json('PARSE-FILE', 200, { filename: 'large.txt', contentBase64: Buffer.alloc(70000, 97).toString('base64') })).text.length, 70000)
  const unsupported = await json('parse-file', 415, { contentBase64: 'YQ==' }, { 'Content-Type': 'application/json; charset=iso-8859-1' })
  assert.equal(unsupported.error, 'Unsupported media type')

  const JSZip = createRequire(import.meta.resolve('mammoth'))('jszip')
  const zip = new JSZip()
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>DOCX lyrics</w:t></w:r></w:p></w:body></w:document>')
  const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', streamFiles: true })
  assert.equal(await parse('test.docx', archive), 'DOCX lyrics')
  zip.file('test-padding.txt', 'a'.repeat(20 * 1024 * 1024))
  await json('parse-file', 413, {
    filename: 'oversized.docx', contentBase64: await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' }),
  })
  await json('parse-file', 400, { filename: 'bad.docx', contentBase64: Buffer.from('not a zip').toString('base64') })
  await json('parse-file', 413, { filename: 'too-large.txt', contentBase64: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') })
  console.log('PASS RTF punctuation/code pages, UTF BOMs, 415, DOCX expansion and upload limits')

  const admin = randomUUID()
  process.env.ADMIN_TOKEN = admin
  await json('db', 401)
  await json('tokenize', 401, { lines: [] })
  await json('llm-structure', 401, { lyrics: 'サビ\nテスト' })
  await json('HeAlTh')
  await json('DB', 401)
  await json('db', 200, undefined, { 'x-admin-token': admin })
  const sharePath = 'songs/' + song.id + '/share'
  const { shareToken } = await json(sharePath, 200, {}, { Authorization: 'Bearer ' + admin })
  assert.match(shareToken, /^[\w-]{16}$/)
  const share = 'share/' + shareToken
  const publicSong = (await json('SHARE/' + shareToken)).song
  assert.equal(publicSong.title, song.title)
  assert.equal(publicSong.notes, undefined)
  assert.equal(publicSong.shareToken, undefined)
  await json('share/bf-demo', 404)
  const post = (body, status = 400) =>
    json(share + '/comments', status, { lineId: 'GLOBAL', body: ' note ', ...body })
  const bad = [
    { lineId: 'missing' },
    { timestamp: -1 },
    { timestamp: '1' },
    { body: '   ' },
    { body: 'a'.repeat(2001) },
    { suggestion: 'a'.repeat(301) },
    { quote: 'a'.repeat(201) },
    { author: 'a'.repeat(61) },
    { tokenIds: [song.sections[0].lines[0].tokens[0].id] },
    { lineId: song.sections[0].lines[0].id, tokenIds: [song.sections[0].lines[1].tokens[0].id] },
  ]
  for (const row of bad) await post(row)
  const guest = await json(`SHARE/${shareToken}/COMMENTS`, 200, {
    lineId: song.sections[0].lines[0].id, tokenIds: [song.sections[0].lines[0].tokens[0].id],
    author: ' Guest ', body: ' note ',
  })
  assert.equal(guest.comment.author, 'Guest')
  assert.equal(guest.comment.body, 'note')
  for (let i = bad.length + 1; i < 20; i++) await post({}, 200)
  await post({}, 429)
  process.env.ADMIN_TOKEN = ''
  console.log('PASS admin auth, public sharing, 96-bit token, validation, rate limit')
  const stale = structuredClone(db)
  const merged = await put(db)
  assert(merged.added.some((x) => x.comment.id === guest.comment.id))
  await put(stale, 409)
  db = await json('db')
  assert.equal(db.songs[0].shareToken, shareToken)
  for (const mutate of [
    (draft) => { draft.groups = [null] },
    (draft) => { draft.songs = [null] },
    (draft) => { draft.songs[0].sections = [null] },
    (draft) => { draft.songs[0].sections[0].lines = [null] },
    (draft) => { draft.songs[0].comments = [null] },
    (draft) => { draft.customDict = [null] },
    (draft) => { draft.settings.llm = [] },
  ]) {
    const malformed = structuredClone(db)
    mutate(malformed)
    await put(malformed, 400)
  }
  const songPath = 'songs/' + song.id
  await json(songPath, 400, { ...db.songs[0], sections: [null] }, {}, 'PUT')
  await json(songPath, 409, { ...db.songs[0], rev: stale.rev }, {}, 'PUT')
  await json(songPath, 409, undefined, { 'x-library-rev': String(stale.rev) }, 'DELETE')
  await json(songPath, 400, undefined, { 'x-library-rev': 'bad' }, 'DELETE')
  const kept = (await json(songPath, 200, {
    ...db.songs[0], comments: [], knownComments: song.comments.map((c) => c.id),
  }, { 'x-library-rev': String(db.rev) }, 'PUT'))
  assert.equal(kept.rev, db.rev + 1)
  assert.ok(kept.added.some((entry) => entry.comment.id === guest.comment.id))
  assert.ok(kept.song.comments.every((entry) => !song.comments.some((seed) => seed.id === entry.id)))
  assert.equal(kept.song.knownComments, undefined)
  const temporary = { ...song, id: 'revision-check', comments: [], rev: kept.rev }
  const inserted = await json('songs/revision-check', 200, temporary, {}, 'PUT')
  assert.equal(inserted.song.rev, undefined)
  const deleted = await json('songs/revision-check', 200, { rev: inserted.rev }, {}, 'DELETE')
  db = await json('db')
  assert.equal(db.rev, deleted.rev)
  assert.ok(!db.songs.some((entry) => entry.id === temporary.id))
  db.knownComments = [guest.comment.id]
  db.songs[0].comments = []
  const pruned = await put(db)
  assert.ok(pruned.added.length > 0 && pruned.added.every((entry) => entry.comment.id !== guest.comment.id))
  db = await json('db')
  assert.ok(db.songs[0].comments.every((entry) => entry.id !== guest.comment.id))
  // Local clients can still omit a baseline, but an explicit stale condition must fail.
  await json('custom-dict', 409, { customDict: [] }, { 'x-library-rev': String(stale.rev) }, 'PUT')
  const localDict = await json('custom-dict', 200, { customDict: db.customDict }, {}, 'PUT')
  assert.equal(localDict.rev, db.rev + 1)
  db = await json('db')
  assert.deepEqual(db.customDict, localDict.customDict)
  console.log('PASS deep DB/song validation, guest merges, editor deletions, song and dictionary revisions')

  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const local = 'http://127.0.0.1:' + model.address().port
  const saved = randomUUID()
  db.settings.llm = { endpoint: local + '/saved', apiKey: saved, model: 'mock' }
  await put(db)
  db = await json('db')
  assert.equal(db.settings.llm.apiKey, '')
  assert.equal(db.settings.llm.hasApiKey, true)
  assert(!JSON.stringify(db).includes(saved))
  await put(db)
  const review = (endpoint, status, apiKey) =>
    json('llm-review', status, { lines: [input], llm: { endpoint, apiKey } })
  await review(local + '/saved', 400)
  for (const host of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '[::1]',
    '[fc00::1]',
    '[fe80::1]',
    '[::ffff:127.0.0.1]',
    'localhost',
  ]) {
    await review('https://' + host, 400, randomUUID())
  }
  await review('http://example.org', 400, randomUUID())
  // Default local loopback allowance when running locally without ADMIN_TOKEN
  delete process.env.ALLOW_LOCAL_LLM
  await review(local + '/local', 200, randomUUID())
  await review('http://example.org', 400, randomUUID())
  process.env.ADMIN_TOKEN = admin
  await json(
    'llm-review',
    400,
    { lines: [input], llm: { endpoint: local + '/local', apiKey: randomUUID() } },
    { 'x-admin-token': admin }
  )
  process.env.ADMIN_TOKEN = ''
  process.env.ALLOW_LOCAL_LLM = 'true'
  process.env.LLM_ENDPOINT = local + '/env'
  await review('http://localhost:' + model.address().port + '/local', 200, randomUUID())
  calls.length = 0
  await review(local + '/saved', 200)
  assert(calls.at(-1).key === 'Bearer ' + saved)
  await review(local + '/env', 200)
  assert(calls.at(-1).key === 'Bearer ' + process.env.LLM_API_KEY)
  db = await json('db')
  db.settings.llm.endpoint = local + '/different'
  const switched = await put(db)
  assert.equal(switched.hasApiKey, false)
  assert.equal(switched.hasStoredKey, true)
  assert.equal((await json('db')).settings.llm.hasApiKey, false)
  assert.equal((await json('db/rev')).rev, switched.rev)
  await review(local + '/different', 400)
  assert.equal(calls.length, 2)
  const failure = await review(local + '/error', 502, randomUUID())
  assert.equal(failure.status, 401)
  assert(!JSON.stringify(failure).includes('private error'))
  await review(local + '/redirect', 502, randomUUID())
  assert.equal(calls.length, 4)
  db = await json('db')
  const replacement = randomUUID()
  db.settings.llm.apiKey = replacement
  await put(db)
  await review(local + '/different', 200)
  assert(calls.at(-1).key === 'Bearer ' + replacement)
  db = await json('db')
  db.settings.llm.clearApiKey = true
  await put(db)
  assert.equal((await json('db')).settings.llm.hasApiKey, false)
  await review(local + '/different', 400)
  console.log(
    'PASS key redaction/preservation/replacement/clear, endpoint binding, SSRF, redirects, generic errors'
  )

  // --- Feature 1: /api/llm-structure validation, offline rules fallback, SSRF, and mock LLM ---
  await json('llm-structure', 400, { lyrics: '   ' })
  await json('llm-structure', 413, { lyrics: Array(501).fill('a').join('\n') })
  await json('llm-structure', 413, { lyrics: 'a'.repeat(50001) })
  const jpSample = [
    'イントロ',
    'La la la',
    'Aメロ',
    'サビのメロディが聞こえる',
    '(Yeah!)',
    '【Bメロ】',
    '胸が高鳴る',
    'サビ',
    '走れ 未来へ',
    '2Aメロ',
    '夕焼けの帰り道',
    '2サビ',
    'もう一度 未来へ',
    '落ちサビ',
    '静かに響く声',
    '大サビ',
    '光の中へ',
    'アウトロ',
    'Oh yeah',
  ].join('\n')
  const cnSample = [
    '啦啦啦',
    '听见副歌的旋律',
    '(Yeah!)',
    '心跳加速',
    '奔向未来',
    '夕阳下的归途',
    '再次奔向未来',
    '静静回响的声音',
    '迈向光芒之中',
    'Oh yeah',
  ].join('\n')
  const offlineRes = await json('llm-structure', 200, { lyrics: jpSample, translation: cnSample })
  assert.equal(offlineRes.engine, 'rules')
  assert.deepEqual(
    offlineRes.sections.map((s) => [s.code, s.kind, s.column]),
    [
      ['Intro', 'other', 1],
      ['1A', 'verse', 1],
      ['1B', 'prechorus', 1],
      ['1C', 'chorus', 1],
      ['2A', 'verse', 2],
      ['2C', 'chorus', 2],
      ['D', 'bridge', 3],
      ['3C', 'chorus', 3],
      ['Outro', 'outro', 3],
    ]
  )
  // Normal lyric line containing サビ and parenthesized backing vocal stayed inside 1A
  assert.deepEqual(
    offlineRes.sections[1].lines.map((l) => l.jp),
    ['サビのメロディが聞こえる', '(Yeah!)']
  )
  assert.equal(offlineRes.sections[1].lines[0].cn, '听见副歌的旋律')
  assert.equal(offlineRes.sections[6].lines[0].jp, '静かに響く声')
  assert.equal(offlineRes.sections[7].lines[0].cn, '迈向光芒之中')

  // SSRF protection on /api/llm-structure
  process.env.ALLOW_LOCAL_LLM = 'false'
  await json('llm-structure', 400, {
    lyrics: jpSample,
    llm: { endpoint: 'https://169.254.169.254', apiKey: randomUUID() },
  })
  await json('llm-structure', 400, {
    lyrics: jpSample,
    llm: { endpoint: 'http://example.org', apiKey: randomUUID() },
  })
  process.env.ALLOW_LOCAL_LLM = 'true'
  const aiRes = await json('llm-structure', 200, {
    lyrics: '新しい季節は青春だ\n走れ 未来へ',
    translation: '新的季节是青春\n奔向未来',
    llm: { endpoint: local + '/structure', apiKey: randomUUID() },
  })
  assert.equal(aiRes.engine, 'llm')
  assert.equal(aiRes.sections.length, 2)
  assert.equal(aiRes.sections[0].code, '1A')
  assert.equal(aiRes.sections[1].code, '1C')
  assert.equal(aiRes.sections[1].lines[0].cn, '奔向未来')
  const timedInput = await parse('sample.LRC', '\uFEFF[ti:测试]\r\n[00:00.00]新しい季節は青春だ\r\n[00:00.00]新的季节是青春\r\n[00:12.345]走れ 未来へ\r\n[00:12.345]奔向未来')
  const timedRows = proposal => proposal.sections.flatMap(section => section.lines.map(l => [l.timestamp, l.jp, l.cn]))
  const expectedTimed = [[0, '新しい季節は青春だ', '新的季节是青春'], [12.345, '走れ 未来へ', '奔向未来']]
  const timedLlm = { endpoint: local + '/structure', apiKey: randomUUID() }
  const timedRules = await json('llm-structure', 200, { lyrics: timedInput, mode: 'rules' })
  assert.deepEqual(timedRows(timedRules), expectedTimed)
  const timedAi = await json('llm-structure', 200, { lyrics: timedInput, llm: timedLlm })
  assert.equal(timedAi.engine, 'llm')
  assert.deepEqual(timedRows(timedAi), expectedTimed)
  // The mock returns only the first two lines. The original third line must survive.
  const incomplete = await json('llm-structure', 200, { lyrics: timedInput + '\n[00:21.03]走れ 未来へ', llm: timedLlm })
  assert.equal(incomplete.engine, 'rules')
  assert.deepEqual(timedRows(incomplete), [...expectedTimed, [21.03, '走れ 未来へ', '']])
  console.log('PASS LRC upload, bilingual pairing, AI timing and incomplete-result fallback')
  const structFail = await json('llm-structure', 502, {
    lyrics: 'テスト',
    llm: { endpoint: local + '/error', apiKey: randomUUID() },
  })
  assert.equal(structFail.status, 401)
  assert(!JSON.stringify(structFail).includes('private error'))
  console.log('PASS /api/llm-structure rules fallback, Japanese headers, SSRF, mock LLM, caps')

  const roleMismatch = await json('llm-structure', 200, {
    mode: 'rules', lyrics: '[Verse]\n青い空\n\n未来', translation: '蓝天\n[主歌]\n\n未来',
  })
  assert.deepEqual(roleMismatch.sections.flatMap((section) => section.lines.map((line) => line.cn)), ['蓝天', '未来'])
  assert.match(roleMismatch.notes, /已调整对齐/)
  const capped = sanitizeLlmStructure({ sections: Array.from({ length: 51 }, () => ({
    lines: Array.from({ length: 11 }, () => ({ jp: '𠀀'.repeat(501) })),
  })) })
  assert.equal(capped.sections.flatMap(({ lines }) => lines).length, 500)
  assert.equal(Array.from(capped.sections[0].lines[0].jp).length, 500)
  assert.match(capped.notes, /前 50 个段落.*前 500 行歌词.*500 字符/)

  const originalDir = process.env.LYRIC_DATA_DIR
  const originalPort = process.env.PORT
  const configPath = new URL('../vite.config.ts', import.meta.url)
  try {
    const syntheticDir = join(process.cwd(), 'virtual-lyrics', 'nested')
    process.env.LYRIC_DATA_DIR = syntheticDir
    process.env.PORT = String(server.address().port)
    const config = await resolveConfig({ configLoader: 'runner' }, 'serve')
    assert.equal(config.server.proxy['/api'].target, origin)
    for (const candidate of ['virtual-lyrics/nested/example.json', 'virtual/data/example.json', '.env.local', 'example.pem', '.git/config']) {
      assert.ok(config.fsDenyGlob(normalizePath(join(config.root, candidate))), `${configPath}: ${candidate}`)
    }
    process.env.LYRIC_DATA_DIR = join(process.cwd(), 'public', 'virtual-lyrics')
    assert.equal((await resolveConfig({ configLoader: 'runner' }, 'serve')).publicDir, '')
  } finally {
    process.env.LYRIC_DATA_DIR = originalDir
    process.env.PORT = originalPort
  }

  const vite = await viteServer({
    configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true },
  })
  try {
    const { retokenize, splitToken, textOf, moveLineToSection } = await vite.ssrLoadModule('/src/lib/song.ts')
    const { parseSectionHeader, parseStructureByRules, applyStructureToSong } =
      await vite.ssrLoadModule('/src/lib/structure.ts')
    const { formatLrcTime } = await vite.ssrLoadModule('/src/lib/kana.ts')
    const line = {
      tokens: [
        { surface: '青', id: '1', assign: ['a'] },
        { surface: '春', id: '2', assign: ['b'] },
      ],
      lineBreakAfter: [0],
    }
    retokenize(line, [{ surface: '青春だ' }, { surface: 'よ' }], true)
    assert.equal(textOf(line), '青春だよ')
    assert.deepEqual(line.lineBreakAfter, [0])
    for (const [surface, reading] of [
      ['青春', 'せいしゅん'],
      ['放課後', 'ほうかご'],
    ]) {
      const parts = splitToken({ id: 'test', surface, reading, assign: ['a'] })
      assert.equal(parts.map((t) => t.reading).join(''), reading)
      assert.notEqual(parts[0].assign, parts[1].assign)
    }
    assert.equal(formatLrcTime(-1), '[00:00.00]')

    // Frontend Japanese header parser + non-header rejection
    assert.equal(parseSectionHeader('サビ')?.kind, 'chorus')
    assert.equal(parseSectionHeader('【Bメロ】')?.kind, 'prechorus')
    assert.equal(parseSectionHeader('落ちサビ')?.kind, 'bridge')
    assert.equal(parseSectionHeader('大サビ')?.code, '3C')
    assert.equal(parseSectionHeader('ラスサビ')?.code, '3C')
    assert.equal(parseSectionHeader('サビのメロディが聞こえる'), null)
    assert.equal(parseSectionHeader('落ちサビで泣きそう'), null)
    assert.equal(parseSectionHeader('(もう一回)'), null)
    const parsedFront = parseStructureByRules('【Aメロ】\n青春だ\n【サビ】\n未来へ', '青春啊\n向未来')
    assert.equal(parsedFront.sections.length, 2)
    assert.equal(parsedFront.sections[1].code, '1C')
    assert.equal(parsedFront.sections[1].lines[0].cn, '向未来')

    // Safe structure application preserving line IDs, readings, assignments, timestamps, comments
    const testSong = {
      id: 's1',
      groupId: 'g1',
      title: 'Test',
      members: [],
      comments: [{ id: 'c1', lineId: 'line-a', category: 'vocal', status: 'open', body: 'ok', createdAt: '' }],
      createdAt: '',
      updatedAt: '',
      sections: [
        {
          id: 'sec-1',
          code: '1A',
          label: 'Verse 1',
          kind: 'verse',
          column: 1,
          lines: [
            {
              id: 'line-a',
              code: 'L01',
              tokens: [{ id: 't1', surface: '青春', reading: 'あおはる', assign: ['m1'], marks: ['breath'] }],
              translation: '旧翻译',
              timestamp: 12.5,
              gapBefore: true,
              isEnglish: false,
              lineBreakAfter: [0],
            },
            {
              id: 'line-b',
              code: 'L02',
              tokens: [{ id: 't2', surface: '未来', reading: 'みらい', assign: ['m2'] }],
              translation: '未来',
              timestamp: 20.0,
            },
          ],
        },
        {
          id: 'sec-2',
          code: '1C',
          label: 'Chorus 1',
          kind: 'chorus',
          column: 1,
          lines: [],
        },
      ],
    }

    // Feature 2: moveLineToSection into empty section & back, preserving all data + renumbering
    const moveRes1 = moveLineToSection(testSong, 'line-a', 'sec-2', 'end')
    assert.equal(moveRes1.moved, true)
    assert.equal(testSong.sections[0].lines.length, 1)
    assert.equal(testSong.sections[1].lines.length, 1)
    assert.equal(testSong.sections[0].lines[0].code, 'L01')
    assert.equal(testSong.sections[1].lines[0].id, 'line-a')
    assert.equal(testSong.sections[1].lines[0].code, 'L02')
    assert.equal(testSong.sections[1].lines[0].timestamp, 12.5)
    assert.equal(testSong.sections[1].lines[0].gapBefore, true)
    assert.deepEqual(testSong.sections[1].lines[0].lineBreakAfter, [0])
    assert.equal(testSong.sections[1].lines[0].tokens[0].reading, 'あおはる')
    assert.deepEqual(testSong.sections[1].lines[0].tokens[0].assign, ['m1'])
    assert.deepEqual(testSong.sections[1].lines[0].tokens[0].marks, ['breath'])
    // Move remaining line from sec-1 to start of sec-2 (leaves sec-1 empty cleanly)
    const moveRes2 = moveLineToSection(testSong, 'line-b', 'sec-2', 'start')
    assert.equal(moveRes2.moved, true)
    assert.equal(testSong.sections[0].lines.length, 0)
    assert.deepEqual(
      testSong.sections[1].lines.map((l) => [l.id, l.code]),
      [
        ['line-b', 'L01'],
        ['line-a', 'L02'],
      ]
    )

    // Apply structure onto testSong and confirm preservation of line-a & line-b metadata
    applyStructureToSong(
      testSong,
      [
        { code: '1A', label: 'Aメロ', kind: 'verse', column: 1, lines: [{ jp: '青春', cn: '新翻译' }] },
        { code: '1C', label: 'サビ', kind: 'chorus', column: 2, lines: [{ jp: '未来', cn: '未来' }] },
      ],
      new Map()
    )
    assert.equal(testSong.sections[0].lines[0].id, 'line-a')
    assert.equal(testSong.sections[0].lines[0].code, 'L01')
    assert.equal(testSong.sections[0].lines[0].translation, '新翻译')
    assert.equal(testSong.sections[0].lines[0].timestamp, 12.5)
    assert.equal(testSong.sections[0].lines[0].tokens[0].reading, 'あおはる')
    assert.deepEqual(testSong.sections[0].lines[0].tokens[0].assign, ['m1'])
    assert.equal(testSong.sections[1].lines[0].id, 'line-b')
    assert.equal(testSong.sections[1].lines[0].code, 'L02')

    console.log(
      'PASS protected tail, split readings, independent assignments, LRC clamp, Japanese headers, safe apply, line move'
    )
  } finally {
    await vite.close()
  }
  const home = await fetch(origin + '/')
  assert.equal(home.status, 200)
  const html = await home.text()
  assert.equal(html, await readFile(new URL('../dist/index.html', import.meta.url), 'utf8'))
  assert.match(html, /src="\/assets\/.*\.js"/)
  console.log('GET / 200 matches dist/index.html')
} finally {
  if (model.listening) await close(model)
  await close(server)
  await rm(dir, { recursive: true, force: true })
  console.log('Server stopped')
}

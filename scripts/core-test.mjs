// node --test scripts/core-test.mjs — synthetic fixtures only, no server or filesystem writes.
import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { createServer as viteServer } from 'vite'

let vite
let songMod
let structMod
let apiMod
let versionMod
let exportMod
let langMod

before(async () => {
  vite = await viteServer({
    configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true },
  })
  songMod = await vite.ssrLoadModule('/src/lib/song.ts')
  structMod = await vite.ssrLoadModule('/src/lib/structure.ts')
  apiMod = await vite.ssrLoadModule('/src/lib/api.ts')
  versionMod = await vite.ssrLoadModule('/src/lib/assignVersions.ts')
  exportMod = await vite.ssrLoadModule('/src/lib/export.ts')
  langMod = await vite.ssrLoadModule('/src/lib/language.ts')
})

after(async () => {
  await vite?.close()
})

function makeSong(sections, comments = []) {
  return {
    id: 'song-1',
    groupId: 'grp-1',
    title: 'Test Song',
    members: [
      { id: 'A', name: 'Member A', color: '#f5bebe' },
      { id: 'B', name: 'Member B', color: '#bfdcf8' },
      { id: 'C', name: 'Member C', color: '#b8e6c6' },
    ],
    sections,
    comments,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  }
}

test('retokenize LCS 对齐：前置插入、中间插入、删除前导字符均不偏移歌割/标记/软换行', () => {
  const { retokenize, textOf } = songMod

  // Prepend character before line with assign, marks, breakAfter, and lineBreakAfter
  const prependLine = {
    tokens: [
      { id: 't1', surface: '青', assign: ['A'], marks: ['breath'], breakAfter: true },
      { id: 't2', surface: '春', assign: ['B'], marks: ['sustain'] },
    ],
    lineBreakAfter: [0],
  }
  retokenize(prependLine, [{ surface: '今青春' }], true)
  assert.equal(textOf(prependLine), '今青春')
  assert.deepEqual(
    prependLine.tokens.map((t) => [t.surface, t.assign, t.marks, t.breakAfter]),
    [
      ['今', undefined, undefined, undefined],
      ['青', ['A'], ['breath'], true],
      ['春', ['B'], ['sustain'], undefined],
    ]
  )
  assert.deepEqual(prependLine.lineBreakAfter, [1])

  // Insert in middle
  const midLine = {
    tokens: [
      { id: 't1', surface: '青', assign: ['A'] },
      { id: 't2', surface: '春', assign: ['B'], marks: ['emphasis'], breakAfter: true },
    ],
    lineBreakAfter: [0],
  }
  retokenize(midLine, [{ surface: '青' }, { surface: 'い' }, { surface: '春' }], true)
  assert.deepEqual(
    midLine.tokens.map((t) => [t.surface, t.assign, t.marks, t.breakAfter]),
    [
      ['青', ['A'], undefined, undefined],
      ['い', undefined, undefined, undefined],
      ['春', ['B'], ['emphasis'], true],
    ]
  )
  assert.deepEqual(midLine.lineBreakAfter, [0])

  // Delete leading character
  const delLine = {
    tokens: [
      { id: 't0', surface: '今', assign: ['C'] },
      { id: 't1', surface: '青', assign: ['A'], marks: ['whisper'] },
      { id: 't2', surface: '春', assign: ['B'] },
    ],
    lineBreakAfter: [1],
  }
  retokenize(delLine, [{ surface: '青春' }], true)
  assert.deepEqual(
    delLine.tokens.map((t) => [t.surface, t.assign, t.marks]),
    [
      ['青', ['A'], ['whisper']],
      ['春', ['B'], undefined],
    ]
  )
  assert.deepEqual(delLine.lineBreakAfter, [0])

  // Preserve smoke.mjs behavior
  const smokeLine = {
    tokens: [
      { surface: '青', id: '1', assign: ['a'] },
      { surface: '春', id: '2', assign: ['b'] },
    ],
    lineBreakAfter: [0],
  }
  retokenize(smokeLine, [{ surface: '青春だ' }, { surface: 'よ' }], true)
  assert.equal(textOf(smokeLine), '青春だよ')
  assert.deepEqual(smokeLine.lineBreakAfter, [0])
})

test('structure.ts: 重复副歌删除 1C 后保留 2C 的时间码、歌割、批注和段落 ID', () => {
  const { analyzeStructureDiff, applyStructureToSong } = structMod
  const song = makeSong(
    [
      {
        id: 'sec-1c', code: '1C', label: 'Chorus 1', kind: 'chorus', column: 1,
        lines: [{
          id: 'l-1c', code: 'L01', timestamp: 10,
          tokens: [{ id: 't1', surface: '走れ 未来へ', assign: ['A'] }],
        }],
      },
      {
        id: 'sec-2c', code: '2C', label: 'Chorus 2', kind: 'chorus', column: 2,
        lines: [{
          id: 'l-2c', code: 'L02', timestamp: 50,
          tokens: [{ id: 't2', surface: '走れ 未来へ', assign: ['B'] }],
        }],
      },
    ],
    [
      { id: 'c1', lineId: 'l-1c', category: 'vocal', status: 'open', body: '1C批注', createdAt: '2025-01-01T00:00:00Z' },
      { id: 'c2', lineId: 'l-2c', category: 'vocal', status: 'open', body: '2C批注', createdAt: '2025-01-01T00:00:00Z' },
    ]
  )
  const proposed = [{ code: '2C', label: 'Chorus 2', kind: 'chorus', column: 2, lines: [{ jp: '走れ 未来へ', cn: '' }] }]
  const diff = analyzeStructureDiff(song, proposed)
  assert.equal(diff.droppedLines.length, 1)
  assert.equal(diff.droppedLines[0].id, 'l-1c')
  assert.equal(diff.preservedTimestamps, 1)
  assert.equal(diff.lostTimestamps, 1)
  assert.equal(diff.preservedAssigned, 1)
  assert.equal(diff.lostAssigned, 1)
  assert.equal(diff.preservedComments, 1)
  assert.equal(diff.lostComments, 1)
  assert.equal(diff.lineMatches.get('0:0').sourceLines[0].id, 'l-2c')

  const copy = structuredClone(song)
  applyStructureToSong(copy, proposed, new Map())
  assert.equal(copy.sections[0].id, 'sec-2c')
  assert.equal(copy.sections[0].lines[0].id, 'l-2c')
  assert.equal(copy.sections[0].lines[0].timestamp, 50)
  assert.deepEqual(copy.sections[0].lines[0].tokens[0].assign, ['B'])
})

test('structure.ts: 段落重命名时仍依靠前后锚点保留 2C 重复副歌', () => {
  const { analyzeStructureDiff } = structMod
  const song = makeSong([
    { id: 's1', code: '1A', label: '1A', kind: 'verse', column: 1, lines: [{ id: 'a1', code: 'L01', tokens: [{ id: 'ta1', surface: 'X', assign: ['A'] }] }] },
    { id: 's2', code: '1C', label: '1C', kind: 'chorus', column: 1, lines: [{ id: 'c1', code: 'L02', timestamp: 15, tokens: [{ id: 'tc1', surface: 'C', assign: ['A'] }] }] },
    { id: 's3', code: '2A', label: '2A', kind: 'verse', column: 2, lines: [{ id: 'a2', code: 'L03', tokens: [{ id: 'ta2', surface: 'Y', assign: ['B'] }] }] },
    { id: 's4', code: '2C', label: '2C', kind: 'chorus', column: 2, lines: [{ id: 'c2', code: 'L04', timestamp: 55, tokens: [{ id: 'tc2', surface: 'C', assign: ['B'] }] }] },
  ])
  const proposed = [
    { code: '1A', label: '1A', kind: 'verse', column: 1, lines: [{ jp: 'X', cn: '' }] },
    { code: '2A', label: '2A', kind: 'verse', column: 2, lines: [{ jp: 'Y', cn: '' }] },
    { code: 'Chorus', label: 'Chorus', kind: 'chorus', column: 3, lines: [{ jp: 'C', cn: '' }] },
  ]
  const diff = analyzeStructureDiff(song, proposed)
  assert.equal(diff.droppedLines.map((l) => l.id).join(','), 'c1')
  assert.equal(diff.lineMatches.get('2:0').sourceLines[0].id, 'c2')
})

test('structure.ts: 合并统计与实际应用一致，且倒序合并保留各自歌割与标记', () => {
  const { analyzeStructureDiff, applyStructureToSong } = structMod
  const { textOf } = songMod

  const song = makeSong(
    [{
      id: 's1', code: '1A', label: 'Verse 1', kind: 'verse', column: 1,
      lines: [
        {
          id: 'l1', code: 'L01', timestamp: 1,
          tokens: [{ id: 't1', surface: '月', assign: ['A'], marks: ['breath'] }],
        },
        {
          id: 'l2', code: 'L02', timestamp: 2,
          tokens: [{ id: 't2', surface: '扉', assign: ['B'], marks: ['sustain'] }],
        },
      ],
    }],
    [
      { id: 'cm1', lineId: 'l1', category: 'word', status: 'open', body: '月批注', createdAt: '2025-01-01T00:00:00Z' },
      { id: 'cm2', lineId: 'l2', category: 'word', status: 'open', body: '扉批注', createdAt: '2025-01-01T00:00:00Z' },
    ]
  )

  const proposed = [{ code: '1A', label: 'Verse 1', kind: 'verse', column: 1, lines: [{ jp: '扉月', cn: '' }] }]
  const diff = analyzeStructureDiff(song, proposed)
  assert.equal(diff.lineMatches.get('0:0').status, 'merged')
  assert.equal(diff.preservedTimestamps, 1)
  assert.equal(diff.lostTimestamps, 1)
  assert.equal(diff.preservedAssigned, 2)
  assert.equal(diff.lostAssigned, 0)
  assert.equal(diff.preservedComments, 1)
  assert.equal(diff.lostComments, 1)

  // Even when tokenizer returns a single combined token '扉月', singers & marks must not swap
  const copy = structuredClone(song)
  applyStructureToSong(copy, proposed, new Map([['扉月', [{ surface: '扉月' }]]]))
  const merged = copy.sections[0].lines[0]
  assert.equal(textOf(merged), '扉月')
  assert.equal(merged.id, 'l2')
  assert.equal(merged.timestamp, 2)
  assert.deepEqual(
    merged.tokens.map((t) => [t.surface, t.assign, t.marks]),
    [
      ['扉', ['B'], ['sustain']],
      ['月', ['A'], ['breath']],
    ]
  )

  // Only second line timestamped -> 1 preserved / 0 lost
  const songOnlySecondTs = structuredClone(song)
  delete songOnlySecondTs.sections[0].lines[0].timestamp
  const diff2 = analyzeStructureDiff(songOnlySecondTs, [{
    code: '1A', label: 'Verse 1', kind: 'verse', column: 1, lines: [{ jp: '月扉', cn: '' }],
  }])
  assert.equal(diff2.preservedTimestamps, 1)
  assert.equal(diff2.lostTimestamps, 0)
})

test('structure.ts: 拆分含空白差异的行仍保留歌割、ID 和时间码', () => {
  const { analyzeStructureDiff, applyStructureToSong } = structMod
  const { textOf } = songMod
  const song = makeSong(
    [{
      id: 's1', code: '1A', label: 'Verse 1', kind: 'verse', column: 1,
      lines: [{
        id: 'l1', code: 'L01', timestamp: 12,
        tokens: [
          { id: 't1', surface: 'I', assign: ['A'] },
          { id: 't2', surface: ' ', assign: ['A'] },
          { id: 't3', surface: 'love', assign: ['B'] },
          { id: 't4', surface: ' ', assign: ['B'] },
          { id: 't5', surface: 'you', assign: ['C'] },
        ],
      }],
    }],
    [{ id: 'c1', lineId: 'l1', category: 'word', status: 'open', body: 'note', createdAt: '2025-01-01T00:00:00Z' }]
  )
  const proposed = [{
    code: '1A', label: 'Verse 1', kind: 'verse', column: 1,
    lines: [{ jp: 'Ilove', cn: '' }, { jp: 'you', cn: '' }],
  }]
  const diff = analyzeStructureDiff(song, proposed)
  assert.equal(diff.preservedTimestamps, 1)
  assert.equal(diff.lostTimestamps, 0)
  assert.equal(diff.preservedAssigned, 1)
  assert.equal(diff.lostAssigned, 0)
  assert.equal(diff.preservedComments, 1)
  assert.equal(diff.lostComments, 0)

  const copy = structuredClone(song)
  applyStructureToSong(copy, proposed, new Map())
  const [first, second] = copy.sections[0].lines
  assert.equal(first.id, 'l1')
  assert.equal(first.timestamp, 12)
  assert.equal(textOf(first), 'Ilove')
  assert.deepEqual(
    first.tokens.map((t) => [t.surface, t.assign]),
    [['I', ['A']], ['l', ['B']], ['o', ['B']], ['v', ['B']], ['e', ['B']]]
  )
  assert.notEqual(second.id, 'l1')
  assert.equal(second.timestamp, undefined)
  assert.equal(textOf(second), 'you')
  assert.deepEqual(second.tokens[0].assign, ['C'])
})

test('structure.ts: 识别自序列化段落头 [01] 其他 且保留方括号中文译文 [欢迎回来]', () => {
  const { parseSectionHeader, parseStructureByRules, serializeSongForStructure } = structMod

  assert.deepEqual(parseSectionHeader('[01] 其他'), { kind: 'other', code: '01', label: '其他', autoKey: null })
  assert.deepEqual(parseSectionHeader('[02] Custom'), { kind: 'other', code: '02', label: 'Custom', autoKey: null })
  assert.deepEqual(parseSectionHeader('[01] 主歌'), { kind: 'verse', code: '01', label: '主歌', autoKey: null, seqLetter: 'A', seqNum: null })
  assert.deepEqual(parseSectionHeader('[01]'), { kind: 'other', code: '01', label: '01', autoKey: null })
  assert.equal(parseSectionHeader('[欢迎回来] 大家'), null)

  const song = makeSong([
    {
      id: 'sec-1', code: '01', label: '其他', kind: 'other', column: 1,
      lines: [{ id: 'l1', code: 'L01', translation: '[欢迎回来]', tokens: [{ id: 't1', surface: 'おかえり' }] }],
    },
    {
      id: 'sec-2', code: '1C', label: 'Chorus 1', kind: 'chorus', column: 2,
      lines: [{ id: 'l2', code: 'L02', translation: '再次出发', tokens: [{ id: 't2', surface: '行こう' }] }],
    },
  ])

  for (const includeHeaders of [true, false]) {
    const serialized = serializeSongForStructure(song, includeHeaders)
    const parsed = parseStructureByRules(serialized.lyrics, serialized.translation)
    assert.equal(parsed.sections.length, 2)
    if (includeHeaders) {
      assert.equal(parsed.sections[0].code, '01')
      assert.equal(parsed.sections[0].label, '其他')
      assert.equal(parsed.sections[0].kind, 'other')
    }
    assert.equal(parsed.sections[0].lines[0].jp, 'おかえり')
    assert.equal(parsed.sections[0].lines[0].cn, '[欢迎回来]')
    assert.equal(parsed.sections[1].lines[0].cn, '再次出发')
  }

  // Known CN headers are still stripped when CN has extra headers
  const withCnHeaders = parseStructureByRules('[1A] Verse 1\nおかえり\n行こう', '[主歌]\n[欢迎回来]\n[副歌]\n走吧')
  assert.equal(withCnHeaders.sections[0].lines[0].cn, '[欢迎回来]')
  assert.equal(withCnHeaders.sections[0].lines[1].cn, '走吧')
})

test('structure.ts: 空白编辑 I love you -> Ilove you 更新歌词文本并触发重新分词', async () => {
  const { analyzeStructureDiff, applyStructureToSong, tokenizeProposalLines } = structMod
  const { textOf } = songMod
  const song = makeSong([{
    id: 's1', code: '1A', label: 'Verse 1', kind: 'verse', column: 1,
    lines: [{
      id: 'l1', code: 'L01', timestamp: 5,
      tokens: [
        { id: 't1', surface: 'I', assign: ['A'] },
        { id: 't2', surface: ' ', assign: ['A'] },
        { id: 't3', surface: 'love', assign: ['B'] },
        { id: 't4', surface: ' ', assign: ['B'] },
        { id: 't5', surface: 'you', assign: ['C'] },
      ],
    }],
  }])
  const proposed = [{ code: '1A', label: 'Verse 1', kind: 'verse', column: 1, lines: [{ jp: 'Ilove you', cn: '' }] }]

  const diff = analyzeStructureDiff(song, proposed)
  assert.equal(diff.lineMatches.get('0:0').status, 'exact')
  assert.equal(diff.lineMatches.get('0:0').textChanged, true)
  assert.equal(diff.exactCount, 0)
  assert.equal(diff.modifiedCount, 1)

  const requested = []
  const tokenMap = await tokenizeProposalLines(proposed, song, [], async (lines) => {
    requested.push(...lines)
    return lines.map((l) => l === 'Ilove you' ? [{ surface: 'Ilove' }, { surface: ' ' }, { surface: 'you' }] : [])
  })
  assert.deepEqual(requested, ['Ilove you'])

  const copy = structuredClone(song)
  applyStructureToSong(copy, proposed, tokenMap)
  const line = copy.sections[0].lines[0]
  assert.equal(line.id, 'l1')
  assert.equal(line.timestamp, 5)
  assert.equal(textOf(line), 'Ilove you')
  assert.deepEqual(line.tokens.map((t) => [t.surface, t.assign]), [
    ['I', ['A']],
    ['love', ['B']],
    [' ', ['B']],
    ['you', ['C']],
  ])
})

test('api.ts: 跨标签页草稿隔离、API Key 脱敏、ShareExpired 仅在 404 触发及提交超时信号', async () => {
  const { cacheDB, fetchDB, fetchSharedSong, submitSharedComment, ShareExpired } = apiMod
  const makeStorage = () => {
    const map = new Map()
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      clear: () => map.clear(),
      _map: map,
    }
  }
  const origLocal = globalThis.localStorage
  const origSession = globalThis.sessionStorage
  const origFetch = globalThis.fetch

  try {
    const local = makeStorage()
    const session = makeStorage()
    globalThis.localStorage = local
    globalThis.sessionStorage = session

    const cleanDb = {
      rev: 3, version: 1, groups: [], songs: [], customDict: [],
      settings: { reviewerName: 'tester', llm: { endpoint: '', apiKey: 'secret-1', model: '' } },
    }
    const draftDb = {
      rev: 3, version: 1, groups: [], songs: [], customDict: [{ surface: '草稿', reading: 'そうこう' }],
      settings: { reviewerName: 'tester', llm: { endpoint: '', apiKey: 'secret-2', model: '' } },
    }

    assert.equal(cacheDB(cleanDb), true)
    assert.equal(local.getItem('lyric_workbench_local_db_v1').includes('secret-1'), false)
    assert.equal(session.getItem('lyric_workbench_local_db_v1_pending'), null)

    // Saving a pending draft writes ONLY to sessionStorage; localStorage keeps clean snapshot
    assert.equal(cacheDB(draftDb, ['c1']), true)
    assert.equal(session.getItem('lyric_workbench_local_db_v1_pending').includes('secret-2'), false)
    assert.equal(local.getItem('lyric_workbench_local_db_v1').includes('草稿'), false)
    assert.equal(local.getItem('lyric_workbench_local_db_v1_pending'), null)

    // Another tab (fresh sessionStorage) sees only the clean snapshot when offline
    globalThis.fetch = async () => { throw new TypeError('offline') }
    const tab2Session = makeStorage()
    globalThis.sessionStorage = tab2Session
    const tab2Result = await fetchDB()
    assert.equal(tab2Result.backendOnline, false)
    assert.equal(tab2Result.pending, undefined)
    assert.equal(tab2Result.db.customDict.length, 0)

    // Same tab reloads draft from sessionStorage and replays if rev matches, flags conflict if rev differs
    globalThis.sessionStorage = session
    globalThis.fetch = async () => new Response(JSON.stringify({ ...cleanDb, rev: 3, settings: { ...cleanDb.settings, llm: { endpoint: '', apiKey: '', model: '' } } }), { status: 200 })
    const replay = await fetchDB()
    assert.equal(replay.backendOnline, true)
    assert.deepEqual(replay.pending, ['c1'])
    assert.equal(replay.db.customDict[0].surface, '草稿')

    globalThis.fetch = async () => new Response(JSON.stringify({ ...cleanDb, rev: 4, settings: { ...cleanDb.settings, llm: { endpoint: '', apiKey: '', model: '' } } }), { status: 200 })
    const conflict = await fetchDB()
    assert.equal(conflict.backendOnline, true)
    assert.equal(conflict.db.rev, 4)
    assert.equal(conflict.conflict.customDict[0].surface, '草稿')

    // Legacy ambiguous localStorage pending entry is ignored offline
    session.clear()
    local.setItem('lyric_workbench_local_db_v1_pending', '["old"]')
    globalThis.fetch = async () => { throw new TypeError('offline') }
    await assert.rejects(() => fetchDB(), /本地暂无缓存数据/)

    // Clean cacheDB clears obsolete local pending key and sessionStorage draft
    cacheDB(cleanDb)
    assert.equal(local.getItem('lyric_workbench_local_db_v1_pending'), null)

    // fetchSharedSong: 404 -> ShareExpired, 500/503 -> generic Error
    globalThis.fetch = async () => new Response('not found', { status: 404 })
    await assert.rejects(() => fetchSharedSong('tok'), ShareExpired)
    for (const status of [500, 503]) {
      globalThis.fetch = async () => new Response('down', { status })
      await assert.rejects(
        () => fetchSharedSong('tok'),
        (err) => err instanceof Error && !(err instanceof ShareExpired) && err.message.includes(String(status))
      )
    }

    // submitSharedComment passes AbortSignal timeout and propagates server error
    let capturedSignal
    globalThis.fetch = async (_url, init) => {
      capturedSignal = init?.signal
      return new Response(JSON.stringify({ comment: { id: 'ok' } }), { status: 200 })
    }
    const res = await submitSharedComment('tok', { lineId: 'GLOBAL', body: 'hi' })
    assert.equal(res.comment.id, 'ok')
    assert.ok(capturedSignal instanceof AbortSignal)
    assert.equal(capturedSignal.aborted, false)

    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'rate limit' }), { status: 429 })
    await assert.rejects(() => submitSharedComment('tok', { lineId: 'GLOBAL', body: 'hi' }), /rate limit/)
  } finally {
    globalThis.localStorage = origLocal
    globalThis.sessionStorage = origSession
    globalThis.fetch = origFetch
  }
})

test('assignVersions: 创建/复制/空白/切换/重命名/删除与只读视图叠加互不污染', () => {
  const {
    ensureAssignVersions,
    createAssignVersion,
    resolveSongView,
    setActiveAssignVersion,
    renameAssignVersion,
    deleteAssignVersion,
  } = versionMod
  let seq = 0
  const uid = () => 'v-' + ++seq
  const song = makeSong([
    {
      id: 'sec-1', code: '1A', label: 'Verse 1', kind: 'verse', column: 1,
      lines: [
        {
          id: 'l1', code: 'L01',
          tokens: [
            { id: 't1', surface: '青春', assign: ['A'], marks: ['breath'] },
            { id: 't2', surface: 'だ', assign: ['B'] },
          ],
        },
      ],
    },
  ])
  const versions = ensureAssignVersions(song, uid)
  assert.equal(versions.length, 1)
  const v1 = versions[0]
  assert.equal(song.activeAssignVersionId, v1.id)
  assert.deepEqual(v1.assignments, { t1: ['A'], t2: ['B'] })
  assert.deepEqual(v1.marks, { t1: ['breath'] })

  // Clone current version and customize it as active
  const v2 = createAssignVersion(song, '4人代役版', 'clone', uid)
  assert.equal(v2.assignments.t1[0], 'A')
  assert.ok(setActiveAssignVersion(song, v2.id, true))
  song.sections[0].lines[0].tokens[0].assign = ['C']
  song.sections[0].lines[0].tokens[0].marks = ['sustain']

  // Blank version starts empty
  const v3 = createAssignVersion(song, '空白版', 'blank', uid)
  assert.deepEqual(v3.assignments, {})
  assert.deepEqual(v3.marks, {})

  // Preview v1 via resolveSongView without mutating live tokens (currently v2)
  const preview = resolveSongView(song, v1.id)
  assert.deepEqual(preview.sections[0].lines[0].tokens[0].assign, ['A'])
  assert.deepEqual(preview.sections[0].lines[0].tokens[0].marks, ['breath'])
  assert.deepEqual(song.sections[0].lines[0].tokens[0].assign, ['C'])

  // Switching back saves v2 changes and restores v1
  assert.ok(setActiveAssignVersion(song, v1.id, true))
  assert.deepEqual(song.sections[0].lines[0].tokens[0].assign, ['A'])
  assert.deepEqual(v2.assignments.t1, ['C'])
  assert.deepEqual(v2.marks.t1, ['sustain'])

  // Rename and delete (cannot delete last remaining version; scrub stale comment.assignVersionId)
  song.comments.push({
    id: 'c-ver',
    lineId: 'l1',
    category: 'vocal',
    status: 'open',
    assignVersionId: v1.id,
    body: '版本批注',
    createdAt: '2025-01-01T00:00:00Z',
  })
  assert.ok(renameAssignVersion(song, v2.id, '代役新名'))
  assert.equal(v2.name, '代役新名')
  assert.ok(deleteAssignVersion(song, v1.id))
  assert.equal('assignVersionId' in song.comments[0], false)
  assert.equal(song.activeAssignVersionId, v2.id)
  assert.deepEqual(song.sections[0].lines[0].tokens[0].assign, ['C'])
  assert.ok(deleteAssignVersion(song, v3.id))
  assert.equal(deleteAssignVersion(song, v2.id), false)
})

test('assignVersions: 拆分、合并、重分词与结构重组跨版本同步不丢失未激活版本歌割和记号', () => {
  const { ensureAssignVersions, createAssignVersion, setActiveAssignVersion } = versionMod
  const { splitTokenWithRemap, mergeTokensWithRemap, retokenize } = songMod
  const { applyStructureToSong } = structMod
  let seq = 0
  const uid = () => 'id-' + ++seq

  const song = makeSong([
    {
      id: 's1', code: '1A', label: 'Verse 1', kind: 'verse', column: 1,
      lines: [
        {
          id: 'l1', code: 'L01',
          tokens: [
            { id: 't1', surface: '青春', assign: ['A'], marks: ['emphasis'] },
            { id: 't2', surface: 'だ', assign: ['B'], marks: ['breath'] },
          ],
        },
      ],
    },
  ])
  const [v1] = ensureAssignVersions(song, uid)
  const v2 = createAssignVersion(song, '第二版', 'clone', uid)
  setActiveAssignVersion(song, v2.id, true)
  song.sections[0].lines[0].tokens[0].assign = ['C']
  song.sections[0].lines[0].tokens[0].marks = ['whisper']

  // Split t1 while v2 is active -> v1 must remap t1 to both chars and keep mark on last char
  const line = song.sections[0].lines[0]
  const parts = splitTokenWithRemap(song, line, 0)
  assert.equal(parts.length, 2)
  assert.deepEqual(v1.assignments[parts[0].id], ['A'])
  assert.deepEqual(v1.assignments[parts[1].id], ['A'])
  assert.equal(v1.marks[parts[0].id], undefined)
  assert.deepEqual(v1.marks[parts[1].id], ['emphasis'])
  assert.deepEqual(v2.assignments[parts[0].id], ['C'])
  assert.deepEqual(v2.marks[parts[1].id], ['whisper'])

  // Merge first two chars back -> v1 keeps assign A and emphasis mark
  const merged = mergeTokensWithRemap(song, line, 0)
  assert.ok(merged)
  assert.deepEqual(v1.assignments[merged.id], ['A'])
  assert.deepEqual(v1.marks[merged.id], ['emphasis'])
  assert.deepEqual(v2.assignments[merged.id], ['C'])
  assert.deepEqual(v2.marks[merged.id], ['whisper'])

  // Retokenize with prepended character -> v1 preserves assign & marks on shifted tokens
  retokenize(line, [{ surface: '今青春だ' }], true, song)
  const seishunTok = line.tokens.find((t) => t.surface === '青春')
  const daTok = line.tokens.find((t) => t.surface === 'だ')
  assert.ok(seishunTok && daTok)
  assert.deepEqual(v1.assignments[seishunTok.id], ['A'])
  assert.deepEqual(v1.marks[seishunTok.id], ['emphasis'])
  assert.deepEqual(v1.assignments[daTok.id], ['B'])
  assert.deepEqual(v1.marks[daTok.id], ['breath'])

  // applyStructureToSong splits line into two -> v1 assignments follow sliced tokens and drop removed tokens
  applyStructureToSong(
    song,
    [{ code: '1A', label: 'Verse 1', kind: 'verse', column: 1, lines: [{ jp: '今青春', cn: '' }, { jp: 'だ', cn: '' }] }],
    new Map()
  )
  const [out1, out2] = song.sections[0].lines
  const outSeishun = out1.tokens.find((t) => t.surface === '青春')
  assert.ok(outSeishun)
  assert.deepEqual(v1.assignments[outSeishun.id], ['A'])
  assert.deepEqual(v1.marks[outSeishun.id], ['emphasis'])
  assert.deepEqual(v1.assignments[out2.tokens[0].id], ['B'])
  assert.deepEqual(v2.assignments[outSeishun.id], ['C'])
})

test('pruneRemovedMemberFromVersions 删除成员时清理全版本歌割并删除失去最后接收人的私密意见', () => {
  const { ensureAssignVersions, createAssignVersion } = versionMod
  const { usePreset } = songMod
  const song = makeSong(
    [{ id: 's1', code: '1A', label: '1A', kind: 'verse', column: 1, lines: [{ id: 'l1', code: 'L01', tokens: [{ id: 't1', surface: '光', assign: ['A', 'B'] }] }] }],
    [
      { id: 'c-public', lineId: 'GLOBAL', category: 'vocal', status: 'open', body: '公开意见', createdAt: '2025-01-01T00:00:00Z' },
      { id: 'c-shared', lineId: 'l1', category: 'vocal', status: 'open', targetMemberIds: ['A', 'B'], body: '给AB', createdAt: '2025-01-01T00:00:00Z' },
      { id: 'c-only-a', lineId: 'l1', category: 'vocal', status: 'open', targetMemberIds: ['A'], body: '只给A', createdAt: '2025-01-01T00:00:00Z' },
    ]
  )
  const [v1] = ensureAssignVersions(song)
  const v2 = createAssignVersion(song, 'B版本', 'clone')
  v2.assignments.t1 = ['A']

  // Remove member A
  usePreset(song, [
    { id: 'B', name: 'Member B', color: '#bfdcf8' },
    { id: 'C', name: 'Member C', color: '#b8e6c6' },
  ])
  assert.deepEqual(song.sections[0].lines[0].tokens[0].assign, ['B'])
  assert.deepEqual(v1.assignments.t1, ['B'])
  assert.equal(v2.assignments.t1, undefined)
  assert.deepEqual(
    song.comments.map((c) => [c.id, c.targetMemberIds]),
    [
      ['c-public', undefined],
      ['c-shared', ['B']],
    ]
  )
})

test('sortSongs 与 buildReviewMarkdown 支持三种排序及定向成员标签展示', () => {
  const { sortSongs } = songMod
  const { buildReviewMarkdown } = exportMod
  const list = [
    { ...makeSong([]), id: 's1', title: 'Banana', order: 2, updatedAt: '2025-01-02T00:00:00Z' },
    { ...makeSong([]), id: 's2', title: 'Alpha', order: 0, updatedAt: '2025-01-01T00:00:00Z' },
    { ...makeSong([]), id: 's3', title: 'Cherry', order: 1, updatedAt: '2025-01-05T00:00:00Z' },
  ]
  assert.deepEqual(sortSongs(list, 'custom').map((s) => s.id), ['s2', 's3', 's1'])
  assert.deepEqual(sortSongs(list, 'updated').map((s) => s.id), ['s3', 's1', 's2'])
  assert.deepEqual(sortSongs(list, 'title').map((s) => s.id), ['s2', 's1', 's3'])

  const song = makeSong(
    [{ id: 'sec1', code: '1A', label: '1A', kind: 'verse', column: 1, lines: [{ id: 'l1', code: 'L01', tokens: [{ id: 't1', surface: '空' }] }] }],
    [{ id: 'c1', lineId: 'l1', category: 'vocal', status: 'open', targetMemberIds: ['A', 'B'], body: '注意气息', createdAt: '2025-01-01T00:00:00Z' }]
  )
  const md = buildReviewMarkdown(song)
  assert.match(md, /针对成员：Member A、Member B/)
})

test('structure: 支持带子编号的段落头（如 [1A-1] / [1A-2] / [2C\'] / [D-1]）且前后端解析与译文对齐一致', async () => {
  const { parseSectionHeader, parseStructureByRules, serializeSongForStructure } = structMod
  const serverStruct = await import('../server/structure.js')

  for (const parser of [parseSectionHeader, serverStruct.parseSectionHeader]) {
    const h1 = parser('[1A-1] Aメロ / Verse 1-1')
    assert.equal(h1?.code, '1A-1')
    assert.equal(h1?.label, 'Aメロ / Verse 1-1')
    assert.equal(h1?.kind, 'verse')

    const h2 = parser('[1A-2] Aメロ / Verse 1-2')
    assert.equal(h2?.code, '1A-2')
    assert.equal(h2?.label, 'Aメロ / Verse 1-2')
    assert.equal(h2?.kind, 'verse')

    const h3 = parser("[2C'] ラストサビ")
    assert.equal(h3?.code, "2C'")
    assert.equal(h3?.kind, 'chorus')

    const h4 = parser('[D-1] Bridge 1')
    assert.equal(h4?.code, 'D-1')
    assert.equal(h4?.kind, 'bridge')
  }

  const song = makeSong([
    {
      id: 's1', code: '1A-1', label: 'Aメロ / Verse 1-1', kind: 'verse', column: 1,
      lines: [
        { id: 'l1', code: 'L01', translation: '清晨醒来', tokens: [{ id: 't1', surface: '朝目が覚めて' }] },
        { id: 'l2', code: 'L02', translation: '哎呀？好像有些奇怪', tokens: [{ id: 't2', surface: 'おや？何かが違うような' }] },
      ],
    },
    {
      id: 's2', code: '1A-2', label: 'Aメロ / Verse 1-2', kind: 'verse', column: 1,
      lines: [
        { id: 'l3', code: 'L03', translation: '平静的日子', tokens: [{ id: 't3', surface: '平和な日々が' }] },
      ],
    },
    {
      id: 's3', code: '2C-1', label: 'Chorus 2-1', kind: 'chorus', column: 2,
      lines: [
        { id: 'l4', code: 'L04', translation: '冲向未来', tokens: [{ id: 't4', surface: '未来へ走れ' }] },
      ],
    },
  ])

  const serialized = serializeSongForStructure(song, true)
  for (const runRules of [parseStructureByRules, serverStruct.parseStructureByRules]) {
    const parsed = runRules(serialized.lyrics, serialized.translation)
    assert.equal(parsed.sections.length, 3)
    assert.deepEqual(parsed.sections.map((s) => [s.code, s.label, s.column]), [
      ['1A-1', 'Aメロ / Verse 1-1', 1],
      ['1A-2', 'Aメロ / Verse 1-2', 1],
      ['2C-1', 'Chorus 2-1', 2],
    ])
    assert.deepEqual(
      parsed.sections.flatMap((s) => s.lines.map((l) => [l.jp, l.cn])),
      [
        ['朝目が覚めて', '清晨醒来'],
        ['おや？何かが違うような', '哎呀？好像有些奇怪'],
        ['平和な日々が', '平静的日子'],
        ['未来へ走れ', '冲向未来'],
      ]
    )
  }
})

test('language.ts: 自动识别中/日/英歌词，中文单字重切清理误标假名并保留全版本歌割与标记', () => {
  const { detectSongLanguage, tokenizeNonJapaneseLine } = langMod
  const { retokenize } = songMod
  const { ensureAssignVersions, createAssignVersion } = versionMod

  assert.equal(detectSongLanguage('【サビ】\n只想沉迷在仅属于你的\n一首恋音☆浪漫曲\n制造心跳加速的回忆'), 'zh')
  assert.equal(detectSongLanguage('[1A]\n新しい季節は青春だ\n走れ未来へ'), 'ja')
  assert.equal(detectSongLanguage('[1A]\nShine bright tonight\nNever let go'), 'en')

  const song = makeSong([
    {
      id: 'sec1', code: '1A', label: 'Verse 1', kind: 'verse', column: 1,
      lines: [
        {
          id: 'l1', code: 'L01',
          tokens: [
            { id: 't1', surface: '制造', reading: 'せいみやつこ', hasKanji: true, assign: ['A'], marks: ['emphasis'] },
            { id: 't2', surface: '回忆', reading: 'かいおく', hasKanji: true, assign: ['B'], marks: ['breath'] },
          ],
        },
      ],
    },
  ])
  const [v1] = ensureAssignVersions(song)
  const v2 = createAssignVersion(song, '第二版', 'clone')
  v2.assignments.t1 = ['C']
  v2.assignments.t2 = ['A']

  const fresh = tokenizeNonJapaneseLine('制造回忆')
  assert.deepEqual(fresh.map((t) => t.surface), ['制', '造', '回', '忆'])
  assert.ok(fresh.every((t) => t.reading === undefined))

  const line = song.sections[0].lines[0]
  retokenize(line, fresh, true, song)
  assert.deepEqual(line.tokens.map((t) => [t.surface, t.reading, t.assign, t.marks]), [
    ['制', undefined, ['A'], undefined],
    ['造', undefined, ['A'], ['emphasis']],
    ['回', undefined, ['B'], undefined],
    ['忆', undefined, ['B'], ['breath']],
  ])
  // Inactive version v2 must also remap cleanly onto all 4 single-char tokens
  assert.deepEqual(
    line.tokens.map((t) => v2.assignments[t.id]),
    [['C'], ['C'], ['A'], ['A']]
  )
  assert.deepEqual(
    line.tokens.map((t) => v1.assignments[t.id]),
    [['A'], ['A'], ['B'], ['B']]
  )
})

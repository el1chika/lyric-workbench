// Synthetic input only. Vite loads the actual frontend modules; no app server or credentials.
import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { createServer } from 'vite'
import { buildStructurePrompt, parseStructureByRules, sanitizeLlmStructure } from '../server/structure.js'

let vite, frontend, song, language
before(async () => {
  vite = await createServer({ configFile: false, server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } })
  frontend = await vite.ssrLoadModule('/src/lib/structure.ts')
  song = await vite.ssrLoadModule('/src/lib/song.ts')
  language = await vite.ssrLoadModule('/src/lib/language.ts')
})
after(async () => vite?.close())

const lines = ({ sections }) => sections.flatMap(s => s.lines)
const both = () => [parseStructureByRules, frontend.parseStructureByRules]
const paired = '[00:00.000]Hello\n[00:00.000]你好'
const repeated = '[00:12.345][00:45.67]Repeat\n[00:20.4]Between'

test('zero and paired translation survive both rule engines, even for one pair', () => {
  for (const parse of both()) {
    assert.deepEqual(lines(parse(paired)), [{ jp: 'Hello', cn: '你好', timestamp: 0 }])
    assert.deepEqual(lines(parse('[00:01]走ろう\n[00:01.00]一起走')), [{ jp: '走ろう', cn: '一起走', timestamp: 1 }])
  }
})

test('same-language, ambiguous, nonadjacent, three-way and manual lines never collapse', () => {
  for (const parse of both()) {
    for (const texts of [['你好', '再见'], ['Hello', 'Hi'], ['Hello', '你好', '再见'], ['Hey', 'Hello世界'], ['歌', '你好']]) {
      const actual = lines(parse(texts.map(s => '[00:02]' + s).join('\n')))
      assert.deepEqual(actual.map(l => [l.jp, l.cn, l.timestamp]), texts.map(s => [s, '', 2]))
    }
    assert.equal(lines(parse('[00:01]Hello\n\n[00:01]你好')).length, 2)
    assert.deepEqual(lines(parse(paired, '手写一\n手写二')), [
      { jp: 'Hello', cn: '手写一', timestamp: 0 }, { jp: '你好', cn: '手写二', timestamp: 0 },
    ])
  }
})

test('metadata and empty time tags are not headings; mixed rows preserve explicit sections and literal text', () => {
  const source = '\ufeff[ti:Demo]\r\n[ar:Test]\r\n[al:Album]\r\n[bpm:121.5]\r\n[by:Editor]\r\n[1A]\r\n[00:00.00]\r\n[00:01.230]Chorus\r\n[00:02.3]\r\n[00:03.99]Hello [00:04.00]\r\nUntimed\r\n[00:04][1C]\r\n[00:05]Next'
  for (const parse of both()) {
    const result = parse(source, '[1A]\n一句\n二句\n三句\n[1C]\n四句')
    assert.deepEqual(result.sections.map(s => s.code), ['1A', '1C'])
    assert.deepEqual(lines(result), [
      { jp: 'Chorus', cn: '一句', timestamp: 1.23 }, { jp: 'Hello [00:04.00]', cn: '二句', timestamp: 3.99 },
      { jp: 'Untimed', cn: '三句' }, { jp: 'Next', cn: '四句', timestamp: 5 },
    ])
    assert.deepEqual(parse('[ti:Demo]\n[00:00.0]\n[00:01.000]').sections, [])
  }
})

test('metadata reader is non-throwing, offset is global in milliseconds and clamps only after pairing', async () => {
  const source = '\ufeff[Ti: Example ]\n[ar: Test ]\n[bpm:121.5]\n[00:00.2]Hello\n[00:00.3]你好\n[01:00.345]Next\n[offset:+500]'
  assert.deepEqual(lines(parseStructureByRules(source)).map(l => l.timestamp), [0, 0, 59.845])
  assert.equal(lines(parseStructureByRules('[offset:-250]\n[00:01]Test'))[0].timestamp, 1.25)
  const { readLrcMetadata, parseLrc } = await import('../server/lrc.js')
  const expected = { title: 'Example', artist: 'Test', bpm: 121.5 }
  assert.deepEqual(readLrcMetadata(source), expected)
  assert.deepEqual(parseLrc(source).metadata, expected)
  assert.deepEqual(readLrcMetadata('[bpm:Infinity]\n' + '[00:01]'.repeat(600) + 'Over'), {})
})

test('multi-label expansion follows time within a block, including manual and timestamped translations', () => {
  for (const parse of both()) {
    const expected = [ ['Repeat', '重复', 12.345], ['Between', '中间', 20.4], ['Repeat', '重复', 45.67] ]
    for (const cn of ['重复\n中间', '[00:12.345][00:45.67]重复\n[00:20.4]中间']) {
      assert.deepEqual(lines(parse(repeated, cn)).map(l => [l.jp, l.cn, l.timestamp]), expected)
    }
    assert.deepEqual(lines(parse('[00:10]First\n[00:05]Second')).map(l => l.jp), ['First', 'Second'])
    assert.deepEqual(lines(parse('[00:01]Alpha\n[00:02]Beta', '[00:02]乙')).map(l => l.cn), ['', '乙'])
  }
})

test('cap expanded lines and text, including local fallback; language detection never throws', () => {
  for (const parse of both()) {
    assert.throws(() => parse('[00:01]'.repeat(501) + 'Hello'), /500/)
    assert.throws(() => parse('[00:01]'.repeat(100) + 'Z'.repeat(501)), /50000/)
    assert.throws(() => parse('[00:01]Hello', '[00:01]'.repeat(501) + '译文'), /500/)
    assert.equal(lines(parse('[00:01]'.repeat(500) + 'x')).length, 500)
  }
  assert.doesNotThrow(() => language.detectSongLanguage('[00:01]'.repeat(501) + 'Hello'))
})

test('language detection uses the original lyric, not tags or the paired translation', () => {
  assert.equal(language.detectSongLanguage('[ti:テスト]\n' + paired), 'en')
  assert.equal(language.detectSongLanguage('[00:01]中文'), 'zh')
  assert.equal(language.detectSongLanguage('[00:01]走ろう\n[00:01]一起走'), 'ja')
})

const ai = texts => ({ sections: [{ code: '1C', kind: 'chorus', label: 'Chorus', column: 2,
  lines: texts.map(jp => ({ jp, cn: 'invented', timestamp: 999 })) }] })

test('AI supplies sections only: repeated lines, translations and timestamps are locked to original positions', () => {
  const source = '[ti:Test]\n' + paired + '\n[00:01.234]Beta\n[00:02]Hello'
  const locked = parseStructureByRules(source)
  const suggestion = sanitizeLlmStructure(ai(['Hello', 'Beta', 'Hello']), locked)
  assert.equal(suggestion.engine, 'llm')
  assert.equal(suggestion.sections[0].code, '1C')
  assert.deepEqual(lines(suggestion), [
    { jp: 'Hello', cn: '你好', timestamp: 0 }, { jp: 'Beta', cn: '', timestamp: 1.234 }, { jp: 'Hello', cn: '', timestamp: 2 },
  ])
  assert.doesNotMatch(buildStructurePrompt(source, '', locked), /\[00:|\[ti:Test\]/)
})

test('AI splits, merges, changes order/text, omissions, extra lines or empty results return original timed rows', () => {
  const locked = parseStructureByRules('[00:01]Alpha\n[00:02]Beta')
  for (const texts of [['AlphaBeta'], ['Al', 'pha', 'Beta'], ['Beta', 'Alpha'], ['Alpha', 'Best'], ['Alpha'], ['Alpha', 'Beta', 'More'], []]) {
    const result = sanitizeLlmStructure(ai(texts), locked)
    assert.equal(result.engine, 'rules')
    assert.deepEqual(lines(result), [{ jp: 'Alpha', cn: '', timestamp: 1 }, { jp: 'Beta', cn: '', timestamp: 2 }])
    assert.match(result.notes, /回退/)
  }
  assert.equal(sanitizeLlmStructure(ai(['AlphaBeta'])).engine, 'llm')
  assert.equal(lines(sanitizeLlmStructure(ai(['AlphaBeta'])))[0].timestamp, undefined)
})

test('direct import and proposal import send only clean lyrics to tokenization and retain distinct timestamps', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, '/api/tokenize')
    const body = JSON.parse(init.body)
    assert.deepEqual(body.lines, ['Repeat', 'Between', 'Repeat'])
    return Response.json({ lines: body.lines.map(surface => [{ surface }]) })
  })
  const direct = await song.importSections(repeated, '重复\n中间', [], 'en')
  const sections = frontend.parseStructureByRules(repeated, '重复\n中间').sections
  const tokens = await frontend.tokenizeProposalLines(sections, null, [], async rows => rows.map(surface => [{ surface }]))
  const preview = frontend.buildSectionsFromProposal(sections, tokens)
  for (const result of [direct, preview]) {
    const saved = JSON.parse(JSON.stringify({ sections: result }))
    assert.deepEqual(lines(saved).map(l => [song.textOf(l), l.translation, l.timestamp]), [
      ['Repeat', '重复', 12.345], ['Between', '中间', 20.4], ['Repeat', '重复', 45.67],
    ])
  }
})

test('existing song uses explicit timestamps, preserves implicit times and keeps assignment and comment IDs', () => {
  const draft = { sections: [{ id: 's', code: '1A', kind: 'verse', label: 'Verse 1', column: 1, lines: [
    { id: 'a', code: 'L01', timestamp: 9, tokens: [{ id: 't', surface: 'Alpha', assign: ['A'] }] },
    { id: 'b', code: 'L02', timestamp: 7.891, tokens: [{ id: 'u', surface: 'Beta' }] },
  ] }], comments: [{ id: 'c', lineId: 'a', tokenIds: ['t'] }], members: [] }
  const proposed = frontend.parseStructureByRules('[00:00]Alpha\nBeta\n[00:08.234]New').sections
  const diff = frontend.analyzeStructureDiff(draft, proposed)
  assert.equal(diff.lineMatches.get('0:2').hasTimestamp, true)
  assert.equal(diff.preservedTimestamps, 1)
  frontend.applyStructureToSong(draft, proposed, new Map())
  assert.deepEqual(lines(draft).map(l => l.timestamp), [0, 7.891, 8.234])
  assert.equal(lines(draft)[0].id, 'a')
  assert.deepEqual(lines(draft)[0].tokens, [{ id: 't', surface: 'Alpha', assign: ['A'] }])
  assert.equal(draft.comments[0].lineId, 'a')
})

test('manual translations prefer exact matches, then unambiguous positional alignment; unsafe leftovers are reported', async () => {
  const { parseLrc } = await import('../server/lrc.js')
  const raw = '[00:01]Uno\n[00:02]Dos'
  const cases = [
    ['Hello\nBye', '[00:10]你好\n[00:20]再见', ['你好', '再见']],
    [raw, '[00:01]译一\n译二', ['译一', '译二']],
    [raw, '[00:01.001]译一\n[00:02.001]译二', ['译一', '译二']],
    [raw, '[00:02]译二\n[00:01]译一', ['译一', '译二']],
    [raw, '[00:02]译二', ['', '译二']],
    [raw, '\n译二', ['', '译二']],
  ]
  for (const [source, translation, expected] of cases) {
    assert.deepEqual(parseLrc(source, translation).rows.map(row => row.cn), expected)
  }
  assert.throws(() => parseLrc(raw, '[00:03]不匹配'), /译文/)
  assert.throws(() => parseLrc(raw, '译一\n译二\n多余'), /译文/)
  assert.throws(() => parseLrc(raw, '[00:02]译二\n无时间'), /译文/)
  assert.throws(() => parseLrc(raw, '[00:01]译一\n[01:30]相差太远'), /译文/)
})

test('a third occurrence inside a multi-label line makes a bilingual-looking pair ambiguous', () => {
  for (const parse of both()) {
    const actual = lines(parse(paired + '\n[00:00][00:05]Stop'))
    assert.deepEqual(actual.map(l => [l.jp, l.timestamp]), [['Hello', 0], ['你好', 0], ['Stop', 0], ['Stop', 5]])
    assert.deepEqual(lines(parse('[00:00][00:05]Hello\n[00:00][00:05]你好')).map(l => [l.jp, l.cn, l.timestamp]),
      [['Hello', '你好', 0], ['Hello', '你好', 5]])
    assert.deepEqual(lines(parse('[00:12:34]Hello')), [{ jp: 'Hello', cn: '', timestamp: 12.34 }])
  }
})

test('timed manual translations lock AI alignment without inventing times for plain originals', async () => {
  const { parseLrc } = await import('../server/lrc.js')
  const source = 'Hello\nBye', translation = '[00:10]你好\n[00:20]再见'
  const prepared = parseLrc(source, translation)
  assert.equal(prepared.hasTiming, true)
  const locked = parseStructureByRules(source, translation, prepared)
  assert.doesNotMatch(buildStructurePrompt(source, translation, locked), /\[00:10\]/)
  assert.deepEqual(lines(sanitizeLlmStructure(ai(['Hello', 'Bye']), locked)), [
    { jp: 'Hello', cn: '你好' }, { jp: 'Bye', cn: '再见' },
  ])
  assert.equal(parseLrc(source, '你好\n再见').hasTiming, false)
})

// node scripts/backup-test.mjs — synthetic fixtures only, no server or filesystem writes.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  backupKind,
  prepareFullBackupRestore,
  prepareSettingsRestore,
  prepareSongImport,
} from '../src/lib/backup.ts'

let seq = 0
const uid = () => 'new-' + ++seq
const member = (id, name) => ({ id, name, color: '#abcdef' })
const project = {
  type: 'lyric-workbench-song', version: 1,
  song: {
    id: 's', groupId: 'g', title: '合唱', subtitle: '测试团', shareToken: 'discard',
    members: [member('a', '甲'), member('b', '乙')],
    sections: [{
      id: 'sec', code: '1A', label: '主歌', kind: 'verse', column: 1,
      lines: [{
        id: 'l', code: 'L01', timestamp: 0, lineBreakAfter: [0],
        tokens: [
          { id: 't', surface: '朝', assign: ['a', 'b'], marks: ['breath'] },
          { id: 'u', surface: '夜', assign: ['ALL'] },
        ],
      }],
    }],
    comments: ['l', 'GLOBAL'].map((lineId, i) => ({
      id: 'c' + i, lineId, tokenIds: i ? [] : ['t'], category: 'word', status: 'open',
      body: '批注', createdAt: '2025-01-01T00:00:00Z',
    })),
  },
  customDict: [
    { surface: '朝', reading: 'あさ' }, { surface: '夜', reading: 'よる' },
    { surface: ' 夜 ', reading: 'よ' },
  ],
}
const library = () => ({
  groups: [{ id: 'g', name: '本地团', members: [member('a', '乙'), member('b', '甲')] }],
  songs: [{ id: 's', title: '旧歌' }], settings: { reviewerName: '测试' },
  customDict: [{ surface: '朝', reading: 'ちょう', note: '保留' }],
})

test('区分单曲、完整、设置和旧版备份，拒绝混合类型及损坏工程', () => {
  assert.equal(backupKind(project), 'song')
  for (const meta of [{}, { type: 'lyric-workbench-backup', version: 1 }])
    assert.equal(backupKind({ ...library(), ...meta }), 'full')
  for (const meta of [{}, { type: 'lyric-workbench-settings', version: 1 }])
    assert.equal(backupKind({ customDict: [], ...meta }), 'settings')
  for (const patch of [{ type: 'unknown' }, { version: 2 }, { song: null }, { settings: {} },
    { songs: [] }, { type: 'lyric-workbench-settings' }, { type: undefined }])
    assert.throws(() => backupKind({ ...project, ...patch }))
})

test('预览取消无副作用，导入重建引用，重复导入不覆盖原数据', () => {
  const db = library()
  const input = structuredClone(project)
  const plan = prepareSongImport(input, db, uid)
  assert.deepEqual(input, project)
  assert.deepEqual(db, library())
  assert.match(plan.message, /新歌.*已有团体/)
  assert.match(plan.message, /新增词条 1 条，跳过重复 2 条/)
  plan.apply(db)
  const song = db.songs[0]
  assert.equal('shareToken' in song, false)
  assert.deepEqual(song.members.map(m => m.id), ['b', 'a'])
  const line = song.sections[0].lines[0]
  assert.deepEqual(line.tokens.map(t => t.assign), [['b', 'a'], ['ALL']])
  assert.deepEqual(line.tokens[0].marks, ['breath'])
  assert.equal(song.comments[0].lineId, line.id)
  assert.deepEqual(song.comments[0].tokenIds, [line.tokens[0].id])
  assert.equal(song.comments[1].lineId, 'GLOBAL')
  prepareSongImport(input, db, uid).apply(db)
  const ids = db.songs.slice(0, 2).flatMap(s => {
    const section = s.sections[0], l = section.lines[0]
    return [s, section, l, ...l.tokens, ...s.comments].map(x => x.id)
  })
  assert.ok(ids.every(id => id.startsWith('new-')))
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(db.customDict, [...library().customDict, project.customDict[1]])
  assert.deepEqual(db.songs.slice(2), library().songs)
  assert.deepEqual(db.settings, library().settings)
  assert.deepEqual(db.groups, library().groups)
})

test('团体缺失、成员冲突或同名均隔离为新团体', () => {
  for (const name of [null, '丙', '甲']) {
    const db = library()
    if (name === null) db.groups = []
    else db.groups[0].members[0].name = name
    const before = structuredClone(db.groups)
    const plan = prepareSongImport(project, db, uid)
    assert.match(plan.message, /新建团体/)
    plan.apply(db)
    const g = db.groups.at(-1), s = db.songs[0]
    assert.deepEqual(db.groups.slice(0, -1), before)
    assert.notEqual(g.id, 'g')
    assert.equal(s.groupId, g.id)
    assert.deepEqual(s.members, g.members)
    assert.notEqual(s.members, g.members)
    assert.deepEqual(s.sections[0].lines[0].tokens[0].assign, g.members.map(m => m.id))
  }
})

test('无效成员、嵌套字段、歌割、批注、重复 ID 和词库均在提交前拒绝', () => {
  const db = library()
  for (const breakData of [
    s => s.members[1].id = 'a', s => s.members[1].id = 'ALL',
    s => s.members[0].color = 'invalid', s => s.title = ' ',
    s => s.comments[0].lineId = 'missing', s => s.comments[0].tokenIds = ['missing'],
    (s, l) => l.tokens[0].assign = ['missing'], (s, l) => l.tokens[0].assign = ['ALL', 'a'],
    (s, l) => l.tokens[0].marks = ['invalid'], (s, l) => l.tokens[1].id = 't',
    (s, l) => l.tokens = {}, (s, l) => l.id = 'GLOBAL',
    (s, l, d) => d[0].reading = null,
  ]) {
    const data = structuredClone(project)
    breakData(data.song, data.song.sections[0].lines[0], data.customDict)
    assert.throws(() => prepareSongImport(data, db, uid))
    assert.deepEqual(db, library())
  }
})

test('确认期间词库或成员变化时不部分写入', () => {
  for (const change of [db => db.customDict.push(project.customDict[1]), db => db.groups.pop()]) {
    const db = library()
    const plan = prepareSongImport(project, db, uid)
    change(db)
    const before = structuredClone(db)
    assert.throws(() => plan.apply(db))
    assert.deepEqual(db, before)
  }
})

test('已删行孤立批注可往返导入并安全重映射，仍拒绝损坏批注', () => {
  const db = library()
  const input = structuredClone(project)
  input.song.comments.push(
    {
      id: 'orphan-1', lineId: 'deleted-line', tokenIds: ['old-deleted-token'],
      category: 'word', status: 'open', body: '旧行批注1', createdAt: '2025-01-02T00:00:00Z',
    },
    {
      id: 'orphan-2', lineId: 'deleted-line',
      category: 'rhythm', status: 'resolved', body: '旧行批注2', createdAt: '2025-01-03T00:00:00Z',
    }
  )
  const snapshot = structuredClone(input)
  const plan = prepareSongImport(input, db, uid)
  assert.deepEqual(input, snapshot)
  assert.match(plan.message, /含 2 条已删行批注/)
  plan.apply(db)

  const imported = db.songs[0]
  const orphans = imported.comments.filter(c => c.lineId.startsWith('ORPHAN:'))
  assert.equal(orphans.length, 2)
  assert.equal(orphans[0].lineId, orphans[1].lineId)
  assert.equal('tokenIds' in orphans[0], false)

  // Re-export and re-import round-trip produces new distinct ORPHAN lineId
  const reexported = { type: 'lyric-workbench-song', version: 1, song: imported }
  const plan2 = prepareSongImport(reexported, db, uid)
  assert.match(plan2.message, /含 2 条已删行批注/)
  plan2.apply(db)
  const orphans2 = db.songs[0].comments.filter(c => c.lineId.startsWith('ORPHAN:'))
  assert.equal(orphans2.length, 2)
  assert.notEqual(orphans2[0].lineId, orphans[0].lineId)

  // Reject genuinely corrupted comments
  const withTwoLines = structuredClone(project)
  withTwoLines.song.sections[0].lines.push({
    id: 'l2', code: 'L02',
    tokens: [{ id: 't2', surface: '光', assign: ['a'] }],
  })
  for (const breakComment of [
    s => s.comments[0].lineId = '   ',
    s => delete s.comments[0].createdAt,
    s => s.comments[0].createdAt = '   ',
    s => s.comments[0].createdAt = 'not-a-date',
    s => s.comments[0].updatedAt = 'bad-date',
    s => s.comments[1].tokenIds = ['t'], // GLOBAL referencing tokenIds
    s => s.comments[0].tokenIds = ['t2'], // existing line referencing another existing line's token
    s => s.comments.push({
      id: 'bad-orphan', lineId: 'deleted-line', tokenIds: ['t'],
      category: 'word', status: 'open', body: '坏批注', createdAt: '2025-01-01T00:00:00Z',
    }), // orphan comment referencing an existing line's token
  ]) {
    const data = structuredClone(withTwoLines)
    breakComment(data.song)
    assert.throws(() => prepareSongImport(data, db, uid))
  }
})

test('prepareFullBackupRestore 深度校验、剥离凭据并拒绝畸形条目', () => {
  const current = {
    version: 1,
    groups: [],
    songs: [],
    customDict: [{ surface: '既存', reading: 'きそん' }],
    settings: { reviewerName: '原审阅者', llm: { endpoint: '', apiKey: '', model: '' } },
  }
  const full = {
    type: 'lyric-workbench-backup',
    version: 1,
    groups: [{
      id: 'g1', name: '团体', createdAt: '2025-01-01T00:00:00Z',
      members: [member('a', '甲'), member('b', '乙')],
    }],
    songs: [{
      ...structuredClone(project.song),
      shareToken: 'must-strip',
      createdAt: '2025-01-01T00:00:00Z',
      updatedAt: '2025-01-02T00:00:00Z',
      comments: [
        ...structuredClone(project.song.comments),
        {
          id: 'orphan', lineId: 'gone-line', tokenIds: ['gone-tok'],
          category: 'other', status: 'open', body: '已删行', createdAt: '2025-01-03T00:00:00Z',
        },
      ],
    }],
    customDict: [{ surface: '朝', reading: 'あさ' }],
    settings: {
      reviewerName: '新审阅者',
      llm: {
        endpoint: ' https://api.example.com/v1 ',
        model: 'gpt-test',
        apiKey: 'secret-key',
        hasApiKey: true,
        hasStoredKey: true,
        clearApiKey: true,
      },
    },
  }
  const before = structuredClone(full)
  const plan = prepareFullBackupRestore(full, current)
  assert.deepEqual(full, before)
  assert.match(plan.message, /1 个团体、1 首歌曲/)
  assert.match(plan.message, /恢复 1 条词库/)
  assert.equal('shareToken' in plan.songs[0], false)
  assert.equal('tokenIds' in plan.songs[0].comments[2], false)
  assert.deepEqual(plan.settings, {
    reviewerName: '新审阅者',
    llm: { endpoint: 'https://api.example.com/v1', model: 'gpt-test' },
  })
  assert.equal('apiKey' in plan.settings.llm, false)

  // Omitting customDict preserves current count message
  const noDict = structuredClone(full)
  delete noDict.customDict
  const planNoDict = prepareFullBackupRestore(noDict, current)
  assert.equal(planNoDict.customDict, undefined)
  assert.match(planNoDict.message, /保留当前 1 条词库/)

  // Reject malformed entries
  for (const mutate of [
    d => d.groups.push(null),
    d => d.songs.push(null),
    d => d.groups.push(structuredClone(d.groups[0])),
    d => d.songs.push(structuredClone(d.songs[0])),
    d => d.groups[0].members[0].id = 'ALL',
    d => delete d.songs[0].createdAt,
    d => d.songs[0].comments[0].createdAt = 'invalid-date',
    d => d.songs[0].comments[2].tokenIds = ['t'], // orphan referencing live token
    d => d.settings = null,
    d => d.settings.llm = null,
    d => d.customDict = [null],
  ]) {
    const broken = structuredClone(full)
    mutate(broken)
    assert.throws(() => prepareFullBackupRestore(broken, current))
  }
  assert.throws(() => prepareFullBackupRestore(project, current))
})

test('prepareSettingsRestore 剥离 API Key 并拒绝混合或畸形数据', () => {
  const input = {
    type: 'lyric-workbench-settings',
    version: 1,
    customDict: [{ surface: '星', reading: 'ほし' }],
    settings: {
      reviewerName: '审阅员',
      llm: {
        endpoint: '  https://llm.example.com  ',
        model: 'model-x',
        apiKey: 'should-drop',
        hasApiKey: true,
        clearApiKey: true,
      },
    },
  }
  const before = structuredClone(input)
  const plan = prepareSettingsRestore(input)
  assert.deepEqual(input, before)
  assert.deepEqual(plan.customDict, [{ surface: '星', reading: 'ほし' }])
  assert.deepEqual(plan.settings, {
    reviewerName: '审阅员',
    llm: { endpoint: 'https://llm.example.com', model: 'model-x' },
  })
  assert.match(plan.message, /恢复 1 条词库/)
  assert.match(plan.message, /不会影响现有歌曲/)

  for (const bad of [
    {},
    { type: 'lyric-workbench-backup', version: 1, groups: [], songs: [] },
    { type: 'lyric-workbench-settings', version: 1, settings: null },
    { type: 'lyric-workbench-settings', version: 1, settings: { llm: { endpoint: 123, model: 'm' } } },
    { type: 'lyric-workbench-settings', version: 1, customDict: [null] },
    { type: 'lyric-workbench-settings', version: 1, customDict: [{ surface: ' ', reading: 'a' }] },
    { type: 'lyric-workbench-settings', version: 1, customDict: [], songs: [] },
  ]) {
    assert.throws(() => prepareSettingsRestore(bad))
  }
})

test('多版本歌割、定向成员批注、order 往返重映射并剥离 audioTracks 与 GroupPreset.llm', () => {
  const db = library()
  const richProject = structuredClone(project)
  richProject.song.order = 3
  richProject.song.audioTracks = [
    {
      id: 'trk-1', label: 'Demo', filename: 'demo.mp3', bitrateKbps: 256,
      sizeBytes: 1024, isDefault: true, uploadedAt: '2025-01-01T00:00:00Z',
    },
  ]
  richProject.song.assignVersions = [
    {
      id: 'ver-1', name: '原版',
      assignments: { t: ['a', 'b'], u: ['ALL'] },
      marks: { t: ['breath'] },
      createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-01T00:00:00Z',
    },
    {
      id: 'ver-2', name: '代役版',
      assignments: { t: ['b'] },
      marks: { u: ['sustain'] },
      createdAt: '2025-01-02T00:00:00Z', updatedAt: '2025-01-02T00:00:00Z',
    },
  ]
  richProject.song.activeAssignVersionId = 'ver-2'
  richProject.song.comments[0].targetMemberIds = ['a']
  richProject.song.comments[0].authorUserId = 'usr-old'
  richProject.song.comments[0].assignVersionId = 'ver-1'

  const plan = prepareSongImport(richProject, db, uid)
  plan.apply(db)
  const imported = db.songs[0]
  assert.equal('audioTracks' in imported, false)
  assert.equal(imported.order, 3)
  assert.equal(imported.assignVersions.length, 2)
  assert.equal('authorUserId' in imported.comments[0], false)

  // Local group 'g' swapped member IDs: 甲 -> b, 乙 -> a
  const [newT, newU] = imported.sections[0].lines[0].tokens
  const [newV1, newV2] = imported.assignVersions
  assert.notEqual(newV1.id, 'ver-1')
  assert.equal(imported.activeAssignVersionId, newV2.id)
  assert.deepEqual(newV1.assignments[newT.id], ['b', 'a'])
  assert.deepEqual(newV1.assignments[newU.id], ['ALL'])
  assert.deepEqual(newV1.marks[newT.id], ['breath'])
  assert.deepEqual(newV2.assignments[newT.id], ['a'])
  assert.deepEqual(newV2.marks[newU.id], ['sustain'])
  assert.deepEqual(imported.comments[0].targetMemberIds, ['b'])
  assert.equal(imported.comments[0].assignVersionId, newV1.id)

  // Full backup strips GroupPreset.llm and Song.audioTracks while keeping assignVersions / targetMemberIds / order
  const full = {
    type: 'lyric-workbench-backup',
    version: 1,
    groups: [{
      id: 'g1', name: '团体', createdAt: '2025-01-01T00:00:00Z',
      members: [member('a', '甲'), member('b', '乙')],
      llm: { endpoint: 'https://secret.example/v1', model: 'm1', hasApiKey: true, hasStoredKey: true },
    }],
    songs: [{
      ...structuredClone(richProject.song),
      createdAt: '2025-01-01T00:00:00Z',
      updatedAt: '2025-01-02T00:00:00Z',
    }],
  }
  const restored = prepareFullBackupRestore(full, {
    version: 1, groups: [], songs: [], customDict: [],
    settings: { reviewerName: '', llm: { endpoint: '', apiKey: '', model: '' } },
  })
  assert.equal('llm' in restored.groups[0], false)
  assert.equal('audioTracks' in restored.songs[0], false)
  assert.equal(restored.songs[0].order, 3)
  assert.equal(restored.songs[0].activeAssignVersionId, 'ver-2')
  assert.deepEqual(restored.songs[0].comments[0].targetMemberIds, ['a'])

  // Reject malformed assignVersions & targetMemberIds
  for (const mutate of [
    s => s.activeAssignVersionId = 'missing-ver',
    s => s.assignVersions[1].id = 'ver-1',
    s => s.assignVersions[0].assignments = { 'bad-token': ['a'] },
    s => s.assignVersions[0].assignments = { t: ['missing-member'] },
    s => s.assignVersions[0].assignments = { t: ['ALL', 'a'] },
    s => s.assignVersions[0].marks = { 'bad-token': ['breath'] },
    s => s.comments[0].targetMemberIds = ['missing-member'],
    s => s.comments[0].targetMemberIds = ['ALL'],
  ]) {
    const broken = structuredClone(richProject)
    mutate(broken.song)
    assert.throws(() => prepareSongImport(broken, db, uid))
  }
})

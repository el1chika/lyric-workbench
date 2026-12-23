import type { AssignVersion, CustomDictEntry, GroupPreset, Member, Song, SongLanguage, VocalMark, WorkbenchDB } from '../types'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function backupKind(data: unknown) {
  check(record(data), '备份文件格式无法识别')
  const { type, version, groups, songs, settings, customDict } = data
  if (type !== undefined) check(version === 1, '不支持此备份版本')
  if (customDict !== undefined) check(Array.isArray(customDict), '词库格式错误')
  // A broken project must never fall through to a destructive restore.
  if (type === 'lyric-workbench-song' || 'song' in data) {
    check(type === 'lyric-workbench-song' && record(data.song) &&
      groups === undefined && songs === undefined && settings === undefined, '单曲工程格式错误')
    return 'song'
  }
  if (settings !== undefined) check(record(settings), '设置格式错误')
  if (type === 'lyric-workbench-backup' || groups !== undefined || songs !== undefined) {
    check((type === undefined || type === 'lyric-workbench-backup') &&
      Array.isArray(groups) && Array.isArray(songs), '完整备份格式错误')
    return 'full'
  }
  check((type === undefined || type === 'lyric-workbench-settings') &&
    (settings !== undefined || Array.isArray(customDict)), '备份文件格式无法识别')
  return 'settings'
}

// Project only known fields, including on nested objects. No imported credentials.
type Reader<T> = (value: unknown, path: string) => T
function fields<T>(schema: { [K in keyof T]-?: Reader<T[K]> }): Reader<T> {
  return (value, path) => {
    check(record(value), path + ' 应为对象')
    const result = {} as T
    for (const key in schema) {
      const item = schema[key](value[key], path + '.' + key)
      if (item !== undefined) result[key] = item
    }
    return result
  }
}
function list<T>(read: Reader<T>): Reader<T[]> {
  return (value, path) => {
    check(Array.isArray(value), path + ' 应为数组')
    return Array.from(value, (v, i) => read(v, path + '[' + i + ']'))
  }
}
function recordOf<T>(read: Reader<T>): Reader<Record<string, T>> {
  return (value, path) => {
    check(record(value), path + ' 应为对象')
    const out: Record<string, T> = {}
    for (const [k, v] of Object.entries(value)) {
      check(k.trim(), path + ' 键不能为空')
      out[k] = read(v, path + '.' + k)
    }
    return out
  }
}
function optional<T>(read: Reader<T>): Reader<T | undefined> {
  return (value, path) => value === undefined ? undefined : read(value, path)
}
function oneOf<const T extends string | number>(...choices: T[]): Reader<T> {
  return (value, path) => {
    check(choices.includes(value as T), path + ' 取值无效')
    return value as T
  }
}
const text: Reader<string> = (v, p) => {
  check(typeof v === 'string', p + ' 应为文本')
  return v
}
const required: Reader<string> = (v, p) => {
  const s = text(v, p)
  check(s.trim(), p + ' 不能为空')
  return s
}
const validDate: Reader<string> = (v, p) => {
  const s = required(v, p)
  check(Number.isFinite(Date.parse(s)), p + ' 时间无效')
  return s
}
const number: Reader<number> = (v, p) => {
  check(typeof v === 'number' && Number.isFinite(v) && v >= 0, p + ' 数值无效')
  return v
}
const flag = optional((v, p) => {
  check(typeof v === 'boolean', p + ' 应为布尔值')
  return v
})
const optText = optional(text)
const readDict = list(fields<CustomDictEntry>({ surface: required, reading: required, note: optText }))
const readMembers = list(fields<Member>({
  id: required, name: required, shortName: optText,
  color(v, p) {
    const color = text(v, p)
    check(/^#[0-9a-f]{6}$/i.test(color), p + ' 颜色无效')
    return color
  },
}))
const readGroup = fields<Omit<GroupPreset, 'llm'>>({
  id: required, name: required, description: optText, createdAt: required, members: readMembers,
})
const readMarks = list(oneOf<VocalMark>('breath', 'break', 'sustain', 'emphasis', 'whisper'))
const readAssignVersions = list(fields<AssignVersion>({
  id: required,
  name: required,
  assignments: recordOf(list(required)),
  marks: recordOf(readMarks),
  createdAt: validDate,
  updatedAt: validDate,
}))
const songFields = {
  id: required, groupId: required, title: required, subtitle: optText, version: optText,
  language: optional(oneOf<SongLanguage>('ja', 'zh', 'en')),
  bpm: optional(number), musicalKey: optText, notes: optText, order: optional(number),
  members: readMembers,
  sections: list(fields<Song['sections'][number]>({
    id: required, code: text, label: text, column: optional(oneOf(1, 2, 3)),
    kind: oneOf('verse', 'prechorus', 'chorus', 'bridge', 'outro', 'other'),
    lines: list(fields({
      id: required, code: text, translation: optText, timestamp: optional(number),
      gapBefore: flag, isEnglish: flag, lineBreakAfter: optional(list(number)),
      tokens: list(fields({
        id: required, surface: text, reading: optText, romaji: optText, hasKanji: flag,
        marks: optional(readMarks),
        assign: optional(list(required)), breakAfter: flag,
      })),
    })),
  })),
  comments: list(fields<Song['comments'][number]>({
    id: required, lineId: required, tokenIds: optional(list(required)), quote: optText,
    category: oneOf('vocal', 'word', 'rhythm', 'mix', 'assign', 'other'),
    status: oneOf('open', 'modified', 'resolved'), suggestion: optText, body: text,
    timestamp: optional(number), author: optText, authorUserId: optText,
    targetMemberIds: optional(list(required)), assignVersionId: optText,
    createdAt: validDate, updatedAt: optional(validDate),
  })),
  assignVersions: optional(readAssignVersions),
  activeAssignVersionId: optional(required),
}
const readSongProject = fields(songFields)
const readFullSong = fields<Omit<Song, 'shareToken' | 'audioTracks'>>({ ...songFields, createdAt: required, updatedAt: required })

export type RestoreSettings = {
  reviewerName?: string
  llm?: { endpoint: string; model: string }
}
export type SettingsRestore = { message: string; customDict?: CustomDictEntry[]; settings?: RestoreSettings }
export type FullBackupRestore = SettingsRestore & { groups: GroupPreset[]; songs: Song[] }

const restoreFields = {
  customDict: optional(readDict),
  settings: optional(fields<RestoreSettings>({
    reviewerName: optText,
    llm: optional(fields({ endpoint: (v, p) => text(v, p).trim(), model: text })),
  })),
}
const readSettingsRestore = fields(restoreFields)
const readFullRestore = fields({ ...restoreFields, groups: list(readGroup), songs: list(readFullSong) })

function uniqueIds(rows: { id: string }[], label: string, reserved?: string) {
  const ids = new Set(rows.map(row => row.id))
  check(ids.size === rows.length && (reserved === undefined || !ids.has(reserved)), label + ' ID 重复或使用了保留名称')
  return ids
}

function validateSong(song: Song) {
  const memberIds = uniqueIds(song.members, '成员', 'ALL')
  uniqueIds(song.sections, '段落')
  uniqueIds(song.comments, '批注')
  const rows = song.sections.flatMap(section => section.lines)
  const lines = uniqueIds(rows, '歌词行', 'GLOBAL')
  const tokens = new Map<string, string>()
  for (const line of rows) {
    check(!line.lineBreakAfter?.some(i => !Number.isInteger(i) || i >= line.tokens.length), '换行位置无效')
    for (const token of line.tokens) {
      check(!tokens.has(token.id), '歌词词元 ID 重复')
      tokens.set(token.id, line.id)
      const ids = new Set(token.assign)
      check(!ids.has('ALL') || ids.size === 1, '合唱不能混用个人歌割')
      check([...ids].every(id => id === 'ALL' || memberIds.has(id)), '歌割引用了不存在的成员')
    }
  }
  let orphanCount = 0
  for (const c of song.comments) {
    if (c.targetMemberIds?.length) {
      check(c.targetMemberIds.every(id => id !== 'ALL' && memberIds.has(id)), '批注目标成员不存在')
      c.targetMemberIds = [...new Set(c.targetMemberIds)]
    } else if (c.targetMemberIds) {
      delete c.targetMemberIds
    }
    if (c.lineId === 'GLOBAL') {
      check(!c.tokenIds?.length, '全曲批注不能引用词元')
    } else if (lines.has(c.lineId)) {
      check(!c.tokenIds?.some(id => tokens.get(id) !== c.lineId), '批注引用的词元不在对应歌词行')
    } else {
      check(!c.tokenIds?.some(id => tokens.has(id)), '已删行批注不能引用现有歌词的词元')
      delete c.tokenIds
      orphanCount++
    }
  }
  if (song.assignVersions) {
    const versionIds = uniqueIds(song.assignVersions, '歌割版本')
    if (song.activeAssignVersionId !== undefined) {
      check(versionIds.has(song.activeAssignVersionId), '默认歌割版本不存在')
    }
    for (const v of song.assignVersions) {
      for (const [tid, assign] of Object.entries(v.assignments)) {
        check(tokens.has(tid), '歌割版本引用了不存在的词元')
        const ids = new Set(assign)
        check(!ids.has('ALL') || ids.size === 1, '合唱不能混用个人歌割')
        check([...ids].every(id => id === 'ALL' || memberIds.has(id)), '歌割版本引用了不存在的成员')
      }
      for (const tid of Object.keys(v.marks)) {
        check(tokens.has(tid), '歌割版本记号引用了不存在的词元')
      }
    }
  } else if (song.activeAssignVersionId !== undefined) {
    delete song.activeAssignVersionId
  }
  return { lines, orphanCount }
}

export function prepareFullBackupRestore(data: unknown, current: WorkbenchDB): FullBackupRestore {
  check(backupKind(data) === 'full', '请选择完整备份')
  const plan = readFullRestore(data, '备份')
  uniqueIds(plan.groups, '团体')
  uniqueIds(plan.songs, '歌曲')
  for (const group of plan.groups) uniqueIds(group.members, '团体成员', 'ALL')
  for (const song of plan.songs) validateSong(song)
  const dict = plan.customDict === undefined ? `保留当前 ${current.customDict.length} 条词库` : `恢复 ${plan.customDict.length} 条词库`
  return { ...plan, message: `将用备份替换当前团体和歌曲（${plan.groups.length} 个团体、${plan.songs.length} 首歌曲），${dict}。\n服务器已保存的 API Key 将保留。\n确认恢复？` }
}

export function prepareSettingsRestore(data: unknown): SettingsRestore {
  check(backupKind(data) === 'settings', '请选择设置备份')
  const plan = readSettingsRestore(data, '备份')
  const dict = plan.customDict === undefined ? '保留现有词库' : `恢复 ${plan.customDict.length} 条词库`
  return { ...plan, message: `将用备份恢复设置，${dict}，不会影响现有歌曲。\n服务器已保存的 API Key 将保留。\n确认恢复？` }
}

function matchMembers(group: GroupPreset, members: Member[]) {
  if (group.members.length !== members.length) return
  const byName = new Map(group.members.map(m => [m.name.trim(), m.id]))
  if (byName.size !== members.length || new Set(group.members.map(m => m.id)).size !== members.length) return
  const mapping = new Map<string, string>()
  for (const m of members) {
    const id = byName.get(m.name.trim())
    if (!id || id === 'ALL') return
    mapping.set(m.id, id)
    byName.delete(m.name.trim())
  }
  return mapping
}

export function prepareSongImport(data: unknown, db: WorkbenchDB, uid: () => string) {
  check(record(data) && backupKind(data) === 'song', '请选择单曲工程')
  const source = readSongProject(data.song, 'song')
  const dict = readDict(data.customDict ?? [], 'customDict')
  const time = new Date().toISOString()
  const song: Song = { ...source, id: uid(), createdAt: time, updatedAt: time }
  const { orphanCount } = validateSong(song)
  const existing = db.groups.find(g => g.id === song.groupId)
  const mapping = existing && matchMembers(existing, song.members)
  const members = new Map<string, string>()
  for (const m of song.members) {
    const id = mapping?.get(m.id) ?? uid()
    members.set(m.id, id)
    m.id = id
  }
  const newGroup: GroupPreset | undefined = mapping ? undefined : {
    id: uid(), name: (song.subtitle?.trim() || song.title) + '（导入）',
    members: structuredClone(song.members), createdAt: time,
  }
  if (newGroup) song.groupId = newGroup.id

  const lines = new Map<string, string>()
  const tokens = new Map<string, string>()
  for (const section of song.sections) {
    section.id = uid()
    for (const line of section.lines) {
      const oldLineId = line.id
      line.id = uid()
      lines.set(oldLineId, line.id)
      for (const t of line.tokens) {
        const oldTokenId = t.id
        t.id = uid()
        tokens.set(oldTokenId, t.id)
        if (t.assign) t.assign = [...new Set(t.assign)].map(id => id === 'ALL' ? id : members.get(id)!)
      }
    }
  }
  const versionIds = new Map<string, string>()
  if (song.assignVersions) {
    for (const v of song.assignVersions) {
      const oldVid = v.id
      v.id = uid()
      versionIds.set(oldVid, v.id)
      const nextAssign: Record<string, string[]> = {}
      for (const [oldTid, mids] of Object.entries(v.assignments)) {
        const newTid = tokens.get(oldTid)
        if (!newTid || !mids.length) continue
        nextAssign[newTid] = [...new Set(mids)].map(id => id === 'ALL' ? id : members.get(id)!)
      }
      v.assignments = nextAssign
      const nextMarks: AssignVersion['marks'] = {}
      for (const [oldTid, mlist] of Object.entries(v.marks)) {
        const newTid = tokens.get(oldTid)
        if (!newTid || !mlist.length) continue
        nextMarks[newTid] = [...new Set(mlist)]
      }
      v.marks = nextMarks
    }
    if (song.activeAssignVersionId) {
      song.activeAssignVersionId = versionIds.get(song.activeAssignVersionId) ?? song.assignVersions[0]?.id
    }
  }
  const orphans = new Map<string, string>()
  for (const c of song.comments) {
    c.id = uid()
    delete c.authorUserId
    if (c.targetMemberIds?.length) {
      c.targetMemberIds = [...new Set(c.targetMemberIds)].map(id => members.get(id)!)
    }
    if (c.assignVersionId) {
      const mappedVid = versionIds.get(c.assignVersionId)
      if (mappedVid) c.assignVersionId = mappedVid
      else delete c.assignVersionId
    }
    if (c.lineId === 'GLOBAL') continue
    const line = lines.get(c.lineId)
    if (line) {
      c.lineId = line
      if (c.tokenIds) c.tokenIds = c.tokenIds.map(id => tokens.get(id)!)
    } else {
      if (!orphans.has(c.lineId)) orphans.set(c.lineId, 'ORPHAN:' + uid())
      c.lineId = orphans.get(c.lineId)!
    }
  }
  const seen = new Set(db.customDict.map(e => e.surface.trim()))
  const additions = dict.filter(e => {
    e.surface = e.surface.trim()
    if (seen.has(e.surface)) return false
    seen.add(e.surface)
    return true
  })
  const groupLabel = newGroup ? '新建团体「' + newGroup.name + '」' : '使用已有团体「' + existing!.name + '」'
  const message = [
    '将《' + song.title + '》导入为新歌，' + groupLabel + '。',
    song.members.length + ' 位成员，' + lines.size + ' 行歌词，' + song.comments.length + ' 条批注' +
      (orphanCount ? `（含 ${orphanCount} 条已删行批注）` : '') + '。',
    '新增词条 ' + additions.length + ' 条，跳过重复 ' + (dict.length - additions.length) + ' 条。',
    '保留现有歌曲、词库和设置，不继承分享链接。确认导入？',
  ].join('\n')
  function apply(draft: WorkbenchDB) {
    check(!draft.songs.some(s => s.id === song.id), '歌曲 ID 冲突，请重新导入')
    const current = draft.groups.find(g => g.id === song.groupId)
    if (newGroup) check(!current, '团体 ID 冲突，请重新导入')
    else {
      const matched = current && matchMembers(current, song.members)
      check(matched && song.members.every(m => matched.get(m.id) === m.id), '团体成员已变化，请重新导入')
    }
    const surfaces = new Set(draft.customDict.map(e => e.surface.trim()))
    check(!additions.some(e => surfaces.has(e.surface)), '词库已变化，请重新导入')
    if (newGroup) draft.groups.push(newGroup)
    draft.songs.unshift(song)
    for (const entry of additions) draft.customDict.push(entry)
  }
  return { song, message, apply }
}

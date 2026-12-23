import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { writeAtomic } from './secrets.js'

const MAX_SNAPSHOTS = 120
const COALESCE_MS = 180_000
const DEFAULT_VERSION_ID = 'default'
const DEFAULT_VERSION_NAME = '默认版本'
const SNAPSHOT_KINDS = new Set(['auto', 'manual', 'restore', 'baseline'])
const safeSongId = /^[A-Za-z0-9._-]{1,100}$/
const reservedFilename = /^(?:h_[0-9a-f]{64}$|(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$))/i
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const fail = (status, message) => Object.assign(new Error(message), { status, publicMessage: message })
const isRecord = (value) => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value))
const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')
const tokensOf = (song) => song.sections.flatMap(({ lines }) => lines.flatMap(({ tokens }) => tokens))

export function normalizeAssignments(value) {
  return Object.fromEntries(Object.entries(value ?? {}).flatMap(([id, members]) =>
    isStringList(members) && members.length ? [[id, [...new Set(members)]]] : []))
}

function canonicalAssignments(value) {
  const normalized = normalizeAssignments(value)
  return JSON.stringify(Object.fromEntries(Object.keys(normalized).sort().map((id) => [id, normalized[id].sort()])))
}

export const hashAssignments = (value) => sha256(canonicalAssignments(value))
export const sameAssignments = (a, b) => canonicalAssignments(a) === canonicalAssignments(b)

export function extractSongVersionMap(song) {
  const live = () => normalizeAssignments(Object.fromEntries(tokensOf(song).map(({ id, assign }) => [id, assign])))
  if (!song.assignVersions?.length) {
    return new Map([[DEFAULT_VERSION_ID, {
      id: DEFAULT_VERSION_ID, name: DEFAULT_VERSION_NAME, assignments: live(), updatedAt: song.updatedAt,
    }]])
  }
  return new Map(song.assignVersions.map(({ id, name, assignments, updatedAt }) => [id, {
    id, name, assignments: id === song.activeAssignVersionId ? live() : normalizeAssignments(assignments), updatedAt,
  }]))
}

export function diffSummary(before, after) {
  let added = 0, updated = 0, cleared = 0
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!Object.hasOwn(before, id)) added++
    else if (!Object.hasOwn(after, id)) cleared++
    else if (JSON.stringify([...before[id]].sort()) !== JSON.stringify([...after[id]].sort())) updated++
  }
  const changedCount = added + updated + cleared
  return { changedCount, added, updated, cleared, summary: `修改了 ${changedCount} 处歌割（新增 ${added}、调整 ${updated}、清除 ${cleared}）` }
}

function collectTokenSurfaces(song, ...assignmentMaps) {
  const wanted = new Set(assignmentMaps.flatMap((map) => Object.keys(map)))
  return Object.fromEntries(tokensOf(song).filter(({ id }) => wanted.has(id)).map(({ id, surface }) => [id, surface]))
}

const compareNewest = (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt)
function historyTimestamp(snapshots) {
  // Keep consecutive writes (including the baseline of a save) ordered within one millisecond.
  return new Date(Math.max(Date.now(), ...snapshots.map((snapshot) => Date.parse(snapshot.updatedAt) + 1))).toISOString()
}

function prune(snapshots) {
  if (snapshots.length <= MAX_SNAPSHOTS) return snapshots
  const newest = snapshots.sort(compareNewest)
  const manual = newest.filter(({ kind }) => kind === 'manual').slice(0, MAX_SNAPSHOTS)
  return [...manual, ...newest.filter(({ kind }) => kind !== 'manual').slice(0, MAX_SNAPSHOTS - manual.length)]
    .sort(compareNewest)
}

function versionsSnapshots(snapshots, versionId) {
  return snapshots.filter(({ assignVersionId }) => assignVersionId === versionId).sort(compareNewest)
}

const authorId = (actor) => actor?.id === 'local_admin' ? undefined : actor?.id
function appendSnapshot(snapshots, song, version, kind, actor, details = {}) {
  const timestamp = historyTimestamp(snapshots)
  const snapshot = {
    id: randomUUID(), songId: song.id, assignVersionId: version.id, assignVersionName: version.name, kind,
    authorName: actor?.displayName ?? '系统记录', authorUserId: authorId(actor), authorRole: actor?.role,
    assignments: version.assignments, tokenSurfaces: collectTokenSurfaces(song, version.assignments),
    ...details, createdAt: timestamp, updatedAt: timestamp,
  }
  snapshots.push(snapshot)
  return snapshot
}

function ensureBaseline(snapshots, previousSong, version, before) {
  const latest = versionsSnapshots(snapshots, version.id)[0]
  if (!latest || !sameAssignments(latest.assignments, before)) {
    appendSnapshot(snapshots, previousSong, { ...version, assignments: before }, 'baseline', undefined, { label: '变更前状态' })
  }
}

function validSnapshot(snapshot) {
  return isRecord(snapshot) && ['id', 'songId', 'assignVersionId', 'assignVersionName', 'authorName'].every((key) => typeof snapshot[key] === 'string') &&
    SNAPSHOT_KINDS.has(snapshot.kind) && [snapshot.createdAt, snapshot.updatedAt].every((value) =>
      typeof value === 'string' && Number.isFinite(Date.parse(value))) &&
    isRecord(snapshot.assignments) && Object.values(snapshot.assignments).every(isStringList)
}

export function createAssignHistoryStore(dataDir) {
  const historyDir = path.resolve(dataDir, 'assign-history')

  function filePath(filename) {
    const file = path.resolve(historyDir, filename)
    if (path.dirname(file) !== historyDir) throw new Error('Invalid assignment history path')
    return file
  }

  function checkDirectory() {
    if (!fs.lstatSync(historyDir).isDirectory()) throw new Error('Invalid assignment history directory')
  }

  function read(file, allowCorrupt = false) {
    let raw
    try {
      checkDirectory()
      if (!fs.lstatSync(file).isFile()) throw new Error('Invalid assignment history file')
      raw = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    let value
    try { value = JSON.parse(raw) } catch { /* Handled with the same policy as an invalid schema. */ }
    if (value?.version !== 1 || !Array.isArray(value.snapshots) || !value.snapshots.every(validSnapshot)) {
      if (allowCorrupt) return []
      throw new Error('Invalid assignment history format')
    }
    return value.snapshots
  }

  function load(songId, allowCorrupt = false) {
    const hashedFile = filePath(`h_${sha256(songId)}.json`)
    const hashed = read(hashedFile, allowCorrupt)
    if (hashed) {
      if (!hashed.every((snapshot) => snapshot.songId === songId)) throw new Error('Invalid assignment history owner')
      return { file: hashedFile, snapshots: hashed }
    }
    if (safeSongId.test(songId) && songId !== '.' && songId !== '..' && !reservedFilename.test(songId)) {
      const directFile = filePath(`${songId}.json`)
      const direct = read(directFile, allowCorrupt) ?? []
      // Case-insensitive filesystems can map distinct song IDs to the same filename.
      if (direct.every((snapshot) => snapshot.songId === songId)) return { file: directFile, snapshots: direct }
    }
    return { file: hashedFile, snapshots: [] }
  }

  function save(file, snapshots) {
    if (!snapshots.length) {
      fs.rmSync(file, { force: true })
      return
    }
    fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 })
    checkDirectory()
    writeAtomic(file, JSON.stringify({ version: 1, snapshots: prune(snapshots) }))
  }

  function listHistory(songId, versionId) {
    const { snapshots } = load(songId)
    return versionId === undefined ? snapshots.sort(compareNewest) : versionsSnapshots(snapshots, versionId)
  }

  function recordAutoDiffForSong(prevSong, nextSong, actor) {
    const previous = extractSongVersionMap(prevSong)
    const next = extractSongVersionMap(nextSong)
    const primary = next.get(nextSong.activeAssignVersionId) ?? next.values().next().value
    const legacy = !prevSong.assignVersions?.length && !next.has(DEFAULT_VERSION_ID) ? previous.get(DEFAULT_VERSION_ID) : undefined
    const changes = []
    for (const version of next.values()) {
      const before = (previous.get(version.id) ?? (version === primary ? legacy : undefined))?.assignments ?? {}
      const diff = diffSummary(before, version.assignments)
      if (diff.changedCount) changes.push({ version, before, diff })
    }
    if (!changes.length) return
    const { file, snapshots } = load(nextSong.id)
    for (const { version, before, diff } of changes) {
      ensureBaseline(snapshots, prevSong, version, before)
      const [latest, prior] = versionsSnapshots(snapshots, version.id)
      const surfaces = {
        ...collectTokenSurfaces(prevSong, before, version.assignments),
        ...collectTokenSurfaces(nextSong, before, version.assignments),
      }
      if (latest?.kind === 'auto' && latest.authorUserId === authorId(actor) && Date.now() - Date.parse(latest.updatedAt) <= COALESCE_MS) {
        if (prior && sameAssignments(prior.assignments, version.assignments)) {
          snapshots.splice(snapshots.indexOf(latest), 1)
          continue
        }
        const base = prior?.assignments ?? before
        const tokenSurfaces = { ...latest.tokenSurfaces, ...surfaces, ...collectTokenSurfaces(nextSong, base) }
        const relevant = new Set([...Object.keys(base), ...Object.keys(version.assignments)])
        Object.assign(latest, {
          assignments: version.assignments, assignVersionName: version.name,
          summary: diffSummary(base, version.assignments).summary, updatedAt: historyTimestamp(snapshots),
          tokenSurfaces: Object.fromEntries(Object.entries(tokenSurfaces).filter(([id]) => relevant.has(id))),
        })
      } else {
        appendSnapshot(snapshots, nextSong, version, 'auto', actor, { summary: diff.summary, tokenSurfaces: surfaces })
      }
    }
    save(file, snapshots)
  }

  function recordMemberAssignmentSave(prevSong, nextSong, versionId, actor, note) {
    const before = extractSongVersionMap(prevSong).get(versionId)?.assignments ?? {}
    const version = extractSongVersionMap(nextSong).get(versionId)
    const { changedCount, summary } = diffSummary(before, version.assignments)
    if (!changedCount) return { changedCount, snapshot: undefined }
    const { file, snapshots } = load(nextSong.id)
    ensureBaseline(snapshots, prevSong, version, before)
    const snapshot = appendSnapshot(snapshots, nextSong, version, 'auto', actor, {
      label: note?.trim() || undefined, summary, tokenSurfaces: collectTokenSurfaces(nextSong, before, version.assignments),
    })
    save(file, snapshots)
    return { changedCount, snapshot }
  }

  function createManualSnapshot(song, versionId, label, actor) {
    if (typeof label !== 'string' || !label.trim() || label.trim().length > 120) throw fail(400, 'Invalid snapshot label')
    const versions = extractSongVersionMap(song)
    const version = versionId === undefined ?
      versions.get(song.activeAssignVersionId) ?? versions.values().next().value : versions.get(versionId)
    if (!version) throw fail(404, 'Assignment version not found')
    const { file, snapshots } = load(song.id)
    const snapshot = appendSnapshot(snapshots, song, version, 'manual', actor, { label: label.trim() })
    save(file, snapshots)
    return snapshot
  }

  function prepareRestoreSnapshot(song, snapshotId, actor, targetVersionId) {
    const { file, snapshots } = load(song.id)
    const target = snapshots.find(({ id }) => id === snapshotId)
    if (!target) throw fail(404, 'Assignment history snapshot not found')
    const versions = song.assignVersions ?? []
    let dest = versions.find(({ id }) => id === (targetVersionId ?? target.assignVersionId))
    if (!dest && targetVersionId !== undefined && (versions.length || targetVersionId !== DEFAULT_VERSION_ID)) {
      throw fail(404, 'Assignment version not found')
    }
    if (!dest && versions.length) throw fail(404, '目标歌割版本已删除，请指定要恢复到的现有版本')
    const current = extractSongVersionMap(song)
    const before = current.get(dest?.id ?? DEFAULT_VERSION_ID)?.assignments ?? {}
    const tokens = tokensOf(song)
    if (!dest) {
      dest = {
        id: targetVersionId ?? (target.assignVersionId || DEFAULT_VERSION_ID),
        name: targetVersionId === DEFAULT_VERSION_ID && target.assignVersionId !== DEFAULT_VERSION_ID ?
          DEFAULT_VERSION_NAME : target.assignVersionName || DEFAULT_VERSION_NAME,
        assignments: {}, marks: normalizeAssignments(Object.fromEntries(tokens.map(({ id, marks }) => [id, marks]))),
        createdAt: song.createdAt, updatedAt: song.updatedAt,
      }
      song.assignVersions = [dest]
      song.activeAssignVersionId = dest.id
    }
    const latest = versionsSnapshots(snapshots, dest.id)[0]
    if (!latest || !sameAssignments(latest.assignments, before)) {
      appendSnapshot(snapshots, song, { ...dest, assignments: before }, 'baseline', actor, { label: '回滚前自动备份' })
    }
    const tokenIds = new Set(tokens.map(({ id }) => id))
    const memberIds = new Set(['ALL', ...song.members.map(({ id }) => id)])
    let skippedTokens = 0
    const assignments = Object.fromEntries(Object.entries(normalizeAssignments(target.assignments)).flatMap(([id, members]) => {
      if (!tokenIds.has(id)) {
        skippedTokens++
        return []
      }
      const valid = members.filter((memberId) => memberIds.has(memberId))
      return valid.length ? [[id, valid]] : []
    }))
    const appliedTokens = Object.keys(assignments).length
    dest.assignments = assignments
    dest.updatedAt = new Date(Math.min(8.64e15, Math.max(Date.now(), (Date.parse(dest.updatedAt) || 0) + 1))).toISOString()
    if (dest.id === song.activeAssignVersionId) {
      for (const token of tokens) token.assign = Object.hasOwn(assignments, token.id) ? assignments[token.id] : undefined
    }
    const snapshot = appendSnapshot(snapshots, song, dest, 'restore', actor, {
      restoredFromId: target.id, label: target.label ? '回滚至：' + target.label : undefined,
      summary: `已回滚歌割（应用 ${appliedTokens} 处，跳过 ${skippedTokens} 处已删除歌词）`,
      tokenSurfaces: { ...target.tokenSurfaces, ...collectTokenSurfaces(song, before, assignments) },
    })
    return {
      result: { appliedTokens, skippedTokens, targetVersionId: dest.id, targetVersionName: dest.name, snapshot },
      persist: () => save(file, snapshots),
    }
  }

  function restoreSnapshot(song, snapshotId, actor, targetVersionId) {
    const { result, persist } = prepareRestoreSnapshot(song, snapshotId, actor, targetVersionId)
    persist()
    return result
  }

  function deleteSnapshot(songId, snapshotId) {
    const { file, snapshots } = load(songId)
    const remaining = snapshots.filter(({ id }) => id !== snapshotId)
    if (remaining.length === snapshots.length) throw fail(404, 'Assignment history snapshot not found')
    save(file, remaining)
  }

  function deleteSongHistory(songId) {
    const { file } = load(songId, true)
    fs.rmSync(file, { force: true })
  }

  return {
    listHistory, recordAutoDiffForSong, recordMemberAssignmentSave, createManualSnapshot,
    prepareRestoreSnapshot, restoreSnapshot, deleteSnapshot, deleteSongHistory,
  }
}

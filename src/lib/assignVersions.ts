import type { AssignVersion, Song, VocalMark } from '../types'

function defaultUid() {
  return Array.from(crypto.getRandomValues(new Uint32Array(3)), (x) => x.toString(36)).join('-')
}

function nowIso() {
  return new Date().toISOString()
}

function tokensOf(song: Song) {
  return song.sections.flatMap((s) => s.lines.flatMap((l) => l.tokens))
}

/** Snapshot live token assignments and vocal marks into the given AssignVersion. */
export function snapshotTokensToVersion(song: Song, version: AssignVersion): AssignVersion {
  const assignments: Record<string, string[]> = {}
  const marks: Record<string, VocalMark[]> = {}
  for (const t of tokensOf(song)) {
    if (t.assign?.length) assignments[t.id] = [...new Set(t.assign)]
    if (t.marks?.length) marks[t.id] = [...new Set(t.marks)]
  }
  version.assignments = assignments
  version.marks = marks
  version.updatedAt = nowIso()
  return version
}

/** Ensure song has at least one AssignVersion and a valid activeAssignVersionId. */
export function ensureAssignVersions(song: Song, _uidFn?: () => string): AssignVersion[] {
  if (!song.assignVersions || song.assignVersions.length === 0) {
    const ts = nowIso()
    const base: AssignVersion = {
      // Legacy songs already use this ID in member drafts and server history.
      id: 'default',
      name: '默认版本',
      assignments: {},
      marks: {},
      createdAt: ts,
      updatedAt: ts,
    }
    snapshotTokensToVersion(song, base)
    song.assignVersions = [base]
    song.activeAssignVersionId = base.id
    return song.assignVersions
  }
  if (!song.activeAssignVersionId || !song.assignVersions.some((v) => v.id === song.activeAssignVersionId)) {
    song.activeAssignVersionId = song.assignVersions[0].id
  }
  return song.assignVersions
}

/** Sync live token.assign / token.marks into the currently active version (no-op if song has no versions). */
export function syncActiveVersionFromTokens(song: Song): void {
  if (!song.assignVersions?.length || !song.activeAssignVersionId) return
  const active = song.assignVersions.find((v) => v.id === song.activeAssignVersionId)
  if (active) snapshotTokensToVersion(song, active)
}

/** Apply a version's assignments & marks directly onto live song tokens and update activeAssignVersionId. */
export function applyVersionToTokens(song: Song, versionId: string): boolean {
  const target = song.assignVersions?.find((v) => v.id === versionId)
  if (!target) return false
  for (const t of tokensOf(song)) {
    const assign = target.assignments[t.id]
    const marks = target.marks[t.id]
    t.assign = assign?.length ? [...new Set(assign)] : undefined
    t.marks = marks?.length ? [...new Set(marks)] : undefined
  }
  song.activeAssignVersionId = target.id
  return true
}

/**
 * Return a read-only Song view overlaid with the requested AssignVersion.
 * Does not mutate `song`. Returns `song` itself if no overlay is needed.
 */
export function resolveSongView(song: Song, viewVersionId?: string): Song {
  if (!viewVersionId || !song.assignVersions?.length) return song
  if (viewVersionId === song.activeAssignVersionId) return song
  const target = song.assignVersions.find((v) => v.id === viewVersionId)
  if (!target) return song
  return {
    ...song,
    sections: song.sections.map((sec) => ({
      ...sec,
      lines: sec.lines.map((line) => ({
        ...line,
        tokens: line.tokens.map((tok) => {
          const assign = target.assignments[tok.id]
          const marks = target.marks[tok.id]
          return {
            ...tok,
            assign: assign?.length ? [...assign] : undefined,
            marks: marks?.length ? [...marks] : undefined,
          }
        }),
      })),
    })),
  }
}

/** Create a new AssignVersion by cloning an existing version or starting blank. */
export function createAssignVersion(
  song: Song,
  name: string,
  mode: 'clone' | 'blank',
  uidFn: () => string = defaultUid,
  sourceVersionId?: string
): AssignVersion {
  const versions = ensureAssignVersions(song, uidFn)
  syncActiveVersionFromTokens(song)
  const trimmed = name.trim()
  if (!trimmed) throw Error('版本名称不能为空')
  const ts = nowIso()
  const source =
    mode === 'clone'
      ? versions.find((v) => v.id === (sourceVersionId || song.activeAssignVersionId)) || versions[0]
      : undefined
  const assignments: Record<string, string[]> = {}
  const marks: Record<string, VocalMark[]> = {}
  if (source) {
    for (const [tid, mids] of Object.entries(source.assignments)) {
      if (mids.length) assignments[tid] = [...mids]
    }
    for (const [tid, mlist] of Object.entries(source.marks)) {
      if (mlist.length) marks[tid] = [...mlist]
    }
  }
  const created: AssignVersion = {
    id: uidFn(),
    name: trimmed,
    assignments,
    marks,
    createdAt: ts,
    updatedAt: ts,
  }
  versions.push(created)
  return created
}

export function renameAssignVersion(song: Song, versionId: string, name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  const target = song.assignVersions?.find((v) => v.id === versionId)
  if (!target) return false
  target.name = trimmed
  target.updatedAt = nowIso()
  return true
}

export function deleteAssignVersion(song: Song, versionId: string): boolean {
  if (!song.assignVersions || song.assignVersions.length <= 1) return false
  const idx = song.assignVersions.findIndex((v) => v.id === versionId)
  if (idx < 0) return false
  const wasActive = song.activeAssignVersionId === versionId
  song.assignVersions.splice(idx, 1)
  for (const comment of song.comments) {
    if (comment.assignVersionId === versionId) delete comment.assignVersionId
  }
  if (wasActive) {
    applyVersionToTokens(song, song.assignVersions[0].id)
  }
  return true
}

export function setActiveAssignVersion(
  song: Song,
  versionId: string,
  saveCurrentFirst = true
): boolean {
  if (!song.assignVersions?.length) return false
  if (!song.assignVersions.some((v) => v.id === versionId)) return false
  if (saveCurrentFirst && song.activeAssignVersionId && song.activeAssignVersionId !== versionId) {
    syncActiveVersionFromTokens(song)
  }
  return applyVersionToTokens(song, versionId)
}

export interface RemapOptions {
  /** Skip this version id (e.g., active version synced directly from live tokens). */
  skipVersionId?: string
  /** Optional explicit map of oldTokenId -> newTokenIds that receive vocal marks. */
  markMap?: Map<string, string[]>
  /** If provided, prune any keys not present in this set. */
  validTokenIds?: Set<string>
}

/**
 * Propagate oldTokenId -> newTokenId[] mapping across AssignVersions so edits,
 * splits, merges, retokenization, and structure reorganizations never lose
 * inactive vocal-assignment versions or vocal marks.
 */
export function remapAssignVersions(
  song: Song,
  tokenMap: Map<string, string[]>,
  options: RemapOptions = {}
): void {
  if (!song.assignVersions?.length) return
  if (tokenMap.size === 0 && !options.markMap?.size && !options.validTokenIds) return
  const { skipVersionId, markMap, validTokenIds } = options
  const replacedAssignIds = new Set(tokenMap.keys())
  const replacedMarkIds = markMap ? new Set(markMap.keys()) : replacedAssignIds
  const ts = nowIso()

  for (const version of song.assignVersions) {
    if (skipVersionId && version.id === skipVersionId) continue
    const nextAssign: Record<string, string[]> = {}
    const nextMarks: Record<string, VocalMark[]> = {}

    for (const [tid, mids] of Object.entries(version.assignments)) {
      if (replacedAssignIds.has(tid)) continue
      if (validTokenIds && !validTokenIds.has(tid)) continue
      if (mids.length) nextAssign[tid] = [...mids]
    }
    for (const [tid, mlist] of Object.entries(version.marks)) {
      if (replacedMarkIds.has(tid)) continue
      if (validTokenIds && !validTokenIds.has(tid)) continue
      if (mlist.length) nextMarks[tid] = [...mlist]
    }

    for (const [oldId, newIds] of tokenMap.entries()) {
      const oldAssign = version.assignments[oldId]
      if (oldAssign?.length) {
        for (const newId of newIds) {
          if (validTokenIds && !validTokenIds.has(newId)) continue
          if (!nextAssign[newId]?.length) nextAssign[newId] = [...oldAssign]
        }
      }
      if (!markMap) {
        const oldMarks = version.marks[oldId]
        if (oldMarks?.length && newIds.length > 0) {
          const targetId = newIds[newIds.length - 1]
          if (!validTokenIds || validTokenIds.has(targetId)) {
            nextMarks[targetId] = [...new Set([...(nextMarks[targetId] || []), ...oldMarks])]
          }
        }
      }
    }

    if (markMap) {
      for (const [oldId, newIds] of markMap.entries()) {
        const oldMarks = version.marks[oldId]
        if (!oldMarks?.length || newIds.length === 0) continue
        const targetId = newIds[newIds.length - 1]
        if (validTokenIds && !validTokenIds.has(targetId)) continue
        nextMarks[targetId] = [...new Set([...(nextMarks[targetId] || []), ...oldMarks])]
      }
    }

    version.assignments = nextAssign
    version.marks = nextMarks
    version.updatedAt = ts
  }
}

/**
 * Remove invalid member IDs from all AssignVersions and comment targetMemberIds
 * when syncing a group preset change onto songs.
 * Matches backend contract (#6): comments whose final private recipient is removed
 * are deleted rather than silently converted into public comments.
 */
export function pruneRemovedMemberFromVersions(
  song: Song,
  validMemberIds: Set<string>,
): number {
  if (song.assignVersions?.length) {
    const ts = nowIso()
    for (const version of song.assignVersions) {
      const nextAssign: Record<string, string[]> = {}
      for (const [tid, mids] of Object.entries(version.assignments)) {
        const kept = mids.filter((id) => id === 'ALL' || validMemberIds.has(id))
        if (kept.length) nextAssign[tid] = kept
      }
      version.assignments = nextAssign
      version.updatedAt = ts
    }
  }
  const before = song.comments.length
  song.comments = song.comments.filter((comment) => {
    if (!comment.targetMemberIds?.length) return true
    const kept = comment.targetMemberIds.filter((id) => validMemberIds.has(id))
    if (kept.length) {
      comment.targetMemberIds = kept
      return true
    }
    return false
  })
  return before - song.comments.length
}

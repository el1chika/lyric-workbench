import type { Song } from '../types'

type Assignments = Record<string, string[]>

export interface StoredMemberDraft {
  assignments: Assignments
  baseVersionUpdatedAt?: string
  baseAssignmentsHash: string
  note?: string
  updatedAt: string
}

export interface MemberDraftView {
  versionId: string
  versionName: string
  dirtyCount: number
  savedAt?: string
  hasDraft: boolean
  saving: boolean
  note: string
  canUndo: boolean
  canRedo: boolean
}

export type SaveMemberDraftResult =
  | { ok: true; changedCount: number }
  | { conflict: true; message: string; serverSong?: Song; serverRev?: number }
  | { ok: false }

const storageKey = (userId: string, songId: string, versionId: string) =>
  `lyric_workbench_member_assign_draft_v1:${userId}:${songId}:${versionId}`

function memberIds(ids: string[] | undefined): string[] {
  return Array.isArray(ids) && ids.every(id => typeof id === 'string') ? [...new Set(ids)].sort() : []
}

export function normalizeAssignMap(map: Assignments): Assignments {
  return Object.fromEntries(Object.keys(map).sort().flatMap(id => {
    const members = memberIds(map[id])
    return members.length ? [[id, members] as const] : []
  }))
}

export function resolveTargetVersionMeta(song: Song, viewVersionId?: string): {
  versionId: string; versionName: string; updatedAt?: string; assignments: Assignments
} {
  const versions = song.assignVersions || []
  const active = versions.find(v => v.id === song.activeAssignVersionId)
  const target = versions.find(v => v.id === viewVersionId) || active || versions[0]
  const assignments = target && target.id !== active?.id
    ? target.assignments
    : Object.fromEntries(song.sections.flatMap(section => section.lines.flatMap(line =>
        line.tokens.flatMap(token => token.assign?.length ? [[token.id, token.assign] as const] : []))))
  return {
    versionId: target?.id || 'default',
    versionName: target?.name || '默认版本',
    updatedAt: target ? target.updatedAt : song.updatedAt,
    assignments: normalizeAssignMap(assignments),
  }
}

/** The server accepts the version timestamp when Web Crypto is unavailable (e.g. plain HTTP). */
export async function computeAssignmentsHash(map: Assignments): Promise<string> {
  if (!globalThis.crypto?.subtle) return ''
  const bytes = new TextEncoder().encode(JSON.stringify(normalizeAssignMap(map)))
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return ''
  }
}

export function pruneDraftToSong(song: Song, assignments: Assignments): {
  assignments: Assignments; droppedTokens: number; droppedMembers: number
} {
  const tokens = new Set(song.sections.flatMap(section => section.lines.flatMap(line => line.tokens.map(token => token.id))))
  const members = new Set(['ALL', ...song.members.map(member => member.id)])
  const kept: Array<[string, string[]]> = []
  let droppedTokens = 0
  let droppedMembers = 0
  for (const [tokenId, ids] of Object.entries(assignments)) {
    if (!tokens.has(tokenId)) {
      droppedTokens++
      continue
    }
    const normalized = memberIds(ids)
    const valid = normalized.includes('ALL') ? ['ALL'] : normalized.filter(id => members.has(id))
    droppedMembers += normalized.length - valid.length
    if (valid.length) kept.push([tokenId, valid])
  }
  return { assignments: Object.fromEntries(kept), droppedTokens, droppedMembers }
}

export function countAssignmentDiffs(base: Assignments, draft: Assignments): number {
  let count = 0
  for (const id of new Set([...Object.keys(base), ...Object.keys(draft)])) {
    const before = memberIds(Object.hasOwn(base, id) ? base[id] : undefined)
    const after = memberIds(Object.hasOwn(draft, id) ? draft[id] : undefined)
    if (before.length !== after.length || before.some((member, i) => member !== after[i])) count++
  }
  return count
}

export function loadMemberDraft(userId: string, songId: string, versionId: string): StoredMemberDraft | null {
  try {
    const draft = JSON.parse(localStorage.getItem(storageKey(userId, songId, versionId)) || 'null')
    if (!draft || typeof draft.updatedAt !== 'string' || !Number.isFinite(Date.parse(draft.updatedAt)) || !draft.assignments ||
        typeof draft.assignments !== 'object' || Array.isArray(draft.assignments) ||
        !Object.values(draft.assignments).every(Array.isArray)) return null
    return {
      assignments: normalizeAssignMap(draft.assignments),
      baseVersionUpdatedAt: typeof draft.baseVersionUpdatedAt === 'string' ? draft.baseVersionUpdatedAt : undefined,
      baseAssignmentsHash: typeof draft.baseAssignmentsHash === 'string' ? draft.baseAssignmentsHash : '',
      note: typeof draft.note === 'string' ? draft.note.slice(0, 120) : undefined,
      updatedAt: draft.updatedAt,
    }
  } catch {
    return null
  }
}

export function saveMemberDraft(userId: string, songId: string, versionId: string, draft: StoredMemberDraft): boolean {
  try {
    localStorage.setItem(storageKey(userId, songId, versionId), JSON.stringify(draft))
    return true
  } catch {
    return false
  }
}

export function clearMemberDraft(userId: string, songId: string, versionId: string): void {
  try { localStorage.removeItem(storageKey(userId, songId, versionId)) } catch {}
}

/** The draft is a complete map: missing or empty entries clear assignments, not other token fields. */
export function overlayDraftAssignmentsOnSong(song: Song, draftAssignments: Assignments): Song {
  return {
    ...song,
    sections: song.sections.map(section => ({
      ...section,
      lines: section.lines.map(line => ({
        ...line,
        tokens: line.tokens.map(token => {
          const assign = Object.hasOwn(draftAssignments, token.id) ? draftAssignments[token.id] : undefined
          return { ...token, assign: assign?.length ? [...assign] : undefined }
        }),
      })),
    })),
  }
}

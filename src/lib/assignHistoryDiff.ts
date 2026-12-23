import type { Member, Song } from '../types'

type AssignmentMap = Record<string, string[]>

export function normalizeAssignList(list?: string[]): string[] {
  return [...new Set(list?.filter(Boolean))]
}

export function isSameAssignList(a?: string[], b?: string[]): boolean {
  const before = normalizeAssignList(a)
  const after = new Set(normalizeAssignList(b))
  return before.length === after.size && before.every((id) => after.has(id))
}

export function getVersionAssignments(song: Song, versionId?: string): AssignmentMap {
  if (song.assignVersions?.length && versionId && versionId !== song.activeAssignVersionId) {
    const version = song.assignVersions.find(({ id }) => id === versionId)
    return Object.fromEntries(
      Object.entries(version?.assignments ?? {}).map(([id, list]) => [id, normalizeAssignList(list)])
    )
  }

  const entries: [string, string[]][] = []
  for (const section of song.sections) {
    for (const line of section.lines) {
      for (const token of line.tokens) {
        const list = normalizeAssignList(token.assign)
        if (list.length) entries.push([token.id, list])
      }
    }
  }
  return Object.fromEntries(entries)
}

export interface TokenDiffItem {
  tokenId: string
  surface: string
  before: string[]
  after: string[]
  changed: boolean
  kind: 'same' | 'added' | 'removed' | 'changed'
}

export interface LineDiffItem {
  sectionId: string
  sectionCode: string
  sectionLabel: string
  lineId: string
  lineCode: string
  changedCount: number
  tokens: TokenDiffItem[]
}

export interface OrphanTokenDiff {
  tokenId: string
  surface: string
  before: string[]
  after: string[]
}

export interface AssignmentDiffResult {
  lines: LineDiffItem[]
  changedLines: number
  changedTokens: number
  totalTokens: number
  orphans: OrphanTokenDiff[]
}

export function computeAssignmentDiff(
  song: Song,
  beforeMap: AssignmentMap,
  afterMap: AssignmentMap,
  fallbackSurfaces?: Record<string, string>
): AssignmentDiffResult {
  const lines: LineDiffItem[] = []
  const liveIds = new Set<string>()
  let changedLines = 0
  let changedTokens = 0
  let totalTokens = 0

  function readAssignments(map: AssignmentMap, tokenId: string) {
    return normalizeAssignList(Object.hasOwn(map, tokenId) ? map[tokenId] : undefined)
  }

  for (const section of song.sections) {
    for (const line of section.lines) {
      let changedCount = 0
      const tokens = line.tokens.map(({ id: tokenId, surface }): TokenDiffItem => {
        liveIds.add(tokenId)
        const before = readAssignments(beforeMap, tokenId)
        const after = readAssignments(afterMap, tokenId)
        const changed = !isSameAssignList(before, after)
        if (changed) changedCount += 1
        const kind = !changed ? 'same' : before.length === 0 ? 'added' : after.length === 0 ? 'removed' : 'changed'
        return { tokenId, surface, before, after, changed, kind }
      })
      lines.push({
        sectionId: section.id,
        sectionCode: section.code,
        sectionLabel: section.label,
        lineId: line.id,
        lineCode: line.code,
        changedCount,
        tokens,
      })
      totalTokens += tokens.length
      changedTokens += changedCount
      if (changedCount) changedLines += 1
    }
  }

  const orphans: OrphanTokenDiff[] = []
  for (const tokenId of new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])) {
    if (liveIds.has(tokenId)) continue
    const before = readAssignments(beforeMap, tokenId)
    const after = readAssignments(afterMap, tokenId)
    if (!before.length && !after.length) continue
    const surface = fallbackSurfaces && Object.hasOwn(fallbackSurfaces, tokenId) ? fallbackSurfaces[tokenId] : undefined
    orphans.push({ tokenId, surface: surface || '(已移除词元)', before, after })
  }
  return { lines, changedLines, changedTokens, totalTokens, orphans }
}

export function formatMemberNames(
  ids: string[],
  members: Member[]
): Array<{ id: string; label: string; color?: string; isAll?: boolean; missing?: boolean }> {
  return normalizeAssignList(ids).map((id) => {
    if (id === 'ALL') return { id, label: 'ALL', isAll: true }
    const member = members.find((item) => item.id === id)
    if (!member) return { id, label: `已移除成员（${id}）`, missing: true }
    return { id, label: member.shortName || member.name, color: member.color }
  })
}

import type { Song, SongLanguage, Token } from '../types'

type Bucket = 'solo' | 'multi' | 'all' | 'unassigned'
type Counts = Record<Bucket, number>
interface Participation {
  memberId: string
  soloUnits: number
  multiUnits: number
  allUnits: number
  lineCount: number
  estimatedSeconds?: number
}

export function validCue(time: number | undefined): time is number {
  return time !== undefined && Number.isFinite(time) && time >= 0
}

function weight(token: Token, language?: SongLanguage) {
  // A reading on a punctuation token must not turn it into a sung word.
  if (!/[\p{L}\p{N}]/u.test(token.surface)) return 0
  if (language === 'en') return token.surface.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0
  const text = language === 'zh' ? token.surface : token.reading?.trim() || token.surface
  return text.match(/[\p{L}\p{N}]/gu)?.length ?? 0
}

/** Shared by statistics and audit. Use the already resolved view, never the stored version maps. */
export function measureAssignments(song: Song) {
  const roster = new Set(song.members.map(m => m.id))
  return song.sections.flatMap(section => section.lines.map(line => {
    const tokens = line.tokens.flatMap(token => {
      const units = weight(token, song.language)
      if (!units) return []
      const ids = new Set(token.assign)
      const all = ids.delete('ALL')
      const unknown = [...ids].filter(id => !roster.has(id))
      // Match the editor's paint: ALL wins; discard stale IDs and deduplicate real members.
      const members = all ? [] : [...ids].filter(id => roster.has(id)).sort()
      const bucket: Bucket = all ? 'all' : members.length > 1 ? 'multi' : members.length ? 'solo' : 'unassigned'
      return [{ units, members, bucket, unknown, mixedAll: all && ids.size > 0 }]
    })
    return { section, line, tokens, total: tokens.reduce((sum, t) => sum + t.units, 0) }
  }))
}

function distribution(song: Song) {
  const units: Counts = { solo: 0, multi: 0, all: 0, unassigned: 0 }
  const members: Participation[] = song.members.map(({ id }) => ({
    memberId: id, soloUnits: 0, multiUnits: 0, allUnits: 0, lineCount: 0,
  }))
  return { units, members }
}

export function computeAssignStats(song: Song) {
  const rows = measureAssignments(song)
  const totals = distribution(song)
  const sections = song.sections.map(s => ({ sectionId: s.id, lineId: s.lines[0]?.id, ...distribution(song) }))
  const bySection = new Map(sections.map(s => [s.sectionId, s]))
  const memberIndex = new Map(song.members.map((m, i) => [m.id, i]))
  const roster = [...memberIndex.keys()]
  const canEstimate = rows.filter(r => validCue(r.line.timestamp)).length * 2 >= rows.length
  const tracks = song.audioTracks ?? []
  const endTime = (tracks.length === 1 ? tracks[0] : tracks.find(t => t.isDefault))?.durationSec
  let totalUnits = 0
  let estimatedSeconds = 0
  for (const [index, row] of rows.entries()) {
    if (!row.total) continue
    const section = bySection.get(row.section.id)!
    const seen = new Set<string>()
    const start = row.line.timestamp
    // Don't charge an unmarked line or an instrumental gap to the previous singer.
    const end = index + 1 < rows.length ? rows[index + 1].line.timestamp : endTime
    const seconds = canEstimate && validCue(start) && validCue(end) && end > start ? Math.min(12, end - start) : 0
    totalUnits += row.total
    estimatedSeconds += seconds
    for (const { units, members, bucket } of row.tokens) {
      totals.units[bucket] += units
      section.units[bucket] += units
      if (bucket === 'unassigned') continue
      for (const id of bucket === 'all' ? roster : members) {
        const i = memberIndex.get(id)!
        for (const member of [totals.members[i], section.members[i]]) {
          member[`${bucket}Units`] += units
          if (!seen.has(id)) member.lineCount++
          if (seconds) member.estimatedSeconds = (member.estimatedSeconds ?? 0) + seconds * units / row.total
        }
        seen.add(id)
      }
    }
  }
  const percent = (count: number) => totalUnits ? 100 * count / totalUnits : 0
  const { solo, multi, all, unassigned } = totals.units
  return {
    ...totals, totalUnits, sections, estimatedSeconds: estimatedSeconds || undefined,
    percent: { solo: percent(solo), multi: percent(multi), all: percent(all), unassigned: percent(unassigned) },
  }
}

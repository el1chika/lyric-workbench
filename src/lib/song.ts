import type { CustomDictEntry, LyricLine, LyricSection, Member, SectionKind, Song, Token } from '../types'
import { containsKanji, katakanaToHiragana, splitRubySegments } from './kana'
import { tokenizeLines } from './api'
import { sameAssign } from './assign'
import { parseStructureByRules } from './structure'

export const uid = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(3)), (x) => x.toString(36)).join('-')
export const now = () => new Date().toISOString()
export const linesOf = (song: Song) => song.sections.flatMap((s) => s.lines)
export const textOf = (line: LyricLine) => line.tokens.map((t) => t.surface).join('')
export const findLine = (song: Song, id: string): LyricLine | undefined =>
  linesOf(song).find((l) => l.id === id)
export const renumber = (song: Song) =>
  linesOf(song).forEach((l, i) => (l.code = 'L' + String(i + 1).padStart(2, '0')))
export function move<T>(arr: T[], index: number, step: number) {
  if (index >= 0 && index + step >= 0 && index + step < arr.length)
    arr.splice(index + step, 0, ...arr.splice(index, 1))
}
export function moveLineToSection(
  song: Song,
  lineId: string,
  targetSectionId: string,
  position: 'start' | 'end' = 'end'
): { moved: boolean; oldCode: string; newCode: string; targetCode: string } {
  const source = song.sections.find((s) => s.lines.some((l) => l.id === lineId))
  const target = song.sections.find((s) => s.id === targetSectionId)
  if (!source || !target || source.id === target.id) {
    return { moved: false, oldCode: '', newCode: '', targetCode: target?.code || '' }
  }
  const idx = source.lines.findIndex((l) => l.id === lineId)
  if (idx < 0) return { moved: false, oldCode: '', newCode: '', targetCode: target.code }
  const [line] = source.lines.splice(idx, 1)
  const oldCode = line.code
  if (position === 'start') target.lines.unshift(line)
  else target.lines.push(line)
  renumber(song)
  return { moved: true, oldCode, newCode: line.code, targetCode: target.code }
}
export function parseTime(value: string) {
  if (!value.trim()) return undefined
  const m = value.trim().match(/^(\d+):([0-5]?\d(?:\.\d{1,3})?)$/)
  if (!m) throw Error('请输入 MM:SS 格式的时间，例如 01:23.50')
  return +m[1] * 60 + +m[2]
}
export const pastel = ['#f5bebe', '#fde0c2', '#d9d9d9', '#d9c9ee', '#b8e6c6', '#bfdcf8', '#f8d0e5', '#ffeea6']
export function usePreset(song: Song, members: Member[]) {
  const ids = new Set(members.map((m) => m.id))
  for (const l of linesOf(song))
    for (const t of l.tokens) t.assign = t.assign?.filter((id) => id === 'ALL' || ids.has(id))
  song.members = structuredClone(members)
}
export function remember(dict: CustomDictEntry[], surface: string, reading: string) {
  const hit = dict.find((e) => e.surface === surface)
  if (hit) hit.reading = reading
  else dict.push({ surface, reading })
}
export const kindLabels: Record<SectionKind, string> = {
  verse: '主歌',
  prechorus: '预副歌',
  chorus: '副歌',
  bridge: '桥段',
  outro: '尾声',
  other: '其他',
}
export async function importSections(source: string, translation: string, dict: CustomDictEntry[]) {
  const proposal = parseStructureByRules(source, translation)
  if (!proposal.sections.length) {
    return [
      {
        id: uid(),
        kind: 'verse' as SectionKind,
        code: '1A',
        label: 'Verse 1',
        column: 1 as const,
        lines: [],
      },
    ]
  }
  const rows: string[] = []
  const sections: LyricSection[] = proposal.sections.map((sec) => ({
    id: uid(),
    kind: sec.kind,
    code: sec.code,
    label: sec.label,
    column: sec.column,
    lines: sec.lines.map((pl) => {
      rows.push(pl.jp)
      return {
        id: uid(),
        code: '',
        tokens: [],
        isEnglish: /^[\x20-\x7e]+$/.test(pl.jp),
        translation: pl.cn || undefined,
      }
    }),
  }))
  const result = rows.length ? await tokenizeLines(rows, dict) : []
  sections.flatMap((s) => s.lines).forEach((l, i) => (l.tokens = result[i].map((t) => ({ ...t, id: uid() }))))
  return sections
}

export function splitToken(t: Token): Token[] {
  const chars = splitRubySegments(t.surface, t.reading).flatMap((seg) => {
    const letters = Array.from(seg.text)
    const kana = Array.from(seg.rt || '')
    return letters.map((surface, i) => ({
      id: uid(),
      surface,
      assign: t.assign ? [...t.assign] : undefined,
      hasKanji: containsKanji(surface),
      reading: kana.length === letters.length ? kana[i] : i === 0 ? seg.rt : undefined,
    }))
  })
  Object.assign(chars[0], { id: t.id })
  Object.assign(chars[chars.length - 1], { marks: t.marks, breakAfter: t.breakAfter })
  return chars
}
export function mergeTokens(a: Token, b: Token): Token {
  const surface = a.surface + b.surface
  const reading = katakanaToHiragana((a.reading || a.surface) + (b.reading || b.surface))
  return {
    ...a,
    surface,
    hasKanji: containsKanji(surface),
    reading: containsKanji(reading) ? undefined : reading,
    romaji: undefined,
    marks: [...new Set([...(a.marks || []), ...(b.marks || [])])],
    assign: a.assign?.length ? a.assign : b.assign,
    breakAfter: b.breakAfter,
  }
}
// Longest common subsequence over Unicode code points; insertions have no old index.
function alignCharacters(old: string[], next: string[]) {
  if (old.length === next.length && old.every((ch, i) => ch === next[i])) return next.map((_, i) => i)
  const lcs = Array.from({ length: old.length + 1 }, () => new Uint32Array(next.length + 1))
  for (let i = old.length - 1; i >= 0; i--)
    for (let j = next.length - 1; j >= 0; j--)
      lcs[i][j] = old[i] === next[j] ? 1 + lcs[i + 1][j + 1] : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  const matches = new Array<number>(next.length).fill(-1)
  let i = 0, j = 0
  while (i < old.length && j < next.length) {
    if (old[i] === next[j]) matches[j++] = i++
    else if (lcs[i + 1][j] > lcs[i][j + 1]) i++
    else j++
  }
  return matches
}

export function retokenize(l: LyricLine, fresh: Omit<Token, 'id'>[], keep: boolean) {
  const breaks = new Set(l.lineBreakAfter)
  const old = l.tokens.flatMap((t, i) => {
    const chars = Array.from(t.surface)
    return chars.map((ch, j) => ({ ch, t, end: j === chars.length - 1, br: breaks.has(i) }))
  })
  const parts = fresh.map(part => Array.from(part.surface))
  const matches = alignCharacters(old.map(c => c.ch), parts.flat())
  let offset = 0
  const used = new Set<string>()
  const tokens: Token[] = []
  const nextBreaks: number[] = []
  fresh.forEach((part, i) => {
    const chars = parts[i]
    let start = 0
    for (let stop = 1; stop <= chars.length; stop++) {
      const prev = matches[offset + stop - 1]
      const next = stop === chars.length ? -1 : matches[offset + stop]
      const tail = old[prev]
      const head = old[next]
      const discontinuity = prev < 0 ? next >= 0 : next !== prev + 1
      const boundary = tail?.end && (tail.br || (keep &&
        (tail.t.marks?.length || tail.t.breakAfter || !sameAssign(tail.t.assign, head?.t.assign))))
      if (stop < chars.length && !discontinuity && !boundary) continue

      const source = old[matches[offset + start]]?.t
      const id = source && !used.has(source.id) ? source.id : uid()
      used.add(id)
      const surface = chars.slice(start, stop).join('')
      const base = start === 0 && stop === chars.length ? part : {
        surface,
        hasKanji: containsKanji(surface),
        reading: surface === source?.surface ? source.reading : undefined,
      }
      tokens.push({
        ...base,
        id,
        assign: keep && source?.assign ? [...source.assign] : undefined,
        marks: keep && tail?.end && tail.t.marks ? [...tail.t.marks] : undefined,
        breakAfter: keep && tail?.end ? tail.t.breakAfter : undefined,
      })
      if (tail?.end && tail.br) nextBreaks.push(tokens.length - 1)
      start = stop
    }
    offset += chars.length
  })
  l.tokens = tokens
  l.lineBreakAfter = nextBreaks
}

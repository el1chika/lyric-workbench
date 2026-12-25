import type { CustomDictEntry, LyricLine, LyricSection, SectionKind, Song, Token } from '../types'
import { containsKanji } from './kana'
import { parseLrc } from '../../server/lrc.js'
import { kindLabels, linesOf, renumber, retokenize, textOf, uid } from './song'
import { remapAssignVersions, syncActiveVersionFromTokens } from './assignVersions'

export interface ProposedLine {
  jp: string
  cn: string
  timestamp?: number
}

export interface ProposedSection {
  code: string
  label: string
  kind: SectionKind
  column: 1 | 2 | 3
  lines: ProposedLine[]
}

export interface StructureProposal {
  sections: ProposedSection[]
  notes: string
  engine: 'llm' | 'rules'
}

export interface ParsedHeader {
  kind: SectionKind
  code: string
  label: string
  autoKey: 'A' | 'B' | 'C' | 'CUSTOM' | null
  seqLetter?: 'A' | 'B' | 'C' | 'D'
  seqNum?: number | null
}

const VALID_KINDS = new Set<SectionKind>(['verse', 'prechorus', 'chorus', 'bridge', 'outro', 'other'])
let kindByLabelCache: Map<string, SectionKind> | null = null
function matchKindLabel(label: string): SectionKind | undefined {
  if (!kindByLabelCache) {
    kindByLabelCache = new Map(Object.entries(kindLabels).map(([kind, text]) => [text, kind as SectionKind]))
  }
  return kindByLabelCache.get(label)
}

function toHalfWidth(str: string): string {
  return str
    .replace(/\u3000/g, ' ')
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

function stripTrailingColon(str: string): string {
  return str.replace(/[\s:：\-—]+$/, '').trim()
}

function matchKnownHeaderCore(rawCore: string, extraLabel = ''): ParsedHeader | null {
  const core = stripTrailingColon(toHalfWidth(rawCore))
  if (!core || core.length > 36) return null
  const labelSuffix = stripTrailingColon(extraLabel)

  const introMatch = core.match(/^(?:イントロ|intro|前奏)(?:([-_.])([0-9A-Za-z]+)|\s+(\d+))?$/i)
  if (introMatch) {
    const sub = introMatch[1] ? `${introMatch[1]}${introMatch[2]}` : introMatch[3] ? `-${introMatch[3]}` : ''
    return { kind: 'other', code: `Intro${sub}`, label: labelSuffix || rawCore.trim(), autoKey: null }
  }

  const outroMatch = core.match(/^(?:アウトロ|outro|ending|尾声|结尾|結尾)(?:([-_.])([0-9A-Za-z]+)|\s+(\d+))?$/i)
  if (outroMatch) {
    const sub = outroMatch[1] ? `${outroMatch[1]}${outroMatch[2]}` : outroMatch[3] ? `-${outroMatch[3]}` : ''
    return { kind: 'outro', code: `Outro${sub}`, label: labelSuffix || rawCore.trim(), autoKey: null }
  }

  if (/^(?:大サビ|ラスサビ|ラストサビ|final\s*[- ]?chorus|last\s*[- ]?chorus|终副歌|終副歌)$/i.test(core)) {
    return { kind: 'chorus', code: '3C', label: labelSuffix || rawCore.trim(), autoKey: null }
  }

  if (/^(?:落ちサビ|おちサビ|おちさび|D\s*メロ|間奏|间奏|bridge|interlude|桥段|橋段)(?:[-_.\s]\d+)?$/i.test(core)) {
    return { kind: 'bridge', code: 'D', label: labelSuffix || rawCore.trim(), autoKey: null }
  }

  if (/^(?:C\s*メロ)(?:[-_.\s]\d+)?$/i.test(core)) {
    return { kind: 'bridge', code: 'C', label: labelSuffix || rawCore.trim(), autoKey: null }
  }

  const dCodeMatch = core.match(/^D((?:[-_.][0-9A-Za-z]+|['′])?)$/i)
  if (dCodeMatch) {
    const sub = dCodeMatch[1] || ''
    return {
      kind: 'bridge',
      code: `D${sub}`,
      label: labelSuffix || (sub ? `Bridge ${sub.replace(/^[-_.]/, '')}` : 'Bridge'),
      autoKey: null,
    }
  }

  const codeMatch = core.match(/^(\d+)([A-D])((?:[-_.][0-9A-Za-z]+|['′])?)$/i)
  if (codeMatch) {
    const num = Number(codeMatch[1])
    const letter = codeMatch[2].toUpperCase() as 'A' | 'B' | 'C' | 'D'
    const sub = codeMatch[3] || ''
    const kindMap: Record<'A' | 'B' | 'C' | 'D', SectionKind> = {
      A: 'verse',
      B: 'prechorus',
      C: 'chorus',
      D: 'bridge',
    }
    const defaultLabelMap: Record<'A' | 'B' | 'C' | 'D', string> = {
      A: `Verse ${num}${sub}`,
      B: `Pre-Chorus ${num}${sub}`,
      C: num >= 3 ? `Final Chorus${sub}` : `Chorus ${num}${sub}`,
      D: `Bridge${sub}`,
    }
    return {
      kind: kindMap[letter],
      code: `${num}${letter}${sub}`,
      label: labelSuffix || defaultLabelMap[letter],
      autoKey: null,
      seqLetter: letter,
      seqNum: num,
    }
  }

  const aMatch =
    core.match(/^(\d+)\s*A\s*メロ((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^A\s*メロ\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:verse|主歌)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(\d+)\s*(?:verse|主歌)((?:[-_.][0-9A-Za-z]+)?)$/i)
  if (aMatch) {
    const num = aMatch[1] ? Number(aMatch[1]) : null
    const sub = aMatch[2] || ''
    return {
      kind: 'verse',
      code: num ? `${num}A${sub}` : '',
      label: labelSuffix || rawCore.trim(),
      autoKey: num ? null : 'A',
      seqLetter: 'A',
      seqNum: num,
    }
  }

  const bMatch =
    core.match(/^(\d+)\s*B\s*メロ((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^B\s*メロ\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:pre\s*[- ]?\s*chorus|prechorus|预副歌|預副歌)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(\d+)\s*(?:pre\s*[- ]?\s*chorus|prechorus|预副歌|預副歌)((?:[-_.][0-9A-Za-z]+)?)$/i)
  if (bMatch) {
    const num = bMatch[1] ? Number(bMatch[1]) : null
    const sub = bMatch[2] || ''
    return {
      kind: 'prechorus',
      code: num ? `${num}B${sub}` : '',
      label: labelSuffix || rawCore.trim(),
      autoKey: num ? null : 'B',
      seqLetter: 'B',
      seqNum: num,
    }
  }

  const cMatch =
    core.match(/^(\d+)\s*(?:サビ|さび)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:サビ|さび)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:chorus|副歌)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(\d+)\s*(?:chorus|副歌)((?:[-_.][0-9A-Za-z]+)?)$/i)
  if (cMatch) {
    const num = cMatch[1] ? Number(cMatch[1]) : null
    const sub = cMatch[2] || ''
    return {
      kind: 'chorus',
      code: num ? `${num}C${sub}` : '',
      label: labelSuffix || rawCore.trim(),
      autoKey: num ? null : 'C',
      seqLetter: 'C',
      seqNum: num,
    }
  }

  return null
}

/**
 * Recognizes Japanese & English section headers (bracketed or standalone).
 * Does NOT match normal lyric lines containing words like サビ.
 */
export function parseSectionHeader(rawLine: string): ParsedHeader | null {
  const trimmed = rawLine.trim()
  if (!trimmed || trimmed.length > 60) return null

  const unprefixed = trimmed.replace(/^[■◆▼▽●○★☆#＃]+\s*/, '').trim()

  const strongBracket = unprefixed.match(/^(?:\[([^\]]+)\]|【([^】]+)】)\s*(.*)$/)
  if (strongBracket) {
    const inside = (strongBracket[1] || strongBracket[2] || '').trim()
    const rest = stripTrailingColon(strongBracket[3] || '')
    if (!inside || rest.length > 36 || /[。！？!?]/.test(rest)) return null

    const known = matchKnownHeaderCore(inside, rest)
    if (known) return known

    if (rest) {
      const restKnown =
        matchKnownHeaderCore(rest, '') ||
        rest
          .split(/\s*[/／]\s*/)
          .map((part) => matchKnownHeaderCore(part, ''))
          .find(Boolean)
      if (restKnown) {
        const useInsideCode = inside.length <= 12 && !/[。！？!?、,\s]/.test(inside)
        return {
          ...restKnown,
          code: useInsideCode ? inside : restKnown.code,
          autoKey: useInsideCode ? null : restKnown.autoKey,
          label: rest,
        }
      }
      if (inside.length <= 12 && !/[。！？!?、,\s]/.test(inside)) {
        const restKind = matchKindLabel(rest)
        if (restKind) {
          return {
            kind: restKind,
            code: inside,
            label: rest,
            autoKey: null,
          }
        }
        if (/^(?:\d{2,3}|[A-Za-z0-9]{1,4}(?:[-_.][A-Za-z0-9]{1,4})?)$/.test(inside) && !/[。！？!?、,]/.test(rest)) {
          return {
            kind: 'other',
            code: inside,
            label: rest,
            autoKey: null,
          }
        }
      }
    }

    if (!rest && /^\d{2,3}$/.test(inside)) {
      return {
        kind: 'other',
        code: inside,
        label: inside,
        autoKey: null,
      }
    }

    if (!rest && inside.length <= 20 && !/[。！？!?、,]/.test(inside)) {
      return {
        kind: 'other',
        code: '',
        label: inside,
        autoKey: 'CUSTOM',
      }
    }
    return null
  }

  const softBracket = unprefixed.match(/^(?:\(([^)]+)\)|（([^）]+)）|<([^>]+)>|＜([^＞]+)＞)\s*(.*)$/)
  if (softBracket) {
    const inside = (softBracket[1] || softBracket[2] || softBracket[3] || softBracket[4] || '').trim()
    const rest = stripTrailingColon(softBracket[5] || '')
    if (!inside || rest.length > 30 || /[。！？!?]/.test(rest)) return null
    return matchKnownHeaderCore(inside, rest)
  }

  return matchKnownHeaderCore(unprefixed, '')
}

export function assignSectionColumns(sections: ProposedSection[]): ProposedSection[] {
  if (!sections.length) return sections
  const standardCount = sections.filter((s) =>
    /^(?:intro|outro|[1-3][a-c]|c|d)(?:[-_.][0-9a-z]+|['′])?$/i.test(s.code.trim())
  ).length
  const useStandard = standardCount >= Math.max(2, Math.ceil(sections.length * 0.5))

  if (useStandard) {
    let lastCol = 1
    return sections.map((s) => {
      const code = s.code.trim().toUpperCase()
      let col = lastCol
      if (/^INTRO(?:[-_.][0-9A-Z]+)?$/.test(code) || /^1[A-C](?:[-_.][0-9A-Z]+|['′])?$/.test(code)) col = 1
      else if (/^2[A-C](?:[-_.][0-9A-Z]+|['′])?$/.test(code)) col = 2
      else if (/^(?:C|D|3[A-C]|OUTRO)(?:[-_.][0-9A-Z]+|['′])?$/.test(code)) col = 3
      else if (s.kind === 'bridge' || s.kind === 'outro') col = Math.max(2, lastCol)
      col = Math.max(1, Math.min(3, col))
      lastCol = Math.max(lastCol, col)
      return { ...s, column: col as 1 | 2 | 3 }
    })
  }

  const totalLines = sections.reduce((sum, s) => sum + s.lines.length, 0)
  let count = 0
  return sections.map((s) => {
    const col = (Math.min(2, Math.floor((count * 3) / Math.max(1, totalLines))) + 1) as 1 | 2 | 3
    count += s.lines.length
    return { ...s, column: col }
  })
}

export function parseStructureByRules(rawLyrics: string, rawTranslation = ''): StructureProposal {
  const splitLines = (text: string) =>
    text
      .replace(/\r\n?/g, '\n')
      .trimEnd()
      .split('\n')
      .map((l) => l.trim())

  const lrc = parseLrc(rawLyrics, rawTranslation, parseSectionHeader)
  const original = lrc.isLrc ? lrc.rows.map(row => row.jp) : splitLines(rawLyrics)
  const translated = !lrc.isLrc && rawTranslation ? splitLines(rawTranslation) : []

  const originalHeaders = new Set(original.filter((l) => l && parseSectionHeader(l)))
  const isTranslationHeader = (line: string) => {
    if (!line) return false
    if (originalHeaders.has(line)) return true
    const parsed = parseSectionHeader(line)
    return !!parsed && parsed.autoKey !== 'CUSTOM'
  }
  const lyricLineCount = original.filter((l) => l && !parseSectionHeader(l)).length
  const cnNoHeaders = translated.filter((l) => !isTranslationHeader(l))
  const flatCnMatch = translated.length === lyricLineCount
  const alignedCn = !rawTranslation.trim()
    ? []
    : translated.length === original.length
      ? translated.filter((_, i) => original[i] && !parseSectionHeader(original[i]))
      : flatCnMatch
        ? translated
        : cnNoHeaders.length <= lyricLineCount
          ? cnNoHeaders
          : cnNoHeaders.filter(Boolean)

  const counters = { A: 0, B: 0, C: 0 }
  const sections: ProposedSection[] = []
  let current: ProposedSection | null = null
  let lineIdx = 0
  let recognizedHeaders = 0

  function startSection(parsed: ParsedHeader | null): ProposedSection {
    let code = parsed?.code || ''
    let label = parsed?.label || ''
    const kind: SectionKind = parsed?.kind && VALID_KINDS.has(parsed.kind) ? parsed.kind : 'other'

    if (parsed?.seqLetter && parsed?.seqNum && parsed.seqLetter !== 'D') {
      counters[parsed.seqLetter] = Math.max(counters[parsed.seqLetter], parsed.seqNum)
    } else if (parsed?.autoKey && parsed.autoKey !== 'CUSTOM') {
      counters[parsed.autoKey]++
      code = `${counters[parsed.autoKey]}${parsed.autoKey}`
    }

    if (!code) code = String(sections.length + 1).padStart(2, '0')
    if (!label) label = kindLabels[kind] || `段落 ${sections.length + 1}`

    const created: ProposedSection = { code, label, kind, column: 1, lines: [] }
    sections.push(created)
    return created
  }

  for (const [index, row] of original.entries()) {
    if (!row) {
      if (current && current.lines.length) current = null
      continue
    }
    const prepared = lrc.rows[index]
    const header = prepared?.timestamp === undefined ? parseSectionHeader(row) : null
    if (header) {
      recognizedHeaders++
      if (current && current.lines.length === 0) sections.pop()
      current = startSection(header)
      continue
    }
    if (!current) current = startSection(null)
    current.lines.push(prepared ?? {
      jp: row,
      cn: (alignedCn[lineIdx] || '').trim(),
    })
    lineIdx++
  }

  const nonEmpty = sections.filter((s) => s.lines.length > 0)
  if (!nonEmpty.length) {
    return { sections: [], notes: '未识别到有效歌词内容。', engine: 'rules' }
  }

  if (nonEmpty.length === 1 && recognizedHeaders === 0 && nonEmpty[0].code === '01') {
    nonEmpty[0].code = '1A'
    nonEmpty[0].label = 'Verse 1'
    nonEmpty[0].kind = 'verse'
  }

  const withColumns = assignSectionColumns(nonEmpty)
  const totalLines = withColumns.reduce((n, s) => n + s.lines.length, 0)
  const alignedCount = withColumns.reduce((n, s) => n + s.lines.filter((l) => l.cn).length, 0)
  const noteParts = [`离线规则已整理为 ${withColumns.length} 个段落、${totalLines} 行歌词`]
  if (recognizedHeaders > 0) noteParts.push(`识别 ${recognizedHeaders} 处段落标记`)
  if (lrc.pairedCount) noteParts.push(`已配对 ${lrc.pairedCount} 行同时间译文`)
  if (!lrc.isLrc && rawTranslation.trim()) {
    const rawCnCount = flatCnMatch ? translated.filter(Boolean).length : cnNoHeaders.filter(Boolean).length
    if (rawCnCount !== totalLines) {
      noteParts.push(`已对齐 ${alignedCount} 行中文译文（译文共 ${rawCnCount} 行，建议核对）`)
    } else {
      noteParts.push(`已完整对齐 ${alignedCount} 行中文译文`)
    }
  }

  return { sections: withColumns, notes: noteParts.join('，') + '。', engine: 'rules' }
}

/** Serialize an existing song back into raw lyrics & translation text for structure editing. */
export function serializeSongForStructure(song: Song, includeHeaders = true): {
  lyrics: string
  translation: string
} {
  const jpBlocks: string[] = []
  const cnLines: string[] = []
  for (const sec of song.sections) {
    if (!sec.lines.length) continue
    const block: string[] = []
    if (includeHeaders) {
      block.push(sec.label && sec.label !== sec.code ? `[${sec.code}] ${sec.label}` : `[${sec.code}]`)
    }
    for (const line of sec.lines) {
      block.push(textOf(line))
      cnLines.push((line.translation || '').trim())
    }
    jpBlocks.push(block.join('\n'))
  }
  const hasAnyCn = cnLines.some(Boolean)
  return {
    lyrics: jpBlocks.join('\n\n'),
    translation: hasAnyCn ? cnLines.join('\n') : '',
  }
}

export function normalizeForMatch(text: string): string {
  return text.replace(/[\s\u3000]+/g, '').trim()
}

export interface MatchedLineInfo {
  status: 'exact' | 'split' | 'merged' | 'new'
  sourceLines: LyricLine[]
  cnChanged: boolean
  textChanged?: boolean
  hasTimestamp: boolean
  hasAssign: boolean
  commentCount: number
}

export interface StructureDiffAnalysis {
  lineMatches: Map<string, MatchedLineInfo> // key: `${secIdx}:${lineIdx}`
  droppedLines: LyricLine[]
  exactCount: number
  modifiedCount: number
  newCount: number
  preservedTimestamps: number
  lostTimestamps: number
  preservedAssigned: number
  lostAssigned: number
  preservedComments: number
  lostComments: number
}

function lineHasAssign(line: LyricLine): boolean {
  return line.tokens.some((t) => t.assign && t.assign.length > 0)
}

interface FlatExistingLine {
  line: LyricLine
  norm: string
  raw: string
  secIdx: number
  secKind: SectionKind
  globalIdx: number
}

interface FlatProposedLine {
  key: string
  line: ProposedLine
  norm: string
  secIdx: number
  secKind: SectionKind
  globalIdx: number
}

interface StructurePlan {
  sections: LyricSection[]
  analysis: StructureDiffAnalysis
  tokenMap: Map<string, string[]>
  markMap: Map<string, string[]>
}

function weightedLcs(
  rows: number,
  cols: number,
  pairWeight: (ri: number, ci: number) => number
): Array<[number, number]> {
  if (!rows || !cols) return []
  const dp = Array.from({ length: rows + 1 }, () => new Int32Array(cols + 1))
  const take = Array.from({ length: rows }, () => new Uint8Array(cols))
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      const skipRow = dp[i + 1][j]
      const skipCol = dp[i][j + 1]
      let best = skipRow >= skipCol ? skipRow : skipCol
      const weight = pairWeight(i, j)
      if (weight > 0) {
        const matched = weight + dp[i + 1][j + 1]
        if (matched >= best) {
          best = matched
          take[i][j] = 1
        }
      }
      dp[i][j] = best
    }
  }
  const pairs: Array<[number, number]> = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (take[i][j]) {
      pairs.push([i, j])
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++
    } else {
      j++
    }
  }
  return pairs
}

function sharedLineCount(existingSec: LyricSection, proposedSec: ProposedSection): number {
  const counts = new Map<string, number>()
  for (const line of existingSec.lines) {
    const norm = normalizeForMatch(textOf(line))
    if (!norm) continue
    counts.set(norm, (counts.get(norm) || 0) + 1)
  }
  let shared = 0
  for (const pl of proposedSec.lines) {
    const norm = normalizeForMatch(pl.jp)
    const left = counts.get(norm) || 0
    if (left > 0) {
      shared++
      counts.set(norm, left - 1)
    }
  }
  return shared
}

/**
 * Maps non-empty proposed section indices to existing section indices in order,
 * preferring duplicate-code sections with higher line overlap.
 */
function mapProposedSections(
  existingSections: LyricSection[],
  proposed: ProposedSection[]
): Map<number, number> {
  const activeProposed = proposed
    .map((sec, pi) => ({ sec, pi, code: sec.code.trim().toUpperCase() }))
    .filter((item) => item.sec.lines.length > 0 && item.code)
  const existingCodes = existingSections.map((sec) => sec.code.trim().toUpperCase())
  const pairs = weightedLcs(existingSections.length, activeProposed.length, (ei, ai) => {
    if (!existingCodes[ei] || existingCodes[ei] !== activeProposed[ai].code) return 0
    return 1000 + sharedLineCount(existingSections[ei], activeProposed[ai].sec)
  })
  const mapping = new Map<number, number>()
  for (const [ei, ai] of pairs) {
    mapping.set(activeProposed[ai].pi, ei)
  }
  return mapping
}

interface MatchedSpan {
  item: FlatExistingLine
  start: number
  end: number
}

function findMergedSpans(
  targetNorm: string,
  candidates: FlatExistingLine[],
  mappedExistingSec: number | undefined,
  proposedGlobalIdx: number,
  existingCount: number,
  proposedCount: number
): MatchedSpan[] {
  const targetChars = Array.from(targetNorm)
  const targetLen = targetChars.length
  const ranked = candidates
    .map((item) => {
      const candChars = Array.from(item.norm)
      if (!candChars.length || candChars.length >= targetLen) return null
      const starts: number[] = []
      for (let pos = 0; pos <= targetLen - candChars.length; pos++) {
        let ok = true
        for (let k = 0; k < candChars.length; k++) {
          if (targetChars[pos + k] !== candChars[k]) {
            ok = false
            break
          }
        }
        if (ok) starts.push(pos)
      }
      if (!starts.length) return null
      return {
        item,
        len: candChars.length,
        starts,
        sameSec: mappedExistingSec !== undefined && item.secIdx === mappedExistingSec ? 0 : 1,
        dist: Math.abs(
          item.globalIdx / Math.max(1, existingCount) - proposedGlobalIdx / Math.max(1, proposedCount)
        ),
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => a.sameSec - b.sameSec || b.len - a.len || a.dist - b.dist || a.item.globalIdx - b.item.globalIdx)

  const occupied = new Uint8Array(targetLen)
  const chosen: MatchedSpan[] = []
  for (const cand of ranked) {
    const start = cand.starts.find((s) => {
      for (let i = s; i < s + cand.len; i++) {
        if (occupied[i]) return false
      }
      return true
    })
    if (start === undefined) continue
    for (let i = start; i < start + cand.len; i++) occupied[i] = 1
    chosen.push({ item: cand.item, start, end: start + cand.len })
  }
  return chosen.sort((a, b) => a.start - b.start)
}

function fallbackTokens(text: string): Omit<Token, 'id'>[] {
  return Array.from(text).map((ch) => ({
    surface: ch,
    ...(containsKanji(ch) ? { hasKanji: true } : {}),
  }))
}

interface Range {
  start: number
  end: number
}

function overlapsRange(a: Range, ranges: Range[]): boolean {
  return ranges.some((b) => a.start < b.end && b.start < a.end)
}

function findSubstringRange(full: string, targetText: string, usedRanges: Range[]): Range | null {
  const exactHits: Range[] = []
  if (targetText) {
    let from = 0
    while (from <= full.length - targetText.length) {
      const idx = full.indexOf(targetText, from)
      if (idx < 0) break
      exactHits.push({ start: idx, end: idx + targetText.length })
      from = idx + 1
    }
  }
  const freeExact = exactHits.find((r) => !overlapsRange(r, usedRanges))
  if (freeExact) return freeExact
  if (exactHits.length) return exactHits[0]

  const targetChars = Array.from(normalizeForMatch(targetText))
  if (!targetChars.length) return null
  const normUnits: Array<{ ch: string; start: number; end: number }> = []
  let utf16Pos = 0
  for (const ch of full) {
    const end = utf16Pos + ch.length
    if (!/[\s\u3000]/.test(ch)) normUnits.push({ ch, start: utf16Pos, end })
    utf16Pos = end
  }
  const normHits: Range[] = []
  for (let pos = 0; pos <= normUnits.length - targetChars.length; pos++) {
    let ok = true
    for (let k = 0; k < targetChars.length; k++) {
      if (normUnits[pos + k].ch !== targetChars[k]) {
        ok = false
        break
      }
    }
    if (ok) {
      normHits.push({
        start: normUnits[pos].start,
        end: normUnits[pos + targetChars.length - 1].end,
      })
    }
  }
  const freeNorm = normHits.find((r) => !overlapsRange(r, usedRanges))
  return freeNorm || normHits[0] || null
}

/**
 * Slice tokens from an existing parent line matching a substring (used when a line is split),
 * supporting both exact and whitespace-normalized matches.
 */
function sliceParentTokens(
  parent: LyricLine,
  targetText: string,
  usedRanges: Range[] = []
): { tokens: Token[]; assignOrigin: Map<string, string[]>; markOrigin: Map<string, string[]> } {
  const full = textOf(parent)
  const range = findSubstringRange(full, targetText, usedRanges)
  const assignOrigin = new Map<string, string[]>()
  const markOrigin = new Map<string, string[]>()
  if (!range) return { tokens: [], assignOrigin, markOrigin }
  usedRanges.push(range)
  const { start: startIdx, end: endIdx } = range
  const out: Token[] = []
  let pos = 0
  for (const tk of parent.tokens) {
    const tStart = pos
    const tEnd = pos + tk.surface.length
    pos = tEnd
    if (tEnd <= startIdx || tStart >= endIdx) continue
    const sliceStart = Math.max(0, startIdx - tStart)
    const sliceEnd = Math.min(tk.surface.length, endIdx - tStart)
    const surface = tk.surface.slice(sliceStart, sliceEnd)
    if (!surface) continue
    const fullMatch = sliceStart === 0 && sliceEnd === tk.surface.length
    const newId = uid()
    if (!assignOrigin.has(tk.id)) assignOrigin.set(tk.id, [])
    assignOrigin.get(tk.id)!.push(newId)
    if (sliceEnd === tk.surface.length) {
      if (!markOrigin.has(tk.id)) markOrigin.set(tk.id, [])
      markOrigin.get(tk.id)!.push(newId)
    }
    out.push({
      ...tk,
      id: newId,
      surface,
      hasKanji: containsKanji(surface),
      reading: fullMatch ? tk.reading : undefined,
      romaji: fullMatch ? tk.romaji : undefined,
      assign: tk.assign ? [...tk.assign] : undefined,
      marks: fullMatch && tk.marks ? [...tk.marks] : undefined,
    })
  }
  return { tokens: out, assignOrigin, markOrigin }
}

type LinePlan =
  | { kind: 'exact'; source: FlatExistingLine; textChanged: boolean }
  | { kind: 'split'; source: FlatExistingLine }
  | { kind: 'merged'; sources: FlatExistingLine[] }
  | { kind: 'new' }

function buildStructurePlan(
  song: Song,
  proposed: ProposedSection[],
  tokenizedMap: Map<string, Omit<Token, 'id'>[]>
): StructurePlan {
  const existingFlat: FlatExistingLine[] = []
  song.sections.forEach((sec, secIdx) => {
    sec.lines.forEach((line) => {
      const raw = textOf(line)
      existingFlat.push({
        line,
        norm: normalizeForMatch(raw),
        raw,
        secIdx,
        secKind: sec.kind,
        globalIdx: existingFlat.length,
      })
    })
  })

  const proposedFlat: FlatProposedLine[] = []
  proposed.forEach((sec, secIdx) => {
    sec.lines.forEach((line, li) => {
      proposedFlat.push({
        key: `${secIdx}:${li}`,
        line,
        norm: normalizeForMatch(line.jp),
        secIdx,
        secKind: sec.kind,
        globalIdx: proposedFlat.length,
      })
    })
  })

  const sectionMapping = mapProposedSections(song.sections, proposed)
  const usedExisting = new Set<string>()
  const planByKey = new Map<string, LinePlan>()
  const anchors: Array<{ eg: number; pg: number }> = []

  // Pass 1A: Section-aware exact matching (weighted LCS inside mapped section pairs)
  const existingBySec = new Map<number, FlatExistingLine[]>()
  for (const item of existingFlat) {
    if (!existingBySec.has(item.secIdx)) existingBySec.set(item.secIdx, [])
    existingBySec.get(item.secIdx)!.push(item)
  }
  const proposedBySec = new Map<number, FlatProposedLine[]>()
  for (const item of proposedFlat) {
    if (!proposedBySec.has(item.secIdx)) proposedBySec.set(item.secIdx, [])
    proposedBySec.get(item.secIdx)!.push(item)
  }

  for (const [pSecIdx, eSecIdx] of sectionMapping.entries()) {
    const eLines = existingBySec.get(eSecIdx) || []
    const pLines = proposedBySec.get(pSecIdx) || []
    const pairs = weightedLcs(eLines.length, pLines.length, (ei, pi) => {
      const e = eLines[ei]
      const p = pLines[pi]
      if (!e.norm || e.norm !== p.norm) return 0
      return 1000 + (e.raw === p.line.jp ? 1 : 0)
    })
    for (const [ei, pi] of pairs) {
      const e = eLines[ei]
      const p = pLines[pi]
      usedExisting.add(e.line.id)
      planByKey.set(p.key, { kind: 'exact', source: e, textChanged: e.raw !== p.line.jp })
      anchors.push({ eg: e.globalIdx, pg: p.globalIdx })
    }
  }

  // Pass 1B: Global anchor-aware exact matching for remaining lines across renamed/unmapped sections
  const remExisting = existingFlat.filter((e) => !usedExisting.has(e.line.id) && e.norm)
  const remProposed = proposedFlat.filter((p) => !planByKey.has(p.key) && p.norm)
  const anchorCount = anchors.length
  const globalPairs = weightedLcs(remExisting.length, remProposed.length, (ei, pi) => {
    const e = remExisting[ei]
    const p = remProposed[pi]
    if (e.norm !== p.norm) return 0
    let consistent = 0
    for (const a of anchors) {
      if ((a.eg < e.globalIdx) === (a.pg < p.globalIdx)) consistent++
    }
    const anchorScore = anchorCount ? Math.round((consistent * 100) / anchorCount) : 0
    return 1000 + anchorScore + (e.raw === p.line.jp ? 10 : 0) + (e.secKind === p.secKind ? 5 : 0)
  })
  for (const [ei, pi] of globalPairs) {
    const e = remExisting[ei]
    const p = remProposed[pi]
    usedExisting.add(e.line.id)
    planByKey.set(p.key, { kind: 'exact', source: e, textChanged: e.raw !== p.line.jp })
  }

  // Pass 1C: Leftover exact match for lines moved/reordered across sections
  const leftoverPool = new Map<string, FlatExistingLine[]>()
  for (const e of existingFlat) {
    if (usedExisting.has(e.line.id) || !e.norm) continue
    if (!leftoverPool.has(e.norm)) leftoverPool.set(e.norm, [])
    leftoverPool.get(e.norm)!.push(e)
  }
  for (const p of proposedFlat) {
    if (planByKey.has(p.key) || !p.norm) continue
    const bucket = leftoverPool.get(p.norm)
    if (!bucket?.length) continue
    const rawIdx = bucket.findIndex((e) => e.raw === p.line.jp)
    const hit = rawIdx >= 0 ? bucket.splice(rawIdx, 1)[0] : bucket.shift()!
    usedExisting.add(hit.line.id)
    planByKey.set(p.key, { kind: 'exact', source: hit, textChanged: hit.raw !== p.line.jp })
  }

  // Pass 2: Split / Merge heuristics against remaining unmatched existing lines
  const remaining = existingFlat.filter((e) => !usedExisting.has(e.line.id))
  const splitParentIds = new Set<string>()
  const mergeClaimedIds = new Set<string>()

  for (const p of proposedFlat) {
    if (planByKey.has(p.key)) continue
    if (!p.norm) {
      planByKey.set(p.key, { kind: 'new' })
      continue
    }

    const mappedSec = sectionMapping.get(p.secIdx)
    const splitCandidates = remaining
      .filter((orig) => {
        if (mergeClaimedIds.has(orig.line.id)) return false
        return orig.norm.length > p.norm.length && orig.norm.includes(p.norm)
      })
      .sort((a, b) => {
        const aSame = mappedSec !== undefined && a.secIdx === mappedSec ? 0 : 1
        const bSame = mappedSec !== undefined && b.secIdx === mappedSec ? 0 : 1
        if (aSame !== bSame) return aSame - bSame
        const aSplit = splitParentIds.has(a.line.id) ? 0 : 1
        const bSplit = splitParentIds.has(b.line.id) ? 0 : 1
        if (aSplit !== bSplit) return aSplit - bSplit
        return a.norm.length - b.norm.length || a.globalIdx - b.globalIdx
      })
    if (splitCandidates.length > 0) {
      const parent = splitCandidates[0]
      splitParentIds.add(parent.line.id)
      planByKey.set(p.key, { kind: 'split', source: parent })
      continue
    }

    const mergeCandidates = remaining.filter(
      (orig) => !splitParentIds.has(orig.line.id) && !mergeClaimedIds.has(orig.line.id)
    )
    const spans = findMergedSpans(
      p.norm,
      mergeCandidates,
      mappedSec,
      p.globalIdx,
      existingFlat.length,
      proposedFlat.length
    )
    if (spans.length > 0) {
      spans.forEach((s) => mergeClaimedIds.add(s.item.line.id))
      planByKey.set(p.key, { kind: 'merged', sources: spans.map((s) => s.item) })
      continue
    }

    planByKey.set(p.key, { kind: 'new' })
  }

  // Build concrete sections & derive stats from the exact same applied output
  const commentsByLine = new Map<string, number>()
  for (const c of song.comments) {
    if (c.lineId !== 'GLOBAL') {
      commentsByLine.set(c.lineId, (commentsByLine.get(c.lineId) || 0) + 1)
    }
  }

  const lineMatches = new Map<string, MatchedLineInfo>()
  const claimedIds = new Set<string>()
  const touchedSourceIds = new Set<string>()
  const timestampSourceIds = new Set<string>()
  const assignedSourceIds = new Set<string>()
  const usedParentRanges = new Map<string, Range[]>()
  const nextSections: LyricSection[] = []
  const planTokenMap = new Map<string, string[]>()
  const planMarkMap = new Map<string, string[]>()
  const pushIds = (map: Map<string, string[]>, oldId: string, ids: string[]) => {
    if (!map.has(oldId)) map.set(oldId, [])
    const target = map.get(oldId)!
    for (const id of ids) {
      if (!target.includes(id)) target.push(id)
    }
  }
  for (const item of existingFlat) {
    for (const tk of item.line.tokens) {
      planTokenMap.set(tk.id, [])
      planMarkMap.set(tk.id, [])
    }
  }

  let exactCount = 0
  let modifiedCount = 0
  let newCount = 0

  proposed.forEach((sec, si) => {
    if (!sec.lines.length) return
    const mappedExistingSec = sectionMapping.get(si)
    const reusedSecId = mappedExistingSec !== undefined ? song.sections[mappedExistingSec]?.id : undefined

    const nextLines: LyricLine[] = sec.lines.map((pl, li) => {
      const mapKey = `${si}:${li}`
      const plan = planByKey.get(mapKey) || { kind: 'new' as const }
      const cn = pl.cn.trim() || undefined
      const fresh = tokenizedMap.get(pl.jp) || tokenizedMap.get(pl.jp.trim())

      if (plan.kind === 'exact') {
        const hit = plan.source.line
        const orig = structuredClone(hit)
        claimedIds.add(orig.id)
        touchedSourceIds.add(hit.id)
        orig.translation = cn
        if (pl.timestamp !== undefined) orig.timestamp = pl.timestamp
        if (plan.textChanged) {
          modifiedCount++
          orig.isEnglish = /^[\x20-\x7e]+$/.test(pl.jp)
          const tokenToSource = new Map(orig.tokens.map((t) => [t.id, hit.id]))
          const remapped = retokenize(orig, fresh || fallbackTokens(pl.jp), true)
          for (const [oldId, ids] of remapped.tokenMap) pushIds(planTokenMap, oldId, ids)
          for (const [oldId, ids] of remapped.markMap) pushIds(planMarkMap, oldId, ids)
          for (const tok of orig.tokens) {
            if (tok.assign?.length && tokenToSource.has(tok.id)) assignedSourceIds.add(hit.id)
          }
        } else {
          exactCount++
          for (const tok of orig.tokens) {
            pushIds(planTokenMap, tok.id, [tok.id])
            pushIds(planMarkMap, tok.id, [tok.id])
          }
          if (lineHasAssign(orig)) assignedSourceIds.add(hit.id)
        }
        if (hit.timestamp !== undefined && orig.timestamp === hit.timestamp) timestampSourceIds.add(hit.id)
        lineMatches.set(mapKey, {
          status: 'exact',
          sourceLines: [hit],
          cnChanged: (hit.translation || '').trim() !== pl.cn.trim(),
          textChanged: plan.textChanged,
          hasTimestamp: orig.timestamp !== undefined,
          hasAssign: lineHasAssign(orig),
          commentCount: commentsByLine.get(hit.id) || 0,
        })
        return orig
      }

      if (plan.kind === 'split') {
        modifiedCount++
        const parent = plan.source.line
        const firstClaim = !claimedIds.has(parent.id)
        const lineId = firstClaim ? parent.id : uid()
        claimedIds.add(lineId)
        touchedSourceIds.add(parent.id)

        const ranges = usedParentRanges.get(parent.id) || []
        usedParentRanges.set(parent.id, ranges)
        const { tokens: sliced, assignOrigin, markOrigin } = sliceParentTokens(parent, pl.jp, ranges)
        const tokenToSource = new Map(sliced.map((t) => [t.id, parent.id]))
        const line: LyricLine = {
          id: lineId,
          code: '',
          tokens: sliced.length ? sliced : (fresh || fallbackTokens(pl.jp)).map((t) => ({ ...t, id: uid() })),
          translation: cn,
          timestamp: pl.timestamp ?? (firstClaim ? parent.timestamp : undefined),
          gapBefore: firstClaim ? parent.gapBefore : undefined,
          isEnglish: /^[\x20-\x7e]+$/.test(pl.jp),
        }
        if (sliced.length && (fresh || sliced.map((t) => t.surface).join('') !== pl.jp)) {
          const remapped = retokenize(line, fresh || fallbackTokens(pl.jp), true)
          for (const [oldId, midIds] of assignOrigin) {
            for (const midId of midIds) pushIds(planTokenMap, oldId, remapped.tokenMap.get(midId) || [])
          }
          for (const [oldId, midIds] of markOrigin) {
            for (const midId of midIds) pushIds(planMarkMap, oldId, remapped.markMap.get(midId) || [])
          }
        } else {
          for (const [oldId, ids] of assignOrigin) pushIds(planTokenMap, oldId, ids)
          for (const [oldId, ids] of markOrigin) pushIds(planMarkMap, oldId, ids)
        }
        if (firstClaim && parent.timestamp !== undefined && line.timestamp === parent.timestamp) timestampSourceIds.add(parent.id)
        for (const tok of line.tokens) {
          if (tok.assign?.length && tokenToSource.has(tok.id)) assignedSourceIds.add(parent.id)
        }
        lineMatches.set(mapKey, {
          status: 'split',
          sourceLines: [parent],
          cnChanged: (parent.translation || '').trim() !== pl.cn.trim(),
          hasTimestamp: line.timestamp !== undefined,
          hasAssign: lineHasAssign(line),
          commentCount: firstClaim ? commentsByLine.get(parent.id) || 0 : 0,
        })
        return line
      }

      if (plan.kind === 'merged') {
        modifiedCount++
        const sources = plan.sources.map((s) => s.line)
        const primary = sources[0]
        const firstClaim = !claimedIds.has(primary.id)
        const lineId = firstClaim ? primary.id : uid()
        claimedIds.add(lineId)
        sources.forEach((p) => touchedSourceIds.add(p.id))

        const tokenToSource = new Map<string, string>()
        const combinedToOrig = new Map<string, string>()
        const combinedTokens: Token[] = sources.flatMap((p) =>
          p.tokens.map((t) => {
            const id = uid()
            tokenToSource.set(id, p.id)
            combinedToOrig.set(id, t.id)
            return {
              ...t,
              id,
              assign: t.assign ? [...t.assign] : undefined,
              marks: t.marks ? [...t.marks] : undefined,
            }
          })
        )
        const tsSource = sources.find((p) => p.timestamp !== undefined && (pl.timestamp === undefined || p.timestamp === pl.timestamp))
        const line: LyricLine = {
          id: lineId,
          code: '',
          tokens: combinedTokens,
          translation: cn,
          timestamp: pl.timestamp ?? tsSource?.timestamp,
          gapBefore: primary.gapBefore,
          isEnglish: /^[\x20-\x7e]+$/.test(pl.jp),
        }
        const remapped = retokenize(line, fresh || fallbackTokens(pl.jp), true)
        for (const [midId, origId] of combinedToOrig) {
          pushIds(planTokenMap, origId, remapped.tokenMap.get(midId) || [])
          pushIds(planMarkMap, origId, remapped.markMap.get(midId) || [])
        }
        if (tsSource) timestampSourceIds.add(tsSource.id)
        for (const tok of line.tokens) {
          const srcId = tokenToSource.get(tok.id)
          if (tok.assign?.length && srcId) assignedSourceIds.add(srcId)
        }
        lineMatches.set(mapKey, {
          status: 'merged',
          sourceLines: sources,
          cnChanged:
            sources
              .map((p) => (p.translation || '').trim())
              .filter(Boolean)
              .join(' ') !== pl.cn.trim(),
          hasTimestamp: line.timestamp !== undefined,
          hasAssign: lineHasAssign(line),
          commentCount: firstClaim ? commentsByLine.get(primary.id) || 0 : 0,
        })
        return line
      }

      newCount++
      const line: LyricLine = {
        id: uid(),
        code: '',
        tokens: (fresh || fallbackTokens(pl.jp)).map((t) => ({ ...t, id: uid() })),
        translation: cn,
        timestamp: pl.timestamp,
        isEnglish: /^[\x20-\x7e]+$/.test(pl.jp),
      }
      lineMatches.set(mapKey, {
        status: 'new',
        sourceLines: [],
        cnChanged: false,
        hasTimestamp: line.timestamp !== undefined,
        hasAssign: false,
        commentCount: 0,
      })
      return line
    })

    nextSections.push({
      id: reusedSecId || uid(),
      code: sec.code.trim() || String(si + 1).padStart(2, '0'),
      label: sec.label.trim() || kindLabels[sec.kind],
      kind: sec.kind,
      column: sec.column,
      lines: nextLines,
    })
  })

  const existingLines = existingFlat.map((e) => e.line)
  const keptLineIds = new Set(nextSections.flatMap((s) => s.lines.map((l) => l.id)))
  const droppedLines = existingLines.filter((l) => !touchedSourceIds.has(l.id))
  const preservedTimestamps = existingLines.filter(
    (l) => l.timestamp !== undefined && timestampSourceIds.has(l.id)
  ).length
  const lostTimestamps = existingLines.filter(
    (l) => l.timestamp !== undefined && !timestampSourceIds.has(l.id)
  ).length
  const preservedAssigned = existingLines.filter(
    (l) => lineHasAssign(l) && assignedSourceIds.has(l.id)
  ).length
  const lostAssigned = existingLines.filter(
    (l) => lineHasAssign(l) && !assignedSourceIds.has(l.id)
  ).length

  let preservedComments = 0
  let lostComments = 0
  for (const c of song.comments) {
    if (c.lineId === 'GLOBAL') continue
    if (keptLineIds.has(c.lineId)) preservedComments++
    else lostComments++
  }

  return {
    sections: nextSections,
    tokenMap: planTokenMap,
    markMap: planMarkMap,
    analysis: {
      lineMatches,
      droppedLines,
      exactCount,
      modifiedCount,
      newCount,
      preservedTimestamps,
      lostTimestamps,
      preservedAssigned,
      lostAssigned,
      preservedComments,
      lostComments,
    },
  }
}

/**
 * Computes how each proposed line maps to existing song lines (section-aware exact, split, merge, or new)
 * using the exact same build logic as applyStructureToSong.
 */
export function analyzeStructureDiff(song: Song, proposed: ProposedSection[]): StructureDiffAnalysis {
  return buildStructurePlan(song, proposed, new Map()).analysis
}

/**
 * Convert proposed sections into brand-new LyricSection[] (for Import New Song).
 */
export function buildSectionsFromProposal(
  proposed: ProposedSection[],
  tokenizedMap: Map<string, Omit<Token, 'id'>[]>
): LyricSection[] {
  return proposed
    .filter((s) => s.lines.length > 0)
    .map((sec) => ({
      id: uid(),
      code: sec.code.trim() || '1A',
      label: sec.label.trim() || kindLabels[sec.kind],
      kind: sec.kind,
      column: sec.column,
      lines: sec.lines.map((pl) => {
        const fresh = tokenizedMap.get(pl.jp) || fallbackTokens(pl.jp)
        return {
          id: uid(),
          code: '',
          tokens: fresh.map((t) => ({ ...t, id: uid() })),
          isEnglish: /^[\x20-\x7e]+$/.test(pl.jp),
          translation: pl.cn.trim() || undefined,
          timestamp: pl.timestamp,
        }
      }),
    }))
}

/**
 * Safely applies a proposed structure onto an existing Song draft (inside `change()` for Ctrl+Z undo).
 * Preserves existing line IDs, tokens, readings, assignments, marks, timestamps, and comments.
 */
export function applyStructureToSong(
  draft: Song,
  proposed: ProposedSection[],
  tokenizedMap: Map<string, Omit<Token, 'id'>[]>
) {
  const plan = buildStructurePlan(draft, proposed, tokenizedMap)
  if (plan.sections.length > 0) {
    draft.sections = plan.sections
    renumber(draft)
    const validTokenIds = new Set(linesOf(draft).flatMap((l) => l.tokens.map((t) => t.id)))
    remapAssignVersions(draft, plan.tokenMap, {
      markMap: plan.markMap,
      skipVersionId: draft.activeAssignVersionId,
      validTokenIds,
    })
    syncActiveVersionFromTokens(draft)
  }
}

/**
 * Helper to batch-tokenize unique lines needed by a proposal, gracefully falling back if offline.
 */
export async function tokenizeProposalLines(
  proposed: ProposedSection[],
  existingSong: Song | null,
  dict: CustomDictEntry[],
  tokenizeFn: (
    lines: string[],
    customDict: CustomDictEntry[]
  ) => Promise<Array<Array<{ surface: string; reading?: string; romaji?: string; hasKanji?: boolean }>>>
): Promise<Map<string, Omit<Token, 'id'>[]>> {
  const needed = new Set<string>()
  const exactExisting = new Set<string>(
    existingSong ? linesOf(existingSong).map((l) => textOf(l)) : []
  )

  for (const sec of proposed) {
    for (const pl of sec.lines) {
      const jp = pl.jp.trim()
      if (!jp) continue
      // Only skip tokenizing if exact raw match exists in current song
      if (!existingSong || !exactExisting.has(jp)) {
        needed.add(jp)
      }
    }
  }

  const result = new Map<string, Omit<Token, 'id'>[]>()
  const list = Array.from(needed)
  if (!list.length) return result

  try {
    const tokenized = await tokenizeFn(list, dict)
    list.forEach((jp, idx) => {
      if (tokenized[idx]?.length) result.set(jp, tokenized[idx])
    })
  } catch {
    // Offline graceful fallback: leave map empty so buildSectionsFromProposal / applyStructureToSong falls back safely
  }
  return result
}

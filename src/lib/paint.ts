import type { LyricLine, Song } from '../types'
import { syncActiveVersionFromTokens } from './assignVersions.ts'

export type PaintPoint = { id: string; i: number }
type PaintRange = { word: boolean; from?: PaintPoint; to: PaintPoint }

// Drag and Shift both span the previous anchor and the current point, in either direction.
export function tokensInRange(song: Song, { word, from, to }: PaintRange) {
  const rows = song.sections.flatMap(section => section.lines)
  const tokens = rows.flatMap(line => line.tokens)
  const first = rows.find(line => line.id === from?.id)
  const last = rows.find(line => line.id === to.id)
  if (!last?.tokens.length) return []
  const bounds = (line: LyricLine, i: number) => word
    ? [tokens.indexOf(line.tokens[i])]
    : [tokens.indexOf(line.tokens[0]), tokens.indexOf(line.tokens.at(-1)!)]
  const range = [
    ...bounds(last, to.i),
    ...(first && from && (!word || first.tokens[from.i]) ? bounds(first, from.i) : []),
  ].filter(n => n >= 0)
  return range.length ? tokens.slice(Math.min(...range), Math.max(...range) + 1) : []
}

export function paintRange(song: Song, range: PaintRange, active?: string[]) {
  for (const token of tokensInRange(song, range)) token.assign = active?.length ? [...active] : undefined
  syncActiveVersionFromTokens(song)
}

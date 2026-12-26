import type { AuthUser, LyricLine, Song, Token } from '../types'

const hasLyrics = (token: Token) => /[\p{L}\p{N}]/u.test(token.surface)
const linesOf = (song: Song) => song.sections.flatMap(section => section.lines)

export function isMemberToken(token: Token, memberId: string, includeAll = true) {
  if (!memberId || !token.assign || !hasLyrics(token)) return false
  return token.assign.includes('ALL') ? includeAll : token.assign.includes(memberId)
}

export function isMemberLine(line: LyricLine, memberId: string, includeAll = true) {
  return line.tokens.some(token => isMemberToken(token, memberId, includeAll))
}

export function practiceRows(song: Song, memberId: string, includeAll = true) {
  const rows: { line: LyricLine; isLeadIn: boolean }[] = []
  let previous: LyricLine | undefined
  for (const line of linesOf(song)) {
    if (!line.tokens.some(hasLyrics)) continue
    if (isMemberLine(line, memberId, includeAll)) {
      if (previous && rows.at(-1)?.line !== previous) rows.push({ line: previous, isLeadIn: true })
      rows.push({ line, isLeadIn: false })
    }
    previous = line
  }
  return rows
}

export function cueNext(song: Song, playingLine: string | undefined, memberId: string, includeAll = true) {
  if (!playingLine || !memberId) return
  const lines = linesOf(song)
  const current = lines.findIndex(line => line.id === playingLine)
  if (current < 0 || isMemberLine(lines[current], memberId, includeAll)) return
  const next = lines.slice(current + 1).find(line => line.tokens.some(hasLyrics))
  if (next && isMemberLine(next, memberId, includeAll)) return next
}

export function nextMemberLine(
  song: Song, fromId: string | undefined, memberId: string, direction: 1 | -1, includeAll = true
) {
  const lines = linesOf(song)
  const index = lines.findIndex(line => line.id === fromId)
  const start = index < 0 && direction === -1 ? lines.length : index
  for (let i = start + direction; i >= 0 && i < lines.length; i += direction) {
    if (isMemberLine(lines[i], memberId, includeAll)) return lines[i]
  }
}

export const computePrerollStart = (timestamp: number, prerollSec = 2) => Math.max(0, timestamp - prerollSec)
export const isPracticeTime = (time: number | undefined): time is number =>
  time !== undefined && Number.isFinite(time) && time >= 0

export function loopProblem(start: number, end: number, duration: number) {
  if (!isPracticeTime(start) || !isPracticeTime(end)) return '循环时间码无效'
  if (end <= start) return 'B 点应晚于 A 点'
  // Compare endpoints rather than subtracting nearly equal floats (2.3 - 2 rounds below 0.3).
  if (end < start + 0.3) return '循环区间不能短于 0.3 秒'
  if (duration > 0 && (start >= duration || end > duration)) return '循环区间超出当前音频时长'
  return ''
}

// Never infer a boundary from the filtered personal view: intervening voices still end a phrase.
export function resolvePracticeLoop(song: Song, startLineId: string, endLineId: string, duration: number) {
  const lines = linesOf(song)
  const first = lines.findIndex(line => line.id === startLineId)
  const last = lines.findIndex(line => line.id === endLineId)
  if (first < 0 || last < first) return '循环行范围无效'
  const timestamps = lines.slice(first, last + 1).map(line => line.timestamp).filter(isPracticeTime)
  if (!timestamps.length) return '所选歌词还没有有效时间码'
  if (timestamps.some((time, index) => index > 0 && time < timestamps[index - 1])) return '所选歌词的时间码倒序，请先校正打点'
  const start = computePrerollStart(timestamps[0], 1)
  const lastTime = timestamps.at(-1)!
  const next = lines.slice(last + 1).find(line => isPracticeTime(line.timestamp) && line.timestamp > lastTime)
  const end = next?.timestamp ?? duration
  if (duration > 0 && lastTime >= duration) return '所选歌词已到达或超出音频末尾'
  if (!Number.isFinite(end) || end <= lastTime) return '缺少下一句时间码或有效音频时长'
  return loopProblem(start, end, duration) || { start, end }
}

export function computeLoopBounds(song: Song, startLineId: string, endLineId: string, duration: number) {
  const result = resolvePracticeLoop(song, startLineId, endLineId, duration)
  return typeof result === 'string' ? null : result
}

function boundIds(song: Song, user?: AuthUser | null) {
  return new Set(user?.memberBindings?.filter(binding => binding.groupId === song.groupId).map(binding => binding.memberId))
}

export function resolveDefaultFocusMemberId(song: Song, currentUser?: AuthUser | null) {
  if (currentUser?.role !== 'member') return ''
  const ids = boundIds(song, currentUser)
  const matches = song.members.filter(member => ids.has(member.id))
  return matches.length === 1 ? matches[0].id : ''
}

export function sortedPracticeMembers(song: Song, currentUser?: AuthUser | null) {
  const ids = boundIds(song, currentUser)
  return [...song.members].sort((a, b) => Number(ids.has(b.id)) - Number(ids.has(a.id)))
}

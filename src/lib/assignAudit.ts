import type { LyricLine, Song } from '../types'
import { measureAssignments, validCue } from './assignStats.ts'
import { formatLrcTime } from './kana.ts'

export interface AssignmentIssue {
  id: string
  severity: 'error' | 'warn' | 'info'
  code: 'partial' | 'unassigned' | 'breath' | 'switches' | 'no-solo' | 'imbalance'
    | 'reversed-time' | 'missing-time' | 'unknown-member' | 'mixed-all'
  title: string
  detail: string
  lineId: string
}

export function auditAssignments(song: Song): AssignmentIssue[] {
  const rows = measureAssignments(song)
  const issues: AssignmentIssue[] = []
  const members = new Map(song.members.map(m => [m.id, { name: m.name, solo: 0, units: 0 }]))
  let previousCue: number | undefined
  let hasAll = false
  function report(line: LyricLine, severity: AssignmentIssue['severity'], code: AssignmentIssue['code'],
    title: string, detail: string, subject = '') {
    issues.push({ id: `${code}:${line.id}:${subject}`, severity, code, title, detail, lineId: line.id })
  }

  const flags = rows.map(({ line, tokens }) => {
    const time = line.timestamp
    if (validCue(time)) {
      if (previousCue !== undefined && time < previousCue) {
        report(line, 'error', 'reversed-time', `${line.code} 时间码倒挂`,
          `本行 ${formatLrcTime(time).slice(1, -1)}，早于上一个打点 ${formatLrcTime(previousCue).slice(1, -1)}。`)
      }
      previousCue = time
    }
    const stale = new Set<string>()
    let mixed = false, missing = 0, switches = 0
    let previous: string | undefined
    for (const token of tokens) {
      for (const id of token.unknown) stale.add(id)
      mixed ||= token.mixedAll
      if (token.bucket === 'unassigned') {
        missing++
        continue
      }
      const key = token.bucket === 'all' ? 'ALL' : JSON.stringify(token.members)
      if (previous !== undefined && previous !== key) switches++
      previous = key
      if (token.bucket === 'all') hasAll = true
      for (const id of token.members) {
        const member = members.get(id)!
        member.units += token.units
        if (token.bucket === 'solo') member.solo += token.units
      }
    }
    if (stale.size) report(line, 'warn', 'unknown-member', `${line.code} 成员已不在编`, `检查残留 ID：${[...stale].join('、')}。`)
    if (mixed) report(line, 'warn', 'mixed-all', `${line.code} ALL 与个人混用`, '同一处只应选全员或具体成员。统计按 ALL 计。')
    if (missing && missing < tokens.length) report(line, 'warn', 'partial', `${line.code} 行内漏分`, `还有 ${missing} 处歌词没有分配成员。`)
    if (switches >= 4) report(line, 'warn', 'switches', `${line.code} 切人 ${switches} 次`, '检查行内交接是否过于密集。')
    const solo = tokens[0]?.members[0]
    return {
      unassigned: missing > 0 && missing === tokens.length,
      missingTime: tokens.length > 0 && !validCue(time),
      solo: solo && tokens.every(t => t.bucket === 'solo' && t.members[0] === solo) ? solo : undefined,
      breath: line.tokens.some(t => t.marks?.includes('breath')),
    }
  })

  // Fold each kind independently: a missing timestamp must not split a vocal run (or vice versa).
  function ranges(key: 'unassigned' | 'missingTime' | 'solo') {
    for (let start = 0; start < rows.length;) {
      const value = flags[start][key]
      if (!value) { start++; continue }
      let end = start + 1
      while (end < rows.length && flags[end][key] === value) end++
      const count = end - start
      const { line } = rows[start]
      const label = count === 1 ? line.code : `${line.code}–${rows[end - 1].line.code} 共 ${count} 行`
      if (key === 'unassigned') {
        report(line, 'info', 'unassigned', `${label} 未分配`, '整行歌词没有指定演唱成员。')
      } else if (key === 'missingTime') {
        report(line, 'info', 'missing-time', `${label} 缺少打点`, '补上时间码后可跟随播放定位。')
      } else if (count >= 4 && !flags.slice(start, end).some(f => f.breath)) {
        const name = members.get(flags[start].solo!)!.name
        report(line, 'warn', 'breath', `${label} 连续独唱`, `${name} 连唱期间没有换气记号，请确认换气位置。`)
      }
      start = end
    }
  }
  ranges('unassigned')
  if (previousCue !== undefined) ranges('missingTime')
  ranges('solo')

  const first = rows.find(r => r.total)?.line
  if (first) {
    for (const [id, member] of members) {
      if (member.solo) continue
      const detail = member.units ? '仅参与多人合唱，未分到独唱。' : hasAll ? '仅参与 ALL 齐唱。' : '没有分到演唱内容。'
      report(first, 'info', 'no-solo', `${member.name} 无独唱`, detail, id)
    }
    const ranked = [...members.values()].sort((a, b) => a.units - b.units)
    const min = ranked[0], max = ranked[ranked.length - 1]
    if (ranked.length >= 2 && min.units > 0 && max.units / min.units >= 2.5) {
      report(first, 'info', 'imbalance', '成员分配量差距较大',
        `不含 ALL、多人按全额计，${max.name} 的参与量是 ${min.name} 的 ${(max.units / min.units).toFixed(1)} 倍。`)
    }
  }
  const priority = { error: 0, warn: 1, info: 2 }
  return issues.sort((a, b) => priority[a.severity] - priority[b.severity])
}

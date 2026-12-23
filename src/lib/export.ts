import type { Song, ReviewComment, CustomDictEntry, WorkbenchDB } from '../types'
import { formatLrcTime, formatTime, linePlainText } from './kana'

export const COMMENT_CAT_LABELS: Record<string, string> = {
  vocal: '唱法/读音',
  word: '歌词修改',
  rhythm: '节奏/断句',
  mix: '混音/后期',
  assign: '歌割调整',
  other: '其他',
}

export const COMMENT_STATUS_LABELS: Record<string, string> = {
  open: '待处理',
  modified: '已修改',
  resolved: '已确认',
}

export const VOCAL_MARK_LABELS: Record<string, { symbol: string; label: string }> = {
  breath: { symbol: 'V', label: '换气' },
  break: { symbol: '/', label: '断句' },
  sustain: { symbol: '—', label: '拖音' },
  emphasis: { symbol: '•', label: '重音' },
  whisper: { symbol: '°', label: '气声' },
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function oneLine(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, ' ').trim()
}

function sanitizeLrcTag(value: string): string {
  return oneLine(value).replace(/\[/g, '（').replace(/\]/g, '）')
}

export function exportPlainText(song: Song, mode: 'plain' | 'bracket' | 'kana' = 'plain') {
  const out: string[] = [song.title, [song.subtitle, song.version].filter(Boolean).join(' '), '']
  for (const sec of song.sections) {
    out.push(`[${sec.code}] ${sec.label}`)
    for (const line of sec.lines) {
      if (mode === 'plain') {
        out.push(linePlainText(line.tokens))
      } else if (mode === 'kana') {
        out.push(
          line.tokens
            .map((t) => t.reading || t.surface)
            .join('')
            .trim()
        )
      } else {
        out.push(
          line.tokens
            .map((t) => (t.hasKanji && t.reading ? `${t.surface}(${t.reading})` : t.surface))
            .join('')
            .trim()
        )
      }
    }
    out.push('')
  }
  const suffix = mode === 'bracket' ? '_括号注音' : mode === 'kana' ? '_纯假名' : '_纯文本'
  downloadBlob(new Blob([out.join('\n')], { type: 'text/plain;charset=utf-8' }), `${song.title}${suffix}.txt`)
}

export function exportLrc(song: Song) {
  const rows = song.sections.flatMap((section) => section.lines)
  const missing = rows.filter((row) => typeof row.timestamp !== 'number' || !Number.isFinite(row.timestamp)).length
  if (missing === rows.length) return window.alert('还没有打点，请先在录音提词中为歌词打点。')
  if (missing && !window.confirm('有 ' + missing + ' 行尚未打点。仅导出已打点的歌词？')) return
  const lines: string[] = [
    `[ti:${sanitizeLrcTag(song.title)}]`,
    song.subtitle ? `[ar:${sanitizeLrcTag(song.subtitle)}]` : '',
    song.bpm ? `[bpm:${song.bpm}]` : '',
  ].filter(Boolean)

  const timed = rows
    .map((line, index) => ({ line, index }))
    .filter(
      (item): item is { line: typeof item.line & { timestamp: number }; index: number } =>
        typeof item.line.timestamp === 'number' && Number.isFinite(item.line.timestamp)
    )
    .sort((a, b) => a.line.timestamp - b.line.timestamp || a.index - b.index)

  for (const { line } of timed) {
    const text = linePlainText(line.tokens)
    const t = formatLrcTime(line.timestamp)
    lines.push(`${t}${text}`)
  }
  downloadBlob(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }), `${song.title}.lrc`)
}

export function buildReviewMarkdown(song: Song): string {
  const lineMap = new Map<string, { section: string; code: string; text: string; order: number }>()
  let order = 0
  for (const sec of song.sections) {
    for (const line of sec.lines) {
      lineMap.set(line.id, { section: sec.code, code: line.code, text: linePlainText(line.tokens), order: order++ })
    }
  }
  const rank = (c: ReviewComment) => (c.lineId === 'GLOBAL' ? 0 : lineMap.has(c.lineId) ? 1 : 2)
  const sorted = song.comments
    .map((comment, index) => ({ comment, index }))
    .sort((a, b) => {
      const ra = rank(a.comment)
      const rb = rank(b.comment)
      if (ra !== rb) return ra - rb
      if (ra === 1) {
        const oa = lineMap.get(a.comment.lineId)!.order
        const ob = lineMap.get(b.comment.lineId)!.order
        if (oa !== ob) return oa - ob
      }
      const ca = a.comment.createdAt || ''
      const cb = b.comment.createdAt || ''
      if (ca !== cb) return ca.localeCompare(cb)
      return a.index - b.index
    })
    .map((item) => item.comment)
  const openN = sorted.filter((c) => c.status === 'open').length
  const modN = sorted.filter((c) => c.status === 'modified').length
  const resN = sorted.filter((c) => c.status === 'resolved').length
  const title = oneLine(song.title)
  const subtitle = song.subtitle ? `（${oneLine(song.subtitle)}）` : ''
  const out = [
    `# ${title}${subtitle} 批阅汇总`,
    `共 ${sorted.length} 条 · 待处理 ${openN} · 已修改 ${modN} · 已确认 ${resN}`,
    '',
  ]
  const memberNameMap = new Map(song.members.map((m) => [m.id, m.name]))
  sorted.forEach((c: ReviewComment, idx: number) => {
    const info = lineMap.get(c.lineId)
    const cat = COMMENT_CAT_LABELS[c.category] || '其他'
    const st = COMMENT_STATUS_LABELS[c.status] || '待处理'
    const time = typeof c.timestamp === 'number' && Number.isFinite(c.timestamp) ? ` · ${formatTime(c.timestamp)}` : ''
    const who = c.author ? ` · ${oneLine(c.author)}` : ''
    out.push(
      info
        ? `${idx + 1}. **[${oneLine(info.section)}·${oneLine(info.code)}｜${cat}｜${st}${time}${who}]** ${oneLine(info.text)}`
        : `${idx + 1}. **[${c.lineId === 'GLOBAL' ? '整曲' : '原行已删除'}｜${cat}｜${st}${time}${who}]**`
    )
    if (c.targetMemberIds?.length) {
      const names = c.targetMemberIds.map((id) => memberNameMap.get(id) || id).map(oneLine)
      out.push(`   - 针对成员：${names.join('、')}`)
    }
    if (c.quote) out.push(`   - 针对：「${oneLine(c.quote)}」`)
    if (c.suggestion) out.push(`   - 建议：${oneLine(c.suggestion)}`)
    if (c.body) out.push(`   - 意见：${oneLine(c.body)}`)
  })
  return out.join('\n')
}

function stripSongForExport(song: Song) {
  const { shareToken: _share, audioTracks: _audio, ...rest } = song
  return rest
}

export function exportSongJson(song: Song, customDict?: CustomDictEntry[]) {
  const payload = {
    type: 'lyric-workbench-song',
    version: 1,
    exportedAt: new Date().toISOString(),
    song: stripSongForExport(song),
    customDict: customDict || [],
  }
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
    `${song.title}_歌词工程.json`
  )
}

function dateStamp() {
  return new Date().toISOString().slice(0, 10)
}

export function exportFullBackup(db: WorkbenchDB) {
  const payload = {
    type: 'lyric-workbench-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    groups: db.groups.map(({ llm: _llm, ...group }) => group),
    songs: db.songs.map(stripSongForExport),
    customDict: db.customDict,
    settings: {
      reviewerName: db.settings.reviewerName,
      llm: {
        endpoint: db.settings.llm.endpoint || '',
        model: db.settings.llm.model || '',
        apiKey: '',
      },
    },
  }
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
    `lyric-workbench-backup-${dateStamp()}.json`
  )
}

export function exportSettingsBackup(db: WorkbenchDB) {
  const payload = {
    type: 'lyric-workbench-settings',
    version: 1,
    exportedAt: new Date().toISOString(),
    customDict: db.customDict,
    settings: {
      reviewerName: db.settings.reviewerName,
      llm: {
        endpoint: db.settings.llm.endpoint || '',
        model: db.settings.llm.model || '',
        apiKey: '',
      },
    },
  }
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
    `lyric-workbench-settings-${dateStamp()}.json`
  )
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Serialize the rendered React sheet (including escaped text and the measured font size).
export function exportStandaloneHtml(song: Song, sheet: HTMLElement, a4: boolean) {
  const css = Array.from(document.styleSheets)
    .flatMap((s) => {
      try {
        return Array.from(s.cssRules)
          .filter(
            (r) =>
              (r instanceof CSSStyleRule && r.selectorText.startsWith('.sheet')) ||
              (r instanceof CSSMediaRule && /\bprint\b/i.test(r.conditionText))
          )
          .map((r) => r.cssText)
      } catch {
        return []
      }
    })
    .join('\n')
  const html =
    '<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>' +
    escapeHtml(song.title) +
    '</title>' +
    '<style>body{margin:0} @page{size:' +
    (a4 ? 'A4 portrait;margin:10mm' : 'A3 landscape;margin:0') +
    '}' +
    css +
    '</style><body>' +
    sheet.outerHTML +
    '</body></html>'
  downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), song.title + '_离线排版.html')
}

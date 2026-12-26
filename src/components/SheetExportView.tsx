import { useLayoutEffect, useState, useRef } from 'react'
import { toPng } from 'html-to-image'
import { Printer, Image, Code2, Download, Copy, FileText } from 'lucide-react'
import { CheckBox, copyText, useStudio } from './ui'
import RubyLine, { DisplayControls, defaults } from './RubyLine'
import { linesOf } from '../lib/song'
import { contrastTextColor, memberShortTag } from '../lib/assign'
import {
  COMMENT_CAT_LABELS,
  COMMENT_STATUS_LABELS,
  buildReviewMarkdown,
  exportLrc,
  exportPlainText,
  exportSongJson,
  exportStandaloneHtml,
} from '../lib/export'
import type { LyricSection } from '../types'

const MIN_FIT = 50

type DisplaySection = LyricSection & { continued?: boolean; chunkKey: string }

function toDisplay(section: LyricSection, key?: string, continued = false): DisplaySection {
  return { ...section, chunkKey: key || section.id, continued }
}

function buildA3Columns(sections: LyricSection[], columnMode: 'auto' | 'manual' = 'auto'): DisplaySection[][] {
  const cols: DisplaySection[][] = [[], [], []]
  if (!sections.length) return cols
  if (columnMode === 'manual') {
    let maxCol = 1
    sections.forEach((s) => {
      const col = s.column === 1 || s.column === 2 || s.column === 3 ? s.column : 1
      if (col > maxCol) maxCol = col
      cols[col - 1].push(toDisplay(s))
    })
    return cols.slice(0, maxCol)
  }
  const explicitCols = new Set(
    sections
      .filter((s) => s.column === 1 || s.column === 2 || s.column === 3)
      .map((s) => s.column!)
  )
  // Respect explicit user column assignments when multiple sections span multiple columns.
  if (explicitCols.size >= 2) {
    sections.forEach((s, i) => {
      const col = s.column === 1 || s.column === 2 || s.column === 3 ? s.column : (i % 3) + 1
      cols[col - 1].push(toDisplay(s))
    })
    return cols
  }

  const totalLines = sections.reduce((sum, s) => sum + s.lines.length, 0)
  if (totalLines < 6) {
    return [sections.map((s) => toDisplay(s))]
  }

  // Try contiguous section-level partitioning first when there are 3+ sections.
  if (sections.length >= 3) {
    const weights = sections.map((s) => 1.5 + s.lines.length)
    const prefix = [0]
    for (const w of weights) prefix.push(prefix[prefix.length - 1] + w)
    const linePrefix = [0]
    for (const s of sections) linePrefix.push(linePrefix[linePrefix.length - 1] + s.lines.length)
    let bestScore = Infinity
    let bestI = 1
    let bestJ = 2
    for (let i = 1; i < sections.length - 1; i++) {
      const w0 = prefix[i]
      for (let j = i + 1; j < sections.length; j++) {
        const w1 = prefix[j] - prefix[i]
        const w2 = prefix[sections.length] - prefix[j]
        const score = Math.max(w0, w1, w2)
        if (score < bestScore) {
          bestScore = score
          bestI = i
          bestJ = j
        }
      }
    }
    const maxColLines = Math.max(
      linePrefix[bestI],
      linePrefix[bestJ] - linePrefix[bestI],
      linePrefix[sections.length] - linePrefix[bestJ]
    )
    if (totalLines < 12 || maxColLines <= Math.max(totalLines * 0.55, 12)) {
      return [
        sections.slice(0, bestI).map((s) => toDisplay(s)),
        sections.slice(bestI, bestJ).map((s) => toDisplay(s)),
        sections.slice(bestJ).map((s) => toDisplay(s)),
      ]
    }
  }

  // Otherwise balance lines cleanly across up to 3 columns (splitting huge single sections).
  const targetCols = totalLines >= 9 ? 3 : 2
  const base = Math.floor(totalLines / targetCols)
  const rem = totalLines % targetCols
  const caps = Array.from({ length: targetCols }, (_, k) => base + (k < rem ? 1 : 0))
  const balanced: DisplaySection[][] = Array.from({ length: targetCols }, () => [])
  const seen = new Set<string>()
  let colIdx = 0
  let usedInCol = 0

  for (const s of sections) {
    if (!s.lines.length) {
      const target = Math.min(colIdx, targetCols - 1)
      balanced[target].push(toDisplay(s, s.id, seen.has(s.id)))
      seen.add(s.id)
      continue
    }
    let offset = 0
    let part = 0
    while (offset < s.lines.length) {
      while (colIdx < targetCols - 1 && usedInCol >= caps[colIdx]) {
        colIdx++
        usedInCol = 0
      }
      const room = colIdx < targetCols - 1 ? caps[colIdx] - usedInCol : s.lines.length - offset
      const slice = s.lines.slice(offset, offset + room)
      balanced[colIdx].push({
        ...s,
        lines: slice,
        continued: seen.has(s.id),
        chunkKey: part === 0 ? s.id : `${s.id}-p${part}`,
      })
      seen.add(s.id)
      offset += slice.length
      usedInCol += slice.length
      part++
    }
  }
  return balanced.filter((c) => c.length > 0)
}

export default function SheetExportView() {
  const { song, rawSong, db, notify, isReadOnlyMember, viewAssignVersionId } = useStudio()
  const activeVersionName =
    rawSong.assignVersions && rawSong.assignVersions.length > 1
      ? rawSong.assignVersions.find(
          (v) => v.id === (viewAssignVersionId || rawSong.activeAssignVersionId)
        )?.name
      : undefined
  const [o, set] = useState({ ...defaults, cn: false }),
    [legend, showLegend] = useState(true),
    [comments, showComments] = useState(false),
    [bwMode, setBwMode] = useState(false),
    [columnMode, setColumnMode] = useState<'auto' | 'manual'>('auto')
  const [a4, portrait] = useState(false),
    [scale, resize] = useState(160),
    [fit, measure] = useState(100),
    [overflowing, setOverflowing] = useState(false),
    [portraitScale, setPortraitScale] = useState(100),
    [paperHeight, setHeight] = useState(0),
    [fitZoom, setFitZoom] = useState(0.6),
    [zoomMode, setZoomMode] = useState<'fit' | 'manual'>('fit'),
    [manualZoom, setManualZoom] = useState(1),
    [busy, loading] = useState(false)
  const zoom = zoomMode === 'fit' ? fitZoom : manualZoom
  const paper = useRef<HTMLDivElement>(null),
    stage = useRef<HTMLDivElement>(null)
  const width = a4 ? 210 : 420
  const effectiveOptions = bwMode ? { ...o, colors: true, tags: true } : o
  const cols: DisplaySection[][] = a4 ? [song.sections.map((s) => toDisplay(s))] : buildA3Columns(song.sections, columnMode)
  const lines = linesOf(song)
  const side = legend || comments
  useLayoutEffect(() => {
    const host = stage.current!
    const observer = new ResizeObserver(() => {
      const pad = host.clientWidth < 500 ? 28 : 40
      setFitZoom(Math.max(0.12, Math.min(1, (host.clientWidth - pad) / ((width * 96) / 25.4))))
    })
    observer.observe(host)
    const sheet = paper.current!
    const heightObserver = new ResizeObserver(() => setHeight(sheet.offsetHeight))
    heightObserver.observe(sheet)
    return () => {
      observer.disconnect()
      heightObserver.disconnect()
    }
  }, [width])
  useLayoutEffect(() => {
    const p = paper.current!
    if (a4) {
      p.style.fontSize = (12 * portraitScale) / 100 + 'pt'
      setOverflowing(false)
      setHeight(p.offsetHeight)
      return
    }
    function adjust() {
      const grid = p.querySelector<HTMLElement>('.sheetGrid')!
      function fits(percent: number) {
        p.style.fontSize = (11.4 * percent) / 100 + 'pt'
        const tol = 1
        const childrenFit = Array.from(grid.children).every(
          (el) => el.scrollHeight <= el.clientHeight + tol && el.scrollWidth <= el.clientWidth + tol
        )
        return (
          childrenFit &&
          grid.scrollHeight <= grid.clientHeight + tol &&
          grid.scrollWidth <= grid.clientWidth + tol &&
          p.scrollHeight <= p.clientHeight + tol &&
          p.scrollWidth <= p.clientWidth + tol
        )
      }
      let lo = MIN_FIT,
        hi = Math.max(MIN_FIT, scale)
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (fits(mid)) lo = mid
        else hi = mid - 1
      }
      const ok = fits(lo)
      setOverflowing(!ok)
      measure(lo)
    }
    adjust()
    let alive = true
    void document.fonts.ready.then(() => {
      if (alive) adjust()
    })
    return () => {
      alive = false
    }
  }, [song, o, bwMode, columnMode, legend, comments, a4, scale, portraitScale])
  function confirmIfOverflowing() {
    if (!a4 && overflowing) {
      return window.confirm(
        `当前 A3 单页内容已超出最小可读字号（${MIN_FIT}%），导出或打印结果可能被裁切。建议切换「A4 纵向」分页导出。\n\n仍要继续导出 A3 吗？`
      )
    }
    return true
  }
  async function png() {
    if (!confirmIfOverflowing()) return
    loading(true)
    try {
      await document.fonts.ready
      const link = document.createElement('a')
      link.download = song.title + (a4 ? '_A4' : '_A3') + '.png'
      link.href = await toPng(paper.current!, { pixelRatio: 2, skipFonts: true, backgroundColor: '#fff' })
      link.click()
    } catch (e) {
      notify('图片导出失败 · ' + (e as Error).message)
    } finally {
      loading(false)
    }
  }
  return (
    <div className="sheetMode">
      <style>
        {a4 ? '@page { size: A4 portrait; margin: 10mm; }' : '@page { size: A3 landscape; margin: 0; }'}
      </style>
      <div className="stage scroll" ref={stage}>
        <div className="exportZoomBar" role="group" aria-label="预览缩放">
          <button
            type="button"
            className={zoomMode === 'fit' ? 'chosen' : ''}
            onClick={() => setZoomMode('fit')}
          >
            适应宽度
          </button>
          <button
            type="button"
            className={zoomMode === 'manual' && Math.abs(manualZoom - 1) < 0.01 ? 'chosen' : ''}
            onClick={() => {
              setZoomMode('manual')
              setManualZoom(1)
            }}
          >
            100%
          </button>
          <button
            type="button"
            className={zoomMode === 'manual' && Math.abs(manualZoom - 1.35) < 0.01 ? 'chosen' : ''}
            onClick={() => {
              setZoomMode('manual')
              setManualZoom(1.35)
            }}
          >
            135%
          </button>
          <input
            type="range"
            aria-label="预览缩放比例"
            min={Math.min(25, Math.max(15, Math.round(fitZoom * 100)))}
            max={180}
            value={Math.round(zoom * 100)}
            onChange={(e) => {
              setZoomMode('manual')
              setManualZoom(+e.target.value / 100)
            }}
          />
          <span className="zoomReadout">{Math.round(zoom * 100)}%</span>
        </div>
        <div
          className="paperFrame"
          style={{ width: width * zoom + 'mm', height: a4 ? paperHeight * zoom + 'px' : 297 * zoom + 'mm' }}
        >
          <div className="paperScale" style={{ transform: 'scale(' + zoom + ')' }}>
            <div ref={paper} className={'sheetPaper ' + (a4 ? 'a4' : 'a3') + (bwMode ? ' bwPrint' : '')}>
              <header>
                <h1>
                  {song.title}
                  {comments &&
                    song.comments.map((c, j) => (c.lineId === 'GLOBAL' ? <b key={c.id}>{j + 1}</b> : null))}
                </h1>
                <div>
                  {[song.subtitle, song.version, activeVersionName, song.bpm ? 'BPM ' + song.bpm : '', song.musicalKey]
                    .filter(Boolean)
                    .join('　·　')}
                </div>
              </header>
              <div
                className="sheetGrid"
                style={{
                  gridTemplateColumns:
                    'repeat(' + cols.length + ',minmax(0,1fr))' + (side && !a4 ? ' minmax(0,0.74fr)' : ''),
                }}
              >
                {cols.map((col, i) => (
                  <div key={i}>
                    {col.map((s) => (
                      <section key={s.chunkKey}>
                        <h2>
                          {s.code}{' '}
                          <span>{s.continued ? (s.label ? s.label + '（续）' : '（续）') : s.label}</span>
                        </h2>
                        {s.lines.map((l) => (
                          <div className={'sheetLine ' + (l.gapBefore ? 'gap' : '')} key={l.id}>
                            <RubyLine
                              line={l}
                              members={song.members}
                              options={effectiveOptions}
                              language={song.language}
                              badges={
                                comments &&
                                song.comments.map((c, j) =>
                                  c.lineId === l.id ? <b key={c.id}>{j + 1}</b> : null
                                )
                              }
                            />
                          </div>
                        ))}
                      </section>
                    ))}
                  </div>
                ))}
                {side && (
                  <aside>
                    {comments && (
                      <div className="paperNotes">
                        <h2>批阅意见　{song.comments.length}</h2>
                        {song.comments.map((c, i) => (
                          <div className="sheetNote" key={c.id}>
                            <b>{i + 1}</b>{' '}
                            {lines.find((l) => l.id === c.lineId)?.code ||
                              (c.lineId === 'GLOBAL' ? '整曲' : '原行已删除')}{' '}
                            · {COMMENT_CAT_LABELS[c.category]} · {COMMENT_STATUS_LABELS[c.status]}
                            <div>
                              {c.quote && '「' + c.quote + '」'}
                              {c.body}
                            </div>
                            {c.suggestion && <strong>→ {c.suggestion}</strong>}
                          </div>
                        ))}
                      </div>
                    )}
                    {legend && (
                      <div className="legend">
                        {song.members.map((m) => (
                          <span key={m.id} style={{ background: m.color, color: contrastTextColor(m.color) }}>
                            <em className="legendTag" aria-hidden="true">{memberShortTag(m, song.members)}</em>
                            {m.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </aside>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      <aside className="exportPanel scroll">
        <h2>导出中心</h2>
        <div className="segment flex" role="radiogroup" aria-label="纸张与版式">
          <button
            type="button"
            role="radio"
            aria-checked={!a4}
            className={!a4 ? 'on' : ''}
            onClick={() => portrait(false)}
          >
            A3 横向单页
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={a4}
            className={a4 ? 'on' : ''}
            onClick={() => portrait(true)}
          >
            A4 纵向
          </button>
        </div>
        <div className="toggles">
          <DisplayControls options={o} set={set} language={song.language} />
          <CheckBox label="黑白打印友好" on={bwMode} change={setBwMode} />
          <CheckBox label="批注清单" on={comments} change={showComments} />
          <CheckBox label="成员图例" on={legend} change={showLegend} />
        </div>
        {!a4 && (
          <div className="segment flex" role="radiogroup" aria-label="A3 分栏模式">
            <button
              type="button"
              role="radio"
              aria-checked={columnMode === 'auto'}
              className={columnMode === 'auto' ? 'on' : ''}
              onClick={() => setColumnMode('auto')}
            >
              自动平衡
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={columnMode === 'manual'}
              className={columnMode === 'manual' ? 'on' : ''}
              onClick={() => setColumnMode('manual')}
            >
              按显式栏位
            </button>
          </div>
        )}
        <label>
          {a4
            ? 'A4 纵向 · 自动分页 · ' + portraitScale + '%'
            : '自动适配 · ' + fit + '%' + (fit < scale ? '（上限 ' + scale + '%）' : '')}
          <input
            type="range"
            min={a4 ? 85 : MIN_FIT}
            max={160}
            value={a4 ? portraitScale : scale}
            onChange={(e) => (a4 ? setPortraitScale : resize)(+e.target.value)}
          />
        </label>
        {!a4 && overflowing && (
          <p className="error" role="status">
            内容较多，A3 单页已缩至最小可读字号（{MIN_FIT}% ≈ 5.7pt）仍可能超出并被裁切，建议切换 A4 纵向或减少显示项。
          </p>
        )}
        <div className="exportGroup">
          <h3>打印与图片</h3>
          <button
            className="primary"
            onClick={() => {
              if (confirmIfOverflowing()) window.print()
            }}
          >
            <Printer />
            打印 / 导出 PDF
          </button>
          <button className="border" disabled={busy} onClick={png}>
            <Image />
            {busy ? '生成中…' : '导出 PNG 图片'}
          </button>
          {!isReadOnlyMember && (
            <button className="border" onClick={() => exportStandaloneHtml(song, paper.current!, a4)}>
              <Code2 />
              {a4 ? '导出离线 HTML' : '导出单页离线 HTML'}
            </button>
          )}
        </div>
        {!isReadOnlyMember && (
          <div className="exportGroup">
            <h3>文本与工程</h3>
            <button onClick={() => exportLrc(song)}>
              <Download />
              导出 LRC 歌词
            </button>
            {(['plain', 'bracket', 'kana'] as const).map((m, i) => (
              <button key={m} onClick={() => exportPlainText(song, m)}>
                <FileText />
                {['导出纯文本', '括号注音 TXT', '纯假名 TXT'][i]}
              </button>
            ))}
            <button onClick={() => exportSongJson(song, db.customDict)}>
              <Download />
              导出工程 JSON
            </button>
            <button onClick={() => copyText(buildReviewMarkdown(song), notify)}>
              <Copy />
              复制批阅 Markdown
            </button>
          </div>
        )}
      </aside>
    </div>
  )
}

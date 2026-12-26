import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Moon,
  Sun,
  Columns2,
  Square,
  Timer,
  Undo2,
  Repeat2,
  MessageSquareText,
  ChevronUp,
  ChevronDown,
  SlidersHorizontal,
  Maximize2,
  Minimize2,
} from 'lucide-react'
import { linesOf } from '../lib/song'
import {
  computePrerollStart, cueNext, isPracticeTime, nextMemberLine, practiceRows,
  resolveDefaultFocusMemberId, resolvePracticeLoop, sortedPracticeMembers,
} from '../lib/practice'
import type { LyricLine } from '../types'
import './practice.css'
import { useStudio, CheckBox, LineMeta } from './ui'
import RubyLine, { defaults, DisplayControls } from './RubyLine'

type DisplayOptions = typeof defaults

const BOOTH_PREFS_KEY = 'lyric-workbench:booth-prefs'
const BOOTH_FOCUS_PREFIX = 'lyric-workbench:booth-focus:'

type BoothPrefs = {
  dark: boolean
  dual: boolean
  times: boolean
  scroll: boolean
  size: number
  includeAll: boolean
  onlyMine: boolean
  options: DisplayOptions
}

function readBoothPrefs(): BoothPrefs {
  const fallback: BoothPrefs = {
    dark: false,
    dual: false,
    times: true,
    scroll: true,
    size: 34,
    includeAll: true,
    onlyMine: false,
    options: { ...defaults, cn: false },
  }
  try {
    const raw = localStorage.getItem(BOOTH_PREFS_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return fallback
    const size = typeof parsed.size === 'number' && Number.isFinite(parsed.size)
      ? Math.min(72, Math.max(18, Math.round(parsed.size)))
      : fallback.size
    const opts = parsed.options && typeof parsed.options === 'object' && !Array.isArray(parsed.options)
      ? (parsed.options as Record<string, unknown>)
      : {}
    const safeOptions: DisplayOptions = {
      rubyMode:
        opts.rubyMode === 'kana' || opts.rubyMode === 'romaji' || opts.rubyMode === 'off'
          ? opts.rubyMode
          : fallback.options.rubyMode,
      cn: typeof opts.cn === 'boolean' ? opts.cn : fallback.options.cn,
      colors: typeof opts.colors === 'boolean' ? opts.colors : fallback.options.colors,
      marks: typeof opts.marks === 'boolean' ? opts.marks : fallback.options.marks,
      tags: typeof opts.tags === 'boolean' ? opts.tags : fallback.options.tags,
    }
    return {
      dark: typeof parsed.dark === 'boolean' ? parsed.dark : fallback.dark,
      dual: typeof parsed.dual === 'boolean' ? parsed.dual : fallback.dual,
      times: typeof parsed.times === 'boolean' ? parsed.times : fallback.times,
      scroll: typeof parsed.scroll === 'boolean' ? parsed.scroll : fallback.scroll,
      size,
      includeAll: typeof parsed.includeAll === 'boolean' ? parsed.includeAll : fallback.includeAll,
      onlyMine: typeof parsed.onlyMine === 'boolean' ? parsed.onlyMine : fallback.onlyMine,
      options: safeOptions,
    }
  } catch {
    return fallback
  }
}

function readBoothFocus(songId: string): string | null {
  try {
    const raw = localStorage.getItem(BOOTH_FOCUS_PREFIX + songId)
    return typeof raw === 'string' ? raw : null
  } catch {
    return null
  }
}

export default function BoothView({
  onFilterChange,
  onStampingChange,
}: {
  onFilterChange: (filtered: boolean) => void
  onStampingChange?: (stamping: boolean) => void
}) {
  const { song, playingLine, select, selected, audio, playAt, stamp, previousLine, canEditLight, isPreviewVersion,
    jump, notify, currentUser, loopRange, setLoopRange, clearLoop, viewAssignVersionId } = useStudio()
  const [initialPrefs] = useState(readBoothPrefs)
  const [options, set] = useState<DisplayOptions>(initialPrefs.options)
  const [dark, theme] = useState(initialPrefs.dark),
    [dual, layout] = useState(initialPrefs.dual),
    [times, show] = useState(initialPrefs.times),
    [scroll, follow] = useState(initialPrefs.scroll),
    [stamping, setStamping] = useState(false)
  const [size, scale] = useState(initialPrefs.size)
  const [displayOpen, setDisplayOpen] = useState(false)
  const [focusHud, setFocusHud] = useState(false)

  const [focus, setFocus] = useState(() => {
    const stored = readBoothFocus(song.id)
    if (stored !== null && (stored === '' || song.members.some((m) => m.id === stored))) return stored
    return resolveDefaultFocusMemberId(song, currentUser)
  })
  const [includeAll, setIncludeAll] = useState(initialPrefs.includeAll)
  const [onlyMine, setOnlyMine] = useState(initialPrefs.onlyMine)
  const navAnchorRef = useRef<{ lineId: string; allowedPlaying: Set<string | undefined> } | null>(null)
  const activeStamping = canEditLight && !isPreviewVersion && stamping
  const members = sortedPracticeMembers(song, currentUser)
  const focusMemberId = !activeStamping && members.some(m => m.id === focus) ? focus : ''
  const filtering = !!focusMemberId && onlyMine
  const hudActive = focusHud && !activeStamping

  useEffect(() => {
    if (activeStamping && focusHud) setFocusHud(false)
  }, [activeStamping, focusHud])

  useEffect(() => {
    if (!hudActive) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        setFocusHud(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hudActive])

  useEffect(() => {
    try {
      localStorage.setItem(
        BOOTH_PREFS_KEY,
        JSON.stringify({ dark, dual, times, scroll, size, includeAll, onlyMine, options })
      )
    } catch {
      // Ignore storage quota or mock failures
    }
  }, [dark, dual, times, scroll, size, includeAll, onlyMine, options])

  function handleFocusChange(next: string) {
    setFocus(next)
    try {
      localStorage.setItem(BOOTH_FOCUS_PREFIX + song.id, next)
    } catch {
      // Ignore storage quota or mock failures
    }
  }
  useEffect(() => {
    navAnchorRef.current = null
  }, [song.id, focusMemberId, includeAll])
  useEffect(() => {
    if (navAnchorRef.current && !navAnchorRef.current.allowedPlaying.has(playingLine)) {
      navAnchorRef.current = null
    }
  }, [playingLine])
  // The player button and global T / Shift+T shortcut must never edit a hidden row.
  useLayoutEffect(() => {
    onFilterChange(filtering)
    return () => onFilterChange(false)
  }, [filtering, onFilterChange])
  useLayoutEffect(() => {
    onStampingChange?.(activeStamping)
    return () => onStampingChange?.(false)
  }, [activeStamping, onStampingChange])
  const personal = useMemo(() => new Map(
    focusMemberId ? practiceRows(song, focusMemberId, includeAll).map(row => [row.line.id, row]) : []
  ), [song, focusMemberId, includeAll])
  const upcoming = cueNext(song, playingLine, focusMemberId, includeAll)
  const comments = useMemo(() => {
    const counts = new Map<string, number>()
    for (const note of song.comments) {
      if (note.status !== 'open' || (note.targetMemberIds?.length && !note.targetMemberIds.includes(focusMemberId))) continue
      if (note.assignVersionId && note.assignVersionId !== (viewAssignVersionId || song.activeAssignVersionId)) continue
      counts.set(note.lineId, (counts.get(note.lineId) || 0) + 1)
    }
    return counts
  }, [song, focusMemberId, viewAssignVersionId])

  function navigate(direction: 1 | -1) {
    // Follow live playback unless the user actively navigated or clicked (keeping pre-roll anchor for rapid taps).
    const originId = navAnchorRef.current?.lineId ?? playingLine ?? selected?.id
    const target = nextMemberLine(song, originId, focusMemberId, direction, includeAll)
    if (!target) return notify(direction === 1 ? '后面没有你的词了' : '前面没有你的词了')
    const allowed = new Set<string | undefined>([undefined, playingLine, target.id])
    navAnchorRef.current = { lineId: target.id, allowedPlaying: allowed }
    jump(target.id)
    const player = audio.current
    if (!player?.src) return notify('已定位，加载音频后可提前 2 秒播放')
    if (!isPracticeTime(target.timestamp)) return notify('已定位，这一句还没有有效时间码')
    if (!Number.isFinite(player.duration) || player.duration <= 0) return notify('已定位，音频时长尚未加载')
    if (target.timestamp >= player.duration) return notify('已定位，时间码已到达或超出音频末尾')
    const start = computePrerollStart(target.timestamp)
    const prerollLine = linesOf(song)
      .filter(l => isPracticeTime(l.timestamp) && l.timestamp <= start)
      .sort((a, b) => a.timestamp! - b.timestamp!)
      .at(-1)?.id
    allowed.add(prerollLine)
    if (loopRange && (start < loopRange.start || target.timestamp >= loopRange.end)) clearLoop()
    playAt(start)
  }

  function activateCue(line: LyricLine) {
    navAnchorRef.current = { lineId: line.id, allowedPlaying: new Set([undefined, playingLine, line.id]) }
    select(line.id)
    if (!activeStamping && audio.current?.src && line.timestamp !== undefined) {
      if (loopRange && (line.timestamp < loopRange.start || line.timestamp >= loopRange.end)) clearLoop()
      playAt(line.timestamp)
    }
  }

  function loopButton(lines: LyricLine[], label: string, text: string, key: string) {
    if (activeStamping || !lines.length) return null
    const active = loopRange?.key ? loopRange.key === key : loopRange?.label === label
    return (
      <button type="button" className="practiceLoop" aria-pressed={active} title={active ? '取消循环' : label}
        onClick={() => {
          if (active) return clearLoop()
          const player = audio.current
          if (!player?.src) return notify('请先加载伴奏音频')
          const bounds = resolvePracticeLoop(song, lines[0].id, lines.at(-1)!.id, player.duration)
          if (typeof bounds === 'string') return notify(bounds)
          setLoopRange(bounds.start, bounds.end, label, key)
        }}>
        <Repeat2 size={15} />{active ? '取消循环' : text}
      </button>
    )
  }

  useEffect(() => {
    if ((!canEditLight || isPreviewVersion) && stamping) setStamping(false)
  }, [canEditLight, isPreviewVersion, stamping])

  useEffect(() => {
    document.body.classList.toggle('booth-dark', dark)
    return () => document.body.classList.remove('booth-dark')
  }, [dark])

  // While marking beats, the target line controls scrolling instead of the running playback clock.
  const followId = activeStamping ? selected?.id : scroll ? playingLine : undefined
  useEffect(() => {
    if (followId) document.getElementById('row-' + followId)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [followId, dual, filtering, focusMemberId, includeAll])

  return (
    <>
      {hudActive ? (
        <div className="boothFocusHud" role="toolbar" aria-label="专注提词控制">
          <button type="button" className="border" onClick={() => setFocusHud(false)}>
            <Minimize2 size={15} />
            退出专注
          </button>
          {focusMemberId && (
            <div className="flex boothFocusNav">
              <button
                type="button"
                className="border"
                aria-label="上一处我的词"
                disabled={!personal.size}
                onClick={() => navigate(-1)}
              >
                <ChevronUp size={15} />
              </button>
              <button
                type="button"
                className="primary"
                disabled={!personal.size}
                onClick={() => navigate(1)}
              >
                <ChevronDown size={15} />
                下一处
              </button>
            </div>
          )}
          <div className="flex scale boothFocusScale">
            <button type="button" aria-label="减小字号" onClick={() => scale(Math.max(18, size - 2))}>A−</button>
            <button type="button" aria-label="增大字号" onClick={() => scale(Math.min(72, size + 2))}>A+</button>
          </div>
          <button
            type="button"
            className="border"
            aria-label={dark ? '切换浅色主题' : '切换深色主题'}
            onClick={() => theme(!dark)}
          >
            {dark ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      ) : (
      <div className="boothControls flex wrap">
        {!activeStamping && (
          <div className="practiceControls flex wrap" role="group" aria-label="个人练习">
            <label className="flex">聚焦成员
              <select value={focusMemberId} onChange={e => handleFocusChange(e.target.value)}>
                <option value="">全部</option>
                {members.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
              </select>
            </label>
            {focusMemberId && <>
              <CheckBox label="含 ALL" on={includeAll} change={setIncludeAll} />
              <CheckBox label="仅看我的词" on={onlyMine} change={setOnlyMine} />
              <div className="flex practiceNav">
                <button className="border" disabled={!personal.size} onClick={() => navigate(-1)}><ChevronUp />上一处我的词</button>
                <button className="border" disabled={!personal.size} onClick={() => navigate(1)}><ChevronDown />下一处我的词</button>
              </div>
            </>}
          </div>
        )}
        <div className="boothQuickActions flex wrap">
          {canEditLight && (
            <div className="stampControls flex">
              <button
                className={activeStamping ? 'primary' : 'border'}
                aria-pressed={activeStamping}
                disabled={isPreviewVersion}
                title={isPreviewVersion ? '预览歌割版本下不能打点，请先切回默认版本' : undefined}
                onClick={() => {
                  if (isPreviewVersion) {
                    notify('预览歌割版本下不能打点，请先切回默认版本', { tone: 'error' })
                    return
                  }
                  if (!stamping) clearLoop()
                  setStamping(!stamping)
                }}
              >
                <Timer />
                打点模式
              </button>
              {activeStamping && (
                <button
                  className="border"
                  disabled={!previousLine}
                  onClick={() => stamp(previousLine, true)}
                  title={
                    previousLine
                      ? '用当前时间重打 ' + previousLine.code + ' (Shift+T)'
                      : '用当前时间重打上一行 (Shift+T)'
                  }
                  aria-keyshortcuts="Shift+T"
                >
                  <Undo2 />
                  {previousLine ? '重打 ' + previousLine.code : '重打上一行'} <kbd>Shift+T</kbd>
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            className={'border boothDisplayToggle' + (displayOpen ? ' tint' : '')}
            aria-expanded={displayOpen}
            aria-controls="booth-display-drawer"
            onClick={() => setDisplayOpen((v) => !v)}
          >
            <SlidersHorizontal size={15} />
            显示设置
          </button>
          {!activeStamping && (
            <button
              type="button"
              className="border"
              aria-pressed={focusHud}
              aria-label="专注模式"
              title="收起控制栏，专注提词"
              onClick={() => setFocusHud(true)}
            >
              <Maximize2 size={15} />
              专注
            </button>
          )}
        </div>
        <div
          id="booth-display-drawer"
          className={'boothDisplayDrawer flex wrap' + (displayOpen ? ' is-open' : '')}
        >
          <DisplayControls options={options} set={set} language={song.language} />
          <CheckBox label="时间码" on={times} change={show} />
          {!activeStamping && <CheckBox label="自动滚动" on={scroll} change={follow} />}
          <button className="border" onClick={() => layout(!dual)}>
            {dual ? <Square /> : <Columns2 />}
            {dual ? '单栏' : '双栏'}
          </button>
          <div className="flex scale">
            <button onClick={() => scale(Math.max(18, size - 2))}>A−</button>
            <input
              type="range"
              aria-label="提词字号"
              min={18}
              max={72}
              value={size}
              onChange={(e) => scale(+e.target.value)}
            />
            <button onClick={() => scale(Math.min(72, size + 2))}>A+</button>
          </div>
          <button className="border" onClick={() => theme(!dark)}>
            {dark ? <Sun /> : <Moon />}
            {dark ? '浅色' : '深色'}
          </button>
        </div>
      </div>
      )}
      <div className="practiceCue" role="status" aria-live="polite">
        {upcoming && <><strong>准备进唱 · {upcoming.code}</strong><span>{upcoming.tokens.map(t => t.surface).join('')}</span></>}
      </div>
      <div className="scroll boothScroll">
        {filtering && !personal.size && (
          <p className="practiceEmpty" role="status">这首歌里没有分给你的词。可以切换成员或关闭「仅看我的词」。</p>
        )}
        <div
          className={'boothText' + (dual ? ' dual' : '') + (activeStamping ? ' stampingMode' : '')}
          style={{ fontSize: size }}
        >
          {song.sections.map((s) => {
            const visible = filtering ? s.lines.filter(line => personal.has(line.id)) : s.lines
            if (filtering && !visible.length) return null
            return <section key={s.id}>
              <header>
                <b className="code">{s.code}</b>
                {s.label}
                {loopButton(s.lines, '循环段落 ' + s.code, '循环此段', 'sec:' + s.id)}
              </header>
              {visible.map((line) => {
                const target = selected?.id === line.id
                const row = personal.get(line.id)
                const mine = row && !row.isLeadIn
                const notes = comments.get(line.id)
                return (
                  <div
                    key={line.id}
                    id={'row-' + line.id}
                    className={
                      'cue' +
                      (target ? ' selected' : '') +
                      (playingLine === line.id ? ' playing' : '') +
                      (line.gapBefore ? ' gap' : '')
                    }
                  >
                    <div
                      className="cueBody"
                      role="button"
                      tabIndex={0}
                      aria-label={`${line.code} 定位并播放`}
                      onClick={() => activateCue(line)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          activateCue(line)
                        }
                      }}
                    >
                      <LineMeta line={line} showTime={times} stamping={activeStamping} />
                      <RubyLine line={line} members={song.members} options={options} language={song.language}
                        focusMemberId={focusMemberId} includeAll={includeAll} />
                    </div>
                    {!activeStamping && (mine || (filtering && row?.isLeadIn) || notes) && (
                      <div className="practiceAside">
                        {filtering && row?.isLeadIn && <span className="practiceLead">接唱引子</span>}
                        {notes && <span className="practiceNotes" title={`${notes} 条待处理批注`}>
                          <MessageSquareText size={14} aria-hidden="true" />{notes} 条批注
                        </span>}
                        {mine && loopButton([line], '循环歌词 ' + line.code, '循环此句', 'line:' + line.id)}
                      </div>
                    )}
                    {activeStamping && (
                      <button
                        className={'quickStamp ' + (target ? 'primary' : 'border')}
                        title={'打点 ' + line.code + (target ? ' (T)' : '')}
                        aria-keyshortcuts={target ? 'T' : undefined}
                        onClick={() => stamp(line)}
                      >
                        <Timer />
                        打点
                        {target && <kbd>T</kbd>}
                      </button>
                    )}
                  </div>
                )
              })}
            </section>
          })}
        </div>
      </div>
      {activeStamping && (
        <div className="boothTouchStampBar" role="region" aria-label="快捷打点栏">
          <button
            type="button"
            className="border"
            disabled={!previousLine}
            onClick={() => stamp(previousLine, true)}
          >
            <Undo2 />
            {previousLine ? `重打上一行 (${previousLine.code})` : '重打上一行'}
          </button>
          <button
            type="button"
            className="primary"
            disabled={!selected}
            onClick={() => stamp()}
          >
            <Timer />
            {selected ? `打点当前行 (${selected.code})` : '打点当前行'}
          </button>
        </div>
      )}
    </>
  )
}

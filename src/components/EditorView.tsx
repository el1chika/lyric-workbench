import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import {
  Eraser,
  MousePointer2,
  Users,
  Undo2,
  Redo2,
  Sparkles,
  ListTree,
  Languages,
  ArrowUp,
  ArrowDown,
  FolderInput,
  Trash2,
  Pencil,
  Plus,
  MessageSquarePlus,
  Timer,
  SlidersHorizontal,
  ListMusic,
  PanelRight,
  UserRoundCog,
  History,
} from 'lucide-react'
import type { LyricLine, LyricSection } from '../types'
import { useStudio, CheckBox, Field, selectedQuote, LineMeta, editable } from './ui'
import {
  linesOf,
  findLine,
  textOf,
  uid,
  move,
  moveLineToSection,
  renumber,
  retokenize,
  parseTime,
  now,
} from '../lib/song'
import { setActiveAssignVersion } from '../lib/assignVersions'
import { contrastTextColor, memberShortTag } from '../lib/assign'
import { paintRange, tokensInRange, type PaintPoint } from '../lib/paint'
import { formatLrcTime } from '../lib/kana'
import { tokenizeLines } from '../lib/api'
import RubyLine, { defaults, RubySwitch, type RubyMode } from './RubyLine'
import TokenPopover from './TokenPopover'
import AssignInsights from './AssignInsights'
import type { OpenDialog } from './Modals'

function Reorder({ section, line }: { section: LyricSection; line?: LyricLine }) {
  const { song, change } = useStudio()
  const list = line ? section.lines : song.sections
  const index = list.findIndex((x) => x.id === (line || section).id)
  function modify(step: number) {
    if (
      !step &&
      !confirm(line ? '删除 ' + line.code + '？' : '删除段落 ' + section.code + ' 和其中的全部歌词？')
    )
      return
    change((s) => {
      const rows = line ? s.sections.find((x) => x.id === section.id)!.lines : s.sections
      if (step) move<LyricLine | LyricSection>(rows, index, step)
      else rows.splice(index, 1)
      renumber(s)
    })
  }
  return (
    <>
      <button title="上移" disabled={!index} onClick={() => modify(-1)}>
        <ArrowUp />
      </button>
      <button title="下移" disabled={index === list.length - 1} onClick={() => modify(1)}>
        <ArrowDown />
      </button>
      <button className="danger" title="删除" onClick={() => modify(0)}>
        <Trash2 />
      </button>
    </>
  )
}

function LineProperties({
  open,
  hide,
  onMoveLine,
}: {
  open: OpenDialog
  hide: () => void
  onMoveLine: (lineId: string, targetSectionId: string, position: 'start' | 'end') => void
}) {
  const {
    song,
    selected: l,
    previousLine,
    jump,
    change,
    stamp,
    compose,
    notify,
    canEditFull,
    canStampNow,
    isReviewer,
    isPreviewVersion,
    patchReviewerEditsAction,
  } = useStudio()
  const section = song.sections.find((s) => l && s.lines.includes(l))
  const otherSections = song.sections.filter((s) => s.id !== section?.id)
  const [targetSecId, setTargetSecId] = useState('')
  const [movePos, setMovePos] = useState<'end' | 'start'>('end')

  useEffect(() => {
    const firstOther = song.sections.find((s) => s.id !== section?.id)?.id || ''
    setTargetSecId((prev) =>
      prev && prev !== section?.id && song.sections.some((s) => s.id === prev) ? prev : firstOther
    )
  }, [l?.id, section?.id, song.sections])

  function patch(p: Partial<LyricLine>, group?: string) {
    if (!l || !canEditFull || isPreviewVersion) return
    change((s) => {
      const row = findLine(s, l.id)
      if (row) Object.assign(row, p)
    }, group)
  }
  const time = l?.timestamp === undefined ? '' : formatLrcTime(l.timestamp).slice(1, -1)
  return (
    <>
      <header>
        <SlidersHorizontal />
        当前行<small>{l?.code}</small>
      </header>
      {l && section && (
        <section key={l.id}>
          <Field label="时间码">
            <div className="flex wrap">
              <input
                key={time}
                placeholder="00:00.00"
                defaultValue={time}
                disabled={isPreviewVersion}
                onBlur={(e) => {
                  try {
                    if (isPreviewVersion) return
                    if (e.target.value !== time) {
                      const nextTs = parseTime(e.target.value)
                      if (isReviewer) {
                        void patchReviewerEditsAction(song.id, {
                          lineTimestamps: [{ lineId: l.id, timestamp: nextTs ?? null }],
                        }).catch((err) => notify((err as Error).message || '保存时间码失败'))
                      } else {
                        patch({ timestamp: nextTs })
                      }
                    }
                  } catch (err) {
                    e.target.value = time
                    notify((err as Error).message)
                  }
                }}
              />
              <button
                title={
                  canStampNow
                    ? '打点当前行并前进到下一行 (T)'
                    : isPreviewVersion
                      ? '预览歌割版本下不能打点，请先切回默认版本'
                      : '当前不可打点'
                }
                aria-keyshortcuts={canStampNow ? 'T' : undefined}
                className="border"
                disabled={!canStampNow}
                onClick={(e) => {
                  e.preventDefault()
                  stamp()
                }}
              >
                <Timer />
                打点
                <kbd>T</kbd>
              </button>
              {canStampNow && previousLine && (
                <button
                  type="button"
                  className="border"
                  title={`用当前时间重打 ${previousLine.code} (Shift+T)`}
                  aria-keyshortcuts="Shift+T"
                  onClick={(e) => {
                    e.preventDefault()
                    stamp(previousLine, true)
                  }}
                >
                  <Undo2 />
                  重打上行
                  <kbd>Shift+T</kbd>
                </button>
              )}
            </div>
          </Field>
          {canEditFull && !isPreviewVersion && (
            <>
              <Field label="中文对照">
                <textarea
                  rows={2}
                  value={l.translation || ''}
                  placeholder="输入中文翻译…"
                  onChange={(e) => patch({ translation: e.target.value }, l.id + 'cn')}
                />
              </Field>
              <Field label="移至段落">
                <div className="moveControl">
                  <select
                    aria-label="目标段落"
                    disabled={otherSections.length === 0}
                    value={targetSecId}
                    onChange={(e) => setTargetSecId(e.target.value)}
                  >
                    {song.sections.map((s) => (
                      <option key={s.id} value={s.id} disabled={s.id === section.id}>
                        [{s.code}] {s.label} ({s.lines.length} 行){s.id === section.id ? ' · 当前' : ''}
                      </option>
                    ))}
                  </select>
                  <div className="flex moveTargetRow">
                    <select
                      aria-label="插入位置"
                      className="movePosSelect"
                      disabled={otherSections.length === 0}
                      value={movePos}
                      onChange={(e) => setMovePos(e.target.value as 'end' | 'start')}
                    >
                      <option value="end">末尾</option>
                      <option value="start">开头</option>
                    </select>
                    <button
                      type="button"
                      className="border"
                      disabled={!targetSecId || targetSecId === section.id}
                      onClick={() => onMoveLine(l.id, targetSecId, movePos)}
                    >
                      <FolderInput />
                      移动
                    </button>
                  </div>
                </div>
              </Field>
              <div className="flex wrap">
                <CheckBox label="行前留白" on={!!l.gapBefore} change={(gapBefore) => patch({ gapBefore })} />
                <CheckBox label="英文行" on={!!l.isEnglish} change={(isEnglish) => patch({ isEnglish })} />
              </div>
              <div className="flex rowActions">
                <button className="border" onClick={() => open({ type: 'line', section, line: l })}>
                  <Pencil />
                  编辑行
                </button>
                <Reorder section={section} line={l} />
              </div>
            </>
          )}
          <button className="tint" onClick={() => compose({ lineId: l.id })}>
            <MessageSquarePlus />
            添加批注
          </button>
        </section>
      )}
      <header>
        <ListMusic />
        段落导航<small>{song.sections.length}</small>
        {canEditFull && !isPreviewVersion && (
          <button title="添加段落" className="push" onClick={() => open({ type: 'section' })}>
            <Plus />
          </button>
        )}
      </header>
      <div className="outline">
        {song.sections.map((s) => (
          <button
            className={section === s ? 'active' : ''}
            key={s.id}
            onClick={() => {
              if (s.lines.length) jump(s.lines[0].id)
              else document.getElementById('sec-' + s.id)?.scrollIntoView()
              if (window.innerWidth <= 1100) hide()
            }}
          >
            <b>{s.code}</b>
            {s.label}
            <small className="push">{s.lines.length} 行</small>
          </button>
        ))}
      </div>
    </>
  )
}
type EditingToken = { lineId: string; tokenId: string }

const EDITOR_PREFS_KEY = 'lyric-workbench.editor-prefs'
interface EditorPrefs {
  rubyMode?: RubyMode
  word?: boolean
  showTags?: boolean
  inspect?: boolean
}
function readEditorPrefs(): EditorPrefs {
  try {
    const raw = window.localStorage.getItem(EDITOR_PREFS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const prefs: EditorPrefs = {}
    if (parsed.rubyMode === 'kana' || parsed.rubyMode === 'romaji' || parsed.rubyMode === 'off') {
      prefs.rubyMode = parsed.rubyMode
    }
    if (typeof parsed.word === 'boolean') prefs.word = parsed.word
    if (typeof parsed.showTags === 'boolean') prefs.showTags = parsed.showTags
    if (typeof parsed.inspect === 'boolean') prefs.inspect = parsed.inspect
    return prefs
  } catch {
    return {}
  }
}
function writeEditorPrefs(prefs: EditorPrefs) {
  try {
    window.localStorage.setItem(EDITOR_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export default function EditorView({ open }: { open: OpenDialog }) {
  const {
    db,
    song,
    rawSong,
    selected,
    select,
    jump,
    change,
    paintSong,
    compose,
    playingLine,
    playAt,
    audio,
    notify,
    undo,
    canUndo,
    canRedo,
    openGroup,
    canEditFull,
    canEditAssignOnly,
    canViewAssignHistory,
    openAssignHistory,
    memberDraft,
    updateMemberDraftAssignments,
    undoMemberDraft,
    setMemberDraftNote,
    requestMemberDraftSave,
    discardMemberDraftAction,
    canEditLight,
    canReview,
    isReviewer,
    isReadOnlyMember,
    isPreviewVersion,
    viewAssignVersionId,
    setViewAssignVersionId,
  } = useStudio()
  const allowFullEdit = canEditFull && !isPreviewVersion
  const allowAssignEdit = allowFullEdit || canEditAssignOnly
  const allowTokenClick = allowFullEdit || (isReviewer && !isPreviewVersion) || canEditAssignOnly
  const previewVersionName = isPreviewVersion
    ? rawSong.assignVersions?.find((v) => v.id === viewAssignVersionId)?.name || '预览版本'
    : ''
  const [brush, setBrush] = useState<string[] | null>(null)
  const [multi, setMulti] = useState(false),
    [word, setWord] = useState(() => Boolean(readEditorPrefs().word))
  const [rubyMode, setRubyMode] = useState<RubyMode>(() => {
    const saved = readEditorPrefs().rubyMode
    return saved === 'kana' || saved === 'romaji' || saved === 'off' ? saved : 'kana'
  })
  const [showTags, setShowTags] = useState(() => Boolean(readEditorPrefs().showTags))
  const [inspect, setInspect] = useState(() => {
    if (window.innerWidth <= 980) return false
    const saved = readEditorPrefs().inspect
    return typeof saved === 'boolean' ? saved : window.innerWidth > 1100
  })
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(max-width: 980px)')
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) setInspect(false)
    }
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])
  const [editing, setEditing] = useState<EditingToken>()
  const [busy, working] = useState(false)
  const [moveMenuLineId, setMoveMenuLineId] = useState<string | null>(null)
  const [menuPos, setMenuPos] = useState<'end' | 'start'>('end')
  const anchor = useRef<PaintPoint>(undefined),
    drag = useRef<string>(''),
    paintedDownRef = useRef(false)
  const mountedRef = useRef(true)
  const currentSongIdRef = useRef(song.id)
  const prevSongIdRef = useRef(song.id)
  const refreshSeqRef = useRef(0)
  const active = brush?.filter((id) => id === 'ALL' || song.members.some((m) => m.id === id))
  const brushLocked = Boolean(memberDraft?.saving)
  const painting = allowAssignEdit && !brushLocked && brush !== null && (!brush.length || !!active?.length)
  const currentLine = editing ? findLine(song, editing.lineId) : undefined
  const currentTokenIndex =
    currentLine && editing ? currentLine.tokens.findIndex((item) => item.id === editing.tokenId) : -1
  const currentToken =
    currentLine && currentTokenIndex >= 0 ? currentLine.tokens[currentTokenIndex] : undefined
  useEffect(() => {
    writeEditorPrefs({ rubyMode, word, showTags, inspect })
  }, [rubyMode, word, showTags, inspect])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      refreshSeqRef.current += 1
    }
  }, [])
  useLayoutEffect(() => {
    currentSongIdRef.current = song.id
  }, [song.id])
  useLayoutEffect(() => {
    anchor.current = undefined
    drag.current = ''
    paintedDownRef.current = false
    setEditing(undefined)
  }, [memberDraft?.versionId])
  useEffect(() => {
    if (prevSongIdRef.current !== song.id) {
      prevSongIdRef.current = song.id
      refreshSeqRef.current += 1
      working(false)
      if (editing) setEditing(undefined)
      return
    }
    if (editing && (!currentLine || !currentToken)) {
      setEditing(undefined)
      notify('当前词元已因重新注音更新，请重新点选')
    }
  }, [song.id, editing, currentLine, currentToken, notify])
  useEffect(() => {
    const stop = () => (drag.current = '')
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (brushLocked || document.querySelector('dialog[open]')) return
        setBrush(null)
        setMulti(false)
        setMoveMenuLineId(null)
        stop()
        return
      }
      if (!allowAssignEdit || isPreviewVersion || brushLocked) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (editable(e.target) || document.querySelector('dialog[open]')) return
      if (!e.shiftKey && e.key >= '1' && e.key <= '9') {
        const member = song.members[Number(e.key) - 1]
        if (!member) return
        e.preventDefault()
        if (!multi && active?.length === 1 && active[0] === member.id) {
          setBrush(null)
          setMulti(false)
        } else {
          setMulti(false)
          setBrush([member.id])
        }
      } else if (!e.shiftKey && e.key === '0') {
        e.preventDefault()
        if (!multi && active?.length === 1 && active[0] === 'ALL') {
          setBrush(null)
          setMulti(false)
        } else {
          setMulti(false)
          setBrush(['ALL'])
        }
      } else if (e.key === 'e' || e.key === 'E') {
        e.preventDefault()
        if (!multi && active?.length === 0) {
          setBrush(null)
          setMulti(false)
        } else {
          setMulti(false)
          setBrush([])
        }
      }
    }
    const closeMenu = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest('.moveMenuWrap')) {
        setMoveMenuLineId(null)
      }
    }
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    window.addEventListener('blur', stop)
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', closeMenu)
    return () => {
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      window.removeEventListener('blur', stop)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', closeMenu)
    }
  }, [brushLocked, allowAssignEdit, isPreviewVersion, song.members, active, multi])
  function handleMoveLine(lineId: string, targetSectionId: string, position: 'start' | 'end') {
    const line = findLine(song, lineId)
    const targetSec = song.sections.find((sec) => sec.id === targetSectionId)
    if (!line || !targetSec) return
    const oldCode = line.code
    let moved = false
    change((draft) => {
      const res = moveLineToSection(draft, lineId, targetSectionId, position)
      moved = res.moved
    })
    if (!moved) return
    setMoveMenuLineId(null)
    jump(lineId)
    notify(`已将 ${oldCode} 移至 ${targetSec.code} (${position === 'start' ? '开头' : '末尾'})`)
  }
  function applyPaint(id: string, i: number, shiftKey: boolean, groupKey: string, forceLine = false) {
    const range = { word: forceLine ? false : word, from: shiftKey ? anchor.current : undefined, to: { id, i } }
    if (canEditAssignOnly) {
      const slice = tokensInRange(song, range)
      if (!slice.length) return
      updateMemberDraftAssignments(draft => {
        for (const token of slice) {
          if (active?.length) draft[token.id] = [...active]
          else delete draft[token.id]
        }
      }, groupKey)
    } else if (allowFullEdit) {
      paintSong(s => paintRange(s, range, active), groupKey)
    }
    anchor.current = range.to
    select(id)
  }
  function paint(e: PointerEvent<HTMLDivElement>, id: string, start: boolean) {
    if (start) paintedDownRef.current = false
    // On touch screens, defer painting to onClick so vertical finger scrolling stays unobstructed.
    if (e.pointerType === 'touch') return
    if (!painting || (!start && !drag.current) || (start && e.button !== 0)) return
    const target = e.target as HTMLElement
    const i = Number(target.closest<HTMLElement>('[data-token]')?.dataset.token)
    if ((word && isNaN(i)) || target.closest('button')) return
    if (start) {
      e.preventDefault()
      window.getSelection()?.removeAllRanges()
      drag.current = uid()
      paintedDownRef.current = true
      if (target.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId)
    } else if (anchor.current?.id === id && (!word || anchor.current.i === i)) return
    applyPaint(id, i, !start || e.shiftKey, drag.current)
  }
  async function refresh() {
    const lang = song.language || 'ja'
    const promptText =
      lang === 'zh'
        ? '按中文单字重新切分并清理日语假名？将保留歌割、演唱记号和换行。'
        : lang === 'en'
          ? '按英文单词重新切分并清理假名？将保留歌割、演唱记号和换行。'
          : '按词库重新分词/注音？将重算手动读音，保留歌割、演唱记号和换行。'
    if (!confirm(promptText)) return
    const targetSongId = song.id
    const seq = ++refreshSeqRef.current
    const isStale = () =>
      !mountedRef.current ||
      seq !== refreshSeqRef.current ||
      currentSongIdRef.current !== targetSongId
    working(true)
    try {
      const rows = linesOf(song)
      const parts = await tokenizeLines(rows.map(textOf), db.customDict, lang)
      if (isStale()) return
      change((s) => {
        if (s.id !== targetSongId) return
        rows.forEach((r, i) => {
          const current = findLine(s, r.id)
          if (current && textOf(current) === textOf(r)) retokenize(current, parts[i], true, s)
        })
      })
      notify(lang === 'ja' ? '已完成分词和注音' : lang === 'zh' ? '已按单字重新分词并清理假名' : '已完成重新分词')
    } catch (e) {
      if (isStale()) return
      notify((e as Error).message)
    } finally {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        working(false)
      }
    }
  }
  return (
    <>
      {allowAssignEdit && (() => {
        const scopeLabel = word ? (song.language === 'zh' ? '按字' : '按词') : '整行'
        const brushStatusText = brushLocked
          ? '正在保存歌割草稿，画笔暂不可用'
          : active?.length === 0
            ? `当前画笔：橡皮擦 · ${scopeLabel}清除 · 点击或拖动擦除（按 Esc 切回${canEditAssignOnly ? '点选' : '编辑'}）`
            : active?.includes('ALL')
              ? `当前画笔：ALL（全员齐唱） · ${scopeLabel}上色 · 点击或拖动涂色（按 Esc 切回${canEditAssignOnly ? '点选' : '编辑'}）`
              : active && active.length > 0
                ? `当前画笔：${active
                    .map((id) => song.members.find((m) => m.id === id)?.name)
                    .filter(Boolean)
                    .join(' / ')} · ${scopeLabel}上色 · 点击或拖动涂色（按 Esc 切回${canEditAssignOnly ? '点选' : '编辑'}）`
                : multi
                  ? '多人模式：请选择合唱成员后在歌词上点击或拖动涂色（按 Esc 退出）'
                  : ''
        return (
          <>
            <div className="brush flex">
              <div className="brushStart flex">
                <div className="segment brushScope">
                  {['整行上色', song.language === 'zh' ? '按字上色' : '按词上色'].map((label, i) => (
                    <button
                      key={i}
                      className={+word === i ? 'chosen' : ''}
                      disabled={brushLocked}
                      onClick={() => {
                        setWord(!!i)
                        anchor.current = undefined
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span className="rule" />
                <button
                  className={!brushLocked && !painting ? 'active' : ''}
                  disabled={brushLocked}
                  title={canEditAssignOnly ? '点选词语分配成员 (Esc)' : '编辑词语 (Esc)'}
                  onClick={() => {
                    setBrush(null)
                    setMulti(false)
                  }}
                >
                  <MousePointer2 />
                  {canEditAssignOnly ? '点选' : '编辑'}
                </button>
              </div>
              <div className="brushSwatches flex">
                {song.members.map((m) => (
                  <button
                    className={'swatch ' + (active?.includes(m.id) ? 'picked' : '')}
                    key={m.id}
                    title={m.name}
                    aria-pressed={!!active?.includes(m.id)}
                    disabled={brushLocked}
                    style={{ background: m.color, color: contrastTextColor(m.color) }}
                    onClick={() => {
                      if (!multi) return setBrush([m.id])
                      const ids = active?.filter((k) => k !== 'ALL') || []
                      if (ids.includes(m.id)) return setBrush(ids.length === 1 ? null : ids.filter((k) => k !== m.id))
                      setBrush([...ids, m.id])
                    }}
                  >
                    <span className="swatchTag" aria-hidden="true">{memberShortTag(m, song.members)}</span>
                    {m.name}
                  </button>
                ))}
                {allowFullEdit && (
                  <button title="管理成员" onClick={() => openGroup(song.groupId)}>
                    <UserRoundCog />
                  </button>
                )}
                <button
                  title="自由选择多名合唱成员"
                  disabled={brushLocked}
                  aria-pressed={multi}
                  className={multi ? 'active' : ''}
                  onClick={() => {
                    const nextMulti = !multi
                    setMulti(nextMulti)
                    const kept = active?.filter((k) => k !== 'ALL') || []
                    setBrush(nextMulti && kept.length ? kept : null)
                  }}
                >
                  <Users />
                  {multi && active?.length ? `多人 (${active.length})` : '多人'}
                </button>
                <button
                  aria-pressed={!!active?.includes('ALL')}
                  disabled={brushLocked}
                  className={'all ' + (active?.includes('ALL') ? 'picked' : '')}
                  onClick={() => {
                    setMulti(false)
                    setBrush(['ALL'])
                  }}
                >
                  ALL
                </button>
              </div>
              <div className="brushEnd flex">
                <button
                  className={active?.length === 0 ? 'active' : ''}
                  title="橡皮擦"
                  disabled={brushLocked}
                  onClick={() => {
                    setMulti(false)
                    setBrush([])
                  }}
                >
                  <Eraser />
                </button>
                <button title="撤销 Ctrl+Z" disabled={canEditAssignOnly ? !memberDraft?.canUndo || memberDraft.saving : !canUndo}
                  onClick={() => canEditAssignOnly ? undoMemberDraft() : undo()}>
                  <Undo2 />
                </button>
                <button title="重做 Ctrl+Y" disabled={canEditAssignOnly ? !memberDraft?.canRedo || memberDraft.saving : !canRedo}
                  onClick={() => canEditAssignOnly ? undoMemberDraft(true) : undo(true)}>
                  <Redo2 />
                </button>
                {allowFullEdit && !inspect && (
                  <button className="inspectToggle" title="行属性、歌割统计与体检" aria-label="歌割与工具" onClick={() => setInspect(true)}>
                    <PanelRight />
                    <span className="inspectToggleLabel">歌割与工具</span>
                  </button>
                )}
              </div>
            </div>
            {brushStatusText && (
              <div className="brushStatus" role="status">
                {brushStatusText}
              </div>
            )}
          </>
        )
      })()}
      {canEditAssignOnly && memberDraft && (
        <div className="memberAssignBanner">
          <div className="memberAssignMeta">
            <strong>正在分词：「{memberDraft.versionName}」</strong>
            <small role="status">{memberDraft.hasDraft
              ? memberDraft.savedAt
                ? `草稿已自动保存 · 共 ${memberDraft.dirtyCount} 处未提交修改 · ${new Date(memberDraft.savedAt).toLocaleTimeString()}`
                : `无法自动保存到此浏览器 · 共 ${memberDraft.dirtyCount} 处未提交修改，请手动保存`
              : '仅可编辑成员分配。改动将自动保存为草稿，点击「保存分词」后正式生效。'}</small>
          </div>
          <div className="memberAssignActions">
            {memberDraft.hasDraft && (
              <>
                <input className="memberDraftNoteInput" aria-label="草稿备注" maxLength={120}
                  placeholder="备注（选填，如：调整副歌歌割）" value={memberDraft.note}
                  disabled={memberDraft.saving} onChange={e => setMemberDraftNote(e.target.value)} />
                <button type="button" className="primary memberDraftSaveBtn" disabled={!memberDraft.dirtyCount || memberDraft.saving}
                  onClick={() => void requestMemberDraftSave()}>
                  {memberDraft.saving ? '保存中…' : '保存分词'}
                </button>
                <button type="button" className="border" disabled={memberDraft.saving} onClick={() => {
                  if (window.confirm('放弃此版本的本地分词草稿？')) discardMemberDraftAction()
                }}>放弃草稿</button>
              </>
            )}
            {canViewAssignHistory && (
              <button type="button" className="border" onClick={openAssignHistory}><History />歌割历史</button>
            )}
          </div>
        </div>
      )}
      {isPreviewVersion && !canEditAssignOnly && (
        <div className="previewBanner" role="status">
          <span>当前为预览歌割版本「{previewVersionName}」（只读查看）。</span>
          <div className="flex wrap">
            <button type="button" className="border" onClick={() => setViewAssignVersionId(undefined)}>
              切回默认版本
            </button>
            {canEditFull && viewAssignVersionId && (
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const vid = viewAssignVersionId
                  change((s) => {
                    setActiveAssignVersion(s, vid, true)
                    s.updatedAt = now()
                  })
                  setViewAssignVersionId(undefined)
                  notify(`已将「${previewVersionName}」设为默认编辑版本`)
                }}
              >
                设为默认版本并编辑
              </button>
            )}
          </div>
        </div>
      )}
      {isReviewer && !isPreviewVersion && (
        <div className="roleNotice" role="status">
          审阅轻量修正模式：点击词语可修正读音、罗马音与演唱记号，在右侧或提词视图可打点与添加批注。
        </div>
      )}
      <div className="editing">
        <div className={'canvas scroll ' + (painting ? (word ? 'painting paintWord' : 'painting paintLine') : '')}>
          <div className="score">
            <header className="scoreHeading">
              <h2>{canEditAssignOnly ? '歌割分词' : isReadOnlyMember ? '歌词浏览' : '歌词编辑'}</h2>
              <small>
                {song.sections.length} 段 · {linesOf(song).length} 行
              </small>
              <span className="push" />
              {(!song.language || song.language === 'ja') && <RubySwitch value={rubyMode} change={setRubyMode} />}
              <CheckBox label="成员代号" on={showTags} change={setShowTags} />
              {allowFullEdit && (
                <>
                  <button className="border" disabled={busy} onClick={refresh}>
                    <Languages />
                    {busy
                      ? '分词中…'
                      : song.language === 'zh'
                        ? '单字重切/清假名'
                        : song.language === 'en'
                          ? '重新分词'
                          : '重新分词/注音'}
                  </button>
                  <button className="border" onClick={() => open({ type: 'structure' })}>
                    <ListTree />
                    AI 整理段落
                  </button>
                  {(!song.language || song.language === 'ja') && (
                    <button className="tint" onClick={() => open({ type: 'ai' })}>
                      <Sparkles />
                      AI 复核读音
                    </button>
                  )}
                </>
              )}
              {!allowFullEdit && !inspect && (
                <button className="inspectToggle border" title={canEditLight ? '行属性、歌割统计与体检' : '歌割统计与体检'} onClick={() => setInspect(true)}>
                  <PanelRight />
                  <span>{canEditLight ? '歌割与工具' : '歌割统计与体检'}</span>
                </button>
              )}
            </header>
            {allowAssignEdit && multi && !active?.length && <p>选择合唱成员后，在歌词上拖动上色。</p>}
            {song.sections.map((s) => (
              <section className="verse" key={s.id} id={'sec-' + s.id}>
                <header>
                  <b className="code">{s.code}</b>
                  <strong>{s.label}</strong>
                  <small>第 {s.column || 1} 栏</small>
                  {allowFullEdit && (
                    <>
                      <button title="编辑段落" onClick={() => open({ type: 'section', section: s })}>
                        <Pencil />
                      </button>
                      <span className="push" />
                      <Reorder section={s} />
                      <button onClick={() => open({ type: 'line', section: s })}>
                        <Plus />
                        添加行
                      </button>
                    </>
                  )}
                </header>
                {s.lines.map((l) => {
                  const count = song.comments.filter((c) => c.lineId === l.id).length
                  return (
                    <div
                      id={'row-' + l.id}
                      key={l.id}
                      className={
                        'lyricRow ' +
                        (selected?.id === l.id ? 'selected ' : '') +
                        (playingLine === l.id ? 'playing ' : '') +
                        (l.gapBefore ? 'gap' : '')
                      }
                      tabIndex={painting ? 0 : undefined}
                      onKeyDown={
                        painting
                          ? (e) => {
                              if (e.key !== 'Enter' && e.key !== ' ') return
                              if ((e.target as HTMLElement).closest('button,input,textarea,select')) return
                              e.preventDefault()
                              applyPaint(l.id, 0, e.shiftKey, uid(), true)
                            }
                          : undefined
                      }
                      onMouseDown={(e) => {
                        if (painting && e.button === 0 && !(e.target as HTMLElement).closest('button')) {
                          e.preventDefault()
                        }
                      }}
                      onPointerDown={(e) => paint(e, l.id, true)}
                      onPointerOver={(e) => paint(e, l.id, false)}
                      onClick={(e) => {
                        const el = e.target as HTMLElement
                        const part = el.closest<HTMLElement>('[data-token]')
                        if (painting) {
                          if (paintedDownRef.current) {
                            paintedDownRef.current = false
                            return
                          }
                          if (el.closest('button')) return
                          const i = Number(part?.dataset.token)
                          if (word && isNaN(i)) {
                            select(l.id)
                            return
                          }
                          applyPaint(l.id, i, e.shiftKey, uid())
                          return
                        }
                        select(l.id)
                        if (allowTokenClick && !memberDraft?.saving && part && !selectedQuote(e.currentTarget)) {
                          const clickedToken = l.tokens[Number(part.dataset.token)]
                          if (clickedToken) setEditing({ lineId: l.id, tokenId: clickedToken.id })
                        } else if (isReadOnlyMember && audio.current?.src && l.timestamp !== undefined) {
                          playAt(l.timestamp)
                        }
                      }}
                    >
                      <LineMeta line={l} />
                      <RubyLine
                        line={l}
                        members={song.members}
                        options={{ ...defaults, rubyMode, tags: showTags }}
                        language={song.language}
                        interactive={allowTokenClick}
                        focusable={!painting}
                        tokenLevel={word && painting}
                      />
                      {(allowFullEdit || canReview) && (
                        <div className="lineTools flex">
                          {allowFullEdit && (
                            <>
                              <button
                                title="编辑行"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  open({ type: 'line', section: s, line: l })
                                }}
                              >
                                <Pencil />
                              </button>
                              <div className="moveMenuWrap" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                                <button
                                  title="移至段落"
                                  aria-label="移至段落"
                                  aria-expanded={moveMenuLineId === l.id}
                                  className={moveMenuLineId === l.id ? 'active' : ''}
                                  disabled={song.sections.length <= 1}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    select(l.id)
                                    setMoveMenuLineId((cur) => (cur === l.id ? null : l.id))
                                  }}
                                >
                                  <FolderInput />
                                </button>
                                {moveMenuLineId === l.id && (
                                  <div className="movePopover" role="menu" aria-label="移至段落">
                                    <div className="movePopHead flex">
                                      <span>移至段落</span>
                                      <div className="segment movePosToggle">
                                        <button
                                          type="button"
                                          className={menuPos === 'end' ? 'chosen' : ''}
                                          onClick={() => setMenuPos('end')}
                                        >
                                          末尾
                                        </button>
                                        <button
                                          type="button"
                                          className={menuPos === 'start' ? 'chosen' : ''}
                                          onClick={() => setMenuPos('start')}
                                        >
                                          开头
                                        </button>
                                      </div>
                                    </div>
                                    <div className="movePopList">
                                      {song.sections.map((targetSec) => {
                                        const isCurrent = targetSec.id === s.id
                                        return (
                                          <button
                                            type="button"
                                            role="menuitem"
                                            key={targetSec.id}
                                            disabled={isCurrent}
                                            onClick={() => handleMoveLine(l.id, targetSec.id, menuPos)}
                                          >
                                            <b>{targetSec.code}</b>
                                            <span className="moveSecLabel">{targetSec.label}</span>
                                            <small className="push">
                                              {isCurrent ? '当前' : `${targetSec.lines.length} 行`}
                                            </small>
                                          </button>
                                        )
                                      })}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </>
                          )}
                          {canReview && (
                            <button
                              title="添加批注"
                              className={count ? 'noted' : ''}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={(e) => {
                                e.stopPropagation()
                                compose({
                                  lineId: l.id,
                                  quote: selectedQuote(e.currentTarget.closest('.lyricRow')),
                                })
                              }}
                            >
                              <MessageSquarePlus />
                              {count || ''}
                            </button>
                          )}
                          {allowFullEdit && (
                            <button
                              className="danger"
                              title={'删除 ' + l.code}
                              aria-label={'删除 ' + l.code}
                              onClick={(e) => {
                                e.stopPropagation()
                                const warn = count
                                  ? '删除 ' + l.code + '？（该行有 ' + count + ' 条批注，可用 Ctrl+Z 撤销）'
                                  : '删除 ' + l.code + '？'
                                if (!confirm(warn)) return
                                change((draft) => {
                                  const sec = draft.sections.find((x) => x.id === s.id)
                                  if (!sec) return
                                  const idx = sec.lines.findIndex((x) => x.id === l.id)
                                  if (idx >= 0) sec.lines.splice(idx, 1)
                                  renumber(draft)
                                })
                                if (editing?.lineId === l.id) setEditing(undefined)
                                notify('已删除 ' + l.code + '（可 Ctrl+Z 撤销）')
                              }}
                            >
                              <Trash2 />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </section>
            ))}
            {allowFullEdit && (
              <button className="addSection" onClick={() => open({ type: 'section' })}>
                <Plus />
                添加段落
              </button>
            )}
          </div>
        </div>
        {inspect && (
          <>
            <div className="inspectorShade" aria-hidden="true" onClick={() => setInspect(false)} />
            <AssignInsights hide={() => setInspect(false)}>
              {canEditLight && <LineProperties open={open} hide={() => setInspect(false)} onMoveLine={handleMoveLine} />}
            </AssignInsights>
          </>
        )}
      </div>
      {allowTokenClick && currentLine && currentToken && (
        <TokenPopover
          key={`${memberDraft?.versionId ?? ''}:${currentLine.id}:${currentToken.id}`}
          line={currentLine}
          token={currentToken}
          close={() => setEditing(undefined)}
          onNavigate={(nextLineId, nextTokenIdx) => {
            const targetLine = findLine(song, nextLineId)
            const targetToken = targetLine?.tokens[nextTokenIdx]
            if (targetToken) {
              select(nextLineId)
              setEditing({ lineId: nextLineId, tokenId: targetToken.id })
            }
          }}
        />
      )}
    </>
  )
}

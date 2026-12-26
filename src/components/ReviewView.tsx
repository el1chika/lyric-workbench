import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { MessageSquarePlus, Trash2, Pencil, Copy, Download, Upload, Clock3 } from 'lucide-react'
import { useStudio, copyText, Search, selectedQuote, LineMeta, CheckBox } from './ui'
import RubyLine, { defaults, RubySwitch, type RubyMode } from './RubyLine'
import { formatTime } from '../lib/kana'
import { findLine, linesOf, textOf, now } from '../lib/song'
import {
  COMMENT_CAT_LABELS as cats,
  COMMENT_STATUS_LABELS as statuses,
  buildReviewMarkdown,
  downloadBlob,
} from '../lib/export'
import type { ReviewComment } from '../types'

export const ShareExpiredContext = createContext(false)

const REVIEW_PREFS_KEY = 'lyric-workbench:review-prefs'

type ReviewPrefs = {
  layout: 'inline' | 'split'
  rubyMode: RubyMode
  onlyNoted: boolean
}

function readReviewPrefs(): ReviewPrefs {
  const fallback: ReviewPrefs = { layout: 'inline', rubyMode: 'kana', onlyNoted: false }
  try {
    const raw = localStorage.getItem(REVIEW_PREFS_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return fallback
    const layout = parsed.layout === 'split' ? 'split' : 'inline'
    const rubyMode: RubyMode =
      parsed.rubyMode === 'off' || parsed.rubyMode === 'romaji' || parsed.rubyMode === 'kana'
        ? parsed.rubyMode
        : 'kana'
    const onlyNoted = typeof parsed.onlyNoted === 'boolean' ? parsed.onlyNoted : false
    return { layout, rubyMode, onlyNoted }
  } catch {
    return fallback
  }
}

const cycle = ['open', 'modified', 'resolved'] as const
const MAX_IMPORT_BYTES = 2 * 1024 * 1024
const MAX_IMPORT_COMMENTS = 500
const MAX_ID_LEN = 128
const MAX_BODY_LEN = 2000
const MAX_SUGGESTION_LEN = 300
const MAX_QUOTE_LEN = 200
const MAX_AUTHOR_LEN = 60

function isValidComment(c: unknown): c is Record<string, unknown> & Pick<ReviewComment, 'id' | 'lineId' | 'body' | 'category' | 'status'> {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false
  const x = c as Record<string, unknown>
  return (
    typeof x.id === 'string' &&
    !!x.id.trim() &&
    x.id.length <= MAX_ID_LEN &&
    typeof x.lineId === 'string' &&
    !!x.lineId.trim() &&
    x.lineId.length <= MAX_ID_LEN &&
    typeof x.body === 'string' &&
    [x.author, x.quote, x.suggestion].every((v) => v === undefined || typeof v === 'string') &&
    (x.timestamp === undefined ||
      (typeof x.timestamp === 'number' && Number.isFinite(x.timestamp) && x.timestamp >= 0)) &&
    typeof x.category === 'string' &&
    Object.hasOwn(cats, x.category) &&
    typeof x.status === 'string' &&
    (cycle as readonly string[]).includes(x.status)
  )
}
function projectComment(raw: Record<string, unknown>): ReviewComment {
  const id = (raw.id as string).trim()
  const lineId = (raw.lineId as string).trim()
  const body = raw.body as string
  const quote = raw.quote as string | undefined
  const suggestion = raw.suggestion as string | undefined
  const author = raw.author as string | undefined
  if (body.length > MAX_BODY_LEN) throw Error(`批注正文超出长度上限（${MAX_BODY_LEN} 字）`)
  if (suggestion !== undefined && suggestion.length > MAX_SUGGESTION_LEN)
    throw Error(`修改建议超出长度上限（${MAX_SUGGESTION_LEN} 字）`)
  if (quote !== undefined && quote.length > MAX_QUOTE_LEN)
    throw Error(`引用文字超出长度上限（${MAX_QUOTE_LEN} 字）`)
  if (author !== undefined && author.length > MAX_AUTHOR_LEN)
    throw Error(`批阅人名称超出长度上限（${MAX_AUTHOR_LEN} 字）`)
  const createdAt =
    typeof raw.createdAt === 'string' && raw.createdAt.trim() ? raw.createdAt.trim() : now()
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined
  const comment: ReviewComment = {
    id,
    lineId,
    category: raw.category as ReviewComment['category'],
    status: raw.status as ReviewComment['status'],
    body,
    createdAt,
  }
  if (quote !== undefined) comment.quote = quote
  if (suggestion !== undefined) comment.suggestion = suggestion
  if (raw.timestamp !== undefined) comment.timestamp = raw.timestamp as number
  if (author !== undefined) comment.author = author
  if (updatedAt !== undefined) comment.updatedAt = updatedAt
  if (Array.isArray(raw.tokenIds)) {
    const tids = raw.tokenIds.filter((t): t is string => typeof t === 'string' && !!t.trim())
    if (tids.length) comment.tokenIds = [...new Set(tids)]
  }
  if (Array.isArray(raw.targetMemberIds)) {
    const mids = raw.targetMemberIds.filter((m): m is string => typeof m === 'string' && !!m.trim() && m !== 'ALL')
    if (mids.length) comment.targetMemberIds = [...new Set(mids)]
  }
  return comment
}
function signature(c: ReviewComment) {
  return JSON.stringify([
    c.lineId,
    c.category,
    c.quote || '',
    c.suggestion || '',
    c.body,
    c.timestamp,
    c.author || '',
    (c.targetMemberIds || []).slice().sort(),
  ])
}
export default function ReviewView() {
  const {
    song,
    shared,
    selected,
    select,
    jump,
    audio,
    playAt,
    playingLine,
    compose,
    commit,
    notify,
    authMode,
    currentUser,
    canEditFull,
    canReview,
    isMember,
    isReviewer,
    saveCommentAction,
    updateCommentAction,
    deleteCommentAction,
  } = useStudio()
  const shareExpired = useContext(ShareExpiredContext)
  const [initialPrefs] = useState(readReviewPrefs)
  const [status, filter] = useState(''),
    [cat, category] = useState(''),
    [memberFilter, setMemberFilter] = useState(''),
    [q, search] = useState('')
  const [layout, setLayout] = useState<'inline' | 'split'>(initialPrefs.layout)
  const [onlyNoted, setOnlyNoted] = useState(initialPrefs.onlyNoted)
  const [rubyMode, setRubyMode] = useState<RubyMode>(initialPrefs.rubyMode)
  const [autoPlayOnClick, setAutoPlayOnClick] = useState(false)
  const [quote, pick] = useState<{ id: string; text: string }>()
  useEffect(() => {
    try {
      localStorage.setItem(REVIEW_PREFS_KEY, JSON.stringify({ layout, rubyMode, onlyNoted }))
    } catch {
      // Ignore storage quota or mock errors
    }
  }, [layout, rubyMode, onlyNoted])
  const rows = linesOf(song)
  const memberById = useMemo(() => new Map(song.members.map((m) => [m.id, m])), [song.members])
  const myBoundMemberIds = useMemo(() => {
    if (!currentUser?.memberBindings?.length) return new Set<string>()
    return new Set(
      currentUser.memberBindings
        .filter((b) => b.groupId === song.groupId)
        .map((b) => b.memberId)
    )
  }, [currentUser, song.groupId])

  const canWriteComments = shared || canReview
  const writeDisabled = shared && shareExpired
  const writeDisabledTitle = writeDisabled ? '分享链接已失效，无法提交新批注' : undefined
  const canToggleStatus = !shared && canReview
  const canMutateComment = (c: ReviewComment) => {
    if (shared || isMember) return false
    if (canEditFull) return true
    if (isReviewer) return Boolean(currentUser?.id && c.authorUserId === currentUser.id)
    return false
  }

  const baseComments = song.comments.filter((c) => {
    const line = findLine(song, c.lineId)
    const memberOk =
      !memberFilter ||
      (memberFilter === '__PUBLIC__'
        ? !c.targetMemberIds?.length
        : Boolean(c.targetMemberIds?.includes(memberFilter)))
    return (
      (!cat || cat === c.category) &&
      memberOk &&
      [
        c.author,
        c.suggestion,
        c.body,
        c.quote,
        line?.code,
        line && textOf(line),
        ...(c.targetMemberIds || []).map((id) => memberById.get(id)?.name || ''),
      ]
        .join(' ')
        .toLowerCase()
        .includes(q.toLowerCase())
    )
  })
  const comments = baseComments.filter((c) => !status || status === c.status)
  const commentsByLine = new Map<string, ReviewComment[]>()
  const unlinkedComments: ReviewComment[] = []
  for (const c of comments) {
    if (c.lineId === 'GLOBAL' || !findLine(song, c.lineId)) {
      unlinkedComments.push(c)
    } else {
      const bucket = commentsByLine.get(c.lineId)
      if (bucket) bucket.push(c)
      else commentsByLine.set(c.lineId, [c])
    }
  }
  const hasFilter = Boolean(status || cat || memberFilter || q.trim() || onlyNoted)

  function listen(id: string, t?: number) {
    const l = findLine(song, id)
    if (l) jump(id)
    const time = t ?? l?.timestamp
    const el = audio.current
    if (!el?.src) {
      if (time !== undefined || !l) notify('请先在底部加载伴奏音频')
      return
    }
    if (time !== undefined) {
      if (Number.isFinite(el.duration) && el.duration > 0 && time > el.duration) {
        notify('该批注时间超出当前音频时长')
        return
      }
      playAt(time)
    }
  }

  async function merge(file: File) {
    try {
      if (file.size > MAX_IMPORT_BYTES) throw Error('批注文件过大（上限 2 MB）')
      const json: unknown = JSON.parse(await file.text())
      const root = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined
      const nestedSong =
        root?.song && typeof root.song === 'object' && !Array.isArray(root.song)
          ? (root.song as Record<string, unknown>)
          : undefined
      const incoming = Array.isArray(json)
        ? json
        : root && Array.isArray(root.comments)
          ? root.comments
          : nestedSong?.comments
      if (!Array.isArray(incoming)) throw Error('批注 JSON 格式不正确')
      if (incoming.length > MAX_IMPORT_COMMENTS) throw Error(`单次最多导入 ${MAX_IMPORT_COMMENTS} 条批注`)
      if (!incoming.every(isValidComment)) throw Error('批注 JSON 格式不正确')
      const sourceSongId = (typeof root?.songId === 'string' && root.songId) || (typeof nestedSong?.id === 'string' && nestedSong.id)
      if (sourceSongId && sourceSongId !== song.id) throw Error('批注属于其他歌曲')
      const sanitized = incoming.map(projectComment)
      const lineTokens = new Map(
        song.sections.flatMap((sec) => sec.lines).map((l) => [l.id, new Set(l.tokens.map((t) => t.id))])
      )
      const validMembers = new Set(song.members.map((m) => m.id))
      const ids = new Set(song.comments.map((c) => c.id))
      const content = new Set(song.comments.map(signature))
      const toAdd: ReviewComment[] = []
      for (const c of sanitized) {
        const key = signature(c)
        if (ids.has(c.id) || content.has(key)) continue
        const validLineTokens = c.lineId === 'GLOBAL' ? undefined : lineTokens.get(c.lineId)
        if (validLineTokens && c.tokenIds) {
          const filtered = c.tokenIds.filter((tid) => validLineTokens.has(tid))
          if (filtered.length) c.tokenIds = filtered
          else delete c.tokenIds
        } else {
          delete c.tokenIds
        }
        if (c.targetMemberIds) {
          const kept = c.targetMemberIds.filter((mid) => validMembers.has(mid))
          if (kept.length) c.targetMemberIds = kept
          else delete c.targetMemberIds
        }
        ids.add(c.id)
        content.add(key)
        toAdd.push(c)
      }
      if (authMode === 'users') {
        let added = 0
        for (const c of toAdd) {
          await saveCommentAction(song.id, c)
          added++
        }
        notify('新增 ' + added + ' 条批注，跳过 ' + (sanitized.length - added) + ' 条重复项')
        return
      }
      let applied = false
      commit((d) => {
        const s = d.songs.find((x) => x.id === song.id)
        if (!s) return
        applied = true
        for (const c of toAdd) s.comments.push(c)
        if (toAdd.length > 0) s.updatedAt = now()
      })
      if (!applied) return notify('当前无法导入批注，请稍后重试')
      notify('新增 ' + toAdd.length + ' 条批注，跳过 ' + (sanitized.length - toAdd.length) + ' 条重复项')
    } catch (e) {
      notify((e as Error).message)
    }
  }

  function renderCard(c: ReviewComment, compact = false) {
    const line = findLine(song, c.lineId)
    const targeted = Boolean(c.targetMemberIds?.length)
    const forMe = isMember && targeted && c.targetMemberIds!.some((id) => myBoundMemberIds.has(id))
    const canEditThis = canMutateComment(c)
    return (
      <article
        key={c.id}
        className={'comment' + (compact ? ' inlineComment' : '') + (forMe ? ' forMeComment' : '')}
      >
        <header className="wrap">
          <strong>{cats[c.category]}</strong>
          {forMe && <span className="forMeBadge">给我的意见</span>}
          {c.author && <small>{c.author}</small>}
          {compact && c.timestamp !== undefined && (
            <button
              className="inlineTime"
              title="跳转到批注时间"
              onClick={(e) => {
                e.stopPropagation()
                listen(c.lineId, c.timestamp)
              }}
            >
              <Clock3 size={12} />
              {formatTime(c.timestamp)}
            </button>
          )}
          <button
            className={'status push ' + c.status}
            title={canToggleStatus ? '点击切换状态' : '批注状态'}
            disabled={!canToggleStatus}
            onClick={(e) => {
              e.stopPropagation()
              const nextStatus = cycle[(cycle.indexOf(c.status) + 1) % 3]
              void updateCommentAction(song.id, c.id, { status: nextStatus }).catch((err) =>
                notify((err as Error).message || '更新状态失败')
              )
            }}
          >
            {statuses[c.status]}
          </button>
        </header>
        {targeted && (
          <div className="targetMemberRow">
            {c.targetMemberIds!.map((id) => {
              const m = memberById.get(id)
              return (
                <span
                  key={id}
                  className="targetMemberChip"
                  style={m ? { background: m.color } : undefined}
                >
                  @{m?.name || id}
                </span>
              )
            })}
          </div>
        )}
        {!compact && (
          <button className="reference" onClick={() => listen(c.lineId, c.timestamp)}>
            {line ? line.code + ' · ' + textOf(line) : c.lineId === 'GLOBAL' ? '整曲' : '原行已删除'}
            {c.timestamp !== undefined && (
              <>
                <Clock3 />
                {formatTime(c.timestamp)}
              </>
            )}
          </button>
        )}
        {c.quote && <p className="commentQuote">「{c.quote}」</p>}
        {c.suggestion && <p className="suggestion">建议改为 {c.suggestion}</p>}
        {c.body && <p>{c.body}</p>}
        {canEditThis && (
          <div className="flex commentActions">
            <button
              className="push"
              title="编辑批注"
              onClick={(e) => {
                e.stopPropagation()
                compose({ lineId: c.lineId, edit: c })
              }}
            >
              <Pencil />
            </button>
            <button
              title="删除批注"
              className="danger"
              onClick={(e) => {
                e.stopPropagation()
                if (!confirm('删除这条批注？')) return
                void deleteCommentAction(song.id, c.id).catch((err) =>
                  notify((err as Error).message || '删除批注失败')
                )
              }}
            >
              <Trash2 />
            </button>
          </div>
        )}
      </article>
    )
  }

  const countedComments = baseComments
  const filterControls = (
    <>
      <div className="segment">
        {['', ...cycle].map((k) => (
          <button key={k} className={status === k ? 'chosen' : ''} onClick={() => filter(k)}>
            {statuses[k] || '全部'} {countedComments.filter((c) => !k || c.status === k).length}
          </button>
        ))}
      </div>
      <div className="flex filterInputs">
        <select aria-label="批注类别" value={cat} onChange={(e) => category(e.target.value)}>
          <option value="">全部类别</option>
          {Object.entries(cats).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        {!shared && song.members.length > 0 && (
          <select aria-label="按成员筛选" value={memberFilter} onChange={(e) => setMemberFilter(e.target.value)}>
            <option value="">全部成员</option>
            <option value="__PUBLIC__">全员可见</option>
            {song.members.map((m) => (
              <option key={m.id} value={m.id}>
                @{m.name}
              </option>
            ))}
          </select>
        )}
        <Search value={q} change={search} placeholder="搜索批注、歌词或批阅人" />
      </div>
      <CheckBox label="仅看有批注" on={onlyNoted} change={setOnlyNoted} />
      <CheckBox label="点行自动试听" on={autoPlayOnClick} change={setAutoPlayOnClick} />
    </>
  )

  return (
    <>
      <header className="reviewsTop">
        <h2>后期批阅</h2>
        <small>
          {rows.length} 行 · {song.comments.length} 条批注
        </small>
        <span className="push" />
        <div className="segment" role="group" aria-label="批注布局">
          <button className={layout === 'inline' ? 'chosen' : ''} onClick={() => setLayout('inline')}>
            同行
          </button>
          <button className={layout === 'split' ? 'chosen' : ''} onClick={() => setLayout('split')}>
            分栏
          </button>
        </div>
        {(!song.language || song.language === 'ja') && <RubySwitch value={rubyMode} change={setRubyMode} />}
        {!shared && !isMember && (
          <>
            {canEditFull && (
              <label className="upload border">
                <Upload />
                导入 JSON
                <input
                  hidden
                  type="file"
                  accept=".json"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) void merge(file)
                    e.target.value = ''
                  }}
                />
              </label>
            )}
            <button
              className="border"
              onClick={() =>
                downloadBlob(
                  new Blob([JSON.stringify({ songId: song.id, comments: song.comments }, null, 2)], {
                    type: 'application/json',
                  }),
                  song.title + '_批注.json'
                )
              }
            >
              <Download />
              导出 JSON
            </button>
            <button className="border" onClick={() => copyText(buildReviewMarkdown(song), notify)}>
              <Copy />
              复制 Markdown 汇总
            </button>
          </>
        )}
        {canWriteComments && (
          <button
            className="primary"
            disabled={writeDisabled}
            title={writeDisabledTitle}
            onClick={() => compose({ lineId: 'GLOBAL' })}
          >
            <MessageSquarePlus />
            整曲批注
          </button>
        )}
      </header>
      {layout === 'inline' ? (
        <div className="reviewInlineWrap scroll">
          <div className="reviewInlineBar flex wrap">{filterControls}</div>
          {unlinkedComments.length > 0 && (
            <section className="verse inlineUnlinked">
              <header>
                <b className="code">整曲 / 其他</b>
                <small>{unlinkedComments.length} 条批注</small>
              </header>
              <div className="inlineUnlinkedGrid">{unlinkedComments.map((c) => renderCard(c, false))}</div>
            </section>
          )}
          {song.sections.map((s) => {
            const visibleLines = onlyNoted
              ? s.lines.filter((l) => (commentsByLine.get(l.id)?.length || 0) > 0)
              : s.lines
            if (onlyNoted && visibleLines.length === 0) return null
            return (
              <section className="verse" key={s.id}>
                <header>
                  <b className="code">{s.code}</b>
                  <strong>{s.label}</strong>
                </header>
                {visibleLines.map((l) => {
                  const lineComments = commentsByLine.get(l.id) || []
                  return (
                    <div
                      key={l.id}
                      id={'row-' + l.id}
                      tabIndex={0}
                      className={
                        'lyricRow reviewRowInline ' +
                        (selected?.id === l.id ? 'selected ' : '') +
                        (playingLine === l.id ? 'playing ' : '') +
                        (lineComments.length ? 'hasInlineNotes' : '')
                      }
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter') return
                        if ((e.target as HTMLElement).closest('button, article, input, textarea, select')) return
                        e.preventDefault()
                        select(l.id)
                      }}
                      onClick={(e) => {
                        const target = e.target as HTMLElement
                        if (target.closest('button, article')) return
                        select(l.id)
                        if (target.closest('.timeBadge') && l.timestamp !== undefined) {
                          pick(undefined)
                          listen(l.id, l.timestamp)
                          return
                        }
                        const text = selectedQuote(e.currentTarget)
                        if (text) pick({ id: l.id, text })
                        else {
                          pick(undefined)
                          if (autoPlayOnClick && audio.current?.src && l.timestamp !== undefined) playAt(l.timestamp)
                        }
                      }}
                      onDoubleClick={(e) => {
                        if ((e.target as HTMLElement).closest('button, article')) return
                        select(l.id)
                        if (l.timestamp !== undefined) listen(l.id, l.timestamp)
                      }}
                    >
                      <div className="inlineLyricPane">
                        <LineMeta line={l} />
                        <RubyLine line={l} members={song.members} options={{ ...defaults, rubyMode }} language={song.language} />
                        {canWriteComments && (
                          <button
                            className={'inlineAddBtn ' + (quote?.id === l.id ? 'tint' : '')}
                            disabled={writeDisabled}
                            title={writeDisabledTitle || '批注此行或选中文字'}
                            onClick={(e) => {
                              e.stopPropagation()
                              compose({ lineId: l.id, quote: quote?.id === l.id ? quote.text : undefined })
                            }}
                          >
                            <MessageSquarePlus />
                            {quote?.id === l.id ? '引用' : ''}
                          </button>
                        )}
                      </div>
                      <div className="inlineNotesPane">
                        {lineComments.map((c) => renderCard(c, true))}
                      </div>
                    </div>
                  )
                })}
              </section>
            )
          })}
          {hasFilter && comments.length === 0 && (
            <p className="noHits" style={{ padding: '24px 0' }}>
              暂无符合条件的批注
            </p>
          )}
        </div>
      ) : (
        <div className="reviewBody">
          <div className="reviewLyrics scroll">
            {song.sections.map((s) => {
              const visibleLines = onlyNoted
                ? s.lines.filter((l) => (commentsByLine.get(l.id)?.length || 0) > 0)
                : s.lines
              if (onlyNoted && visibleLines.length === 0) return null
              return (
                <section className="verse" key={s.id}>
                  <header>
                    <b className="code">{s.code}</b>
                    <strong>{s.label}</strong>
                  </header>
                  {visibleLines.map((l) => (
                    <div
                      key={l.id}
                      id={'row-' + l.id}
                      tabIndex={0}
                      className={
                        'lyricRow ' +
                        (selected?.id === l.id ? 'selected ' : '') +
                        (playingLine === l.id ? 'playing' : '')
                      }
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter') return
                        if ((e.target as HTMLElement).closest('button, article, input, textarea, select')) return
                        e.preventDefault()
                        select(l.id)
                      }}
                      onClick={(e) => {
                        const target = e.target as HTMLElement
                        if (target.closest('button')) return
                        select(l.id)
                        if (target.closest('.timeBadge') && l.timestamp !== undefined) {
                          pick(undefined)
                          listen(l.id, l.timestamp)
                          return
                        }
                        const text = selectedQuote(e.currentTarget)
                        if (text) pick({ id: l.id, text })
                        else {
                          pick(undefined)
                          if (autoPlayOnClick && audio.current?.src && l.timestamp !== undefined) playAt(l.timestamp)
                        }
                      }}
                      onDoubleClick={(e) => {
                        if ((e.target as HTMLElement).closest('button')) return
                        select(l.id)
                        if (l.timestamp !== undefined) listen(l.id, l.timestamp)
                      }}
                    >
                      <LineMeta line={l} />
                      <RubyLine line={l} members={song.members} options={{ ...defaults, rubyMode }} language={song.language} />
                      {canWriteComments && (
                        <button
                          className={quote?.id === l.id ? 'tint' : ''}
                          disabled={writeDisabled}
                          title={writeDisabledTitle || '批注此行或选中文字'}
                          onClick={() =>
                            compose({ lineId: l.id, quote: quote?.id === l.id ? quote.text : undefined })
                          }
                        >
                          <MessageSquarePlus />
                          {quote?.id === l.id
                            ? '引用'
                            : commentsByLine.get(l.id)?.length || ''}
                        </button>
                      )}
                    </div>
                  ))}
                </section>
              )
            })}
            {onlyNoted && commentsByLine.size === 0 && (
              <p className="noHits" style={{ padding: '24px 0' }}>
                暂无符合条件的批注行
              </p>
            )}
          </div>
          <aside className="comments">
            <div className="filters">{filterControls}</div>
            <div className="scroll notes">
              {!comments.length && <p>暂无符合条件的批注</p>}
              {comments.map((c) => renderCard(c, false))}
            </div>
          </aside>
        </div>
      )}
    </>
  )
}

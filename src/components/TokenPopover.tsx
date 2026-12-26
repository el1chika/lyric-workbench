import { useEffect, useMemo, useRef, useState } from 'react'
import { BookPlus, Scissors, ArrowLeft, ArrowRight, Eraser } from 'lucide-react'
import { useStudio, Field, CheckBox, Modal, Actions } from './ui'
import type { LyricLine, Song, SongLanguage, Token, VocalMark } from '../types'
import { VOCAL_MARK_LABELS } from '../lib/export'
import { containsKanji, tokenRomaji } from '../lib/kana'
import { songHtmlLang } from '../lib/language'
import { contrastTextColor, memberShortTag, sameAssign } from '../lib/assign'
import { findLine, linesOf, remember, mergeTokensWithRemap, splitTokenWithRemap } from '../lib/song'
import { syncActiveVersionFromTokens } from '../lib/assignVersions'

function hasDifferentSingers(left: Token, right: Token): boolean {
  if (!left.assign?.length || !right.assign?.length) return false
  return !sameAssign([...new Set(left.assign)], [...new Set(right.assign)])
}

type TokenNavTarget = { lineId: string; idx: number; surface: string }

function useTokenNavTargets(song: Song, lineId: string, tokenId: string) {
  return useMemo(() => {
    const items: Array<TokenNavTarget & { id: string }> = []
    for (const row of linesOf(song)) {
      row.tokens.forEach((tok, idx) => {
        if (tok.surface.trim() !== '') {
          items.push({ lineId: row.id, idx, id: tok.id, surface: tok.surface })
        }
      })
    }
    const pos = items.findIndex((item) => item.lineId === lineId && item.id === tokenId)
    return {
      prev: pos > 0 ? items[pos - 1] : undefined,
      next: pos >= 0 && pos < items.length - 1 ? items[pos + 1] : undefined,
      pos,
      total: items.length,
    }
  }, [song, lineId, tokenId])
}

function TokenContextBar({
  line,
  tokenId,
  language,
}: {
  line: LyricLine
  tokenId: string
  language?: SongLanguage
}) {
  return (
    <div className="tokenContextBar" lang={line.isEnglish ? 'en' : songHtmlLang(language)}>
      <div className="tokenContextLine">
        {line.tokens.map((item) => (
          <span
            key={item.id}
            className={'tokenContextItem' + (item.id === tokenId ? ' tokenContextCurrent' : '')}
          >
            {item.surface}
          </span>
        ))}
      </div>
      {line.translation && <div className="tokenContextCn">{line.translation}</div>}
    </div>
  )
}

function TokenNavBar({
  prev,
  next,
  pos,
  total,
  dirty,
  busy,
  onPrev,
  onSaveAndNext,
  saveNextLabel = '保存并下一词',
}: {
  prev?: TokenNavTarget
  next?: TokenNavTarget
  pos: number
  total: number
  dirty: boolean
  busy: boolean
  onPrev: () => void
  onSaveAndNext: () => void
  saveNextLabel?: string
}) {
  return (
    <div className="tokenNavBar">
      <button
        type="button"
        className="border"
        disabled={!prev || busy}
        onClick={() => {
          if (!prev) return
          if (dirty && !window.confirm('当前词有未保存的修改，确定放弃修改并切到上一词吗？')) return
          onPrev()
        }}
      >
        <ArrowLeft />
        上一词
      </button>
      {pos >= 0 && (
        <span className="tokenNavPos" aria-label="词元位置">
          {pos + 1} / {total}
        </span>
      )}
      <button
        type="button"
        className="tint"
        disabled={!next || busy}
        title="保存当前词并跳到下一词 (Ctrl+Enter)"
        onClick={onSaveAndNext}
      >
        {saveNextLabel}
        <ArrowRight />
      </button>
    </div>
  )
}

type TokenPopoverProps = {
  line: LyricLine
  token: Token
  close: () => void
  onNavigate?: (lineId: string, idx: number) => void
}

function MemberTokenPopover({ line, token, close, onNavigate }: TokenPopoverProps) {
  const { song, memberDraft, updateMemberDraftAssignments } = useStudio()
  const [initialAssign] = useState(() => {
    if (token.assign?.includes('ALL')) return ['ALL']
    const memberIds = new Set(song.members.map(member => member.id))
    return (token.assign ?? []).filter(id => memberIds.has(id))
  })
  const [nextAssign, setNextAssign] = useState<string[]>(initialAssign)
  const nav = useTokenNavTargets(song, line.id, token.id)
  const all = nextAssign.includes('ALL')
  const saving = Boolean(memberDraft?.saving)
  const dirty =
    nextAssign.length !== initialAssign.length ||
    [...nextAssign].sort().join(',') !== [...initialAssign].sort().join(',')

  function applyDraft(andNext: boolean) {
    if (saving) return
    updateMemberDraftAssignments(draft => {
      if (nextAssign.length) draft[token.id] = [...nextAssign]
      else delete draft[token.id]
    })
    if (andNext && nav.next && onNavigate) {
      onNavigate(nav.next.lineId, nav.next.idx)
    } else {
      close()
    }
  }

  return (
    <Modal title={`${line.code} · 成员分配：${token.surface}`} close={close} dirty={dirty}>
      <div
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && nav.next && onNavigate && !saving) {
            e.preventDefault()
            applyDraft(true)
          }
        }}
      >
        <TokenContextBar line={line} tokenId={token.id} language={song.language} />
        <p lang="ja"><strong>{token.surface}</strong>{token.reading && <small> · {token.reading}</small>}</p>
        <div className="tokenAssignGrid" role="group" aria-label="可分配成员">
          {song.members.map(member => {
            const selected = !all && nextAssign.includes(member.id)
            const fg = contrastTextColor(member.color)
            return (
              <button
                type="button"
                key={member.id}
                aria-pressed={selected}
                className={selected ? 'chipBtn picked' : 'chipBtn border'}
                style={selected ? { background: member.color, borderColor: member.color, color: fg } : undefined}
                onClick={() => setNextAssign(previous => {
                  const ids = previous.filter(id => id !== 'ALL')
                  return ids.includes(member.id) ? ids.filter(id => id !== member.id) : [...ids, member.id]
                })}
              >
                <i style={{ background: member.color, color: fg }} aria-hidden="true">
                  {memberShortTag(member, song.members)}
                </i>
                {member.name}
              </button>
            )
          })}
          <button type="button" aria-pressed={all} className={all ? 'active' : 'border'}
            onClick={() => setNextAssign(all ? [] : ['ALL'])}>ALL（全员齐唱）</button>
          <button type="button" aria-pressed={!nextAssign.length} className={!nextAssign.length ? 'active' : 'border'}
            onClick={() => setNextAssign([])}><Eraser />清空分配</button>
        </div>
        {onNavigate && (
          <TokenNavBar
            prev={nav.prev}
            next={nav.next}
            pos={nav.pos}
            total={nav.total}
            dirty={dirty}
            busy={saving}
            onPrev={() => nav.prev && onNavigate(nav.prev.lineId, nav.prev.idx)}
            onSaveAndNext={() => applyDraft(true)}
            saveNextLabel="应用并下一词"
          />
        )}
        <Actions close={close} label="应用到草稿" disabled={saving} save={() => applyDraft(false)} />
      </div>
    </Modal>
  )
}

export default function TokenPopover(props: TokenPopoverProps) {
  const { canEditAssignOnly } = useStudio()
  return canEditAssignOnly ? <MemberTokenPopover {...props} /> : <FullTokenPopover {...props} />
}

function FullTokenPopover({ line, token, close, onNavigate }: TokenPopoverProps) {
  const { song, change, notify, isReviewer, patchReviewerEditsAction } = useStudio()
  const tokenId = token.id
  const liveIndex = line.tokens.findIndex((item) => item.id === tokenId)
  const nav = useTokenNavTargets(song, line.id, tokenId)
  const [initialToken] = useState<Token>(() => ({
    ...token,
    marks: token.marks ? [...token.marks] : undefined,
  }))
  const [initialBr] = useState(() => liveIndex >= 0 && !!line.lineBreakAfter?.includes(liveIndex))
  const [t, set] = useState<Token>(initialToken)
  const [br, soft] = useState(initialBr)
  const [all, apply] = useState(false)
  const [saving, setSaving] = useState(false)
  const mountedRef = useRef(true)
  const savingRef = useRef(false)
  const closedRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const marks = t.marks || []
  const initialMarks = initialToken.marks || []
  const dirty =
    t.surface !== initialToken.surface ||
    (t.reading || '') !== (initialToken.reading || '') ||
    (t.romaji || '') !== (initialToken.romaji || '') ||
    [...marks].sort().join(',') !== [...initialMarks].sort().join(',') ||
    br !== initialBr ||
    all
  async function save(action: 'prev' | 'next' | 'split' | 'store' | 'edit', andNext = false) {
    if (!t.surface || savingRef.current || closedRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      const nextTarget = andNext && nav.next && onNavigate ? nav.next : undefined
      if (isReviewer) {
        await patchReviewerEditsAction(song.id, {
          tokenEdits: [
            {
              lineId: line.id,
              tokenId,
              reading: t.reading?.trim() || '',
              romaji: t.romaji?.trim() || '',
              marks: t.marks || [],
            },
          ],
        })
        if (!mountedRef.current || closedRef.current) return
        if (nextTarget && onNavigate) {
          onNavigate(nextTarget.lineId, nextTarget.idx)
          notify('已保存审阅修正')
        } else {
          closedRef.current = true
          close()
          notify('已保存审阅修正')
        }
        return
      }
      if (action === 'store' && !t.reading?.trim()) return notify('请先填写读音')
      const currentIdx = line.tokens.findIndex((item) => item.id === tokenId)
      if (currentIdx < 0) {
        closedRef.current = true
        close()
        notify('当前词元已因重新注音更新，请重新点选')
        return
      }
      if (action === 'prev' || action === 'next') {
        const first = action === 'prev' ? currentIdx - 1 : currentIdx
        const left = line.tokens[first]
        const right = line.tokens[first + 1]
        if (!left || !right) return
        if (
          hasDifferentSingers(left, right) &&
          !window.confirm('相邻两个词元的歌割成员不同，合并后将只保留左侧词元的歌割并清除罗马音，确认合并？')
        ) {
          return
        }
      }
      let missing = false
      change((s, db) => {
        const l = findLine(s, line.id)
        if (!l) {
          missing = true
          return
        }
        const idx = l.tokens.findIndex((item) => item.id === tokenId)
        if (idx < 0) {
          missing = true
          return
        }
        const breaks = new Set(l.lineBreakAfter)
        if (br) breaks.add(idx)
        else breaks.delete(idx)
        const liveToken = l.tokens[idx]
        l.tokens[idx] = {
          ...liveToken,
          surface: t.surface,
          marks: t.marks,
          hasKanji: containsKanji(t.surface),
          reading: t.reading?.trim() || undefined,
          romaji: t.romaji?.trim() || undefined,
        }
        if (action === 'store') {
          remember(db.customDict, t.surface, t.reading!.trim())
          if (all)
            for (const row of linesOf(s))
              for (const word of row.tokens)
                if (word.surface === t.surface) {
                  word.reading = t.reading!.trim()
                  word.romaji = t.romaji?.trim() || undefined
                }
        }
        if (action === 'prev' || action === 'next') {
          const first = action === 'prev' ? idx - 1 : idx
          if (mergeTokensWithRemap(s, l, first)) {
            breaks.delete(first)
            l.lineBreakAfter = [...breaks].map((i) => (i > first ? i - 1 : i))
          } else {
            l.lineBreakAfter = [...breaks]
          }
        } else if (action === 'split') {
          const parts = splitTokenWithRemap(s, l, idx)
          if (parts.length) {
            l.lineBreakAfter = [...breaks].map((i) => (i >= idx ? i + parts.length - 1 : i))
          }
        } else {
          l.lineBreakAfter = [...breaks]
          syncActiveVersionFromTokens(s)
        }
      })
      if (missing) {
        closedRef.current = true
        close()
        return notify('当前词元已因重新注音更新，请重新点选')
      }
      if (action === 'store') notify('已存入常用词库')
      if (nextTarget && onNavigate) {
        onNavigate(nextTarget.lineId, nextTarget.idx)
      } else {
        closedRef.current = true
        close()
      }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }
  return (
    <Modal title={line.code + (isReviewer ? ' · 审阅修正词语' : ' · 编辑词语')} close={close} dirty={dirty} busy={saving}>
      <form
        className="tokenPopoverForm"
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && nav.next && onNavigate && liveIndex >= 0 && t.surface && !saving) {
            e.preventDefault()
            void save('edit', true).catch((err) => notify((err as Error).message || '保存失败', { tone: 'error' }))
          }
        }}
        onSubmit={(e) => {
          e.preventDefault()
          if (liveIndex < 0 || !t.surface) return
          void save('edit').catch((err) => notify((err as Error).message || '保存失败', { tone: 'error' }))
        }}
      >
        <TokenContextBar line={line} tokenId={tokenId} language={song.language} />
        <div className="fields">
          <Field label="原文">
            <input
              lang={songHtmlLang(song.language)}
              value={t.surface}
              readOnly={isReviewer}
              disabled={isReviewer}
              onChange={(e) => set({ ...t, surface: e.target.value })}
            />
          </Field>
          <Field label={song.language === 'zh' ? '注音（可选）' : '读音（含送假名）'}>
            <input
              lang={song.language === 'zh' ? 'zh-Latn' : 'ja'}
              value={t.reading || ''}
              onChange={(e) => set({ ...t, reading: e.target.value, romaji: undefined })}
            />
          </Field>
        </div>
        <Field label="罗马音">
          <input
            placeholder={tokenRomaji({ ...t, romaji: undefined })}
            value={t.romaji || ''}
            onChange={(e) => set({ ...t, romaji: e.target.value })}
          />
        </Field>
        <div className="flex wrap">
          {(Object.keys(VOCAL_MARK_LABELS) as VocalMark[]).map((m) => (
            <button
              type="button"
              key={m}
              className={marks.includes(m) ? 'active' : 'border'}
              onClick={() =>
                set({ ...t, marks: marks.includes(m) ? marks.filter((k) => k !== m) : [...marks, m] })
              }
            >
              {VOCAL_MARK_LABELS[m].symbol} {VOCAL_MARK_LABELS[m].label}
            </button>
          ))}
        </div>
        {!isReviewer && (
          <>
            <CheckBox label="在此词后软换行" on={br} change={soft} />
            <div className="flex wrap">
              <button type="button" className="border" disabled={liveIndex <= 0 || !t.surface} onClick={() => void save('prev')}>
                <ArrowLeft />
                合并前词
              </button>
              <button
                type="button"
                className="border"
                disabled={liveIndex < 0 || Array.from(t.surface).length < 2}
                onClick={() => void save('split')}
              >
                <Scissors />
                拆成单字
              </button>
              <button
                type="button"
                className="border"
                disabled={liveIndex < 0 || liveIndex >= line.tokens.length - 1 || !t.surface}
                onClick={() => void save('next')}
              >
                合并后词
                <ArrowRight />
              </button>
            </div>
            <div className="flex wrap">
              <button
                type="button"
                disabled={liveIndex < 0 || !t.surface || !t.reading?.trim()}
                className="tint"
                onClick={() => void save('store')}
              >
                <BookPlus />
                存入常用词库
              </button>
              <CheckBox label="同时应用到本曲同词" on={all} change={apply} />
            </div>
          </>
        )}
        {onNavigate && (
          <TokenNavBar
            prev={nav.prev}
            next={nav.next}
            pos={nav.pos}
            total={nav.total}
            dirty={dirty}
            busy={saving || liveIndex < 0 || !t.surface}
            onPrev={() => nav.prev && onNavigate(nav.prev.lineId, nav.prev.idx)}
            onSaveAndNext={() => {
              void save('edit', true).catch((err) => notify((err as Error).message || '保存失败', { tone: 'error' }))
            }}
          />
        )}
        <Actions save={() => save('edit')} close={close} disabled={liveIndex < 0 || !t.surface} />
      </form>
    </Modal>
  )
}

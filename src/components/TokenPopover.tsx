import { useState } from 'react'
import { BookPlus, Scissors, ArrowLeft, ArrowRight, Eraser } from 'lucide-react'
import { useStudio, Field, CheckBox, Modal, Actions } from './ui'
import type { LyricLine, Token, VocalMark } from '../types'
import { VOCAL_MARK_LABELS } from '../lib/export'
import { containsKanji, tokenRomaji } from '../lib/kana'
import { songHtmlLang } from '../lib/language'
import { sameAssign } from '../lib/assign'
import { findLine, linesOf, remember, mergeTokensWithRemap, splitTokenWithRemap } from '../lib/song'
import { syncActiveVersionFromTokens } from '../lib/assignVersions'

function hasDifferentSingers(left: Token, right: Token): boolean {
  if (!left.assign?.length || !right.assign?.length) return false
  return !sameAssign([...new Set(left.assign)], [...new Set(right.assign)])
}

type TokenPopoverProps = { line: LyricLine; token: Token; close: () => void }

function MemberTokenPopover({ line, token, close }: TokenPopoverProps) {
  const { song, memberDraft, updateMemberDraftAssignments } = useStudio()
  const [nextAssign, setNextAssign] = useState(() => {
    if (token.assign?.includes('ALL')) return ['ALL']
    const memberIds = new Set(song.members.map(member => member.id))
    return (token.assign ?? []).filter(id => memberIds.has(id))
  })
  const all = nextAssign.includes('ALL')
  const saving = Boolean(memberDraft?.saving)
  return (
    <Modal title={`${line.code} · 成员分配：${token.surface}`} close={close}>
      <p lang="ja"><strong>{token.surface}</strong>{token.reading && <small> · {token.reading}</small>}</p>
      <div className="tokenAssignGrid" role="group" aria-label="可分配成员">
        {song.members.map(member => {
          const selected = !all && nextAssign.includes(member.id)
          return (
            <button type="button" key={member.id} aria-pressed={selected}
              className={selected ? 'chipBtn picked' : 'chipBtn border'}
              onClick={() => setNextAssign(previous => {
                const ids = previous.filter(id => id !== 'ALL')
                return ids.includes(member.id) ? ids.filter(id => id !== member.id) : [...ids, member.id]
              })}>
              <i style={{ background: member.color }} />
              {member.name}
            </button>
          )
        })}
        <button type="button" aria-pressed={all} className={all ? 'active' : 'border'}
          onClick={() => setNextAssign(all ? [] : ['ALL'])}>ALL（全员齐唱）</button>
        <button type="button" aria-pressed={!nextAssign.length} className={!nextAssign.length ? 'active' : 'border'}
          onClick={() => setNextAssign([])}><Eraser />清空分配</button>
      </div>
      <Actions close={close} label="应用到草稿" disabled={saving} save={() => {
        updateMemberDraftAssignments(draft => {
          if (nextAssign.length) draft[token.id] = [...nextAssign]
          else delete draft[token.id]
        })
        close()
      }} />
    </Modal>
  )
}

export default function TokenPopover(props: TokenPopoverProps) {
  const { canEditAssignOnly } = useStudio()
  return canEditAssignOnly ? <MemberTokenPopover {...props} /> : <FullTokenPopover {...props} />
}

function FullTokenPopover({ line, token, close }: TokenPopoverProps) {
  const { song, change, notify, isReviewer, patchReviewerEditsAction } = useStudio()
  const tokenId = token.id
  const liveIndex = line.tokens.findIndex((item) => item.id === tokenId)
  const [t, set] = useState<Token>(token)
  const [br, soft] = useState(() => liveIndex >= 0 && !!line.lineBreakAfter?.includes(liveIndex))
  const [all, apply] = useState(false)
  const marks = t.marks || []
  async function save(action: 'prev' | 'next' | 'split' | 'store' | 'edit') {
    if (!t.surface) return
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
      close()
      notify('已保存审阅修正')
      return
    }
    if (action === 'store' && !t.reading?.trim()) return notify('请先填写读音')
    const currentIdx = line.tokens.findIndex((item) => item.id === tokenId)
    if (currentIdx < 0) {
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
    close()
    if (missing) return notify('当前词元已因重新注音更新，请重新点选')
    if (action === 'store') notify('已存入常用词库')
  }
  return (
    <Modal title={line.code + (isReviewer ? ' · 审阅修正词语' : ' · 编辑词语')} close={close}>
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
        <Field label={song.language === 'zh' ? '注音 / 粤拼（可选）' : '读音（含送假名）'}>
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
            <button className="border" disabled={liveIndex <= 0 || !t.surface} onClick={() => void save('prev')}>
              <ArrowLeft />
              合并前词
            </button>
            <button
              className="border"
              disabled={liveIndex < 0 || Array.from(t.surface).length < 2}
              onClick={() => void save('split')}
            >
              <Scissors />
              拆成单字
            </button>
            <button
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
      <Actions save={() => save('edit')} close={close} disabled={liveIndex < 0 || !t.surface} />
    </Modal>
  )
}

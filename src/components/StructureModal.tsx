import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Sparkles,
  Wand2,
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  Trash2,
  RotateCcw,
  Settings2,
} from 'lucide-react'
import { Modal, ConfirmDialog, Field, Actions, useStudio } from './ui'
import type { SectionKind, SongLanguage } from '../types'
import { songHtmlLang } from '../lib/language'
import { kindLabels, linesOf, textOf } from '../lib/song'
import { formatLrcTime } from '../lib/kana'
import { requestLlmStructure, StructureError, tokenizeLines } from '../lib/api'
import {
  analyzeStructureDiff,
  applyStructureToSong,
  parseStructureByRules,
  serializeSongForStructure,
  tokenizeProposalLines,
  type ProposedSection,
  type StructureDiffAnalysis,
  type StructureProposal,
} from '../lib/structure'

// Both import and re-structuring must keep the timing attached to the edited line.
export function cleanProposal(sections: ProposedSection[]) {
  return sections.map(s => ({
    ...s,
    lines: s.lines.map(l => ({ ...l, jp: l.jp.trim(), cn: l.cn.trim() })).filter(l => l.jp),
  })).filter(s => s.lines.length > 0)
}

export function offlineProposal(lyrics: string, translation: string, report: (message: string) => void) {
  try {
    const local = parseStructureByRules(lyrics, translation)
    if (local.sections.length) return local
    report('未识别到有效歌词行，请检查输入内容。')
  } catch (error) {
    report((error as Error).message)
  }
}

export function StructurePreviewList({
  proposal,
  language,
  onChange,
  diff,
  originalSectionCount,
  originalLineCount,
}: {
  proposal: StructureProposal
  language?: SongLanguage
  onChange: (nextSections: ProposedSection[]) => void
  diff?: StructureDiffAnalysis
  originalSectionCount?: number
  originalLineCount?: number
}) {
  const sections = proposal.sections
  const totalLines = sections.reduce((sum, s) => sum + s.lines.length, 0)
  const alignedLines = sections.reduce((sum, s) => sum + s.lines.filter((l) => l.cn.trim()).length, 0)
  const timedLines = sections.reduce((sum, s) => sum + s.lines.filter(l => l.timestamp !== undefined).length, 0)

  function updateSection(idx: number, patch: Partial<ProposedSection>) {
    onChange(sections.map((s, i) => (i === idx ? { ...s, ...patch } : s)))
  }

  function updateLine(secIdx: number, lineIdx: number, patch: { jp?: string; cn?: string }) {
    onChange(
      sections.map((s, si) =>
        si === secIdx
          ? {
              ...s,
              lines: s.lines.map((l, li) => (li === lineIdx ? { ...l, ...patch } : l)),
            }
          : s
      )
    )
  }

  function removeLine(secIdx: number, lineIdx: number) {
    const next = sections
      .map((s, si) =>
        si === secIdx ? { ...s, lines: s.lines.filter((_, li) => li !== lineIdx) } : s
      )
      .filter((s) => s.lines.length > 0)
    onChange(next)
  }

  function mergeIntoPrevious(idx: number) {
    if (idx <= 0) return
    const next = sections.map((s) => ({ ...s, lines: [...s.lines] }))
    next[idx - 1].lines.push(...next[idx].lines)
    next.splice(idx, 1)
    onChange(next)
  }

  function removeSection(idx: number) {
    if (sections.length <= 1) return
    onChange(sections.filter((_, i) => i !== idx))
  }

  const hasWarning =
    diff &&
    (diff.droppedLines.length > 0 ||
      diff.modifiedCount > 0 ||
      diff.lostTimestamps > 0 ||
      diff.lostAssigned > 0 ||
      diff.lostComments > 0)

  return (
    <div className="structPreview">
      <div className="structSummary flex wrap">
        <span className={'engineBadge ' + proposal.engine}>
          {proposal.engine === 'llm' ? <Sparkles size={13} /> : <Wand2 size={13} />}
          {proposal.engine === 'llm' ? 'AI 整理方案' : '离线规则方案'}
        </span>
        <small>
          {originalSectionCount !== undefined
            ? `段落 ${originalSectionCount} → ${sections.length} 段 · 歌词 ${originalLineCount} → ${totalLines} 行`
            : `共 ${sections.length} 段 · ${totalLines} 行`}
          {alignedLines > 0 ? ` · 中文对齐 ${alignedLines} 行` : ''}
          {timedLines > 0 ? ` · LRC 时间码 ${timedLines} 行` : ''}
        </small>
      </div>
      {proposal.notes && <p className="structNotes">{proposal.notes}</p>}

      {diff && (
        <div className={'structDiffCard ' + (hasWarning ? 'warn' : 'safe')}>
          <div className="flex wrap structDiffRow">
            {hasWarning ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
            <strong>
              {hasWarning ? '应用前请核对变更与保留情况' : '所有现有歌词行将完整匹配保留'}
            </strong>
          </div>
          <div className="structDiffMetrics flex wrap">
            <span>精确保留 {diff.exactCount} 行</span>
            {diff.modifiedCount > 0 && <span>拆分/合并 {diff.modifiedCount} 行</span>}
            {diff.newCount > 0 && <span>新增 {diff.newCount} 行</span>}
            {diff.droppedLines.length > 0 && (
              <span className="warnText">将移除 {diff.droppedLines.length} 行</span>
            )}
          </div>
          <div className="structDiffMetrics flex wrap">
            <span>保留时间码 {diff.preservedTimestamps} 条</span>
            <span>保留歌割 {diff.preservedAssigned} 行</span>
            <span>保留批注 {diff.preservedComments} 条</span>
            {(diff.lostTimestamps > 0 || diff.lostAssigned > 0 || diff.lostComments > 0) && (
              <span className="warnText">
                可能丢失：
                {[
                  diff.lostTimestamps ? `${diff.lostTimestamps} 条时间码` : '',
                  diff.lostAssigned ? `${diff.lostAssigned} 行歌割` : '',
                  diff.lostComments ? `${diff.lostComments} 条批注` : '',
                ]
                  .filter(Boolean)
                  .join('、')}
              </span>
            )}
          </div>
          {diff.droppedLines.length > 0 && (
            <details className="droppedList">
              <summary>查看未被方案包含的 {diff.droppedLines.length} 行原歌词</summary>
              <ul>
                {diff.droppedLines.map((line) => (
                  <li key={line.id}>
                    <b>{line.code}</b>
                    <span lang="ja">{textOf(line)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      <div className="structSections">
        {sections.map((sec, si) => (
          <div className="structSectionCard" key={si}>
            <div className="structSecHeader flex wrap">
              <input
                className="structCodeInput"
                aria-label="段落编号"
                value={sec.code}
                placeholder="1A"
                onChange={(e) => updateSection(si, { code: e.target.value })}
              />
              <input
                className="structLabelInput"
                aria-label="段落标题"
                value={sec.label}
                placeholder={kindLabels[sec.kind]}
                onChange={(e) => updateSection(si, { label: e.target.value })}
              />
              <select
                className="structSelect"
                aria-label="段落类型"
                value={sec.kind}
                onChange={(e) => updateSection(si, { kind: e.target.value as SectionKind })}
              >
                {Object.entries(kindLabels).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
              <select
                className="structSelect"
                aria-label="A3 栏位"
                value={sec.column}
                onChange={(e) => updateSection(si, { column: Number(e.target.value) as 1 | 2 | 3 })}
              >
                <option value={1}>第 1 栏</option>
                <option value={2}>第 2 栏</option>
                <option value={3}>第 3 栏</option>
              </select>
              <small className="push">{sec.lines.length} 行</small>
              {si > 0 && (
                <button
                  type="button"
                  className="border structMiniBtn"
                  title="合并到上一段（移除此段标签）"
                  onClick={() => mergeIntoPrevious(si)}
                >
                  <GitMerge size={13} />
                  并入上段
                </button>
              )}
              {sections.length > 1 && (
                <button
                  type="button"
                  className="danger structMiniBtn"
                  title="移除此段落"
                  onClick={() => removeSection(si)}
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
            <div className="structLines">
              {sec.lines.map((line, li) => {
                const match = diff?.lineMatches.get(`${si}:${li}`)
                const origCode = match?.sourceLines[0]?.code
                const oldTime = match?.status === 'exact' ? match.sourceLines[0]?.timestamp : undefined
                return (
                  <div className="structLineRow" key={li}>
                    <div className="structLineMeta">
                      <span className="structLineNum">{li + 1}</span>
                      {match && (
                        <span className={'structTag ' + match.status}>
                          {match.status === 'exact'
                            ? `保留 ${origCode || ''}`
                            : match.status === 'split'
                              ? `拆分自 ${origCode || ''}`
                              : match.status === 'merged'
                                ? `合并 ${origCode || ''}`
                                : '新增'}
                        </span>
                      )}
                      {match?.cnChanged && <span className="structTag cnDiff">译文更新</span>}
                      {line.timestamp !== undefined ? (
                        <span className="structTag structTime">
                          {oldTime !== undefined && oldTime !== line.timestamp && (
                            <span className="structOldTime">{formatLrcTime(oldTime).slice(1, -1)} → </span>
                          )}
                          {formatLrcTime(line.timestamp).slice(1, -1)}
                        </span>
                      ) : match?.hasTimestamp && <span className="structTag keep">时间码</span>}
                      {match?.hasAssign && <span className="structTag keep">歌割</span>}
                      {match && match.commentCount > 0 && (
                        <span className="structTag keep">批注 {match.commentCount}</span>
                      )}
                    </div>
                    <div className="structLineInputs">
                      <input
                        lang={songHtmlLang(language)}
                        aria-label="歌词原文"
                        value={line.jp}
                        onChange={(e) => updateLine(si, li, { jp: e.target.value })}
                      />
                      <input
                        aria-label="中文译文"
                        placeholder="中文译文（可选）"
                        value={line.cn}
                        onChange={(e) => updateLine(si, li, { cn: e.target.value })}
                      />
                    </div>
                    <button
                      type="button"
                      className="danger structLineDel"
                      title="删除此行"
                      disabled={totalLines <= 1}
                      onClick={() => removeLine(si, li)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

type StructureDraft = {
  scopeKey: string
  songId: string
  baselineUpdatedAt: string
  lyrics: string
  translation: string
  proposal: StructureProposal | null
}
type PendingRawEdit =
  | { kind: 'lyrics'; value: string }
  | { kind: 'translation'; value: string }
  | { kind: 'reset' }
  | { kind: 'strip-sections' }

let cachedStructureDraft: StructureDraft | null = null

export function StructureModal({ close }: { close: () => void }) {
  const { song, db, apiKey, change, notify, openSettings, authMode, currentUser } = useStudio()
  const scopeKey = `${authMode}:${currentUser?.id || 'local'}:${song.id}`
  const initial = useMemo(() => serializeSongForStructure(song, true), [song])
  const [restoredDraft] = useState<StructureDraft | null>(() =>
    cachedStructureDraft &&
    cachedStructureDraft.scopeKey === scopeKey &&
    cachedStructureDraft.baselineUpdatedAt === song.updatedAt
      ? cachedStructureDraft
      : null
  )
  const [lyrics, setLyrics] = useState(() => restoredDraft?.lyrics ?? initial.lyrics)
  const [translation, setTranslation] = useState(() => restoredDraft?.translation ?? initial.translation)
  const [proposal, setProposal] = useState<StructureProposal | null>(() => restoredDraft?.proposal ?? null)
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState('')
  const [canRetryRules, setCanRetryRules] = useState(false)
  const [showRaw, setShowRaw] = useState(() => !restoredDraft?.proposal)
  const [pendingRawEdit, setPendingRawEdit] = useState<PendingRawEdit | null>(null)
  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)
  const reqSnapshotRef = useRef<{ raw: string; cn: string; mode: 'auto' | 'rules' } | null>(null)
  const lyricsRef = useRef(lyrics)
  const translationRef = useRef(translation)
  const restoredNotifiedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (restoredDraft && !restoredNotifiedRef.current) {
      restoredNotifiedRef.current = true
      notify('已恢复上次的整理输入与预览草稿')
    }
  }, [notify, restoredDraft])

  useLayoutEffect(() => {
    lyricsRef.current = lyrics
    translationRef.current = translation
  }, [lyrics, translation])

  function clearDraft() {
    if (cachedStructureDraft?.scopeKey === scopeKey) {
      cachedStructureDraft = null
    }
  }

  function handleClose() {
    clearDraft()
    close()
  }

  function invalidateProposal() {
    reqSeqRef.current += 1
    reqSnapshotRef.current = null
    setLoading(false)
    setProposal(null)
    setError('')
    setCanRetryRules(false)
    setShowRaw(true)
  }

  function applyRawEdit(edit: PendingRawEdit) {
    invalidateProposal()
    if (edit.kind === 'lyrics') setLyrics(edit.value)
    else if (edit.kind === 'translation') setTranslation(edit.value)
    else if (edit.kind === 'reset') {
      const s = serializeSongForStructure(song, true)
      setLyrics(s.lyrics)
      setTranslation(s.translation)
    } else if (edit.kind === 'strip-sections') {
      const s = serializeSongForStructure(song, false)
      setLyrics(s.lyrics)
    }
  }

  function requestRawEdit(edit: PendingRawEdit) {
    if (proposal !== null) {
      setPendingRawEdit(edit)
      return
    }
    applyRawEdit(edit)
  }

  function cancelGenerate() {
    reqSeqRef.current += 1
    reqSnapshotRef.current = null
    setLoading(false)
    setError('')
    setCanRetryRules(false)
    notify('已取消生成')
  }

  const dirty =
    lyrics !== initial.lyrics ||
    translation !== initial.translation ||
    proposal !== null

  const llmReady = Boolean(db.settings.llm.endpoint && (db.settings.llm.hasApiKey || apiKey))
  const originalLines = useMemo(() => linesOf(song), [song])
  const diff = useMemo(
    () => (proposal ? analyzeStructureDiff(song, proposal.sections) : undefined),
    [song, proposal]
  )

  async function generate(mode: 'auto' | 'rules') {
    if (!lyrics.trim()) {
      setError('请先输入歌词内容')
      return
    }
    const seq = ++reqSeqRef.current
    const snapshot = { raw: lyrics, cn: translation, mode }
    reqSnapshotRef.current = snapshot
    const isStale = () => {
      const active = reqSnapshotRef.current
      return (
        !mountedRef.current ||
        seq !== reqSeqRef.current ||
        !active ||
        active.raw !== lyricsRef.current ||
        active.cn !== translationRef.current ||
        active.mode !== mode
      )
    }
    setProposal(null)
    setError('')
    setCanRetryRules(false)
    setLoading(true)
    try {
      const result = await requestLlmStructure({
        lyrics: snapshot.raw,
        translation: snapshot.cn,
        mode,
        llm: { ...db.settings.llm, apiKey },
      })
      if (isStale()) return
      if (!result.sections.length) {
        setError('未识别到有效歌词行，请检查输入内容。')
        return
      }
      setProposal(result)
      setShowRaw(false)
    } catch (e) {
      if (isStale()) return
      const inputError = e instanceof StructureError && (e.status === 413 || e.code === 'LRC_ALIGNMENT')
      if (inputError) {
        setCanRetryRules(false)
        setError(e.message)
      } else if (mode === 'rules') {
        const local = offlineProposal(snapshot.raw, snapshot.cn, setError)
        if (!local) return
        setProposal(local)
        setShowRaw(false)
      } else {
        setCanRetryRules(true)
        setError((e as Error).message + '（可点击“离线规则整理”继续）')
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false)
      }
    }
  }

  async function apply() {
    if (!proposal || !proposal.sections.length || applying) return
    const targetSongId = song.id
    const cleaned = cleanProposal(proposal.sections)
    if (!cleaned.length) throw new Error('整理方案中至少需要保留一行歌词')

    setApplying(true)
    try {
      const tokenMap = await tokenizeProposalLines(cleaned, song, db.customDict, (rows, dict) =>
        tokenizeLines(rows, dict, song.language)
      )
      if (!mountedRef.current) return
      change((draft) => {
        if (draft.id !== targetSongId) return
        applyStructureToSong(draft, cleaned, tokenMap)
      })
      const lineCount = cleaned.reduce((n, s) => n + s.lines.length, 0)
      clearDraft()
      close()
      notify(`已应用整理方案（${cleaned.length} 段 · ${lineCount} 行，可 Ctrl+Z 撤销）`)
    } finally {
      if (mountedRef.current) setApplying(false)
    }
  }

  const totalProposedLines = proposal
    ? proposal.sections.reduce((n, s) => n + s.lines.filter((l) => l.jp.trim()).length, 0)
    : 0

  return (
    <Modal title="AI 整理段落与中日对齐" close={handleClose} wide busy={loading || applying} dirty={dirty}>
      <div className="structTopBar flex wrap">
        <span className={'engineBadge ' + (llmReady ? 'llm' : 'rules')}>
          {llmReady ? <Sparkles size={13} /> : <Wand2 size={13} />}
          {llmReady ? 'AI 引擎已配置' : '离线规则模式（识别 サビ / Aメロ / 落ちサビ 等）'}
        </span>
        <span className="push" />
        {!llmReady && (
          <button
            type="button"
            className="border structMiniBtn"
            onClick={() => {
              cachedStructureDraft = {
                scopeKey,
                songId: song.id,
                baselineUpdatedAt: song.updatedAt,
                lyrics,
                translation,
                proposal,
              }
              openSettings()
            }}
          >
            <Settings2 size={13} />
            配置 AI
          </button>
        )}
        {proposal && (
          <button
            type="button"
            className="border structMiniBtn"
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? '收起输入文本' : '编辑输入文本'}
          </button>
        )}
      </div>

      {showRaw && (
        <>
          <div className="flex wrap structQuickBar">
            <button
              type="button"
              className="border structMiniBtn"
              disabled={applying}
              onClick={() => requestRawEdit({ kind: 'reset' })}
            >
              <RotateCcw size={13} />
              重置为当前歌曲
            </button>
            <button
              type="button"
              className="border structMiniBtn"
              disabled={applying}
              onClick={() => requestRawEdit({ kind: 'strip-sections' })}
            >
              清除现有段落标记重分
            </button>
          </div>
          <div className="fields">
            <Field label="歌词原文（支持 LRC 时间码、サビ / Aメロ / 【Bメロ】 等标记）">
              <textarea
                lang={songHtmlLang(song.language)}
                rows={9}
                value={lyrics}
                disabled={applying}
                placeholder={'【Aメロ】\n新しい季節は青春だ\n\n【サビ】\n走れ 未来へ'}
                onChange={(e) => requestRawEdit({ kind: 'lyrics', value: e.target.value })}
              />
            </Field>
            <Field label="中文译文（可选，粘贴或批量修改后自动逐行对齐）">
              <textarea
                rows={9}
                value={translation}
                disabled={applying}
                placeholder="每行一句中文翻译，可省略段落标题"
                onChange={(e) => requestRawEdit({ kind: 'translation', value: e.target.value })}
              />
            </Field>
          </div>
        </>
      )}

      <div className="flex wrap structGenerateBar">
        <button
          type="button"
          className="tint"
          disabled={loading || applying || !lyrics.trim()}
          onClick={() => void generate('auto')}
        >
          {llmReady ? <Sparkles size={15} /> : <Wand2 size={15} />}
          {loading ? '正在生成整理方案…' : '生成整理方案'}
        </button>
        {loading && (
          <button type="button" className="border" onClick={cancelGenerate}>
            取消生成
          </button>
        )}
        {llmReady && (
          <button
            type="button"
            className="border"
            disabled={loading || applying || !lyrics.trim()}
            onClick={() => void generate('rules')}
          >
            <Wand2 size={15} />
            仅用离线规则
          </button>
        )}
        <small>所有变更需在下方预览确认后才会写入当前歌曲，并支持 Ctrl+Z 一键撤销。</small>
      </div>

      {error && (
        <div className="flex wrap">
          <p className="error" role="alert">
            {error}
          </p>
          {canRetryRules && (
            <button
              type="button"
              className="border structMiniBtn"
              disabled={loading || applying || !lyrics.trim()}
              onClick={() => void generate('rules')}
            >
              改用离线规则整理
            </button>
          )}
        </div>
      )}

      {proposal && (
        <StructurePreviewList
          proposal={proposal}
          language={song.language}
          onChange={(nextSections) => setProposal({ ...proposal, sections: nextSections })}
          diff={diff}
          originalSectionCount={song.sections.length}
          originalLineCount={originalLines.length}
        />
      )}

      <Actions
        close={handleClose}
        save={apply}
        label="应用整理方案"
        disabled={!proposal || totalProposedLines === 0 || loading || applying}
      />
      {pendingRawEdit && (
        <ConfirmDialog
          title="清空当前整理预览？"
          message="修改原始输入将清空当前整理预览方案，确定继续吗？"
          choices={[
            { label: '取消修改', value: 'cancel', variant: 'border' },
            { label: '清空并继续', value: 'confirm', variant: 'danger' },
          ]}
          closeValue="cancel"
          onResolve={(value) => {
            const edit = pendingRawEdit
            setPendingRawEdit(null)
            if (value === 'confirm') applyRawEdit(edit)
          }}
        />
      )}
    </Modal>
  )
}

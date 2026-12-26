import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { readLrcMetadata } from '../../server/lrc.js'
import {
  Plus,
  Trash2,
  Upload,
  Download,
  Timer,
  Sparkles,
  Wand2,
  Activity,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  ListFilter,
  FolderOpen,
  DatabaseBackup,
  Layers,
  Copy,
  Star,
  AudioLines,
  KeyRound,
  UserPlus,
} from 'lucide-react'
import { Modal, ConfirmDialog, Field, CheckBox, Actions, copyText, useStudio, type CommentDraft } from './ui'
import type {
  AuthUser,
  GroupPreset,
  LyricLine,
  LyricSection,
  Member,
  MemberBinding,
  ReviewComment,
  SectionKind,
  Song,
  SongLanguage,
  UserRole,
} from '../types'
import {
  SONG_LANGUAGE_LABELS,
  SONG_LANGUAGE_SHORT,
  detectSongLanguage,
  songHtmlLang,
} from '../lib/language'
import {
  findLine,
  linesOf,
  importSections,
  kindLabels,
  now,
  parseTime,
  pastel,
  remember,
  renumber,
  retokenize,
  textOf,
  uid,
  usePreset,
} from '../lib/song'
import {
  createAssignVersion,
  deleteAssignVersion,
  ensureAssignVersions,
  renameAssignVersion,
  setActiveAssignVersion,
} from '../lib/assignVersions'
import {
  changePassword,
  clearLlmLogs,
  createUser,
  deleteLlmKey,
  deleteSongAudioApi,
  deleteUser,
  fetchLlmLogs,
  fetchLlmModels,
  fetchUsers,
  parseUploadedFile,
  requestLlmReview,
  requestLlmStructure,
  saveLlmKey,
  StructureError,
  submitSharedComment,
  testLlmConnection,
  tokenizeLines,
  updateSongAudioApi,
  updateUser,
  uploadSongAudioApi,
  type LlmLogEntry,
  type LlmSuggestion,
  type LlmTestResult,
} from '../lib/api'
import { exportFullBackup, exportSettingsBackup } from '../lib/export'
import {
  backupKind,
  prepareFullBackupRestore,
  prepareSettingsRestore,
  prepareSongImport,
} from '../lib/backup'
import {
  buildSectionsFromProposal,
  tokenizeProposalLines,
  type StructureProposal,
} from '../lib/structure'
import { cleanProposal, offlineProposal, StructureModal, StructurePreviewList } from './StructureModal'
import AssignHistoryModal from './AssignHistoryModal'
import { share } from '../lib/useLibrary'
import { formatLrcTime } from '../lib/kana'
import { COMMENT_CAT_LABELS } from '../lib/export'

export type DialogState =
  | { type: 'settings' | 'meta' | 'dict' | 'ai' | 'structure' | 'versions' | 'audio' | 'users' | 'password' }
  | { type: 'assign-history' }
  | { type: 'group'; id: string }
  | { type: 'import'; id?: string }
  | { type: 'section'; section?: LyricSection }
  | { type: 'line'; section: LyricSection; line?: LyricLine }
  | { type: 'comment'; draft: CommentDraft }
export type OpenDialog = (dialog: DialogState) => void
type Close = { close: () => void }
type Choose = { choose: (id: string) => void }
type Key = { setKey: (value: string, endpoint: string) => void }
type MergeSharedComment = { mergeSharedComment: (comment: ReviewComment) => void }
type ShareExpiredFlag = { shareExpired?: boolean }
export function WorkbenchModals({
  state,
  close,
  choose,
  setKey,
  mergeSharedComment,
  shareExpired,
}: Close & Choose & Key & MergeSharedComment & ShareExpiredFlag & { state: DialogState }) {
  switch (state.type) {
    case 'import':
      return <ImportSong close={close} choose={choose} id={state.id} />
    case 'meta':
      return <Metadata close={close} />
    case 'group':
      return <Group close={close} id={state.id} />
    case 'section':
      return <SectionEditor close={close} section={state.section} />
    case 'line':
      return <LineEditor close={close} section={state.section} line={state.line} />
    case 'dict':
      return <Dictionary close={close} />
    case 'settings':
      return <Settings close={close} setKey={setKey} choose={choose} />
    case 'ai':
      return <AIReview close={close} />
    case 'structure':
      return <StructureModal close={close} />
    case 'versions':
      return <AssignVersionsModal close={close} />
    case 'assign-history':
      return <AssignHistoryModal close={close} />
    case 'audio':
      return <AudioTracksModal close={close} />
    case 'users':
      return <UserManagerModal close={close} />
    case 'password':
      return <ChangePasswordModal close={close} />
    case 'comment':
      return (
        <CommentEditor
          close={close}
          draft={state.draft}
          mergeSharedComment={mergeSharedComment}
          shareExpired={shareExpired}
        />
      )
  }
}

function Groups({ value, set }: { value: string; set: (v: string) => void }) {
  const { db } = useStudio()
  return (
    <Field label="所属团体">
      <select value={value} onChange={(e) => set(e.target.value)}>
        {db.groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name}
          </option>
        ))}
      </select>
    </Field>
  )
}
function ImportSong({ id, choose, close }: Close & Choose & { id?: string }) {
  const { db, song, apiKey, commit } = useStudio()
  const [initialGroupId] = useState(() => id || song.groupId || db.groups[0]?.id)
  const [group, setGroup] = useState(initialGroupId)
  const [manualTitle, name] = useState<string>()
  const [fileTitle, setFileTitle] = useState('')
  const [source, lyrics] = useState(''),
    [translation, cn] = useState('')
  const metadata = useMemo(() => readLrcMetadata(source), [source])
  const title = manualTitle ?? (metadata.title || fileTitle)
  const [langChoice, setLangChoice] = useState<'auto' | SongLanguage>('auto')
  const detectedLanguage = useMemo(() => detectSongLanguage(source), [source])
  const effectiveLanguage: SongLanguage = langChoice === 'auto' ? detectedLanguage : langChoice
  const [error, fail] = useState(''),
    [canRetryRules, setCanRetryRules] = useState(false),
    [loading, load] = useState(false)
  const [structuring, setStructuring] = useState(false)
  const [proposal, setProposal] = useState<StructureProposal | null>(null)
  const [showRaw, setShowRaw] = useState(true)
  const dirty = Boolean(
    group !== initialGroupId ||
      (manualTitle !== undefined && manualTitle !== '') ||
      fileTitle !== '' ||
      source !== '' ||
      translation !== '' ||
      langChoice !== 'auto' ||
      proposal !== null
  )
  const selectedGroup = db.groups.find((g) => g.id === group)
  const llmReady = Boolean(
    (selectedGroup?.llm?.endpoint && selectedGroup?.llm?.hasApiKey) ||
      (db.settings.llm.endpoint && (db.settings.llm.hasApiKey || apiKey)) ||
      db.settings.llm.hasGlobalFallback
  )
  const proposalReqRef = useRef(0)
  const textRef = useRef({ source, translation })
  useLayoutEffect(() => {
    textRef.current = { source, translation }
  }, [source, translation])
  useEffect(
    () => () => {
      proposalReqRef.current++
    },
    []
  )

  async function upload(file: File) {
    const reqId = ++proposalReqRef.current
    setStructuring(false)
    fail('')
    setCanRetryRules(false)
    load(true)
    try {
      const text = await parseUploadedFile(file)
      if (reqId !== proposalReqRef.current) return
      lyrics(text)
      setProposal(null)
      setShowRaw(true)
      name((prev) => (prev?.trim() ? prev : undefined))
      setFileTitle(file.name.replace(/\.[^.]+$/, ''))
    } catch (e) {
      if (reqId !== proposalReqRef.current) return
      fail((e as Error).message)
    } finally {
      if (reqId === proposalReqRef.current) load(false)
    }
  }

  async function runStructure(mode: 'auto' | 'rules') {
    if (!source.trim()) {
      fail('请先粘贴或上传歌词')
      return
    }
    const reqId = ++proposalReqRef.current
    const snapSource = source
    const snapTranslation = translation
    fail('')
    setCanRetryRules(false)
    setStructuring(true)
    const isCurrent = () =>
      reqId === proposalReqRef.current &&
      textRef.current.source === snapSource &&
      textRef.current.translation === snapTranslation
    try {
      const result = await requestLlmStructure({
        lyrics: snapSource,
        translation: snapTranslation,
        mode,
        llm: { ...db.settings.llm, apiKey },
        groupId: group,
      })
      if (!isCurrent()) return
      if (!result.sections.length) {
        fail('未识别到有效歌词内容')
        return
      }
      setProposal(result)
      setShowRaw(false)
    } catch (e) {
      if (!isCurrent()) return
      const inputError = e instanceof StructureError && (e.status === 413 || e.code === 'LRC_ALIGNMENT')
      if (inputError) {
        setCanRetryRules(false)
        fail(e.message)
      } else if (mode === 'rules') {
        const local = offlineProposal(snapSource, snapTranslation, fail)
        if (!local) return
        setProposal(local)
        setShowRaw(false)
      } else {
        setCanRetryRules(true)
        fail((e as Error).message + '（可点击“离线规则整理”继续）')
      }
    } finally {
      if (reqId === proposalReqRef.current) setStructuring(false)
    }
  }

  async function save() {
    const g = db.groups.find((g) => g.id === group)!
    let sections: LyricSection[]
    if (proposal && proposal.sections.length > 0) {
      const cleaned = cleanProposal(proposal.sections)
      if (!cleaned.length) throw new Error('整理方案中没有有效歌词行')
      const tokenMap = await tokenizeProposalLines(cleaned, null, db.customDict, (rows, dict) =>
        tokenizeLines(rows, dict, effectiveLanguage)
      )
      sections = buildSectionsFromProposal(cleaned, tokenMap)
    } else {
      sections = await importSections(source, translation, db.customDict, effectiveLanguage)
      if (source.trim() && !sections.some(section => section.lines.length)) {
        throw new Error('未识别到有效歌词，请检查原文。若要创建空白歌曲，请清空原文。')
      }
    }
    const item: Song = {
      id: uid(),
      title: title.trim(),
      groupId: g.id,
      subtitle: metadata.artist || g.name,
      bpm: metadata.bpm,
      language: effectiveLanguage,
      sections,
      members: structuredClone(g.members),
      comments: [],
      createdAt: now(),
      updatedAt: now(),
    }
    renumber(item)
    commit((d) => d.songs.unshift(item))
    choose(item.id)
    close()
  }

  return (
    <Modal title="新建 / 导入歌曲" close={close} wide busy={loading} dirty={dirty}>
      <div className="fields">
        <Field label="歌名">
          <input autoFocus placeholder="输入歌名" value={title} onChange={(e) => name(e.target.value)} />
        </Field>
        <Groups value={group} set={setGroup} />
        <Field label="歌词语言">
          <select value={langChoice} onChange={(e) => setLangChoice(e.target.value as 'auto' | SongLanguage)}>
            <option value="auto">
              {source.trim() ? `自动识别（${SONG_LANGUAGE_SHORT[detectedLanguage]}）` : '自动识别'}
            </option>
            {(Object.keys(SONG_LANGUAGE_LABELS) as SongLanguage[]).map((code) => (
              <option key={code} value={code}>
                {SONG_LANGUAGE_LABELS[code]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="flex wrap">
        <label className="upload border">
          <Upload />
          {loading ? '读取中…' : '上传歌词文件'}
          <input
            hidden
            disabled={loading}
            type="file"
            accept=".lrc,.rtf,.docx,.txt"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void upload(file)
              e.target.value = ''
            }}
          />
        </label>
        <small>LRC · RTF · DOCX · TXT</small>
        <span className="push" />
        <button
          type="button"
          className="tint"
          disabled={!source.trim() || loading || structuring}
          onClick={() => void runStructure('auto')}
        >
          {llmReady ? <Sparkles size={15} /> : <Wand2 size={15} />}
          {structuring ? '整理中…' : '智能整理（分段/分行/对齐）'}
          <span className={'enginePill ' + (llmReady ? 'llm' : 'rules')}>
            {llmReady ? 'AI' : '离线规则'}
          </span>
        </button>
        {llmReady && (
          <button
            type="button"
            className="border"
            disabled={!source.trim() || loading || structuring}
            onClick={() => void runStructure('rules')}
          >
            离线规则
          </button>
        )}
        {proposal && (
          <button
            type="button"
            className="border"
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? '收起原文' : '修改原文'}
          </button>
        )}
      </div>
      {error && (
        <div className="flex wrap">
          <p className="error">{error}</p>
          {canRetryRules && source.trim() && (
            <button
              type="button"
              className="border structMiniBtn"
              disabled={structuring}
              onClick={() => void runStructure('rules')}
            >
              改用离线规则整理
            </button>
          )}
        </div>
      )}
      {(metadata.artist || metadata.bpm) && (
        <small>{[metadata.artist && `歌手：${metadata.artist}`, metadata.bpm && `BPM：${metadata.bpm}`].filter(Boolean).join(' · ')}</small>
      )}
      {showRaw && (
        <div className="fields">
          <Field label="原文 · 留空可创建空白歌曲">
            <textarea
              lang={songHtmlLang(effectiveLanguage)}
              disabled={loading}
              rows={proposal ? 7 : 11}
              placeholder={'【Aメロ】\n新しい季節は青春だ\n\n【サビ】\n走れ 未来へ'}
              value={source}
              onChange={(e) => {
                proposalReqRef.current++
                setStructuring(false)
                lyrics(e.target.value)
                if (proposal) setProposal(null)
              }}
            />
          </Field>
          <Field label="中文对照 · 可选">
            <textarea
              disabled={loading}
              rows={proposal ? 7 : 11}
              placeholder="按歌词顺序，每行一句"
              value={translation}
              onChange={(e) => {
                proposalReqRef.current++
                setStructuring(false)
                cn(e.target.value)
                if (proposal) setProposal(null)
              }}
            />
          </Field>
        </div>
      )}
      {proposal ? (
        <StructurePreviewList
          proposal={proposal}
          language={effectiveLanguage}
          onChange={(nextSections) => setProposal({ ...proposal, sections: nextSections })}
        />
      ) : (
        <small>
          可粘贴或上传 LRC，直接导入和智能整理都会保留时间码。中文对照留空时，自动配对同一时间的外文和中文。支持 サビ、Aメロ、[1A]、Verse 等段落标记。
        </small>
      )}
      <Actions
        save={save}
        close={close}
        label={
          proposal
            ? '应用方案并导入'
            : source.trim()
              ? effectiveLanguage === 'zh'
                ? '导入（单字切分）'
                : effectiveLanguage === 'en'
                  ? '导入（按词切分）'
                  : '导入并注音'
              : '创建歌曲'
        }
        disabled={!title.trim() || loading || structuring}
      />
    </Modal>
  )
}
function Metadata({ close }: Close) {
  const { rawSong: song, db, change, notify } = useStudio()
  const [initialSong] = useState(song)
  const [s, set] = useState(song)
  const initialBpmStr = initialSong.bpm !== undefined ? String(initialSong.bpm) : ''
  const [bpmInput, setBpmInput] = useState(initialBpmStr)
  const bpmTrimmed = bpmInput.trim()
  const bpmParsed = bpmTrimmed === '' ? undefined : Number(bpmTrimmed)
  const bpmInvalid =
    bpmTrimmed !== '' &&
    (!Number.isFinite(bpmParsed) || bpmParsed! < 1 || bpmParsed! > 999)
  const initialLang: SongLanguage = initialSong.language || 'ja'
  const nextLang: SongLanguage = s.language || 'ja'
  const languageChanged = nextLang !== initialLang
  const [retokenizeOnChange, setRetokenizeOnChange] = useState(true)
  const dirty =
    s.title !== initialSong.title ||
    (s.subtitle || '') !== (initialSong.subtitle || '') ||
    (s.version || '') !== (initialSong.version || '') ||
    nextLang !== initialLang ||
    bpmTrimmed !== initialBpmStr ||
    (s.musicalKey || '') !== (initialSong.musicalKey || '') ||
    s.groupId !== initialSong.groupId
  async function save() {
    if (bpmInvalid) throw Error('BPM 需为 1–999 之间的数字')
    if (song.groupId !== s.groupId && !confirm('更换团体将清除不匹配的成员歌割，继续吗？')) return
    let freshParts: Array<Array<{ surface: string; reading?: string; romaji?: string; hasKanji?: boolean }>> | undefined
    const rows = linesOf(song)
    if (languageChanged && retokenizeOnChange && rows.length > 0) {
      freshParts = await tokenizeLines(rows.map(textOf), db.customDict, nextLang)
    }
    change((item) => {
      Object.assign(item, {
        title: s.title.trim(),
        subtitle: s.subtitle,
        version: s.version,
        language: nextLang,
        bpm: bpmParsed,
        musicalKey: s.musicalKey,
        groupId: s.groupId,
      })
      if (song.groupId !== s.groupId) usePreset(item, db.groups.find((g) => g.id === s.groupId)!.members)
      if (freshParts) {
        rows.forEach((r, i) => {
          const current = findLine(item, r.id)
          if (current && textOf(current) === textOf(r) && freshParts?.[i]) {
            retokenize(current, freshParts[i], true, item)
          }
        })
      }
    })
    if (freshParts) {
      notify(`已切换为「${SONG_LANGUAGE_LABELS[nextLang]}」并重新分词`)
    }
    close()
  }
  return (
    <Modal title="歌曲信息" close={close} dirty={dirty}>
      <Field label="歌名">
        <input value={s.title} onChange={(e) => set({ ...s, title: e.target.value })} />
      </Field>
      <div className="fields">
        <Groups value={s.groupId} set={(groupId) => set({ ...s, groupId })} />
        <Field label="副标题 / 歌手">
          <input value={s.subtitle || ''} onChange={(e) => set({ ...s, subtitle: e.target.value })} />
        </Field>
      </div>
      <div className="fields">
        <Field label="歌词语言">
          <select
            value={nextLang}
            onChange={(e) => set({ ...s, language: e.target.value as SongLanguage })}
          >
            {(Object.keys(SONG_LANGUAGE_LABELS) as SongLanguage[]).map((code) => (
              <option key={code} value={code}>
                {SONG_LANGUAGE_LABELS[code]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="BPM">
          <input
            type="text"
            inputMode="decimal"
            placeholder="例如 128"
            value={bpmInput}
            onChange={(e) => setBpmInput(e.target.value)}
          />
        </Field>
        <Field label="调性 Key">
          <input value={s.musicalKey || ''} onChange={(e) => set({ ...s, musicalKey: e.target.value })} />
        </Field>
        <Field label="版本">
          <input value={s.version || ''} onChange={(e) => set({ ...s, version: e.target.value })} />
        </Field>
      </div>
      {bpmInvalid && (
        <small className="error" role="alert">
          BPM 需为 1–999 之间的有效数字（留空表示不设置）。
        </small>
      )}
      {languageChanged && linesOf(song).length > 0 && (
        <CheckBox
          label={
            nextLang === 'zh'
              ? '保存时同步按单字重新切分并清理日语假名（保留歌割与时间码）'
              : nextLang === 'en'
                ? '保存时同步按英文重新切分并清理假名（保留歌割与时间码）'
                : '保存时同步按日文重新分词并标注假名（保留歌割与时间码）'
          }
          on={retokenizeOnChange}
          change={setRetokenizeOnChange}
        />
      )}
      <Actions close={close} save={save} disabled={!s.title.trim() || bpmInvalid} />
    </Modal>
  )
}

function Group({ id, close }: Close & { id: string }) {
  const {
    db,
    song,
    commit,
    clearHistory,
    authMode,
    isSuperAdmin,
    isGroupAdmin,
    saveGroupAction,
    deleteGroupAction,
    applyGroupLlmStatus,
    notify,
  } = useStudio()
  const initial = db.groups.find((x) => x.id === id)
  const [initialSnap] = useState(() => ({
    name: initial?.name || '',
    membersJson: JSON.stringify(initial?.members || []),
    endpoint: initial?.llm?.endpoint || '',
    model: initial?.llm?.model || '',
  }))
  const [g, set] = useState<GroupPreset>(
    () => initial || { id: uid(), name: '', members: [], createdAt: now() }
  )
  const [apply, toggle] = useState(true)
  const canConfigGroupLlm = Boolean(id && (isSuperAdmin || isGroupAdmin))
  const [showLlm, setShowLlm] = useState(false)
  const [gEndpoint, setGEndpoint] = useState(() => initial?.llm?.endpoint || '')
  const [gModel, setGModel] = useState(() => initial?.llm?.model || '')
  const [gApiKey, setGApiKey] = useState('')
  const [gClearKey, setGClearKey] = useState(false)
  const [gHasStoredKey] = useState(() => Boolean(initial?.llm?.hasStoredKey))
  const [gStoredMatches, setGStoredMatches] = useState(() => Boolean(initial?.llm?.storedEndpointMatches))
  const dirty =
    g.name !== initialSnap.name ||
    JSON.stringify(g.members) !== initialSnap.membersJson ||
    gEndpoint !== initialSnap.endpoint ||
    gModel !== initialSnap.model ||
    gApiKey !== '' ||
    gClearKey
  const [gModels, setGModels] = useState<string[]>([])
  const [gModelMsg, setGModelMsg] = useState('')
  const [gTesting, setGTesting] = useState(false)
  const [gFetchingModels, setGFetchingModels] = useState(false)
  const [gTestResult, setGTestResult] = useState<LlmTestResult | null>(null)
  const hasGlobalFallback = Boolean(
    db.settings.llm.hasGlobalFallback || (db.settings.llm.endpoint && db.settings.llm.hasApiKey)
  )

  function patch(m: Member, p: Partial<Member>) {
    set({ ...g, members: g.members.map((x) => (x === m ? { ...m, ...p } : x)) })
  }

  async function runGroupLlmTest() {
    const ep = gEndpoint.trim()
    setGTesting(true)
    setGTestResult(null)
    try {
      const res = await testLlmConnection(
        { endpoint: ep, model: gModel.trim(), apiKey: gApiKey },
        g.id
      )
      setGTestResult(res)
    } catch (e) {
      setGTestResult({ ok: false, error: (e as Error).message })
    } finally {
      setGTesting(false)
    }
  }

  async function loadGroupModels() {
    const ep = gEndpoint.trim()
    setGFetchingModels(true)
    setGModelMsg('')
    try {
      const res = await fetchLlmModels(
        { endpoint: ep, model: gModel.trim(), apiKey: gApiKey },
        g.id
      )
      if (!res.ok) setGModelMsg(res.error || '获取模型失败')
      else {
        const list = res.models || []
        setGModels(list)
        setGModelMsg(list.length ? `已获取 ${list.length} 个模型` : '接口返回空模型列表')
        if (list.length && !gModel.trim()) setGModel(list[0])
      }
    } catch (e) {
      setGModelMsg((e as Error).message)
    } finally {
      setGFetchingModels(false)
    }
  }

  async function save() {
    if (apply && id) {
      const keptIds = new Set(g.members.map((x) => x.id))
      let affectedCount = 0
      let deletedPrivateComments = 0
      const removedNames = new Set<string>()
      for (const s of db.songs) {
        if (s.groupId !== id) continue
        const memberNameById = new Map(
          [...(initial?.members || []), ...s.members].map((m) => [m.id, m.name])
        )
        let songAffected = false
        for (const l of linesOf(s)) {
          for (const t of l.tokens) {
            for (const mid of t.assign || []) {
              if (mid !== 'ALL' && !keptIds.has(mid)) {
                songAffected = true
                removedNames.add(memberNameById.get(mid) || mid)
              }
            }
          }
        }
        for (const v of s.assignVersions || []) {
          for (const mids of Object.values(v.assignments)) {
            for (const mid of mids) {
              if (mid !== 'ALL' && !keptIds.has(mid)) {
                songAffected = true
                removedNames.add(memberNameById.get(mid) || mid)
              }
            }
          }
        }
        for (const c of s.comments) {
          if (!c.targetMemberIds?.length) continue
          const keptTargets = c.targetMemberIds.filter((mid) => keptIds.has(mid))
          if (keptTargets.length === 0) deletedPrivateComments++
        }
        if (songAffected) affectedCount++
      }
      if (affectedCount > 0 || deletedPrivateComments > 0) {
        const parts: string[] = []
        if (affectedCount > 0) {
          parts.push(`清除 ${affectedCount} 首歌曲（含全部歌割版本）中已移除成员（${[...removedNames].join('、')}）的歌割`)
        }
        if (deletedPrivateComments > 0) {
          parts.push(`删除 ${deletedPrivateComments} 条仅针对已移除成员的私密录音意见（不会转为公开）`)
        }
        if (!confirm(`同步后将${parts.join('，并')}，继续吗？`)) return
      }
    }

    const ep = gEndpoint.trim()
    if (canConfigGroupLlm && ep && !/^https?:\/\//i.test(ep)) {
      throw Error('请输入完整的本团体 AI 端点地址')
    }
    const nextGroup: GroupPreset = {
      ...g,
      ...(canConfigGroupLlm
        ? {
            llm: {
              endpoint: ep,
              model: gModel.trim(),
              hasApiKey: gClearKey ? false : Boolean(gApiKey.trim() || (gHasStoredKey && ep === (initial?.llm?.endpoint || '').trim())),
              hasStoredKey: gClearKey ? false : Boolean(gApiKey.trim() || gHasStoredKey),
              storedEndpointMatches: gClearKey
                ? false
                : Boolean(gApiKey.trim() || (gHasStoredKey && ep === (initial?.llm?.endpoint || '').trim())),
            },
          }
        : {}),
    }

    if (authMode === 'users') {
      await saveGroupAction(nextGroup, !id, apply && Boolean(id))
      if (canConfigGroupLlm) {
        if (gClearKey) {
          const st = await deleteLlmKey(g.id)
          applyGroupLlmStatus(g.id, { endpoint: ep, model: gModel.trim(), ...st })
        } else if (gApiKey.trim()) {
          const st = await saveLlmKey(ep, gApiKey.trim(), g.id)
          applyGroupLlmStatus(g.id, { endpoint: ep, model: gModel.trim(), ...st })
        }
      }
    } else {
      commit((d) => {
        if (initial) d.groups[d.groups.findIndex((x) => x.id === id)] = nextGroup
        else d.groups.push(nextGroup)
        if (apply && id)
          for (const s of d.songs)
            if (s.groupId === id) {
              usePreset(s, nextGroup.members)
              s.updatedAt = now()
            }
      })
      if (canConfigGroupLlm) {
        if (gClearKey) {
          const st = await deleteLlmKey(g.id)
          applyGroupLlmStatus(g.id, { endpoint: ep, model: gModel.trim(), ...st })
        } else if (gApiKey.trim()) {
          const st = await saveLlmKey(ep, gApiKey.trim(), g.id)
          applyGroupLlmStatus(g.id, { endpoint: ep, model: gModel.trim(), ...st })
        }
      }
      if (apply && id && song.groupId === id) clearHistory()
    }
    notify(id ? '团体设置已保存' : '已创建团体')
    close()
  }

  return (
    <Modal close={close} title={id ? '团体成员预设' : '新建团体'} dirty={dirty}>
      <Field label="团体名称">
        <input value={g.name} onChange={(e) => set({ ...g, name: e.target.value })} />
      </Field>
      <small>代表色 · 成员姓名 · 简称</small>
      {g.members.map((m) => (
        <div className="flex member" key={m.id}>
          <input
            aria-label="代表色"
            type="color"
            value={m.color}
            list="pastels"
            onChange={(e) => patch(m, { color: e.target.value })}
          />
          <input aria-label="成员姓名" value={m.name} onChange={(e) => patch(m, { name: e.target.value })} />
          <input
            aria-label="简称"
            value={m.shortName || ''}
            onChange={(e) => patch(m, { shortName: e.target.value })}
          />
          <button
            title="移除成员"
            className="danger"
            onClick={() => set({ ...g, members: g.members.filter((x) => x !== m) })}
          >
            <Trash2 />
          </button>
        </div>
      ))}
      <datalist id="pastels">
        {pastel.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
      <button
        className="border"
        onClick={() =>
          set({
            ...g,
            members: [
              ...g.members,
              {
                id: uid(),
                name: '成员 ' + (g.members.length + 1),
                color: pastel[g.members.length % pastel.length],
                shortName: String(g.members.length + 1),
              },
            ],
          })
        }
      >
        <Plus />
        添加成员
      </button>
      {id && <CheckBox label="同步到此团体的已有歌曲（含全部歌割版本）" on={apply} change={toggle} />}
      {canConfigGroupLlm && (
        <details
          className="groupLlmBox"
          open={showLlm}
          onToggle={(e) => setShowLlm((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary>本团体 AI 配置（可选覆盖全局）</summary>
          <div className="groupLlmFields">
            <small className={hasGlobalFallback ? 'okText' : ''}>
              {hasGlobalFallback
                ? '全局共享密钥已就绪：本团留空时自动回退使用全局配置（不显示全局地址与密钥）。'
                : '当前未配置全局共享密钥，如需使用 AI 功能请填写本团体端点与密钥。'}
            </small>
            <Field label="本团体端点（OpenAI 兼容）">
              <input
                type="url"
                placeholder="https://…/v1（留空使用全局回退）"
                value={gEndpoint}
                onChange={(e) => {
                  setGEndpoint(e.target.value)
                  setGApiKey('')
                  setGStoredMatches(false)
                  setGTestResult(null)
                }}
              />
            </Field>
            <Field label="本团体 API Key">
              <input
                type="password"
                autoComplete="off"
                disabled={gClearKey}
                placeholder={
                  gClearKey
                    ? '已勾选清除，保存后将移除本团体密钥'
                    : gHasStoredKey && gStoredMatches && gEndpoint.trim() === (initial?.llm?.endpoint || '').trim()
                      ? '已加密保存（留空保持不变，输入可覆盖）'
                      : '输入本团体专属 API Key（加密存储）'
                }
                value={gApiKey}
                onChange={(e) => {
                  setGApiKey(e.target.value)
                  if (e.target.value.trim()) setGClearKey(false)
                  setGTestResult(null)
                }}
              />
            </Field>
            {gHasStoredKey && (
              <CheckBox
                label="清除本团体已保存的 API Key"
                on={gClearKey}
                change={(checked) => {
                  setGClearKey(checked)
                  if (checked) {
                    setGApiKey('')
                    setGTestResult(null)
                  }
                }}
              />
            )}
            <Field label="模型">
              <div className="flex">
                <input
                  list="group-llm-models"
                  value={gModel}
                  placeholder="留空则回退或默认"
                  onChange={(e) => setGModel(e.target.value)}
                />
                <button
                  type="button"
                  className="border"
                  disabled={gFetchingModels}
                  onClick={() => void loadGroupModels()}
                >
                  {gFetchingModels ? '获取中…' : '获取模型'}
                </button>
              </div>
              <datalist id="group-llm-models">
                {gModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </Field>
            {gModelMsg && <small>{gModelMsg}</small>}
            <button
              type="button"
              className="border"
              disabled={gTesting}
              onClick={() => void runGroupLlmTest()}
            >
              <Activity size={14} />
              {gTesting ? '测试中…' : '测试本团体 AI 连接'}
            </button>
            {gTestResult && (
              <div className={'llmTestResult ' + (gTestResult.ok ? 'ok' : 'fail')} role="status">
                <strong>{gTestResult.ok ? '连接成功' : '连接失败'}</strong>
                <small>{gTestResult.ok ? `响应：${gTestResult.reply}` : gTestResult.error}</small>
              </div>
            )}
          </div>
        </details>
      )}
      {id && isSuperAdmin && authMode === 'users' && (
        <div>
          <button
            type="button"
            className="border danger"
            onClick={async () => {
              const songCount = db.songs.filter((s) => s.groupId === id).length
              if (!confirm(`删除团体「${g.name}」${songCount ? `及其 ${songCount} 首歌曲` : ''}？此操作无法撤销。`))
                return
              try {
                await deleteGroupAction(id)
                notify('已删除团体')
                close()
              } catch (e) {
                notify((e as Error).message || '删除团体失败')
              }
            }}
          >
            <Trash2 size={14} />
            删除此团体
          </button>
        </div>
      )}
      <Actions close={close} save={save} disabled={!g.name.trim() || g.members.some((m) => !m.name.trim())} />
    </Modal>
  )
}

function SectionEditor({ close, section }: Close & { section?: LyricSection }) {
  const { song, change } = useStudio()
  const [s, set] = useState<LyricSection>(
    () =>
      section || {
        id: uid(),
        label: '',
        code: String(song.sections.length + 1),
        kind: 'verse',
        lines: [],
        column: song.sections.at(-1)?.column || 1,
      }
  )
  const [initialValues] = useState(() => ({
    code: s.code,
    label: s.label,
    kind: s.kind,
    column: s.column || 1,
  }))
  const dirty =
    s.code !== initialValues.code ||
    s.label !== initialValues.label ||
    s.kind !== initialValues.kind ||
    (s.column || 1) !== initialValues.column
  return (
    <Modal close={close} title={section ? '编辑段落' : '添加段落'} dirty={dirty}>
      <div className="fields">
        <Field label="段落编号">
          <input value={s.code} onChange={(e) => set({ ...s, code: e.target.value })} />
        </Field>
        <Field label="标题">
          <input
            value={s.label}
            placeholder={kindLabels[s.kind]}
            onChange={(e) => set({ ...s, label: e.target.value })}
          />
        </Field>
      </div>
      <div className="fields">
        <Field label="类型">
          <select value={s.kind} onChange={(e) => set({ ...s, kind: e.target.value as SectionKind })}>
            {Object.entries(kindLabels).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="A3 栏位">
          <select value={s.column || 1} onChange={(e) => set({ ...s, column: +e.target.value as 1 | 2 | 3 })}>
            {[1, 2, 3].map((i) => (
              <option key={i} value={i}>
                第 {i} 栏
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Actions
        close={close}
        disabled={!s.code.trim()}
        save={() => {
          change((item) => {
            const next = { ...s, label: s.label.trim() || kindLabels[s.kind] }
            if (section) item.sections[item.sections.findIndex((x) => x.id === s.id)] = next
            else item.sections.push(next)
          })
          close()
        }}
      />
    </Modal>
  )
}
function LineEditor({ close, section, line }: Close & { section: LyricSection; line?: LyricLine }) {
  const { song, change, db, jump, audio } = useStudio()
  const [l, set] = useState<LyricLine>(() => line || { id: uid(), code: '', tokens: [] })
  const [text, edit] = useState(textOf(l))
  const [time, stamp] = useState(l.timestamp !== undefined ? formatLrcTime(l.timestamp).slice(1, -1) : '')
  const [initialValues] = useState(() => ({
    text: textOf(l),
    translation: l.translation || '',
    time: l.timestamp !== undefined ? formatLrcTime(l.timestamp).slice(1, -1) : '',
    gapBefore: !!l.gapBefore,
    isEnglish: !!l.isEnglish,
  }))
  const dirty =
    text !== initialValues.text ||
    (l.translation || '') !== initialValues.translation ||
    time !== initialValues.time ||
    !!l.gapBefore !== initialValues.gapBefore ||
    !!l.isEnglish !== initialValues.isEnglish
  async function save() {
    const next = {
      ...l,
      timestamp:
        l.timestamp !== undefined && formatLrcTime(l.timestamp).slice(1, -1) === time
          ? l.timestamp
          : parseTime(time),
    }
    if (text !== textOf(l)) {
      const [fresh] = await tokenizeLines([text], db.customDict, song.language)
      retokenize(next, fresh, true)
    }
    change((s) => {
      const rows = s.sections.find((x) => x.id === section.id)!.lines
      if (line) rows[rows.findIndex((x) => x.id === line.id)] = next
      else rows.push(next)
      renumber(s)
    })
    close()
    jump(l.id)
  }
  return (
    <Modal title={section.code + ' · ' + (line ? '编辑行' : '添加行')} close={close} dirty={dirty}>
      <Field label="歌词原文">
        <input lang={songHtmlLang(song.language)} value={text} onChange={(e) => edit(e.target.value)} />
      </Field>
      <Field label="中文对照">
        <input value={l.translation || ''} onChange={(e) => set({ ...l, translation: e.target.value })} />
      </Field>
      <div className="flex">
        <input
          aria-label="时间码"
          placeholder="00:00.00"
          value={time}
          onChange={(e) => stamp(e.target.value)}
        />
        <button
          className="border"
          disabled={!audio.current?.src}
          onClick={() => stamp(formatLrcTime(audio.current!.currentTime).slice(1, -1))}
        >
          <Timer />
          填入当前播放时间
        </button>
      </div>
      <div className="flex">
        <CheckBox label="行前留白" on={!!l.gapBefore} change={(gapBefore) => set({ ...l, gapBefore })} />
        <CheckBox label="英文行" on={!!l.isEnglish} change={(isEnglish) => set({ ...l, isEnglish })} />
      </div>
      <small>修改原文后会重新注音，按字符位置保留歌割。点击歌词中的词语可设置软换行。</small>
      <Actions close={close} save={save} disabled={!text.trim()} />
    </Modal>
  )
}
function Dictionary({ close }: Close) {
  const { db, commit } = useStudio()
  const [list, set] = useState(db.customDict)
  return (
    <Modal title="常用词库" close={close} wide>
      <small>原文 · 假名读音 · 备注。导入或重新分词时优先使用。</small>
      {list.map((row, i) => (
        <div className="flex" key={i}>
          {(['surface', 'reading', 'note'] as const).map((k, n) => (
            <input
              key={k}
              placeholder={['原文', '读音', '备注'][n]}
              value={row[k] || ''}
              onChange={(e) => set(list.map((x) => (x === row ? { ...x, [k]: e.target.value } : x)))}
            />
          ))}
          <button className="danger" title="删除词条" onClick={() => set(list.filter((x) => x !== row))}>
            <Trash2 />
          </button>
        </div>
      ))}
      <button className="border" onClick={() => set([...list, { surface: '', reading: '' }])}>
        <Plus />
        添加词条
      </button>
      <Actions
        close={close}
        disabled={list.some((x) => !x.surface.trim() || !x.reading.trim())}
        save={() => {
          const entries = list.map((x) => ({ ...x, surface: x.surface.trim(), reading: x.reading.trim() }))
          if (new Set(entries.map((x) => x.surface)).size !== entries.length)
            throw Error('词条重复，请合并后保存')
          commit((d) => (d.customDict = entries))
          close()
        }}
      />
    </Modal>
  )
}

function Settings({ close, setKey, choose }: Close & Key & Choose) {
  const { db, apiKey, commit, clearHistory, notify } = useStudio()
  const desktop = typeof window !== 'undefined' && window.lyricDesktop?.isDesktop ? window.lyricDesktop : undefined
  const [desktopInfo, setDesktopInfo] = useState<{
    dataDir: string
    version: string
    platform: string
    port: number
  } | null>(null)
  const [desktopBusy, setDesktopBusy] = useState(false)
  const [desktopMsg, setDesktopMsg] = useState('')
  const [reviewerName, name] = useState(db.settings.reviewerName)
  const [llm, set] = useState({ ...db.settings.llm, apiKey })
  const [baseline, setBaseline] = useState(() => ({
    reviewerName: db.settings.reviewerName,
    endpoint: db.settings.llm.endpoint,
    model: db.settings.llm.model,
    apiKey,
  }))
  const [persistKey, setPersistKey] = useState(true)
  const dirty =
    reviewerName !== baseline.reviewerName ||
    llm.endpoint !== baseline.endpoint ||
    llm.model !== baseline.model ||
    llm.apiKey !== baseline.apiKey ||
    Boolean(llm.clearApiKey)
  const storedMatchesCurrent =
    Boolean(llm.hasStoredKey) &&
    llm.storedEndpointMatches !== false &&
    llm.endpoint.trim() === db.settings.llm.endpoint.trim()
  const keyPlaceholder = llm.clearApiKey
    ? '已勾选清除，保存后将移除本机密钥'
    : storedMatchesCurrent
      ? '已加密保存在本机（留空保持不变，输入新值可覆盖）'
      : llm.hasStoredKey
        ? '本机密钥绑定于其他端点，请为当前端点输入新密钥'
        : '输入 API Key（默认加密保存在本机，刷新无需重填）'
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<LlmTestResult | null>(null)
  const [fetchingModels, setFetchingModels] = useState(false)
  const [models, setModels] = useState<string[]>([])
  const [modelMsg, setModelMsg] = useState('')
  const [showLogs, setShowLogs] = useState(false)
  const [logs, setLogs] = useState<LlmLogEntry[]>([])
  const [loadingLogs, setLoadingLogs] = useState(false)
  const [logError, setLogError] = useState('')
  const restoreInput = useRef<HTMLInputElement>(null)
  const testReqRef = useRef(0)
  const modelReqRef = useRef(0)
  const llmRef = useRef(llm)
  useLayoutEffect(() => {
    llmRef.current = llm
  }, [llm])
  useEffect(
    () => () => {
      testReqRef.current++
      modelReqRef.current++
    },
    []
  )
  useEffect(() => {
    if (!desktop) return
    let alive = true
    desktop
      .getInfo()
      .then((info) => {
        if (alive) setDesktopInfo(info)
      })
      .catch((e) => {
        if (alive) setDesktopMsg((e as Error).message || '无法读取桌面端数据目录')
      })
    return () => {
      alive = false
    }
  }, [desktop])

  async function loadLogs() {
    setLoadingLogs(true)
    setLogError('')
    try {
      setLogs(await fetchLlmLogs())
    } catch (e) {
      setLogError((e as Error).message)
    } finally {
      setLoadingLogs(false)
    }
  }

  async function runTest() {
    const reqId = ++testReqRef.current
    const reqEndpoint = llm.endpoint.trim()
    const reqApiKey = llm.apiKey
    const reqModel = llm.model.trim()
    setTesting(true)
    setTestResult(null)
    const isCurrent = () =>
      reqId === testReqRef.current &&
      llmRef.current.endpoint.trim() === reqEndpoint &&
      llmRef.current.apiKey === reqApiKey
    try {
      const res = await testLlmConnection({ ...llm, endpoint: reqEndpoint, model: reqModel })
      if (!isCurrent()) return
      setTestResult(res)
      if (showLogs) await loadLogs()
    } catch (e) {
      if (!isCurrent()) return
      setTestResult({ ok: false, error: (e as Error).message })
    } finally {
      if (reqId === testReqRef.current) setTesting(false)
    }
  }

  async function loadModels() {
    const reqId = ++modelReqRef.current
    const reqEndpoint = llm.endpoint.trim()
    const reqApiKey = llm.apiKey
    const reqModel = llm.model.trim()
    setFetchingModels(true)
    setModelMsg('')
    const isCurrent = () =>
      reqId === modelReqRef.current &&
      llmRef.current.endpoint.trim() === reqEndpoint &&
      llmRef.current.apiKey === reqApiKey
    try {
      const res = await fetchLlmModels({ ...llm, endpoint: reqEndpoint, model: reqModel })
      if (!isCurrent()) return
      if (!res.ok) {
        setModelMsg(res.error || '获取模型失败')
      } else {
        const list = res.models || []
        setModels(list)
        setModelMsg(list.length ? `已获取 ${list.length} 个模型（${res.durationMs} ms）` : '接口返回空模型列表')
        if (list.length) {
          set((cur) =>
            cur.endpoint.trim() === reqEndpoint && cur.apiKey === reqApiKey && !cur.model.trim()
              ? { ...cur, model: list[0] }
              : cur
          )
        }
      }
      if (showLogs) await loadLogs()
    } catch (e) {
      if (!isCurrent()) return
      setModelMsg((e as Error).message)
    } finally {
      if (reqId === modelReqRef.current) setFetchingModels(false)
    }
  }

  async function handleRestore(file: File) {
    try {
      const parsed = JSON.parse((await file.text()).replace(/^\uFEFF/, ''))
      const kind = backupKind(parsed)
      if (kind === 'song') {
        const plan = prepareSongImport(parsed, db, uid)
        if (!confirm(plan.message)) return
        let applied = false
        commit((draft) => {
          plan.apply(draft)
          applied = true
        })
        if (!applied) throw Error('当前工作台暂不可写')
        choose(plan.song.id)
        close()
        notify('已导入新歌《' + plan.song.title + '》')
        return
      }
      const applySettings = (
        d: typeof db,
        restored: { reviewerName?: string; llm?: { endpoint: string; model: string } } | undefined
      ) => {
        let nextReviewer: string | undefined
        let nextLlm: typeof llm | undefined
        if (restored) {
          if (restored.reviewerName !== undefined) {
            d.settings.reviewerName = restored.reviewerName
            nextReviewer = restored.reviewerName
          }
          if (restored.llm) {
            const ep = restored.llm.endpoint
            const md = restored.llm.model
            const sameEndpoint = ep === d.settings.llm.endpoint
            d.settings.llm = {
              ...d.settings.llm,
              endpoint: ep,
              model: md,
              apiKey: '',
              clearApiKey: undefined,
              ...(sameEndpoint ? {} : { hasApiKey: false, storedEndpointMatches: false }),
            }
            nextLlm = { ...d.settings.llm, apiKey: '' }
          }
        }
        return { nextReviewer, nextLlm }
      }
      if (kind === 'full') {
        const plan = prepareFullBackupRestore(parsed, db)
        if (
          !confirm(
            `${plan.message}\n\n注意：JSON 备份仅包含歌词、歌割与工作台设置；恢复将清空本地撤销历史，且未包含在备份中的歌曲音频文件、歌割历史快照、分享链接与团体密钥会被清理或失效，无法撤销。若需留底音频文件、歌割历史快照、分享链接与团体密钥，请先备份服务端数据目录。`
          )
        )
          return
        let applied = false
        let nextReviewer: string | undefined
        let nextLlm: typeof llm | undefined
        commit((d) => {
          d.groups = plan.groups
          d.songs = plan.songs
          if (plan.customDict !== undefined) d.customDict = plan.customDict
          ;({ nextReviewer, nextLlm } = applySettings(d, plan.settings))
          applied = true
        })
        if (!applied) throw Error('当前工作台暂不可写')
        if (nextReviewer !== undefined) name(nextReviewer)
        if (nextLlm !== undefined) {
          testReqRef.current++
          modelReqRef.current++
          setTesting(false)
          setFetchingModels(false)
          set(nextLlm)
          setTestResult(null)
          setModels([])
          setModelMsg('')
        }
        clearHistory()
        notify(`已恢复完整备份（${plan.songs.length} 首歌曲）`, { tone: 'success' })
        close()
      } else {
        const plan = prepareSettingsRestore(parsed)
        if (!confirm(plan.message)) return
        let applied = false
        let nextReviewer: string | undefined
        let nextLlm: typeof llm | undefined
        commit((d) => {
          if (plan.customDict !== undefined) d.customDict = plan.customDict
          ;({ nextReviewer, nextLlm } = applySettings(d, plan.settings))
          applied = true
        })
        if (!applied) throw Error('当前工作台暂不可写')
        if (nextReviewer !== undefined) name(nextReviewer)
        if (nextLlm !== undefined) {
          testReqRef.current++
          modelReqRef.current++
          setTesting(false)
          setFetchingModels(false)
          set(nextLlm)
          setTestResult(null)
          setModels([])
          setModelMsg('')
        }
        setBaseline((prev) => ({
          reviewerName: nextReviewer ?? prev.reviewerName,
          endpoint: nextLlm ? nextLlm.endpoint : prev.endpoint,
          model: nextLlm ? nextLlm.model : prev.model,
          apiKey: nextLlm ? '' : prev.apiKey,
        }))
        notify('已恢复设置与常用词库')
      }
    } catch (e) {
      notify('恢复失败：' + (e as Error).message)
    }
  }

  return (
    <Modal title="工作台设置" close={close} wide dirty={dirty}>
      <Field label="批阅人姓名">
        <input value={reviewerName} onChange={(e) => name(e.target.value)} />
      </Field>
      <h3>AI 模型连接</h3>
      <Field label="OpenAI 兼容端点">
        <input
          type="url"
          placeholder="https://…/v1"
          value={llm.endpoint}
          onChange={(e) => {
            testReqRef.current++
            modelReqRef.current++
            setTesting(false)
            setFetchingModels(false)
            set((cur) => ({ ...cur, endpoint: e.target.value, apiKey: '' }))
            setTestResult(null)
            setModels([])
            setModelMsg('')
          }}
        />
      </Field>
      <Field label="API Key">
        <input
          type="password"
          autoComplete="off"
          disabled={Boolean(llm.clearApiKey)}
          placeholder={keyPlaceholder}
          value={llm.apiKey}
          onChange={(e) => {
            testReqRef.current++
            modelReqRef.current++
            setTesting(false)
            setFetchingModels(false)
            const value = e.target.value
            set((cur) => ({ ...cur, apiKey: value, ...(value.trim() ? { clearApiKey: false } : {}) }))
            setTestResult(null)
          }}
        />
      </Field>
      <CheckBox
        label="默认加密保存在本机（刷新/重启后免重填，不写入浏览器缓存和备份）"
        on={persistKey}
        change={setPersistKey}
      />
      {llm.hasStoredKey && (
        <CheckBox
          label="清除本机已保存的密钥"
          on={!!llm.clearApiKey}
          change={(clearApiKey) => {
            testReqRef.current++
            modelReqRef.current++
            setTesting(false)
            setFetchingModels(false)
            set((cur) => ({ ...cur, clearApiKey, ...(clearApiKey ? { apiKey: '' } : {}) }))
            setTestResult(null)
          }}
        />
      )}
      <Field label="模型">
        <div className="flex">
          <input
            list="llm-model-list"
            value={llm.model}
            placeholder="输入或点击获取模型"
            onChange={(e) => {
              testReqRef.current++
              setTesting(false)
              set((cur) => ({ ...cur, model: e.target.value }))
              setTestResult(null)
            }}
          />
          <button className="border" disabled={fetchingModels} onClick={loadModels}>
            <ListFilter size={15} />
            {fetchingModels ? '获取中…' : '获取模型名'}
          </button>
        </div>
        <datalist id="llm-model-list">
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </Field>
      {models.length > 0 && (
        <Field label={`已获取模型（共 ${models.length} 个，可直接选择）`}>
          <select
            value={models.includes(llm.model) ? llm.model : ''}
            onChange={(e) => {
              if (e.target.value) {
                testReqRef.current++
                setTesting(false)
                set((cur) => ({ ...cur, model: e.target.value }))
                setTestResult(null)
              }
            }}
          >
            <option value="">-- 请选择模型 --</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </Field>
      )}
      {modelMsg && (
        <small className={models.length ? '' : 'error'}>{modelMsg}</small>
      )}
      <div className="flex wrap">
        <button className="border" disabled={testing} onClick={runTest}>
          <Activity size={15} />
          {testing ? '测试中…' : '测试 API 连接'}
        </button>
        <button
          className="border"
          onClick={() => {
            const next = !showLogs
            setShowLogs(next)
            if (next) void loadLogs()
          }}
        >
          <RefreshCw size={14} />
          {showLogs ? '隐藏调用日志' : '查看调用日志'}
        </button>
      </div>
      {testResult && (
        <div className={'llmTestResult ' + (testResult.ok ? 'ok' : 'fail')} role="status">
          <div className="flex wrap">
            {testResult.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
            <strong>{testResult.ok ? '连接成功' : '连接失败'}</strong>
            {testResult.durationMs !== undefined && <small>{testResult.durationMs} ms</small>}
            {testResult.httpStatus && <small>HTTP {testResult.httpStatus}</small>}
            {testResult.model && <small>{testResult.model}</small>}
          </div>
          {testResult.ok ? (
            <small>
              IP: {testResult.resolvedIp || '-'} · 响应：{testResult.reply}
            </small>
          ) : (
            <small>
              {testResult.phase ? `[${testResult.phase}] ` : ''}
              {testResult.error}
            </small>
          )}
        </div>
      )}
      {showLogs && (
        <section className="llmLogs">
          <div className="flex wrap llmLogsHead">
            <strong>最近调用日志（最多 50 条，不记录密钥）</strong>
            <span className="push" />
            <button className="border" disabled={loadingLogs} onClick={loadLogs}>
              <RefreshCw size={13} />
              刷新
            </button>
            <button
              className="border danger"
              disabled={!logs.length}
              onClick={async () => {
                await clearLlmLogs()
                setLogs([])
              }}
            >
              清空
            </button>
          </div>
          {logError ? (
            <small className="error">{logError}</small>
          ) : !logs.length ? (
            <small>暂无调用记录。执行“测试 API 连接”或“AI 整理段落”后会显示耗时、状态码与失败阶段。</small>
          ) : (
            <div className="llmLogList">
              {logs.map((entry) => (
                <div className={'llmLogRow ' + (entry.ok ? 'ok' : 'fail')} key={entry.id}>
                  <div className="flex wrap">
                    <span className="llmLogTag">{entry.task}</span>
                    <b>{entry.ok ? 'OK' : entry.phase.toUpperCase()}</b>
                    {entry.httpStatus && <small>HTTP {entry.httpStatus}</small>}
                    <small>{entry.durationMs} ms</small>
                    {entry.responseChars !== undefined && <small>{entry.responseChars} 字符</small>}
                    <span className="push" />
                    <small>{new Date(entry.at).toLocaleTimeString()}</small>
                  </div>
                  <small className="llmLogMeta">
                    {entry.model || '-'} · {entry.target || '-'}
                    {entry.resolvedIp ? ` (${entry.resolvedIp})` : ''}
                    {entry.error ? ` · ${entry.error}` : ''}
                  </small>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {desktop && (
        <>
          <h3>桌面端数据目录</h3>
          <div className="desktopDirBox">
            <small>
              {desktopInfo
                ? `版本 v${desktopInfo.version} · ${desktopInfo.platform} · 端口 ${desktopInfo.port}`
                : '正在读取桌面端信息…'}
            </small>
            <code className="desktopDirPath">{desktopInfo?.dataDir || '—'}</code>
            <div className="flex wrap">
              <button
                type="button"
                className="border"
                disabled={desktopBusy || !desktopInfo}
                onClick={async () => {
                  setDesktopBusy(true)
                  setDesktopMsg('')
                  try {
                    const res = await desktop.openDataDir()
                    if (!res.ok) {
                      const msg = res.error || '无法打开数据目录'
                      setDesktopMsg(msg)
                      notify(msg)
                    }
                  } catch (e) {
                    const msg = (e as Error).message || '无法打开数据目录'
                    setDesktopMsg(msg)
                    notify(msg)
                  } finally {
                    setDesktopBusy(false)
                  }
                }}
              >
                <FolderOpen size={15} />
                打开数据目录
              </button>
              <button
                type="button"
                className="border"
                disabled={desktopBusy}
                onClick={async () => {
                  setDesktopBusy(true)
                  setDesktopMsg('')
                  try {
                    const res = await desktop.migrateDb()
                    if (res.canceled) return
                    if (res.ok) {
                      notify(`迁移完成（${res.groups ?? 0} 个团体 · ${res.songs ?? 0} 首歌曲），正在重新加载…`)
                    } else {
                      const msg = res.error || '迁移失败'
                      setDesktopMsg(msg)
                      notify(msg)
                    }
                  } catch (e) {
                    const msg = (e as Error).message || '迁移失败'
                    setDesktopMsg(msg)
                    notify(msg)
                  } finally {
                    setDesktopBusy(false)
                  }
                }}
              >
                <DatabaseBackup size={15} />
                迁移已有 data/db.json
              </button>
            </div>
            {desktopMsg && <small className="error">{desktopMsg}</small>}
          </div>
        </>
      )}
      <h3>备份设置与导出数据</h3>
      <div className="flex wrap">
        <button
          className="border"
          onClick={() => {
            exportFullBackup(db)
            notify(`已导出完整备份（${db.songs.length} 首歌曲）`)
          }}
        >
          <Download size={15} />
          导出完整数据备份
        </button>
        <button
          className="border"
          onClick={() => {
            exportSettingsBackup(db)
            notify('已导出设置与常用词库')
          }}
        >
          <Download size={15} />
          备份设置与词库
        </button>
        <button className="border" onClick={() => restoreInput.current?.click()}>
          <Upload size={15} />
          导入单曲工程 / 恢复备份
        </button>
        <input
          ref={restoreInput}
          hidden
          type="file"
          accept=".json,application/json"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void handleRestore(f)
            e.target.value = ''
          }}
        />
      </div>
      <small>单曲工程 JSON 将导入为新歌，只补充缺少的词条。JSON 备份仅包含歌词、歌割、批注、词库与工作台设置；若需留底音频文件、歌割历史快照、分享链接与团体密钥，请先备份服务端数据目录。整理超时 120s，复核超时 90s。</small>
      <Actions
        close={close}
        save={async () => {
          const ep = llm.endpoint.trim()
          const rawKey = llm.apiKey.trim()
          if (ep && !/^https?:\/\//i.test(ep))
            throw Error('请输入完整端点地址')
          if (llm.clearApiKey) {
            const status = await deleteLlmKey()
            setKey('', '')
            commit((d) => {
              d.settings = {
                reviewerName,
                llm: {
                  endpoint: ep,
                  model: llm.model,
                  apiKey: '',
                  hasApiKey: status.hasApiKey,
                  hasStoredKey: status.hasStoredKey,
                  storedEndpointMatches: status.storedEndpointMatches,
                },
              }
            })
          } else if (rawKey && persistKey) {
            const status = await saveLlmKey(ep, rawKey)
            setKey('', '')
            commit((d) => {
              d.settings = {
                reviewerName,
                llm: {
                  endpoint: ep,
                  model: llm.model,
                  apiKey: '',
                  hasApiKey: status.hasApiKey,
                  hasStoredKey: status.hasStoredKey,
                  storedEndpointMatches: status.storedEndpointMatches,
                },
              }
            })
          } else {
            setKey(rawKey, ep)
            commit((d) => {
              const same = ep === d.settings.llm.endpoint
              d.settings = {
                reviewerName,
                llm: {
                  ...d.settings.llm,
                  endpoint: ep,
                  model: llm.model,
                  apiKey: '',
                  clearApiKey: undefined,
                  ...(same ? {} : { hasApiKey: false, storedEndpointMatches: false }),
                },
              }
            })
          }
          close()
        }}
      />
    </Modal>
  )
}

function normalizeReviewReading(value?: string): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/\s+/g, '')
}

function currentReadingForSurface(line: LyricLine, surface: string): string | undefined {
  const exact = line.tokens.find((t) => t.surface === surface)
  if (exact) return exact.reading || (!exact.hasKanji ? exact.surface : undefined)
  for (let start = 0; start < line.tokens.length; start++) {
    let accSurface = ''
    let accReading = ''
    let hasMissingKanjiReading = false
    for (let end = start; end < line.tokens.length; end++) {
      const tok = line.tokens[end]
      accSurface += tok.surface
      if (tok.reading) accReading += tok.reading
      else if (!tok.hasKanji) accReading += tok.surface
      else hasMissingKanjiReading = true
      if (accSurface === surface) return hasMissingKanjiReading ? undefined : accReading
      if (accSurface.length >= surface.length) break
    }
  }
  return undefined
}

function AIReview({ close }: Close) {
  const { song, db, apiKey, change, openSettings, openGroup, canManageSettings } = useStudio()
  const [rows, set] = useState<LlmSuggestion[]>()
  const [error, fail] = useState('')
  const lines = linesOf(song)
  useEffect(() => {
    const lyrics = lines.map((l) =>
      l.tokens.map((t) => (t.reading ? t.surface + '(' + t.reading + ')' : t.surface)).join('')
    )
    requestLlmReview(lyrics, { ...db.settings.llm, apiKey }, song.groupId)
      .then((items) =>
        set(
          items.filter((x) => {
            if (
              !x ||
              typeof x.surface !== 'string' ||
              !x.surface ||
              !lines[x.lineIndex] ||
              !textOf(lines[x.lineIndex]).includes(x.surface) ||
              typeof x.suggested !== 'string'
            ) {
              return false
            }
            const suggested = normalizeReviewReading(x.suggested)
            if (!suggested) return false
            const currentFromLine = normalizeReviewReading(currentReadingForSurface(lines[x.lineIndex], x.surface))
            if (currentFromLine && currentFromLine === suggested) return false
            const currentFromModel = normalizeReviewReading(x.current)
            if (currentFromModel && currentFromModel === suggested) return false
            return true
          })
        )
      )
      .catch((e) => fail(e.message))
  }, [])
  return (
    <Modal title="AI 复核读音" close={close} wide>
      {error ? (
        <>
          <p className="error">{error}</p>
          <button
            className="tint"
            onClick={() => (canManageSettings ? openSettings() : openGroup(song.groupId))}
          >
            {canManageSettings ? '打开设置' : '打开团体 AI 配置'}
          </button>
        </>
      ) : !rows ? (
        <p>正在核对读音…</p>
      ) : !rows.length ? (
        <p>没有待处理的读音建议。</p>
      ) : (
        rows.map((r, i) => {
          const line = lines[r.lineIndex]
          const token = line.tokens.find((t) => t.surface === r.surface)
          const currentLabel = token?.reading || currentReadingForSurface(line, r.surface) || '—'
          function ignore() {
            set(rows!.filter((x) => x !== r))
          }
          return (
            <section className="suggest" key={i}>
              <strong>
                {line.code} · {r.surface}　{currentLabel} → {r.suggested}
              </strong>
              <div>{textOf(line)}</div>
              <small>{String(r.reason || '')}</small>
              {!token && <small>此词跨越分词边界，存入后可重新分词应用。</small>}
              <div className="flex wrap">
                <input
                  aria-label="建议读音"
                  value={r.suggested}
                  onChange={(e) => set(rows.map((x) => (x === r ? { ...x, suggested: e.target.value } : x)))}
                />
                <button
                  className="primary"
                  disabled={!r.suggested?.trim()}
                  onClick={() => {
                    change((s, d) => {
                      const reading = r.suggested!.trim()
                      remember(d.customDict, r.surface, reading)
                      for (const t of findLine(s, line.id)?.tokens || [])
                        if (t.surface === r.surface) {
                          t.reading = reading
                          t.romaji = undefined
                        }
                    })
                    ignore()
                  }}
                >
                  采纳并存入词库
                </button>
                <button onClick={ignore}>忽略</button>
              </div>
            </section>
          )
        })
      )}
    </Modal>
  )
}

function inferLineMembers(song: Song, lineId: string): string[] {
  if (lineId === 'GLOBAL') return []
  const line = findLine(song, lineId)
  if (!line) return []
  const valid = new Set(song.members.map((m) => m.id))
  const found = new Set<string>()
  for (const t of line.tokens) {
    for (const mid of t.assign || []) {
      if (mid !== 'ALL' && valid.has(mid)) found.add(mid)
    }
  }
  return [...found]
}

type StoredCommentDraft = {
  body?: string
  suggestion?: string
  quote?: string
  targetMemberIds?: string[] | null
}

function readCommentDraft(key: string): StoredCommentDraft | null {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    return {
      body: typeof parsed.body === 'string' ? parsed.body : undefined,
      suggestion: typeof parsed.suggestion === 'string' ? parsed.suggestion : undefined,
      quote: typeof parsed.quote === 'string' ? parsed.quote : undefined,
      targetMemberIds: Array.isArray(parsed.targetMemberIds)
        ? parsed.targetMemberIds.filter((x: unknown): x is string => typeof x === 'string')
        : parsed.targetMemberIds === null
          ? null
          : undefined,
    }
  } catch {
    return null
  }
}

function CommentEditor({
  draft,
  close,
  mergeSharedComment,
  shareExpired = false,
}: Close & MergeSharedComment & ShareExpiredFlag & { draft: CommentDraft }) {
  const {
    db,
    song,
    rawSong,
    audio,
    notify,
    shared,
    authMode,
    currentUser,
    viewAssignVersionId,
    saveCommentAction,
    updateCommentAction,
  } = useStudio()
  const actorScope = `${authMode}:${currentUser?.id || (shared ? 'guest' : 'local')}`
  const versionScope = viewAssignVersionId || rawSong.activeAssignVersionId || 'default'
  const draftKey = `lyric-workbench:comment-draft:${actorScope}:${song.id}:${versionScope}:${draft.lineId}:${draft.edit?.id || 'new'}`
  const [baseComment] = useState<ReviewComment>(
    () =>
      draft.edit || {
        id: uid(),
        lineId: draft.lineId,
        quote: draft.quote,
        author: currentUser?.displayName || db.settings.reviewerName,
        category: 'vocal',
        status: 'open',
        body: '',
        targetMemberIds: undefined,
        assignVersionId: viewAssignVersionId || rawSong.activeAssignVersionId,
        createdAt: now(),
      }
  )
  const baseTime = useMemo(
    () => (baseComment.timestamp !== undefined ? formatLrcTime(baseComment.timestamp).slice(1, -1) : ''),
    [baseComment.timestamp]
  )
  const [restoredDraft] = useState(() => {
    const stored = readCommentDraft(draftKey)
    if (!stored) return null
    const baseTargetsKey = [...(baseComment.targetMemberIds || [])].sort().join(',')
    const storedTargetsKey =
      stored.targetMemberIds === undefined
        ? baseTargetsKey
        : [...(stored.targetMemberIds || [])].sort().join(',')
    const differs =
      (stored.body !== undefined && stored.body !== baseComment.body) ||
      (stored.suggestion !== undefined && stored.suggestion !== (baseComment.suggestion || '')) ||
      (stored.quote !== undefined && stored.quote !== (baseComment.quote || '')) ||
      storedTargetsKey !== baseTargetsKey
    return differs ? stored : null
  })
  const [restoredTargetWarning, setRestoredTargetWarning] = useState(() => {
    if (!restoredDraft || !Array.isArray(restoredDraft.targetMemberIds) || restoredDraft.targetMemberIds.length === 0) {
      return ''
    }
    const validIds = new Set(song.members.map((m) => m.id))
    const surviving = restoredDraft.targetMemberIds.filter((id) => validIds.has(id))
    if (surviving.length === 0) {
      return '原草稿指定的定向成员已不存在，已阻止自动公开；请重新选择定向成员或确认改为全员可见后再保存。'
    }
    if (surviving.length < restoredDraft.targetMemberIds.length) {
      return '原草稿中部分定向成员已不存在，请核对当前可见范围后再保存。'
    }
    return ''
  })
  const [requireTargetConfirm, setRequireTargetConfirm] = useState(() => {
    if (!restoredDraft || !Array.isArray(restoredDraft.targetMemberIds) || restoredDraft.targetMemberIds.length === 0) {
      return false
    }
    const validIds = new Set(song.members.map((m) => m.id))
    return restoredDraft.targetMemberIds.every((id) => !validIds.has(id))
  })
  const [showRestoredBanner, setShowRestoredBanner] = useState(() => Boolean(restoredDraft))
  const [c, set] = useState<ReviewComment>(() => {
    if (!restoredDraft) return baseComment
    const validIds = new Set(song.members.map((m) => m.id))
    let targetMemberIds = baseComment.targetMemberIds
    if (!shared && restoredDraft.targetMemberIds !== undefined) {
      if (restoredDraft.targetMemberIds === null) {
        targetMemberIds = undefined
      } else {
        const surviving = restoredDraft.targetMemberIds.filter((id) => validIds.has(id))
        targetMemberIds = surviving.length ? surviving : undefined
      }
    }
    return {
      ...baseComment,
      body: restoredDraft.body ?? baseComment.body,
      suggestion: restoredDraft.suggestion ?? baseComment.suggestion,
      quote: restoredDraft.quote ?? baseComment.quote,
      targetMemberIds,
    }
  })
  const [time, stamp] = useState(baseTime)
  const restoredNotifiedRef = useRef(false)
  useEffect(() => {
    if (restoredDraft && !restoredNotifiedRef.current) {
      restoredNotifiedRef.current = true
      notify('已恢复上次未提交的批注草稿')
    }
  }, [notify, restoredDraft])
  useEffect(() => {
    const baseTargetsKey = [...(baseComment.targetMemberIds || [])].sort().join(',')
    const curTargetsKey = [...(c.targetMemberIds || [])].sort().join(',')
    const matchesBase =
      c.body === baseComment.body &&
      (c.suggestion || '') === (baseComment.suggestion || '') &&
      (c.quote || '') === (baseComment.quote || '') &&
      curTargetsKey === baseTargetsKey
    try {
      if (matchesBase) {
        sessionStorage.removeItem(draftKey)
      } else {
        sessionStorage.setItem(
          draftKey,
          JSON.stringify({
            body: c.body,
            suggestion: c.suggestion || '',
            quote: c.quote || '',
            targetMemberIds: c.targetMemberIds?.length ? c.targetMemberIds : null,
          })
        )
      }
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }, [
    baseComment.body,
    baseComment.quote,
    baseComment.suggestion,
    baseComment.targetMemberIds,
    c.body,
    c.quote,
    c.suggestion,
    c.targetMemberIds,
    draftKey,
  ])
  function clearDraftStorage() {
    try {
      sessionStorage.removeItem(draftKey)
    } catch {
      // Ignore storage errors
    }
  }
  function handleClose() {
    clearDraftStorage()
    close()
  }
  const sameTargets =
    [...(c.targetMemberIds || [])].sort().join(',') ===
    [...(baseComment.targetMemberIds || [])].sort().join(',')
  const dirty =
    c.lineId !== baseComment.lineId ||
    c.category !== baseComment.category ||
    (c.author || '') !== (baseComment.author || '') ||
    (c.quote || '') !== (baseComment.quote || '') ||
    (c.suggestion || '') !== (baseComment.suggestion || '') ||
    c.body !== baseComment.body ||
    !sameTargets ||
    time !== baseTime
  const draftText = [
    c.quote?.trim() ? `原文：${c.quote.trim()}` : '',
    c.suggestion?.trim() ? `建议：${c.suggestion.trim()}` : '',
    c.body.trim() ? `意见：${c.body.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  const selectedTargets = c.targetMemberIds || []
  function toggleTargetMember(memberId: string) {
    const next = selectedTargets.includes(memberId)
      ? selectedTargets.filter((id) => id !== memberId)
      : [...selectedTargets, memberId]
    setRequireTargetConfirm(false)
    setRestoredTargetWarning('')
    set({ ...c, targetMemberIds: next.length ? next : undefined })
  }
  async function save() {
    if (shared && shareExpired) {
      throw Error('分享链接已失效，请先复制草稿后再向分享人索取新链接')
    }
    if (requireTargetConfirm && !c.targetMemberIds?.length) {
      if (!confirm('原草稿指定的定向成员已不存在，确认改为「全员可见」并发布这条批注吗？')) return
      setRequireTargetConfirm(false)
      setRestoredTargetWarning('')
    }
    const cleanTargets = !shared && c.targetMemberIds?.length ? [...new Set(c.targetMemberIds)] : undefined
    const item: ReviewComment = {
      ...c,
      timestamp: parseTime(time),
      author: c.author?.trim() || currentUser?.displayName || '审校',
      updatedAt: now(),
      ...(cleanTargets ? { targetMemberIds: cleanTargets } : { targetMemberIds: undefined }),
    }
    if (!cleanTargets) delete item.targetMemberIds
    if (shared) {
      const res = await submitSharedComment(share!, item as unknown as Record<string, unknown>)
      mergeSharedComment(res.comment)
    } else if (draft.edit) {
      await updateCommentAction(song.id, item.id, {
        lineId: item.lineId,
        category: item.category,
        quote: item.quote,
        suggestion: item.suggestion,
        body: item.body,
        timestamp: item.timestamp,
        author: item.author,
        targetMemberIds: cleanTargets ?? [],
      })
    } else {
      await saveCommentAction(song.id, item)
    }
    clearDraftStorage()
    close()
    notify('批注已保存')
  }
  return (
    <Modal title={draft.edit ? '编辑批注' : '添加批注'} close={handleClose} dirty={dirty}>
      {showRestoredBanner && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            padding: '8px 12px',
            borderRadius: 8,
            background: 'var(--focus)',
            border: '1px solid var(--line)',
            color: 'var(--text)',
            fontSize: 12.5,
          }}
        >
          <span>已自动恢复上次未提交的批注草稿。</span>
          <button
            type="button"
            className="border"
            onClick={() => {
              clearDraftStorage()
              setShowRestoredBanner(false)
              setRestoredTargetWarning('')
              setRequireTargetConfirm(false)
              set({
                ...c,
                body: baseComment.body,
                suggestion: baseComment.suggestion,
                quote: baseComment.quote,
                targetMemberIds: baseComment.targetMemberIds,
              })
              notify('已放弃草稿')
            }}
          >
            放弃草稿
          </button>
        </div>
      )}
      {restoredTargetWarning && (
        <p className="error" role="alert">
          {restoredTargetWarning}
        </p>
      )}
      {shared && shareExpired && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            padding: '9px 12px',
            borderRadius: 8,
            background: '#fff7eb',
            border: '1px solid #f3d29b',
            color: '#8c5211',
            fontSize: 13,
          }}
        >
          <span>分享链接已失效或已变更，暂无法提交；你的草稿已保留。</span>
          <button
            type="button"
            className="border"
            disabled={!draftText}
            onClick={() => void copyText(draftText, notify)}
          >
            复制草稿
          </button>
        </div>
      )}
      <Field label="批注位置">
        <select
          value={c.lineId}
          onChange={(e) => {
            const nextLineId = e.target.value
            set({
              ...c,
              lineId: nextLineId,
              quote: '',
            })
          }}
        >
          <option value="GLOBAL">整曲</option>
          {linesOf(song).map((l) => (
            <option key={l.id} value={l.id}>
              {l.code} · {textOf(l)}
            </option>
          ))}
        </select>
      </Field>
      {!shared && song.members.length > 0 && (() => {
        const lineMembers = inferLineMembers(song, c.lineId)
        const selectedNames = selectedTargets
          .map((id) => song.members.find((m) => m.id === id)?.name || id)
          .map((n) => `@${n}`)
          .join('、')
        const lineMemberNames = lineMembers
          .map((id) => song.members.find((m) => m.id === id)?.name || id)
          .join('、')
        return (
          <Field group label="目标成员（不选则全员可见；选中后仅对应成员与管理员/审阅可见）">
            <div className={'visibilityBanner ' + (selectedTargets.length ? 'is-restricted' : 'is-public')} role="status">
              <span>
                {selectedTargets.length
                  ? `仅对 ${selectedNames} 可见（管理员与审阅亦可见）`
                  : '当前：全员可见'}
              </span>
              {lineMembers.length > 0 && (
                <button
                  type="button"
                  className="border quickFillLineBtn"
                  onClick={() => set({ ...c, targetMemberIds: lineMembers })}
                >
                  填入本行演唱成员（{lineMemberNames}）
                </button>
              )}
            </div>
            <div className="memberTargetPicker">
              <button
                type="button"
                className={!selectedTargets.length ? 'chipBtn active' : 'chipBtn border'}
                onClick={() => set({ ...c, targetMemberIds: undefined })}
              >
                全员可见
              </button>
              {song.members.map((m) => {
                const picked = selectedTargets.includes(m.id)
                return (
                  <button
                    type="button"
                    key={m.id}
                    aria-pressed={picked}
                    className={picked ? 'chipBtn picked' : 'chipBtn border'}
                    style={picked ? { background: m.color, color: '#1f2336' } : undefined}
                    onClick={() => toggleTargetMember(m.id)}
                  >
                    <i style={{ background: m.color }} />
                    {m.name}
                  </button>
                )
              })}
            </div>
          </Field>
        )
      })()}
      <div className="fields">
        <Field label="类别">
          <select
            value={c.category}
            onChange={(e) => set({ ...c, category: e.target.value as ReviewComment['category'] })}
          >
            {Object.entries(COMMENT_CAT_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="批阅人">
          {authMode === 'users' && !shared ? (
            <input
              readOnly
              disabled
              title="多用户模式下自动锁定为账号显示名称"
              value={draft.edit ? c.author || '' : currentUser?.displayName || c.author || ''}
            />
          ) : (
            <input
              placeholder="审校"
              value={c.author || ''}
              onChange={(e) => set({ ...c, author: e.target.value })}
            />
          )}
        </Field>
      </div>
      <Field label="选中原文">
        <input
          placeholder="可选"
          value={c.quote || ''}
          onChange={(e) => set({ ...c, quote: e.target.value })}
        />
      </Field>
      <Field label="修改建议">
        <input
          placeholder="建议改为…"
          value={c.suggestion || ''}
          onChange={(e) => set({ ...c, suggestion: e.target.value })}
        />
      </Field>
      <Field label="批阅意见">
        <textarea rows={3} value={c.body} onChange={(e) => set({ ...c, body: e.target.value })} />
      </Field>
      <div className="flex">
        <input
          aria-label="批注时间"
          placeholder="00:00.00"
          value={time}
          onChange={(e) => stamp(e.target.value)}
        />
        <button
          className="border"
          disabled={!audio.current?.src}
          onClick={() => stamp(formatLrcTime(audio.current!.currentTime).slice(1, -1))}
        >
          <Timer />
          填入当前播放时间
        </button>
      </div>
      <Actions
        close={handleClose}
        save={save}
        label={draft.edit ? '更新批注' : '提交批注'}
        disabled={(!c.body.trim() && !c.suggestion?.trim()) || (shared && shareExpired)}
      />
    </Modal>
  )
}

function AssignVersionsModal({ close }: Close) {
  const { rawSong, change, notify, viewAssignVersionId, setViewAssignVersionId, openAssignHistory } = useStudio()
  const hasStoredVersions = Boolean(rawSong.assignVersions?.length)
  const versions = hasStoredVersions
    ? rawSong.assignVersions!
    : [
        {
          id: 'default',
          name: '默认版本',
          assignments: {},
          marks: {},
          createdAt: rawSong.createdAt,
          updatedAt: rawSong.updatedAt,
        },
      ]
  const activeVersionId = hasStoredVersions ? rawSong.activeAssignVersionId : 'default'
  const [newName, setNewName] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameVal, setRenameVal] = useState('')

  function create(mode: 'clone' | 'blank') {
    const trimmed = newName.trim() || (mode === 'clone' ? `版本 ${versions.length + 1}` : `空白版本 ${versions.length + 1}`)
    change((s) => {
      const created = createAssignVersion(s, trimmed, mode, uid, viewAssignVersionId || s.activeAssignVersionId)
      setActiveAssignVersion(s, created.id, true)
      s.updatedAt = now()
    })
    setNewName('')
    setViewAssignVersionId(undefined)
    notify(`已创建并切换编辑「${trimmed}」`)
  }

  return (
    <Modal title="管理歌割版本" close={close} wide>
      <small>同一首歌共享歌词、注音、时间码与批注；每个版本独立保存「歌割分配 + 演唱记号」，改词/分词时全版本自动同步。</small>
      <div className="versionList">
        {versions.map((v) => {
          const isDefault = v.id === activeVersionId
          const isPreview = viewAssignVersionId === v.id && !isDefault
          const isRenaming = renamingId === v.id
          return (
            <div className={'versionRow' + (isDefault ? ' active' : '')} key={v.id}>
              {isRenaming ? (
                <form
                  className="flex versionRenameForm"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (!renameVal.trim()) return
                    change((s) => {
                      ensureAssignVersions(s, uid)
                      renameAssignVersion(s, v.id, renameVal)
                      s.updatedAt = now()
                    })
                    setRenamingId(null)
                    notify('已重命名版本')
                  }}
                >
                  <input
                    autoFocus
                    value={renameVal}
                    onChange={(e) => setRenameVal(e.target.value)}
                    aria-label="新版本名称"
                  />
                  <button type="submit" className="primary">确定</button>
                  <button type="button" className="border" onClick={() => setRenamingId(null)}>取消</button>
                </form>
              ) : (
                <>
                  <div className="versionMeta">
                    <Layers size={15} />
                    <strong>{v.name}</strong>
                    {isDefault && <span className="miniBadge ok">默认编辑中</span>}
                    {isPreview && <span className="miniBadge warn">预览中</span>}
                  </div>
                  <div className="flex wrap versionActions">
                    {!isDefault && (
                      <button
                        type="button"
                        className="primary"
                        onClick={() => {
                          change((s) => {
                            setActiveAssignVersion(s, v.id, true)
                            s.updatedAt = now()
                          })
                          setViewAssignVersionId(undefined)
                          notify(`已将「${v.name}」设为默认编辑版本`)
                        }}
                      >
                        设为默认
                      </button>
                    )}
                    {!isDefault && (
                      <button
                        type="button"
                        className="border"
                        onClick={() => {
                          setViewAssignVersionId(v.id)
                          notify(`已预览「${v.name}」`)
                          close()
                        }}
                      >
                        预览
                      </button>
                    )}
                    <button
                      type="button"
                      className="border"
                      onClick={() => {
                        const copyName = `${v.name} 副本`
                        change((s) => {
                          createAssignVersion(s, copyName, 'clone', uid, v.id)
                          s.updatedAt = now()
                        })
                        notify(`已复制「${copyName}」`)
                      }}
                    >
                      <Copy size={13} />
                      复制
                    </button>
                    <button
                      type="button"
                      className="border"
                      onClick={() => {
                        setRenamingId(v.id)
                        setRenameVal(v.name)
                      }}
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      className="border danger"
                      disabled={versions.length <= 1}
                      onClick={() => {
                        if (!confirm(`删除歌割版本「${v.name}」？此操作可用 Ctrl+Z 撤销。`)) return
                        change((s) => {
                          deleteAssignVersion(s, v.id)
                          s.updatedAt = now()
                        })
                        if (viewAssignVersionId === v.id) setViewAssignVersionId(undefined)
                        notify('已删除版本')
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </>
              )}
            </div>
          )
        })}
      </div>
      <div className="versionCreateBox">
        <Field label="新建歌割版本（如：5 人原版 / 4 人代役版）">
          <input
            placeholder="输入新版本名称"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
        </Field>
        <div className="flex wrap">
          <button type="button" className="primary" onClick={() => create('clone')}>
            <Copy size={14} />
            复制当前版本新建
          </button>
          <button type="button" className="border" onClick={() => create('blank')}>
            <Plus size={14} />
            新建空白版本
          </button>
        </div>
      </div>
      <footer>
        <button type="button" className="border" onClick={openAssignHistory}>查看歌割历史</button>
        <button type="button" className="border" onClick={close}>完成</button>
      </footer>
    </Modal>
  )
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

function AudioTracksModal({ close }: Close) {
  const { rawSong, applyAudioTracks, notify } = useStudio()
  const tracks = rawSong.audioTracks || []
  const [label, setLabel] = useState('')
  const [asDefault, setAsDefault] = useState(tracks.length === 0)
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState(0)
  const [err, setErr] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingLabel, setEditingLabel] = useState('')
  const [busyTrackId, setBusyTrackId] = useState<string | null>(null)

  async function handleUpload() {
    if (!file) return
    setErr('')
    setUploading(true)
    setProgress(0)
    try {
      const res = await uploadSongAudioApi(rawSong.id, file, {
        label: label.trim() || file.name.replace(/\.[^.]+$/, ''),
        isDefault: asDefault || tracks.length === 0,
        onProgress: (pct) => setProgress(pct),
      })
      applyAudioTracks(rawSong.id, res.audioTracks, res.rev, res.songUpdatedAt)
      setFile(null)
      setLabel('')
      setAsDefault(false)
      notify(`已上传音轨「${res.track.label}」`)
    } catch (e) {
      setErr((e as Error).message || '上传失败')
    } finally {
      setUploading(false)
      setProgress(0)
    }
  }

  return (
    <Modal title="服务器 Demo 音轨管理" close={close} wide busy={uploading}>
      <small>
        支持 MP3（≤ 30 MiB）与 WAV（≤ 150 MiB，服务器自动以原采样率/声道转码为 256kbps CBR MP3，完成后立即删除临时 WAV）。每首歌最多 5 条；在线流式试听不提供下载。
      </small>
      <div className="audioTrackList">
        {!tracks.length && <p className="noHits">尚未上传服务器音轨。</p>}
        {tracks.map((t) => (
          <div className={'audioTrackRow' + (t.isDefault ? ' active' : '')} key={t.id}>
            {editingId === t.id ? (
              <form
                className="flex versionRenameForm"
                onSubmit={async (e) => {
                  e.preventDefault()
                  if (!editingLabel.trim()) return
                  setBusyTrackId(t.id)
                  try {
                    const res = await updateSongAudioApi(rawSong.id, t.id, { label: editingLabel.trim() })
                    applyAudioTracks(rawSong.id, res.audioTracks, res.rev, res.songUpdatedAt)
                    setEditingId(null)
                    notify('已更新音轨标签')
                  } catch (error) {
                    setErr((error as Error).message)
                  } finally {
                    setBusyTrackId(null)
                  }
                }}
              >
                <input
                  autoFocus
                  value={editingLabel}
                  onChange={(e) => setEditingLabel(e.target.value)}
                  aria-label="音轨名称"
                />
                <button type="submit" className="primary" disabled={busyTrackId === t.id}>保存</button>
                <button type="button" className="border" onClick={() => setEditingId(null)}>取消</button>
              </form>
            ) : (
              <>
                <div className="audioTrackInfo">
                  <div className="flex wrap">
                    <AudioLines size={15} />
                    <strong>{t.label}</strong>
                    {t.isDefault && <span className="miniBadge ok"><Star size={11} /> 默认音轨</span>}
                  </div>
                  <small>
                    {[
                      t.bitrateKbps ? `${t.bitrateKbps} kbps` : 'MP3',
                      t.sampleRate ? `${(t.sampleRate / 1000).toFixed(1)} kHz` : '',
                      t.channels ? `${t.channels}ch` : '',
                      t.durationSec ? `${Math.floor(t.durationSec / 60)}:${String(Math.floor(t.durationSec % 60)).padStart(2, '0')}` : '',
                      formatBytes(t.sizeBytes),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </div>
                <div className="flex wrap versionActions">
                  {!t.isDefault && (
                    <button
                      type="button"
                      className="border"
                      disabled={busyTrackId === t.id}
                      onClick={async () => {
                        setBusyTrackId(t.id)
                        try {
                          const res = await updateSongAudioApi(rawSong.id, t.id, { isDefault: true })
                          applyAudioTracks(rawSong.id, res.audioTracks, res.rev, res.songUpdatedAt)
                          notify(`已将「${t.label}」设为默认音轨`)
                        } catch (error) {
                          setErr((error as Error).message)
                        } finally {
                          setBusyTrackId(null)
                        }
                      }}
                    >
                      设为默认
                    </button>
                  )}
                  <button
                    type="button"
                    className="border"
                    onClick={() => {
                      setEditingId(t.id)
                      setEditingLabel(t.label)
                    }}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    className="border danger"
                    disabled={busyTrackId === t.id}
                    onClick={async () => {
                      if (!confirm(`删除音轨「${t.label}」？服务器上的音频文件也会同步移除。`)) return
                      setBusyTrackId(t.id)
                      try {
                        const res = await deleteSongAudioApi(rawSong.id, t.id)
                        applyAudioTracks(rawSong.id, res.audioTracks, res.rev, res.songUpdatedAt)
                        notify('已删除音轨')
                      } catch (error) {
                        setErr((error as Error).message)
                      } finally {
                        setBusyTrackId(null)
                      }
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
      {tracks.length < 5 ? (
        <div className="audioUploadBox">
          <h3>上传新音轨（{tracks.length} / 5）</h3>
          <div className="fields">
            <Field label="音轨标签（如 Guide Demo / 伴奏 / 混音版）">
              <input
                placeholder="默认取文件名"
                value={label}
                disabled={uploading}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            <Field label="选择 MP3 / WAV 文件">
              <input
                type="file"
                accept=".mp3,.wav,audio/mpeg,audio/wav"
                disabled={uploading}
                onChange={(e) => {
                  const chosen = e.target.files?.[0] || null
                  setFile(chosen)
                  if (chosen && !label.trim()) setLabel(chosen.name.replace(/\.[^.]+$/, ''))
                }}
              />
            </Field>
          </div>
          <CheckBox label="上传后设为默认音轨" on={asDefault || tracks.length === 0} change={setAsDefault} />
          {uploading && (
            <div className="uploadProgressWrap" role="status">
              <div className="uploadProgressBar">
                <div style={{ width: `${progress}%` }} />
              </div>
              <small>
                {progress < 100
                  ? `上传中… ${progress}%`
                  : '上传完成，服务器正在校验 / 转码为 256kbps MP3，请稍候…'}
              </small>
            </div>
          )}
          <div>
            <button
              type="button"
              className="primary"
              disabled={!file || uploading}
              onClick={() => void handleUpload()}
            >
              <Upload size={15} />
              {uploading ? '处理中…' : '开始上传'}
            </button>
          </div>
        </div>
      ) : (
        <small className="error">已达到每首歌 5 条音轨上限，请先删除旧音轨再上传。</small>
      )}
      {err && <p className="error" role="alert">{err}</p>}
      <footer>
        <button type="button" className="border" disabled={uploading} onClick={close}>关闭</button>
      </footer>
    </Modal>
  )
}

const ALL_ROLES: { value: UserRole; label: string }[] = [
  { value: 'super_admin', label: '超级管理员' },
  { value: 'group_admin', label: '团体管理员' },
  { value: 'reviewer', label: '审阅' },
  { value: 'member', label: '成员' },
]

function UserManagerModal({ close }: Close) {
  const { db, currentUser, isSuperAdmin, notify } = useStudio()
  const [users, setUsers] = useState<AuthUser[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [editing, setEditing] = useState<AuthUser | 'new' | null>(null)

  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<UserRole>('member')
  const [canAssignLyrics, setCanAssignLyrics] = useState(false)
  const [groupIds, setGroupIds] = useState<string[]>([])
  const [bindings, setBindings] = useState<MemberBinding[]>([])
  const [saving, setSaving] = useState(false)
  const [confirmBack, setConfirmBack] = useState(false)
  const [formBaseline, setFormBaseline] = useState<{
    username: string
    displayName: string
    password: string
    role: UserRole
    canAssignLyrics: boolean
    groupIds: string[]
    bindings: MemberBinding[]
  } | null>(null)
  const formDirty = Boolean(
    editing &&
      formBaseline &&
      (username !== formBaseline.username ||
        displayName !== formBaseline.displayName ||
        password !== formBaseline.password ||
        role !== formBaseline.role ||
        canAssignLyrics !== formBaseline.canAssignLyrics ||
        JSON.stringify([...groupIds].sort()) !== JSON.stringify([...formBaseline.groupIds].sort()) ||
        JSON.stringify([...bindings].map((b) => `${b.groupId}:${b.memberId}`).sort()) !==
          JSON.stringify([...formBaseline.bindings].map((b) => `${b.groupId}:${b.memberId}`).sort()))
  )

  const availableRoles = isSuperAdmin
    ? ALL_ROLES
    : ALL_ROLES.filter((r) => r.value === 'reviewer' || r.value === 'member')
  const manageableGroups = isSuperAdmin
    ? db.groups
    : db.groups.filter((g) => currentUser?.groupIds.includes(g.id))

  async function reload() {
    setLoading(true)
    setErr('')
    try {
      setUsers(await fetchUsers())
    } catch (e) {
      setErr((e as Error).message || '加载用户失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  function openNew() {
    const initialGroups = manageableGroups.length === 1 ? [manageableGroups[0].id] : []
    setEditing('new')
    setUsername('')
    setDisplayName('')
    setPassword('')
    setRole('member')
    setCanAssignLyrics(false)
    setGroupIds(initialGroups)
    setBindings([])
    setFormBaseline({
      username: '',
      displayName: '',
      password: '',
      role: 'member',
      canAssignLyrics: false,
      groupIds: initialGroups,
      bindings: [],
    })
    setErr('')
  }

  function openEdit(u: AuthUser) {
    const initialGroups = [...u.groupIds]
    const initialBindings = u.memberBindings ? u.memberBindings.map((b) => ({ ...b })) : []
    setEditing(u)
    setUsername(u.username)
    setDisplayName(u.displayName)
    setPassword('')
    setRole(u.role)
    setCanAssignLyrics(Boolean(u.canAssignLyrics))
    setGroupIds(initialGroups)
    setBindings(initialBindings)
    setFormBaseline({
      username: u.username,
      displayName: u.displayName,
      password: '',
      role: u.role,
      canAssignLyrics: Boolean(u.canAssignLyrics),
      groupIds: initialGroups,
      bindings: initialBindings,
    })
    setErr('')
  }

  function toggleGroup(gid: string) {
    const exists = groupIds.includes(gid)
    const next = exists ? groupIds.filter((x) => x !== gid) : [...groupIds, gid]
    setGroupIds(next)
    if (exists) setBindings(bindings.filter((b) => b.groupId !== gid))
  }

  function toggleBinding(groupId: string, memberId: string) {
    const hit = bindings.some((b) => b.groupId === groupId && b.memberId === memberId)
    if (hit) setBindings(bindings.filter((b) => !(b.groupId === groupId && b.memberId === memberId)))
    else setBindings([...bindings, { groupId, memberId }])
  }

  async function submitForm() {
    setErr('')
    const trimmedName = displayName.trim() || username.trim()
    if (!trimmedName) return setErr('请填写显示名称')
    if (editing === 'new') {
      if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username.trim())) {
        return setErr('用户名需为 2–32 位字母、数字、点、下划线或连字符')
      }
      if (password.length < 8) return setErr('密码至少需要 8 位')
    } else if (password && password.length < 8) {
      return setErr('新密码至少需要 8 位')
    }
    if (role !== 'super_admin' && !(isSuperAdmin && role === 'reviewer') && groupIds.length === 0) {
      return setErr('请至少选择一个所属团体')
    }
    setSaving(true)
    try {
      const payloadBindings =
        role === 'member'
          ? bindings.filter((b) => groupIds.includes(b.groupId))
          : undefined
      if (editing === 'new') {
        await createUser({
          username: username.trim(),
          displayName: trimmedName,
          password,
          role,
          groupIds: role === 'super_admin' ? [] : groupIds,
          memberBindings: payloadBindings,
          canAssignLyrics: role === 'member' ? canAssignLyrics : undefined,
        })
        notify('已创建用户')
      } else if (editing) {
        await updateUser(editing.id, {
          displayName: trimmedName,
          role,
          groupIds: role === 'super_admin' ? [] : groupIds,
          memberBindings: payloadBindings,
          canAssignLyrics: role === 'member' ? canAssignLyrics : undefined,
          ...(password ? { password } : {}),
        })
        notify('已更新用户')
      }
      setEditing(null)
      setFormBaseline(null)
      await reload()
    } catch (e) {
      setErr((e as Error).message || '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title="用户与权限管理" close={close} wide busy={saving} dirty={formDirty}>
      {!editing ? (
        <>
          <div className="flex wrap">
            <small>
              {isSuperAdmin
                ? '超级管理员可管理全部角色、团体与成员绑定。'
                : '团体管理员可管理本团体的审阅与成员账号（可为指定成员开启歌割分词权限）。'}
            </small>
            <button type="button" className="primary push" onClick={openNew}>
              <UserPlus size={15} />
              新建用户
            </button>
          </div>
          {loading ? (
            <p>加载用户列表…</p>
          ) : (
            <div className="userList">
              {users.map((u) => {
                const isSelf = u.id === currentUser?.id
                const roleLabel = ALL_ROLES.find((r) => r.value === u.role)?.label || u.role
                const groupNames =
                  u.role === 'super_admin'
                    ? '全部团体'
                    : u.groupIds.length === 0
                      ? u.role === 'reviewer'
                        ? '全部团体'
                        : '未分配'
                      : u.groupIds
                          .map((gid) => db.groups.find((g) => g.id === gid)?.name || gid)
                          .join('、')
                return (
                  <div className={'userRow' + (u.disabled ? ' disabledUser' : '')} key={u.id}>
                    <div className="userInfo">
                      <div className="flex wrap">
                        <strong>{u.displayName}</strong>
                        <small>@{u.username}</small>
                        <span className={'roleChip role-' + u.role}>{roleLabel}</span>
                        {u.role === 'member' && u.canAssignLyrics && <span className="permChip">可分词</span>}
                        {u.disabled && <span className="miniBadge warn">已停用</span>}
                        {isSelf && <span className="miniBadge ok">当前账号</span>}
                      </div>
                      <small>团体：{groupNames}</small>
                    </div>
                    <div className="flex wrap versionActions">
                      <button type="button" className="border" onClick={() => openEdit(u)}>
                        编辑 / 改密
                      </button>
                      {!isSelf && (
                        <>
                          <button
                            type="button"
                            className="border"
                            onClick={async () => {
                              try {
                                await updateUser(u.id, { disabled: !u.disabled })
                                notify(u.disabled ? '已启用账号' : '已停用账号')
                                await reload()
                              } catch (e) {
                                setErr((e as Error).message)
                              }
                            }}
                          >
                            {u.disabled ? '启用' : '停用'}
                          </button>
                          <button
                            type="button"
                            className="border danger"
                            onClick={async () => {
                              if (!confirm(`删除用户「${u.displayName}」（@${u.username}）？`)) return
                              try {
                                await deleteUser(u.id)
                                notify('已删除用户')
                                await reload()
                              } catch (e) {
                                setErr((e as Error).message)
                              }
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {err && <p className="error" role="alert">{err}</p>}
          <footer>
            <button type="button" className="border" onClick={close}>关闭</button>
          </footer>
        </>
      ) : (
        <div className="userForm">
          <h3>{editing === 'new' ? '新建用户' : `编辑用户 · @${editing.username}`}</h3>
          <div className="fields">
            {editing === 'new' && (
              <Field label="用户名（2–32 位字母/数字/._-）">
                <input
                  value={username}
                  autoComplete="off"
                  onChange={(e) => setUsername(e.target.value)}
                />
              </Field>
            )}
            <Field label="显示名称">
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </Field>
          </div>
          <div className="fields">
            <Field label="角色">
              <select value={role} onChange={(e) => setRole(e.target.value as UserRole)}>
                {availableRoles.map((r) => (
                  <option key={r.value} value={r.value}>{r.label}</option>
                ))}
              </select>
            </Field>
            <Field label={editing === 'new' ? '初始密码（至少 8 位）' : '重置密码（留空不修改）'}>
              <input
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
          </div>
          {role !== 'super_admin' && (
            <Field
              group
              label={
                role === 'reviewer' && isSuperAdmin
                  ? '所属团体（审阅不选代表可访问全部团体）'
                  : '所属团体'
              }
            >
              <div className="flex wrap">
                {manageableGroups.map((g) => (
                  <CheckBox
                    key={g.id}
                    label={g.name}
                    on={groupIds.includes(g.id)}
                    change={() => toggleGroup(g.id)}
                  />
                ))}
              </div>
            </Field>
          )}
          {role === 'member' && (
            <Field group label="歌割分词权限">
              <CheckBox label="允许编辑歌割（仅限成员分配，无删除权限）" on={canAssignLyrics} change={setCanAssignLyrics} />
              <small>开启后，该成员可为所属团体歌曲涂色分配成员（自动保存草稿，手动保存生效），不可修改原文、演唱记号或执行任何删除操作。</small>
            </Field>
          )}
          {role === 'member' && groupIds.length > 0 && (
            <Field group label="绑定团体成员（决定该账号可见的定向私密录音意见）">
              <div className="bindingPicker">
                {groupIds.map((gid) => {
                  const g = manageableGroups.find((x) => x.id === gid)
                  if (!g) return null
                  return (
                    <div key={gid} className="bindingGroup">
                      <strong>{g.name}</strong>
                      <div className="flex wrap">
                        {g.members.map((m) => {
                          const bound = bindings.some((b) => b.groupId === gid && b.memberId === m.id)
                          return (
                            <button
                              type="button"
                              key={m.id}
                              aria-pressed={bound}
                              className={bound ? 'chipBtn picked' : 'chipBtn border'}
                              style={bound ? { background: m.color, color: '#1f2336' } : undefined}
                              onClick={() => toggleBinding(gid, m.id)}
                            >
                              <i style={{ background: m.color }} />
                              {m.name}
                            </button>
                          )
                        })}
                        {!g.members.length && <small>该团体暂无成员</small>}
                      </div>
                    </div>
                  )
                })}
              </div>
            </Field>
          )}
          {err && <p className="error" role="alert">{err}</p>}
          <footer>
            <button
              type="button"
              className="border"
              disabled={saving}
              onClick={() => {
                if (formDirty) {
                  setConfirmBack(true)
                  return
                }
                setEditing(null)
                setFormBaseline(null)
              }}
            >
              返回列表
            </button>
            <button type="button" className="primary" disabled={saving} onClick={() => void submitForm()}>
              {saving ? '保存中…' : editing === 'new' ? '创建用户' : '保存修改'}
            </button>
          </footer>
          {confirmBack && (
            <ConfirmDialog
              title="放弃未保存的修改？"
              message="当前用户表单有未保存的改动，返回列表后将丢失。确定要放弃修改并返回吗？"
              choices={[
                { label: '继续编辑', value: 'stay', variant: 'border' },
                { label: '放弃并返回', value: 'discard', variant: 'danger' },
              ]}
              closeValue="stay"
              onResolve={(value) => {
                setConfirmBack(false)
                if (value === 'discard') {
                  setEditing(null)
                  setFormBaseline(null)
                }
              }}
            />
          )}
        </div>
      )}
    </Modal>
  )
}

function ChangePasswordModal({ close }: Close) {
  const { notify } = useStudio()
  const [currentPassword, setCurrent] = useState('')
  const [newPassword, setNext] = useState('')
  const [confirmPassword, setConfirm] = useState('')
  return (
    <Modal title="修改密码" close={close} compact>
      <div className="flex">
        <KeyRound size={16} />
        <small>修改密码后，其他设备上的旧登录会话将自动失效。</small>
      </div>
      <Field label="当前密码">
        <input
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </Field>
      <Field label="新密码（至少 8 位）">
        <input
          type="password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNext(e.target.value)}
        />
      </Field>
      <Field label="确认新密码">
        <input
          type="password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </Field>
      <Actions
        close={close}
        label="更新密码"
        disabled={!currentPassword || newPassword.length < 8 || newPassword !== confirmPassword}
        save={async () => {
          if (newPassword !== confirmPassword) throw Error('两次输入的新密码不一致')
          await changePassword(currentPassword, newPassword)
          notify('密码已更新')
          close()
        }}
      />
    </Modal>
  )
}

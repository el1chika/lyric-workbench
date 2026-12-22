import { useEffect, useLayoutEffect, useRef, useState } from 'react'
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
} from 'lucide-react'
import { Modal, Field, CheckBox, Actions, copyText, useStudio, type CommentDraft } from './ui'
import type { GroupPreset, LyricLine, LyricSection, Song, ReviewComment, Member, SectionKind } from '../types'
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
  clearLlmLogs,
  deleteLlmKey,
  fetchLlmLogs,
  fetchLlmModels,
  parseUploadedFile,
  requestLlmReview,
  requestLlmStructure,
  saveLlmKey,
  submitSharedComment,
  testLlmConnection,
  tokenizeLines,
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
  parseStructureByRules,
  tokenizeProposalLines,
  type ProposedSection,
  type StructureProposal,
} from '../lib/structure'
import { StructureModal, StructurePreviewList } from './StructureModal'
import { share } from '../lib/useLibrary'
import { formatLrcTime } from '../lib/kana'
import { COMMENT_CAT_LABELS } from '../lib/export'

export type DialogState =
  | { type: 'settings' | 'meta' | 'dict' | 'ai' | 'structure' }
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
  const [group, setGroup] = useState(id || song.groupId || db.groups[0]?.id)
  const [title, name] = useState(''),
    [source, lyrics] = useState(''),
    [translation, cn] = useState('')
  const [error, fail] = useState(''),
    [loading, load] = useState(false)
  const [structuring, setStructuring] = useState(false)
  const [proposal, setProposal] = useState<StructureProposal | null>(null)
  const [showRaw, setShowRaw] = useState(true)
  const llmReady = Boolean(db.settings.llm.endpoint && (db.settings.llm.hasApiKey || apiKey))
  const proposalReqRef = useRef(0)
  const textRef = useRef({ source, translation })
  const titleRef = useRef(title)
  useLayoutEffect(() => {
    textRef.current = { source, translation }
    titleRef.current = title
  }, [source, translation, title])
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
    load(true)
    try {
      const text = await parseUploadedFile(file)
      if (reqId !== proposalReqRef.current) return
      lyrics(text)
      setProposal(null)
      setShowRaw(true)
      if (!titleRef.current) name(file.name.replace(/\.[^.]+$/, ''))
    } catch (e) {
      if (reqId !== proposalReqRef.current) return
      fail((e as Error).message)
    } finally {
      if (reqId === proposalReqRef.current) load(false)
    }
  }

  async function runStructure(mode: 'auto' | 'rules') {
    if (!source.trim()) {
      fail('请先粘贴或上传日文歌词')
      return
    }
    const reqId = ++proposalReqRef.current
    const snapSource = source
    const snapTranslation = translation
    fail('')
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
      if (mode === 'rules') {
        const local = parseStructureByRules(snapSource, snapTranslation)
        setProposal(local)
        setShowRaw(false)
      } else {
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
      const cleaned: ProposedSection[] = proposal.sections
        .map((s) => ({
          ...s,
          lines: s.lines.map((l) => ({ jp: l.jp.trim(), cn: l.cn.trim() })).filter((l) => l.jp),
        }))
        .filter((s) => s.lines.length > 0)
      if (!cleaned.length) throw new Error('整理方案中没有有效歌词行')
      const tokenMap = await tokenizeProposalLines(cleaned, null, db.customDict, tokenizeLines)
      sections = buildSectionsFromProposal(cleaned, tokenMap)
    } else {
      sections = await importSections(source, translation, db.customDict)
    }
    const item: Song = {
      id: uid(),
      title: title.trim(),
      groupId: g.id,
      subtitle: g.name,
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
    <Modal title="新建 / 导入歌曲" close={close} wide busy={loading}>
      <div className="fields">
        <Field label="歌名">
          <input autoFocus placeholder="输入歌名" value={title} onChange={(e) => name(e.target.value)} />
        </Field>
        <Groups value={group} set={setGroup} />
      </div>
      <div className="flex wrap">
        <label className="upload border">
          <Upload />
          {loading ? '读取中…' : '上传歌词文件'}
          <input
            hidden
            disabled={loading}
            type="file"
            accept=".rtf,.docx,.txt"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void upload(file)
              e.target.value = ''
            }}
          />
        </label>
        <small>RTF · DOCX · TXT</small>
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
          {source.trim() && (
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
      {showRaw && (
        <div className="fields">
          <Field label="原文 · 留空可创建空白歌曲">
            <textarea
              lang="ja"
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
          onChange={(nextSections) => setProposal({ ...proposal, sections: nextSections })}
        />
      ) : (
        <small>
          支持识别 サビ / Aメロ / Bメロ / 落ちサビ / 大サビ / [1A] / Verse 等日英段落标记，可先点击“智能整理”预览分段与对齐。
        </small>
      )}
      <Actions
        save={save}
        close={close}
        label={proposal ? '应用方案并导入' : source.trim() ? '导入并注音' : '创建歌曲'}
        disabled={!title.trim() || loading || structuring}
      />
    </Modal>
  )
}
function Metadata({ close }: Close) {
  const { song, db, change } = useStudio()
  const [s, set] = useState(song)
  function save() {
    if (song.groupId !== s.groupId && !confirm('更换团体将清除不匹配的成员歌割，继续吗？')) return
    change((item) => {
      Object.assign(item, {
        title: s.title.trim(),
        subtitle: s.subtitle,
        version: s.version,
        bpm: s.bpm,
        musicalKey: s.musicalKey,
        groupId: s.groupId,
      })
      if (song.groupId !== s.groupId) usePreset(item, db.groups.find((g) => g.id === s.groupId)!.members)
    })
    close()
  }
  return (
    <Modal title="歌曲信息" close={close}>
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
        <Field label="BPM">
          <input
            type="number"
            min="1"
            value={s.bpm ?? ''}
            onChange={(e) => set({ ...s, bpm: +e.target.value || undefined })}
          />
        </Field>
        <Field label="调性 Key">
          <input value={s.musicalKey || ''} onChange={(e) => set({ ...s, musicalKey: e.target.value })} />
        </Field>
        <Field label="版本">
          <input value={s.version || ''} onChange={(e) => set({ ...s, version: e.target.value })} />
        </Field>
      </div>
      <Actions close={close} save={save} disabled={!s.title.trim() || (!!s.bpm && s.bpm < 0)} />
    </Modal>
  )
}

function Group({ id, close }: Close & { id: string }) {
  const { db, song, commit, clearHistory } = useStudio()
  const initial = db.groups.find((x) => x.id === id)
  const [g, set] = useState<GroupPreset>(
    () => initial || { id: uid(), name: '', members: [], createdAt: now() }
  )
  const [apply, toggle] = useState(true)
  function patch(m: Member, p: Partial<Member>) {
    set({ ...g, members: g.members.map((x) => (x === m ? { ...m, ...p } : x)) })
  }
  function save() {
    if (apply && id) {
      const keptIds = new Set(g.members.map((x) => x.id))
      let affectedCount = 0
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
        if (songAffected) affectedCount++
      }
      if (affectedCount > 0) {
        const names = [...removedNames].join('、')
        if (!confirm(`同步后将清除 ${affectedCount} 首歌曲中已移除成员（${names}）的歌割，继续吗？`))
          return
      }
    }
    commit((d) => {
      if (initial) d.groups[d.groups.findIndex((x) => x.id === id)] = g
      else d.groups.push(g)
      if (apply && id)
        for (const s of d.songs)
          if (s.groupId === id) {
            usePreset(s, g.members)
            s.updatedAt = now()
          }
    })
    if (apply && id && song.groupId === id) clearHistory()
    close()
  }
  return (
    <Modal close={close} title={id ? '团体成员预设' : '新建团体'}>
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
      {id && <CheckBox label="同步到此团体的已有歌曲" on={apply} change={toggle} />}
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
  return (
    <Modal close={close} title={section ? '编辑段落' : '添加段落'}>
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
  const { change, db, jump, audio } = useStudio()
  const [l, set] = useState<LyricLine>(() => line || { id: uid(), code: '', tokens: [] })
  const [text, edit] = useState(textOf(l))
  const [time, stamp] = useState(l.timestamp !== undefined ? formatLrcTime(l.timestamp).slice(1, -1) : '')
  async function save() {
    const next = {
      ...l,
      timestamp:
        l.timestamp !== undefined && formatLrcTime(l.timestamp).slice(1, -1) === time
          ? l.timestamp
          : parseTime(time),
    }
    if (text !== textOf(l)) {
      const [fresh] = await tokenizeLines([text], db.customDict)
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
    <Modal title={section.code + ' · ' + (line ? '编辑行' : '添加行')} close={close}>
      <Field label="歌词原文">
        <input lang="ja" value={text} onChange={(e) => edit(e.target.value)} />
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
  const [persistKey, setPersistKey] = useState(true)
  const storedMatchesCurrent =
    Boolean(llm.hasStoredKey) &&
    llm.storedEndpointMatches !== false &&
    llm.endpoint.trim() === db.settings.llm.endpoint.trim()
  const keyPlaceholder = storedMatchesCurrent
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
        if (!confirm(plan.message)) return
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
        notify(`已恢复完整备份（${plan.songs.length} 首歌曲）`)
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
        notify('已恢复设置与常用词库')
      }
    } catch (e) {
      notify('恢复失败：' + (e as Error).message)
    }
  }

  return (
    <Modal title="工作台设置" close={close} wide>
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
            set((cur) => ({ ...cur, clearApiKey }))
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
      <small>单曲工程 JSON 将导入为新歌，只补充缺少的词条。完整备份包含全部团体、歌曲、批注、词库与设置，不含 API Key 与分享令牌。整理超时 120s，复核超时 90s。</small>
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

function AIReview({ close }: Close) {
  const { song, db, apiKey, change, openSettings } = useStudio()
  const [rows, set] = useState<LlmSuggestion[]>()
  const [error, fail] = useState('')
  const lines = linesOf(song)
  useEffect(() => {
    const lyrics = lines.map((l) =>
      l.tokens.map((t) => (t.reading ? t.surface + '(' + t.reading + ')' : t.surface)).join('')
    )
    requestLlmReview(lyrics, { ...db.settings.llm, apiKey })
      .then((items) =>
        set(
          items.filter(
            (x) =>
              x &&
              typeof x.surface === 'string' &&
              x.surface &&
              lines[x.lineIndex] &&
              textOf(lines[x.lineIndex]).includes(x.surface) &&
              typeof x.suggested === 'string'
          )
        )
      )
      .catch((e) => fail(e.message))
  }, [])
  return (
    <Modal title="AI 复核读音" close={close} wide>
      {error ? (
        <>
          <p className="error">{error}</p>
          <button className="tint" onClick={openSettings}>
            打开设置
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
          function ignore() {
            set(rows!.filter((x) => x !== r))
          }
          return (
            <section className="suggest" key={i}>
              <strong>
                {line.code} · {r.surface}　{token?.reading || '—'} → {r.suggested}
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

function CommentEditor({
  draft,
  close,
  mergeSharedComment,
  shareExpired = false,
}: Close & MergeSharedComment & ShareExpiredFlag & { draft: CommentDraft }) {
  const { db, song, commit, audio, notify, shared } = useStudio()
  const [c, set] = useState<ReviewComment>(
    () =>
      draft.edit || {
        id: uid(),
        lineId: draft.lineId,
        quote: draft.quote,
        author: db.settings.reviewerName,
        category: 'vocal',
        status: 'open',
        body: '',
        createdAt: now(),
      }
  )
  const [time, stamp] = useState(c.timestamp !== undefined ? formatLrcTime(c.timestamp).slice(1, -1) : '')
  const draftText = [
    c.quote?.trim() ? `原文：${c.quote.trim()}` : '',
    c.suggestion?.trim() ? `建议：${c.suggestion.trim()}` : '',
    c.body.trim() ? `意见：${c.body.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  async function save() {
    if (shared && shareExpired) {
      throw Error('分享链接已失效，请先复制草稿后再向分享人索取新链接')
    }
    let item = { ...c, timestamp: parseTime(time), author: c.author?.trim() || '审校', updatedAt: now() }
    if (shared) {
      const res = await submitSharedComment(share!, item)
      mergeSharedComment(res.comment)
    } else {
      commit((d) => {
        const s = d.songs.find((s) => s.id === song.id)!
        const i = s.comments.findIndex((x) => x.id === item.id)
        if (i >= 0) s.comments[i] = item
        else s.comments.push(item)
        s.updatedAt = now()
        if (!draft.edit) d.settings.reviewerName = item.author
      })
    }
    close()
    notify('批注已保存')
  }
  return (
    <Modal title={draft.edit ? '编辑批注' : '添加批注'} close={close}>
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
        <select value={c.lineId} onChange={(e) => set({ ...c, lineId: e.target.value, quote: '' })}>
          <option value="GLOBAL">整曲</option>
          {linesOf(song).map((l) => (
            <option key={l.id} value={l.id}>
              {l.code} · {textOf(l)}
            </option>
          ))}
        </select>
      </Field>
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
          <input
            placeholder="审校"
            value={c.author || ''}
            onChange={(e) => set({ ...c, author: e.target.value })}
          />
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
        close={close}
        save={save}
        label={draft.edit ? '更新批注' : '提交批注'}
        disabled={(!c.body.trim() && !c.suggestion?.trim()) || (shared && shareExpired)}
      />
    </Modal>
  )
}

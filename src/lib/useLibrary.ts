import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  AudioTrack,
  AuthUser,
  CustomDictEntry,
  GroupPreset,
  ReviewComment,
  Song,
  VocalMark,
  WorkbenchDB,
} from '../types'
import {
  AdminRequired,
  AssignConflictError,
  ConflictError,
  MissingBaseline,
  ShareExpired,
  bindSession,
  cacheDB,
  clearCachedDB,
  createCommentApi,
  deleteCommentApi,
  deleteSongScoped,
  fetchAuthMe,
  fetchDB,
  fetchSharedSong,
  loginUser,
  logoutUser,
  persistDB,
  saveCustomDictApi,
  saveLibraryOrderApi,
  saveMemberAssignmentsApi,
  saveReviewerEditsApi,
  saveSongScoped,
  serverLibrary,
  serverRevision,
  setAdminToken,
  updateCommentApi,
  updateGroupApi,
  createGroupApi,
  deleteGroupApi,
  type Incoming,
} from './api'
import { now, uid } from './song'
import { sameDictBase, sameSongBase } from './saveBaseline'
import { cachePaint } from './paintCache'
import { prepareSongImport } from './backup'
import { resolveSongView } from './assignVersions'
import {
  clearMemberDraft,
  computeAssignmentsHash,
  countAssignmentDiffs,
  loadMemberDraft,
  normalizeAssignMap,
  overlayDraftAssignmentsOnSong,
  pruneDraftToSong,
  resolveTargetVersionMeta,
  saveMemberDraft,
  type MemberDraftView,
  type SaveMemberDraftResult,
  type StoredMemberDraft,
} from './memberDraft'

type DraftAssignments = StoredMemberDraft['assignments']
type DraftSession = {
  key: string
  draft: StoredMemberDraft | null
  baseMeta?: ReturnType<typeof resolveTargetVersionMeta>
  persisted: boolean
  past: DraftAssignments[]
  future: DraftAssignments[]
  group?: string
}

function emptyDraftSession(key: string, draft: StoredMemberDraft | null = null): DraftSession {
  return { key, draft, persisted: true, past: [], future: [] }
}

type DictChange = { surface: string; before?: CustomDictEntry; after?: CustomDictEntry }
type HistoryEntry = { song: Song; dict: DictChange[] }

const sameEntry = (a?: CustomDictEntry, b?: CustomDictEntry) =>
  a?.surface === b?.surface && a?.reading === b?.reading && a?.note === b?.note

function comparable(db: WorkbenchDB) {
  const { songs, groups, customDict, settings } = db
  const { hasApiKey: _, hasStoredKey: __, storedEndpointMatches: ___, clearApiKey: ____, ...llm } = settings.llm
  return JSON.stringify({
    songs: songs.map(({ shareToken: _, audioTracks: __, ...song }) => song),
    groups, customDict, settings: { ...settings, llm: { ...llm, endpoint: llm.endpoint.trim() } },
  }, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value)
}

export const share = new URLSearchParams(location.search).get('share')
const knownIds = (db: WorkbenchDB) => db.songs.flatMap((s) => s.comments.map((c) => c.id))
const blank: WorkbenchDB = {
  version: 1,
  songs: [],
  groups: [],
  customDict: [],
  settings: { reviewerName: '', llm: { apiKey: '', endpoint: '', model: '' } },
}

export function useLibrary() {
  const [db, render] = useState<WorkbenchDB>(blank),
    [ready, setReady] = useState(false),
    [error, setError] = useState('')
  const state = useRef(blank)
  const [authMode, setAuthMode] = useState<'local' | 'users'>('local')
  const authModeRef = useRef<'local' | 'users'>('local')
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null)
  const userRef = useRef<AuthUser | null>(null)
  const authEpoch = useRef(0)
  const [shareExpired, setShareExpired] = useState(false)
  const shareSeq = useRef(0)
  const uncertain = useRef<WorkbenchDB | null>(null)
  const known = useRef(new Set<string>())
  const pending = useRef(false)
  const dirtySongIds = useRef(new Set<string>())
  const dirtyDict = useRef(false)
  const saving = useRef<Promise<boolean> | null>(null)
  const timer = useRef<number>(undefined)
  const [status, renderStatus] = useState('已保存')
  const statusRef = useRef(status)
  const [login, requireLogin] = useState(false)
  const [conflict, setConflict] = useState<WorkbenchDB>()
  const blocked = useRef(false)
  const baseline = useRef(blank)
  const [conflictDetail, setConflictDetail] = useState('')
  const [loggingOut, setLoggingOut] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const logoutLock = useRef(false)
  const frozen = useRef(false)
  const suspended = useRef<{ user: AuthUser; db: WorkbenchDB; conflict: boolean } | null>(null)
  const session = authEpoch.current
  const stale = () => session !== authEpoch.current || frozen.current
  const deleting = useRef(new Set<string>())
  const [, historyChanged] = useState(0)
  const [viewAssignVersionId, setViewAssignVersionId] = useState<string | undefined>(undefined)

  function updateAuth(mode: 'local' | 'users', user: AuthUser | null) {
    if (authModeRef.current !== mode || userRef.current?.id !== user?.id) authEpoch.current++
    bindSession(mode === 'local' ? 'local_admin' : user?.id ?? '')
    authModeRef.current = mode
    userRef.current = user
    setAuthMode(mode)
    setCurrentUser(user)
  }

  function setStatus(value: string) {
    statusRef.current = value
    renderStatus(value)
  }

  function pause(local: WorkbenchDB, detail = '') {
    setConflictDetail(detail)
    blocked.current = true
    pending.current = false
    uncertain.current = null
    clearTimeout(timer.current)
    setStatus('版本冲突')
    setConflict(local)
  }

  const [recovering, setRecovering] = useState(false)
  async function keepServer(copyId?: string) {
    if (!conflict || recovering || stale()) return
    if (authModeRef.current === 'users' && !window.confirm('确认放弃全部未保存的本地修改并打开服务器版本？如需保留，请先下载草稿。')) return
    setRecovering(true)
    try {
      await recover(conflict, copyId)
    } finally {
      setRecovering(false)
    }
  }
  async function recover(local: WorkbenchDB, copyId?: string) {
    let fresh: WorkbenchDB
    try {
      fresh = await serverLibrary()
      if (stale()) return
      if (authModeRef.current === 'users') {
        adoptFresh(fresh)
        return
      }
    } catch (err) {
      if (err instanceof AdminRequired && !stale() && authModeRef.current === 'users') return expireSession()
      window.alert('无法读取服务器版本，请检查连接和登录状态。')
      return
    }
    let copy
    if (copyId) {
      try {
        copy = prepareSongImport({
          type: 'lyric-workbench-song', version: 1, song: local.songs.find(s => s.id === copyId),
        }, fresh, uid)
        copy.song.title += '（本地副本）'
      } catch (err) {
        window.alert('无法创建副本，请先下载草稿。' + (err as Error).message)
        return
      }
    }
    try {
      const safeLocal = {
        ...local,
        settings: { ...local.settings, llm: { ...local.settings.llm, apiKey: '' } },
      }
      localStorage.setItem('lyric_workbench_recovery_' + Date.now(), JSON.stringify(safeLocal))
      if (!cacheDB(fresh)) throw Error()
    } catch {
      window.alert('无法备份，请先下载草稿并释放浏览器存储空间。')
      return
    }
    known.current = new Set(knownIds(fresh))
    blocked.current = false
    clearHistory()
    setConflict(undefined)
    show(fresh)
    setStatus('已保存')
    if (copy) {
      commit(copy.apply)
      choose(copy.song.id)
      await flush()
    }
  }

  const [id, setId] = useState('')
  const selected = useRef('')
  const rawSong = db.songs.find((s) => s.id === id) || db.songs[0]
  const isPreviewVersion = Boolean(
    rawSong &&
    viewAssignVersionId &&
    rawSong.activeAssignVersionId &&
    viewAssignVersionId !== rawSong.activeAssignVersionId &&
    rawSong.assignVersions?.some((v) => v.id === viewAssignVersionId)
  )
  const activeSong = (data: WorkbenchDB) => data.songs.find(s => s.id === selected.current) || data.songs[0]

  const isLocal = authMode === 'local'
  const role = isLocal ? 'super_admin' : currentUser?.role
  const isSuperAdmin = isLocal || role === 'super_admin'
  const isGroupAdmin = !isLocal && role === 'group_admin'
  const isReviewer = !isLocal && role === 'reviewer'
  const isMember = !isLocal && role === 'member'
  const canEditAssignOnly = isMember && Boolean(currentUser?.canAssignLyrics)
  const isReadOnlyMember = isMember && !currentUser?.canAssignLyrics
  const useWholeDbSync = isSuperAdmin
  const canEditFull = isSuperAdmin || isGroupAdmin
  const canEditAssign = canEditFull || canEditAssignOnly
  const canViewAssignHistory = share === null && Boolean(rawSong?.id)
  const canManageAssignHistory = canEditFull
  const canEditLight = isSuperAdmin || isGroupAdmin || isReviewer
  const canReview = isSuperAdmin || isGroupAdmin || isReviewer
  const canManageAudio = isSuperAdmin || isGroupAdmin
  const canManageUsers = !isLocal && (role === 'super_admin' || role === 'group_admin')
  const canReorderGroups = isSuperAdmin
  const canReorderSongs = (groupId: string) =>
    isSuperAdmin || (isGroupAdmin && Boolean(currentUser?.groupIds.includes(groupId)))
  const canManageSettings = isSuperAdmin

  function show(data: WorkbenchDB) {
    state.current = data
    render(data)
  }

  function cacheLocalUpdate() {
    if (authModeRef.current !== 'local') return
    const hasDraft = pending.current || saving.current || blocked.current
    if (!cacheDB(state.current, hasDraft ? [...known.current] : undefined)) {
      setStatus(hasDraft ? '本地草稿缓存失败 · 正在保存' : '已保存 · 离线缓存不可用')
    }
  }

  // Update only fields acknowledged by the server; never snapshot unsaved UI edits as a baseline.
  function confirmSongs(update: (song: Song) => Song) {
    if (userRef.current?.role !== 'group_admin') return
    const base = baseline.current
    baseline.current = { ...base, songs: base.songs.map(update) }
  }

  function applySongFromServer(song: Song, rev?: number) {
    if (stale()) return
    const dbBefore = state.current
    const index = dbBefore.songs.findIndex(s => s.id === song.id)
    if (index < 0) return
    const songs = [...dbBefore.songs]
    songs[index] = song
    confirmSongs(base => base.id === song.id ? song : base)
    const next = { ...dbBefore, songs, rev: continuousRev(rev) }
    song.comments.forEach(comment => known.current.add(comment.id))
    if (activeSong(dbBefore)?.id === song.id) clearHistory()
    show(next)
    cacheLocalUpdate()
  }

  const targetMeta = useMemo(
    () => canEditAssignOnly && rawSong ? resolveTargetVersionMeta(rawSong, viewAssignVersionId) : undefined,
    [canEditAssignOnly, rawSong, viewAssignVersionId],
  )
  const draftUserId = targetMeta ? currentUser?.id : undefined
  const draftSongId = targetMeta ? rawSong?.id : undefined
  const draftVersionId = targetMeta?.versionId
  const draftKey = draftUserId && draftSongId && draftVersionId
    ? JSON.stringify([draftUserId, draftSongId, draftVersionId]) : ''
  const target = draftUserId && draftSongId && draftVersionId && targetMeta
    ? { key: draftKey, userId: draftUserId, songId: draftSongId, versionId: draftVersionId, meta: targetMeta }
    : undefined
  const [draftState, setDraftState] = useState(() => emptyDraftSession(''))
  const draftRef = useRef(draftState)
  const draftInFlight = useRef(new Set<string>())
  const volatileDrafts = useRef(new Map<string, DraftSession>())
  const hashRef = useRef<{ meta: NonNullable<typeof targetMeta>; value: string } | null>(null)

  useLayoutEffect(() => {
    if (draftRef.current.key === draftKey) return
    const next = (draftKey && volatileDrafts.current.get(draftKey)) || emptyDraftSession(
      draftKey,
      draftUserId && draftSongId && draftVersionId ? loadMemberDraft(draftUserId, draftSongId, draftVersionId) : null,
    )
    draftRef.current = next
    setDraftState(next)
  }, [draftKey, draftUserId, draftSongId, draftVersionId])

  useEffect(() => {
    if (!target || !targetMeta) return
    let current = true
    void computeAssignmentsHash(targetMeta.assignments).then(value => {
      if (!current || !value || draftRef.current.key !== target.key || userRef.current?.id !== target.userId) return
      hashRef.current = { meta: targetMeta, value }
      const session = draftRef.current
      // Backfill only a draft actually based on this snapshot, not an older loaded draft.
      if (session.draft && !session.draft.baseAssignmentsHash && session.baseMeta === targetMeta) {
        persistDraftSession(target, { ...session, draft: { ...session.draft, baseAssignmentsHash: value } })
      }
    })
    return () => { current = false }
  }, [targetMeta, draftKey])

  const draftSession = draftState.key === draftKey ? draftState : undefined
  const currentDraft = draftSession?.draft
  const prunedBase = useMemo(() => rawSong && targetMeta
    ? pruneDraftToSong(rawSong, targetMeta.assignments).assignments : undefined, [rawSong, targetMeta])
  const prunedDraft = useMemo(() => rawSong && currentDraft
    ? pruneDraftToSong(rawSong, currentDraft.assignments).assignments : undefined, [rawSong, currentDraft?.assignments])
  const dirtyCount = prunedBase && prunedDraft ? countAssignmentDiffs(prunedBase, prunedDraft) : 0
  const draftSaving = draftInFlight.current.has(draftKey)
  useEffect(() => {
    if (target && currentDraft && !dirtyCount && !currentDraft.note?.trim() && !draftSaving &&
        draftRef.current.key === target.key && draftRef.current.draft === currentDraft) clearTargetDraft(target)
  }, [draftKey, currentDraft, dirtyCount, draftSaving])
  const viewSong = useMemo(() => {
    if (!rawSong) return undefined
    const resolved = resolveSongView(rawSong, viewAssignVersionId)
    return prunedDraft ? overlayDraftAssignmentsOnSong(resolved, prunedDraft) : resolved
  }, [rawSong, viewAssignVersionId, prunedDraft])
  const memberDraft: MemberDraftView | null = targetMeta ? {
    versionId: targetMeta.versionId,
    versionName: targetMeta.versionName,
    dirtyCount,
    savedAt: draftSession?.persisted ? currentDraft?.updatedAt : undefined,
    hasDraft: Boolean(currentDraft),
    saving: draftSaving,
    note: currentDraft?.note ?? '',
    canUndo: Boolean(draftSession?.past.length),
    canRedo: Boolean(draftSession?.future.length),
  } : null

  function editableDraftSession() {
    if (stale() || !target || !userRef.current?.canAssignLyrics || userRef.current.id !== target.userId ||
        activeSong(state.current)?.id !== target.songId || draftRef.current.key !== target.key ||
        draftInFlight.current.has(target.key)) return
    return draftRef.current
  }

  function persistDraftSession(draftTarget: NonNullable<typeof target>, session: DraftSession) {
    const { key, userId, songId, versionId } = draftTarget
    const next: DraftSession = { ...session, persisted: true }
    if (next.draft) next.persisted = saveMemberDraft(userId, songId, versionId, next.draft)
    else clearMemberDraft(userId, songId, versionId)
    if (next.persisted) volatileDrafts.current.delete(key)
    else volatileDrafts.current.set(key, next)
    draftRef.current = next
    setDraftState(next)
  }

  function storeDraft(session: DraftSession, assignments: DraftAssignments, note: string) {
    if (!target || !rawSong || !prunedBase) return
    const comparable = pruneDraftToSong(rawSong, assignments).assignments
    const hasChanges = countAssignmentDiffs(prunedBase, comparable) > 0 || Boolean(note.trim())
    const baseMeta = session.baseMeta || (!session.draft ? target.meta : undefined)
    const baseHash = hashRef.current?.meta === baseMeta ? hashRef.current?.value : undefined
    const draft: StoredMemberDraft | null = hasChanges ? {
      assignments,
      baseVersionUpdatedAt: session.draft ? session.draft.baseVersionUpdatedAt : baseMeta?.updatedAt,
      baseAssignmentsHash: session.draft?.baseAssignmentsHash || baseHash || '',
      note,
      updatedAt: now(),
    } : null
    persistDraftSession(target, { ...session, draft, baseMeta: draft ? baseMeta : undefined })
  }

  function updateMemberDraftAssignments(updater: (assignments: DraftAssignments) => void, group?: string) {
    const session = editableDraftSession()
    if (!target || !session) return
    const previous = session.draft?.assignments || target.meta.assignments
    const changed = normalizeAssignMap(previous)
    updater(changed)
    const assignments = normalizeAssignMap(changed)
    if (!countAssignmentDiffs(previous, assignments)) return
    const past = group && group === session.group && session.past.length
      ? session.past : [...session.past.slice(-49), previous]
    storeDraft({ ...session, past, future: [], group }, assignments, session.draft?.note ?? '')
  }

  function setMemberDraftNote(note: string) {
    const session = editableDraftSession()
    if (!session?.draft || session.draft.note === note) return
    storeDraft({ ...session, group: undefined }, session.draft.assignments, note.slice(0, 120))
  }

  function undoMemberDraft(redo = false) {
    const session = editableDraftSession()
    if (!target || !session) return
    const stack = redo ? session.future : session.past
    const next = stack.at(-1)
    if (!next) return
    const previous = session.draft?.assignments || target.meta.assignments
    const inverse = [...(redo ? session.past : session.future).slice(-49), previous]
    storeDraft({ ...session, group: undefined,
      past: redo ? inverse : stack.slice(0, -1),
      future: redo ? stack.slice(0, -1) : inverse,
    }, next, session.draft?.note ?? '')
  }

  function clearTargetDraft(draftTarget: NonNullable<typeof target>) {
    clearMemberDraft(draftTarget.userId, draftTarget.songId, draftTarget.versionId)
    volatileDrafts.current.delete(draftTarget.key)
    if (draftRef.current.key !== draftTarget.key) return
    const next = emptyDraftSession(draftTarget.key)
    draftRef.current = next
    setDraftState(next)
  }

  function discardMemberDraftAction() {
    if (target && editableDraftSession()) clearTargetDraft(target)
  }

  async function saveMemberDraftAction(force = false): Promise<SaveMemberDraftResult> {
    const session = editableDraftSession()
    const draft = session?.draft
    const latestSong = activeSong(state.current)
    if (!target || !draft || !latestSong || (!force && !dirtyCount)) return { ok: false }
    const epoch = authEpoch.current
    draftInFlight.current.add(target.key)
    historyChanged(v => v + 1)
    try {
      const hash = !force && (draft.baseAssignmentsHash || (session.baseMeta && await computeAssignmentsHash(session.baseMeta.assignments)))
      if (authEpoch.current !== epoch) return { ok: false }
      const result = await saveMemberAssignmentsApi(target.songId, {
        versionId: target.versionId,
        // The initial request keeps the original draft for conflict detection. A confirmed
        // overwrite uses the latest server song, including the song returned by the 409.
        assignments: force ? pruneDraftToSong(latestSong, draft.assignments).assignments : draft.assignments,
        note: draft.note?.trim() || undefined,
        baseVersionUpdatedAt: draft.baseVersionUpdatedAt ?? target.meta.updatedAt,
        baseAssignmentsHash: hash || undefined,
        force,
      })
      if (authEpoch.current !== epoch) return { ok: false }
      applySongFromServer(result.song, result.rev)
      clearTargetDraft(target)
      return { ok: true, changedCount: result.changedCount }
    } catch (err) {
      if (authEpoch.current !== epoch) return { ok: false }
      if (err instanceof AdminRequired) {
        expireSession()
        return { ok: false }
      }
      if (err instanceof AssignConflictError) {
        return { conflict: true, message: err.message, serverSong: err.song, serverRev: err.rev }
      }
      throw err
    } finally {
      draftInFlight.current.delete(target.key)
      historyChanged(v => v + 1)
    }
  }

  function merge(rows: Incoming[]) {
    const fresh = rows.filter(({ comment }) => !known.current.has(comment.id))
    if (!fresh.length) return
    const data = structuredClone(state.current)
    for (const { songId, comment } of fresh) {
      known.current.add(comment.id)
      const target = data.songs.find((s) => s.id === songId)
      if (target && !target.comments.some((c) => c.id === comment.id)) target.comments.push(comment)
    }
    show(data)
  }

  function preserveServerSongFields(prevSongs: Song[], nextSongs: Song[]) {
    const prevById = new Map(prevSongs.map((s) => [s.id, s]))
    return nextSongs.map((s) => {
      const prev = prevById.get(s.id)
      const out = { ...s }
      if (prev?.shareToken) out.shareToken = prev.shareToken
      else if (prev && !('shareToken' in s)) delete out.shareToken
      if (prev?.audioTracks) out.audioTracks = prev.audioTracks
      else if (prev && !prev.audioTracks) delete out.audioTracks
      return out
    })
  }

  // A partial response cannot vouch for intervening writes to other resources.
  function continuousRev(rev?: number) {
    const before = state.current.rev
    return before !== undefined && rev === before + 1 ? rev : before
  }

  function applyServerRev(rev?: number) {
    if (!stale()) show({ ...state.current, rev: continuousRev(rev) })
  }

  async function conditionalWrite<T>(id: string | null, send: (rev: number) => Promise<T>, remove = false) {
    const before = baseline.current
    const rev = state.current.rev
    if (rev === undefined) throw new MissingBaseline('缺少版本号，请先下载草稿再刷新页面')
    try {
      return await send(rev)
    } catch (err) {
      if (stale() || !(err instanceof ConflictError) || err instanceof MissingBaseline) throw err
      const fresh = await serverLibrary()
      if (stale() || fresh.rev === undefined) throw err
      if (id === null) {
        if (!sameDictBase(before.customDict, fresh.customDict)) throw err
      } else {
        const old = before.songs.find(s => s.id === id)
        const remote = fresh.songs.find(s => s.id === id)
        if (!sameSongBase(old, remote) || (remove && (!old || !remote ||
            old.comments.length !== remote.comments.length || JSON.stringify(old.audioTracks) !== JSON.stringify(remote.audioTracks)))) throw err
      }
      // One retry only, against the exact revision just checked. Do not promote the
      // unrelated parts of the working copy to this newer library revision.
      return send(fresh.rev)
    }
  }

  function saveFailure(err: unknown) {
    if (stale()) return false
    if (err instanceof AdminRequired && authModeRef.current === 'users') {
      expireSession()
    } else if (err instanceof ConflictError) {
      const titles = state.current.songs.filter(s => dirtySongIds.current.has(s.id)).map(s => s.title)
      if (dirtyDict.current) titles.push('常用词库')
      pause(state.current, err instanceof MissingBaseline ? err.message :
        titles.length ? '尚未保存：' + titles.join('、') : '服务器上的歌曲已更新，请核对后再操作。')
    } else {
      pending.current = true
      setStatus(dirtyDict.current && !dirtySongIds.current.size ? '词库保存失败 · 重试' : '保存失败 · 重试')
    }
    return false
  }

  async function flushScoped(): Promise<boolean> {
    while (dirtySongIds.current.size || dirtyDict.current) {
      const sid = dirtySongIds.current.values().next().value
      if (sid !== undefined) {
        const target = state.current.songs.find(s => s.id === sid)
        if (!target) { dirtySongIds.current.delete(sid); continue }
        const knownAtSend = [...known.current]
        const res = await conditionalWrite(sid, rev => saveSongScoped(target, knownAtSend, rev))
        if (stale() || blocked.current) return false
        const confirmed = res.song || target
        const base = baseline.current
        baseline.current = { ...base, songs: [...base.songs.filter(s => s.id !== sid), confirmed] }
        const songs = state.current.songs.slice()
        const idx = songs.findIndex(s => s.id === sid)
        const current = songs[idx]
        if (!current || current === target || JSON.stringify(current) === JSON.stringify(target)) {
          dirtySongIds.current.delete(sid)
          if (current) songs[idx] = confirmed
        } else {
          songs[idx] = { ...current, shareToken: confirmed.shareToken, audioTracks: confirmed.audioTracks }
        }
        show({ ...state.current, songs, rev: continuousRev(res.rev) })
        if (res.added?.length) merge(res.added)
      } else {
        const dict = state.current.customDict
        const res = await conditionalWrite(null, rev => saveCustomDictApi(dict, rev))
        if (stale() || blocked.current) return false
        baseline.current = { ...baseline.current, customDict: res.customDict || dict }
        dirtyDict.current = !sameDictBase(state.current.customDict, dict)
        applyServerRev(res.rev)
      }
    }
    pending.current = false
    setStatus('已保存')
    return true
  }

  async function flush(): Promise<boolean> {
    if (share !== null) return true
    if (stale() || blocked.current || suspended.current || deleting.current.size) return false
    const role = userRef.current?.role
    if (authModeRef.current === 'users' && !role) return false
    if (role === 'member' || role === 'reviewer') return true
    clearTimeout(timer.current)
    if (saving.current) return saving.current
    const run = (role === 'group_admin' ? flushScoped() : flushWhole()).catch(saveFailure)
    saving.current = run
    try {
      return await run
    } finally {
      if (saving.current === run) saving.current = null
    }
  }

  async function flushWhole(): Promise<boolean> {
    if (!pending.current && statusRef.current.includes('重试')) {
      try {
        const fresh = authModeRef.current === 'users'
          ? { db: await serverLibrary(), backendOnline: true, pending: undefined, conflict: undefined }
          : await fetchDB()
        if (stale() || !fresh.backendOnline) return false
        if (!pending.current) {
          show(fresh.db)
          if (fresh.conflict) {
            pause(fresh.conflict)
            return false
          }
          known.current = new Set(fresh.pending || knownIds(fresh.db))
          pending.current = !!fresh.pending
          clearHistory()
        }
      } catch (err) {
        if (err instanceof AdminRequired) throw err
        return false
      }
    }
    while (pending.current) {
      pending.current = false
      // Retry the same uncertain PUT before attempting newer edits at its old revision.
      const snapshot = uncertain.current ?? state.current
      let result = await persistDB(snapshot, [...known.current])
      if (stale()) return false
      let reconciled: WorkbenchDB | undefined
      if (result === 'conflict' && uncertain.current) {
        try {
          const fresh = await serverLibrary()
          if (stale()) return false
          if (fresh.rev !== undefined && comparable(fresh) === comparable(snapshot) &&
              (!snapshot.settings.llm.clearApiKey || !fresh.settings.llm.hasStoredKey)) {
            const { hasApiKey = false, hasStoredKey = false, storedEndpointMatches = false } = fresh.settings.llm
            result = { rev: fresh.rev, added: [], hasApiKey, hasStoredKey, storedEndpointMatches }
            reconciled = fresh
          }
        } catch (err) { if (err instanceof AdminRequired) throw err }
      }
      if (result === 'conflict') {
        pause(state.current)
        return false
      }
      if (!result || result === 'error') {
        if (!result) uncertain.current = snapshot
        pending.current = true
        const cached = authModeRef.current === 'local' ? cacheDB(state.current, [...known.current]) : true
        setStatus(!cached ? '保存失败 · 重试' : result === 'error' ? '服务器错误 · 重试' : '仅本地 · 重试')
        return false
      }
      uncertain.current = null
      const editedSinceSnapshot = state.current !== snapshot
      if (editedSinceSnapshot) pending.current = true
      const next = { ...(reconciled && !editedSinceSnapshot ? reconciled : state.current), rev: result.rev }
      if (reconciled && editedSinceSnapshot) {
        const tokens = new Map(reconciled.songs.map(s => [s.id, s.shareToken]))
        const tracks = new Map(reconciled.songs.map(s => [s.id, s.audioTracks]))
        next.songs = next.songs.map(s => {
          const updated = { ...s }
          if (tokens.has(s.id)) updated.shareToken = tokens.get(s.id)
          if (tracks.has(s.id)) updated.audioTracks = tracks.get(s.id)
          return updated
        })
      }
      const llm = next.settings.llm
      if (snapshot.settings.llm.endpoint === llm.endpoint &&
          snapshot.settings.llm.clearApiKey === llm.clearApiKey) {
        next.settings = {
          ...next.settings,
          llm: {
            ...llm,
            hasApiKey: result.hasApiKey,
            hasStoredKey: result.hasStoredKey,
            storedEndpointMatches: result.storedEndpointMatches ?? llm.storedEndpointMatches,
            clearApiKey: undefined,
          },
        }
      }
      show(next)
      merge(result.added)
      if (pending.current && authModeRef.current === 'local') cacheDB(state.current, [...known.current])
    }
    const cached = authModeRef.current !== 'local' || cacheDB(state.current)
    setStatus(cached ? '已保存' : '已保存 · 离线缓存不可用')
    return true
  }

  function commit(fn: (draft: WorkbenchDB) => void) {
    if (blocked.current || stale() || deleting.current.size) return
    if (authModeRef.current === 'users' && (!userRef.current || userRef.current.role === 'member' || userRef.current.role === 'reviewer')) {
      return
    }
    const prev = state.current
    const data = structuredClone(prev)
    const songsBefore = data.songs
    fn(data)
    if (songsBefore !== data.songs) {
      data.songs = preserveServerSongFields(prev.songs, data.songs)
    }
    const llm = data.settings.llm
    if (llm.endpoint !== prev.settings.llm.endpoint || llm.clearApiKey) {
      llm.hasApiKey = false
      llm.storedEndpointMatches = false
    }
    if (share !== null) shareSeq.current++
    show(data)
    if (share !== null) return
    knownIds(data).forEach((k) => known.current.add(k))

    if (authModeRef.current === 'users' && userRef.current?.role === 'group_admin') {
      // Detect modified songs / customDict and route through scoped endpoints.
      const prevSongs = new Map(prev.songs.map((s) => [s.id, JSON.stringify(s)]))
      for (const s of data.songs) {
        if (prevSongs.get(s.id) !== JSON.stringify(s)) dirtySongIds.current.add(s.id)
      }
      if (JSON.stringify(prev.customDict) !== JSON.stringify(data.customDict)) {
        dirtyDict.current = true
      }
      if (dirtySongIds.current.size === 0 && !dirtyDict.current) return
      pending.current = true
      setStatus('保存中…')
      clearTimeout(timer.current)
      timer.current = window.setTimeout(flush, 400)
      return
    }

    pending.current = true
    setStatus('保存中…')
    cacheLocalUpdate()
    clearTimeout(timer.current)
    timer.current = window.setTimeout(flush, 400)
  }

  function mergeSharedComment(comment: ReviewComment) {
    if (share === null) return
    commit(d => {
      const target = d.songs[0]
      if (target && !target.comments.some(c => c.id === comment.id)) target.comments.push(comment)
    })
  }

  async function refreshShare(token: string, initial = false) {
    const seq = ++shareSeq.current
    try {
      const song = await fetchSharedSong(token)
      if (seq !== shareSeq.current) return false
      show({ ...blank, songs: [song] })
      setShareExpired(false)
      setError('')
      return true
    } catch (err) {
      if (seq !== shareSeq.current) return false
      if (err instanceof ShareExpired) {
        setShareExpired(true)
        setError(err.message)
      } else if (initial) {
        setError((err as Error).message)
      }
      return false
    }
  }

  async function load(token = '') {
    setAdminToken(token)
    setError('')
    try {
      if (share !== null) {
        if (!(await refreshShare(share, true))) return
        requireLogin(false)
        setReady(true)
        return
      }
      let mode: 'local' | 'users' = 'local'
      let user: AuthUser | null = null
      let meOffline = false
      try {
        const me = await fetchAuthMe()
        mode = me.authMode
        user = me.user
      } catch (err) {
        if (err instanceof AdminRequired) {
          updateAuth('local', null)
          requireLogin(true)
          if (token) setError('管理员令牌无效')
          return
        }
        meOffline = true
      }

      if (mode === 'users') {
        clearCachedDB()
        updateAuth('users', user)
        if (!user) {
          show(blank)
          clearHistory()
          requireLogin(true)
          setReady(false)
          return
        }
        const epoch = authEpoch.current
        const fresh = await serverLibrary()
        if (authEpoch.current !== epoch) return
        adoptFresh(fresh)
        requireLogin(false)
        setReady(true)
        return
      }

      updateAuth('local', null)
      const { db: loaded, backendOnline, pending: retry, conflict: stale } = await fetchDB(meOffline)
      known.current = new Set(retry || knownIds(loaded))
      show(loaded)
      if (!backendOnline || meOffline) setStatus('仅本地 · 重试')
      if (stale) pause(stale)
      if (retry) {
        pending.current = true
        void flush()
      }
      requireLogin(false)
      setReady(true)
    } catch (e) {
      if (e instanceof AdminRequired) {
        requireLogin(true)
        if (token) setError(authModeRef.current === 'users' ? '登录已过期，请重新登录' : '管理员令牌无效')
        return
      }
      setError((e as Error).message)
    }
  }

  function adoptFresh(fresh: WorkbenchDB) {
    clearTimeout(timer.current)
    let orphaned = 0
    for (const key of volatileDrafts.current.keys()) {
      const [owner, songId, versionId] = JSON.parse(key) as [string, string, string]
      const song = fresh.songs.find(s => s.id === songId)
      if (owner === userRef.current?.id && song && (song.assignVersions?.length
        ? song.assignVersions.some(v => v.id === versionId) : versionId === 'default')) continue
      volatileDrafts.current.delete(key)
      // An assignment hash may finish before the next layout effect. Invalidate
      // its target now so it cannot recreate a draft the user can no longer open.
      if (draftRef.current.key === key) {
        draftRef.current = emptyDraftSession('')
        setDraftState(draftRef.current)
      }
      orphaned++
    }
    if (orphaned) window.alert('部分歌曲或版本已删除或不再可见，对应的临时歌割草稿无法继续使用。')
    baseline.current = fresh
    known.current = new Set(knownIds(fresh))
    dirtySongIds.current.clear()
    dirtyDict.current = false
    uncertain.current = null
    pending.current = false
    blocked.current = false
    clearHistory()
    setConflict(undefined)
    setConflictDetail('')
    show(fresh)
    setStatus('已保存')
  }

  function hideWorkspace() {
    clearTimeout(timer.current)
    clearCachedDB()
    updateAuth('users', null)
    selected.current = ''
    setId('')
    setViewAssignVersionId(undefined)
    setConflict(undefined)
    setConflictDetail('')
    clearHistory()
    show(blank)
    setReady(false)
    requireLogin(true)
  }

  function expireSession() {
    const user = userRef.current
    if (!user || authModeRef.current !== 'users') return
    if (pending.current || saving.current || blocked.current || volatileDrafts.current.size) {
      suspended.current = { user, db: state.current, conflict: blocked.current }
    }
    hideWorkspace()
    setError(suspended.current ? '登录已过期，草稿仅保留在本页。请用原账号登录，不要刷新。' : '登录已过期，请重新登录')
  }

  async function loginWithPassword(username: string, password: string) {
    const saved = suspended.current
    const switching = saved && username.trim().toLowerCase() !== saved.user.username.toLowerCase()
    if (switching && !window.confirm('换用其他账号将放弃此页未保存的修改，确认切换？')) return
    const { user } = await loginUser(username.trim(), password)
    bindSession(user.id)
    const fresh = await serverLibrary()
    const allowed = saved && saved.user.id === user.id && saved.user.role === user.role &&
      (user.role === 'super_admin' || saved.user.groupIds.every(g => user.groupIds.includes(g))) &&
      (user.role !== 'member' || user.canAssignLyrics)
    if (saved && !allowed && !switching) window.alert('账号或权限已改变，无法恢复原草稿。')
    clearCachedDB()
    updateAuth('users', user)
    suspended.current = null
    setError('')
    if (!allowed || user.role === 'member') {
      if (!allowed) volatileDrafts.current.clear()
      adoptFresh(fresh)
    } else {
      // The old queue and baseline never leave this tab. Recheck against a fresh
      // authenticated snapshot before making even the first retry.
      let local = saved.db
      if (user.role === 'group_admin') {
        // Scope can shrink without a role change (e.g. a song moved to another group).
        // Only retain edits for currently visible songs and genuinely new local songs.
        const visible = new Set(fresh.songs.map(s => s.id))
        const previous = new Set(baseline.current.songs.map(s => s.id))
        const groups = new Set(fresh.groups.map(g => g.id))
        const edits = new Map(local.songs.filter(s => dirtySongIds.current.has(s.id) && groups.has(s.groupId) &&
          (visible.has(s.id) || !previous.has(s.id))).map(s => [s.id, s]))
        if (edits.size < dirtySongIds.current.size) window.alert('部分歌曲已删除或不再可见，无法恢复对应草稿。')
        dirtySongIds.current = new Set(edits.keys())
        local = { ...fresh, rev: local.rev, customDict: dirtyDict.current ? local.customDict : fresh.customDict,
          songs: [...fresh.songs.map(s => edits.get(s.id) ?? s), ...[...edits.values()].filter(s => !visible.has(s.id))] }
        if (!edits.size && !dirtyDict.current) {
          adoptFresh(fresh)
          requireLogin(false)
          setReady(true)
          return
        }
      }
      show(local)
      const changed = user.role === 'super_admin' ? local.rev !== fresh.rev :
        [...dirtySongIds.current].some(id => !sameSongBase(baseline.current.songs.find(s => s.id === id), fresh.songs.find(s => s.id === id))) ||
        (dirtyDict.current && !sameDictBase(baseline.current.customDict, fresh.customDict))
      if (changed || saved.conflict) pause(local, '重新登录后需要核对服务器版本。')
      else {
        pending.current = true
        setStatus('草稿已恢复 · 重试')
      }
    }
    requireLogin(false)
    setReady(true)
  }

  async function logout() {
    if (logoutLock.current || stale() || !userRef.current) return
    if (draftInFlight.current.size || volatileDrafts.current.size || deleting.current.size) {
      window.alert('仍有提交中的操作或未保存的草稿，请处理后再退出。')
      return
    }
    logoutLock.current = true
    setLoggingOut(true)
    try {
      do {
        if (!(await flush())) {
          if (!stale() && !blocked.current) window.alert('保存失败，尚未退出。请检查连接后重试。')
          return
        }
        if (stale()) return
      } while (pending.current || saving.current)
      if (draftInFlight.current.size || volatileDrafts.current.size || deleting.current.size) {
        window.alert('仍有未完成的操作，暂未退出。')
        return
      }
      frozen.current = true
      setSigningOut(true)
      await logoutUser()
      if (session !== authEpoch.current) return
      volatileDrafts.current.clear()
      adoptFresh(blank)
      hideWorkspace()
      setError('')
    } catch (err) {
      if (err instanceof AdminRequired && session === authEpoch.current) expireSession()
      else window.alert('未能确认退出登录，请检查连接后重试。')
    } finally {
      frozen.current = false
      logoutLock.current = false
      setLoggingOut(false)
      setSigningOut(false)
    }
  }

  async function refreshFromServer() {
    if (stale() || !(await flush())) return
    const base = state.current
    const fresh = await serverLibrary()
    if (stale() || state.current !== base || pending.current || blocked.current) return
    adoptFresh(fresh)
    if (authModeRef.current === 'local') cacheDB(fresh)
  }

  useEffect(() => {
    void load()
    const leave = (e: BeforeUnloadEvent) => {
      if (suspended.current || pending.current || saving.current || blocked.current || draftInFlight.current.size || volatileDrafts.current.size) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    window.addEventListener('beforeunload', leave)
    return () => window.removeEventListener('beforeunload', leave)
  }, [])

  useEffect(() => {
    if (!ready) return
    async function sync() {
      if (stale() || document.hidden || blocked.current || draftInFlight.current.size) return
      if (share !== null) {
        await refreshShare(share)
        return
      }
      if (pending.current || saving.current || statusRef.current.includes('重试')) {
        await flush()
        return
      }
      const base = state.current
      const stable = () => !stale() && state.current === base && !pending.current && !saving.current && !blocked.current && !draftInFlight.current.size
      try {
        const rev = await serverRevision()
        if (!stable()) return
        if (rev !== base.rev) {
          // Don't replace the model under a form or an active inline editor.
          const editing = () => document.querySelector('dialog[open], input:focus, textarea:focus, [contenteditable]:focus')
          if (editing()) return
          const fresh = await serverLibrary()
          if (!stable() || editing()) return
          adoptFresh(fresh)
          if (authModeRef.current === 'local') cacheDB(fresh)
          return
        }
        if (authModeRef.current === 'local' || userRef.current?.role === 'super_admin' || userRef.current?.role === 'group_admin') {
          if (!rawSong?.shareToken) return
          const refreshed = await fetchSharedSong(rawSong.shareToken)
          if (!stable()) return
          merge(refreshed.comments.map((comment) => ({ songId: rawSong.id, comment })))
        }
      } catch (e) {
        if (e instanceof AdminRequired && !stale() && authModeRef.current === 'users') expireSession()
      }
    }
    const interval = setInterval(sync, 20000)
    window.addEventListener('focus', sync)
    return () => {
      clearInterval(interval)
      window.removeEventListener('focus', sync)
    }
  }, [ready, rawSong?.id, rawSong?.shareToken, session])

  const past = useRef<HistoryEntry[]>([]),
    future = useRef<HistoryEntry[]>([]),
    last = useRef('')
  const historyEpoch = useRef(0)
  const epoch = historyEpoch.current
  function clearHistory() {
    historyEpoch.current++
    past.current = []
    future.current = []
    last.current = ''
    historyChanged((v) => v + 1)
  }
  function choose(value: string) {
    if (stale()) return
    clearHistory()
    selected.current = value
    setId(value)
    setViewAssignVersionId(undefined)
  }
  function change(fn: (song: Song, db: WorkbenchDB) => void, group?: string) {
    if (share !== null || !rawSong || epoch !== historyEpoch.current || rawSong.id !== activeSong(state.current)?.id) return
    if (authModeRef.current === 'users' && (userRef.current?.role === 'member' || userRef.current?.role === 'reviewer')) {
      return
    }
    commit((d) => {
      const s = activeSong(d)!
      const previous = past.current.at(-1)
      const grouped = !!group && last.current === group && previous?.song.id === s.id
      const entry: HistoryEntry = grouped && previous ? previous : { song: structuredClone(s), dict: [] }
      const oldDict = new Map(state.current.customDict.map(row => [row.surface, row]))
      fn(s, d)
      const newDict = new Map(d.customDict.map(row => [row.surface, row]))
      const changes = new Map(entry.dict.map(change => [change.surface, change]))
      for (const surface of new Set([...oldDict.keys(), ...newDict.keys()])) {
        const after = newDict.get(surface)
        if (sameEntry(oldDict.get(surface), after)) continue
        const previous = changes.get(surface)
        const before = previous ? previous.before : oldDict.get(surface)
        if (sameEntry(before, after)) changes.delete(surface)
        else changes.set(surface, { surface, before, after: after && { ...after } })
      }
      entry.dict = [...changes.values()]
      if (!grouped) past.current = [...past.current.slice(-49), entry]
      last.current = group || ''
      future.current = []
      s.updatedAt = now()
    })
  }
  // Unlike general edits, a brush stroke cannot change the dictionary or any other song.
  function paintSong(fn: (song: Song) => void, group: string) {
    if (stale() || blocked.current || isPreviewVersion || share !== null || !canEditFull || !rawSong ||
        epoch !== historyEpoch.current || deleting.current.has(rawSong.id)) return
    const prev = state.current
    const current = activeSong(prev)
    if (!current || current.id !== rawSong.id) return
    const song = structuredClone(current)
    fn(song)
    song.updatedAt = now()
    const songs = prev.songs.slice()
    songs[songs.indexOf(current)] = song
    const next = { ...prev, songs }
    if (!group || last.current !== group || past.current.at(-1)?.song.id !== song.id) {
      past.current = [...past.current.slice(-49), { song: current, dict: [] }]
    }
    last.current = group || ''
    future.current = []
    show(next)
    if (userRef.current?.role === 'group_admin') dirtySongIds.current.add(song.id)
    pending.current = true
    const cached = authModeRef.current !== 'local' || cachePaint(next, song, [...known.current])
    setStatus(cached ? '保存中…' : '本地草稿缓存失败 · 正在保存')
    clearTimeout(timer.current)
    timer.current = window.setTimeout(flush, 400)
  }

  function undo(redo = false) {
    if (authModeRef.current === 'users' && (userRef.current?.role === 'member' || userRef.current?.role === 'reviewer')) {
      return
    }
    const current = activeSong(state.current)
    const stack = (redo ? future : past).current
    const target = (redo ? past : future).current
    const entry = stack.at(-1)
    if (blocked.current || !entry || entry.song.id !== current?.id) return
    commit((d) => {
      const inverse: HistoryEntry = { song: current, dict: [] }
      for (const { surface, before, after } of entry.dict) {
        const index = d.customDict.findIndex(row => row.surface === surface)
        if (!sameEntry(d.customDict[index], after)) continue
        if (index < 0) {
          if (before) d.customDict.push({ ...before })
        } else if (before) d.customDict[index] = { ...before }
        else d.customDict.splice(index, 1)
        inverse.dict.push({ surface, before: after, after: before })
      }
      const idx = d.songs.findIndex(s => s.id === current.id)
      // Song history does not roll back other reviewers, server audio tracks, or library settings.
      d.songs[idx] = {
        ...entry.song,
        comments: d.songs[idx].comments,
        shareToken: current.shareToken,
        audioTracks: current.audioTracks,
        updatedAt: now(),
      }
      stack.pop()
      last.current = ''
      target.push(inverse)
    })
  }

  async function inSession<T>(request: () => Promise<T>) {
    if (stale()) throw Error('会话已切换')
    try {
      const result = await request()
      if (stale()) throw Error('会话已切换')
      return result
    } catch (err) {
      if (err instanceof AdminRequired && !stale()) expireSession()
      throw err
    }
  }

  function confirmComment(songId: string, id: string, comment?: ReviewComment, updatedAt?: string) {
    confirmSongs(base => {
      if (base.id !== songId) return base
      const comments = base.comments.filter(c => c.id !== id)
      if (comment) {
        const index = base.comments.findIndex(c => c.id === id)
        comments.splice(index < 0 ? comments.length : index, 0, comment)
      }
      return { ...base, comments, updatedAt: updatedAt ?? comment?.updatedAt ?? comment?.createdAt ?? base.updatedAt }
    })
  }

  // Scoped direct API actions (used in users mode for group_admin / reviewer, and for order/audio).
  async function saveCommentAction(songId: string, comment: ReviewComment): Promise<ReviewComment> {
    if (authModeRef.current === 'users') {
      const res = await inSession(() => createCommentApi(songId, comment))
      const next = structuredClone(state.current)
      next.rev = continuousRev(res.rev)
      const s = next.songs.find((x) => x.id === songId)
      if (s) {
        const existingIdx = s.comments.findIndex((c) => c.id === res.comment.id)
        if (existingIdx >= 0) s.comments[existingIdx] = res.comment
        else s.comments.push(res.comment)
      }
      known.current.add(res.comment.id)
      confirmComment(songId, res.comment.id, res.comment)
      show(next)
      return res.comment
    }
    commit((d) => {
      const s = d.songs.find((x) => x.id === songId)
      if (!s) return
      s.comments.push(comment)
      s.updatedAt = now()
      if (comment.author) d.settings.reviewerName = comment.author
    })
    return comment
  }

  async function updateCommentAction(
    songId: string,
    commentId: string,
    patch: Partial<ReviewComment>
  ): Promise<ReviewComment | undefined> {
    if (authModeRef.current === 'users') {
      const res = await inSession(() => updateCommentApi(songId, commentId, patch))
      const next = structuredClone(state.current)
      next.rev = continuousRev(res.rev)
      const s = next.songs.find((x) => x.id === songId)
      if (s) {
        const idx = s.comments.findIndex((c) => c.id === commentId)
        if (idx >= 0) s.comments[idx] = res.comment
        else s.comments.push(res.comment)
      }
      confirmComment(songId, res.comment.id, res.comment)
      show(next)
      return res.comment
    }
    let updated: ReviewComment | undefined
    commit((d) => {
      const s = d.songs.find((x) => x.id === songId)
      const item = s?.comments.find((c) => c.id === commentId)
      if (!s || !item) return
      Object.assign(item, patch, { updatedAt: now() })
      if (Array.isArray(patch.targetMemberIds) && patch.targetMemberIds.length === 0) {
        delete item.targetMemberIds
      }
      s.updatedAt = now()
      updated = item
    })
    return updated
  }

  async function deleteCommentAction(songId: string, commentId: string): Promise<void> {
    if (authModeRef.current === 'users') {
      const res = await inSession(() => deleteCommentApi(songId, commentId))
      const next = structuredClone(state.current)
      next.rev = continuousRev(res.rev)
      const s = next.songs.find((x) => x.id === songId)
      if (s) s.comments = s.comments.filter((c) => c.id !== commentId)
      confirmComment(songId, commentId, undefined, res.songUpdatedAt)
      show(next)
      return
    }
    commit((d) => {
      const s = d.songs.find((x) => x.id === songId)
      if (!s) return
      s.comments = s.comments.filter((c) => c.id !== commentId)
      s.updatedAt = now()
    })
  }

  async function patchReviewerEditsAction(
    songId: string,
    payload: {
      tokenEdits?: Array<{
        lineId: string
        tokenId: string
        reading?: string
        romaji?: string
        marks?: VocalMark[]
      }>
      lineTimestamps?: Array<{ lineId: string; timestamp: number | null }>
    }
  ): Promise<void> {
    const res = await inSession(() => saveReviewerEditsApi(songId, payload))
    const next = structuredClone(state.current)
    next.rev = continuousRev(res.rev)
    const idx = next.songs.findIndex((s) => s.id === songId)
    if (idx >= 0) next.songs[idx] = res.song
    show(next)
  }

  async function saveGroupAction(group: GroupPreset, isNew: boolean, syncSongs = false): Promise<void> {
    if (authModeRef.current === 'users') {
      if (isNew) {
        const res = await inSession(() => createGroupApi(group))
        const next = structuredClone(state.current)
        next.rev = continuousRev(res.rev)
        next.groups.push(res.group)
        show(next)
        return
      }
      if (syncSongs && (!(await flush()) || stale())) throw Error('当前修改尚未保存，已取消同步')
      const res = await inSession(() => updateGroupApi(group, syncSongs))
      const next = structuredClone(state.current)
      next.rev = continuousRev(res.rev)
      const gIdx = next.groups.findIndex((g) => g.id === group.id)
      if (gIdx >= 0) next.groups[gIdx] = res.group
      else next.groups.push(res.group)
      if (Array.isArray(res.songs)) {
        const updatedMap = new Map(res.songs.map((s) => [s.id, s]))
        next.songs = next.songs.map((s) => updatedMap.get(s.id) || s)
        confirmSongs(s => updatedMap.get(s.id) ?? s)
      }
      show(next)
      if (syncSongs && rawSong?.groupId === group.id) clearHistory()
      return
    }
    commit((d) => {
      if (isNew) d.groups.push(group)
      else {
        const gIdx = d.groups.findIndex((x) => x.id === group.id)
        if (gIdx >= 0) d.groups[gIdx] = group
      }
    })
  }

  async function deleteGroupAction(groupId: string): Promise<void> {
    if (authModeRef.current === 'users') {
      const res = await inSession(() => deleteGroupApi(groupId))
      const next = structuredClone(state.current)
      next.rev = continuousRev(res.rev)
      next.groups = next.groups.filter((g) => g.id !== groupId)
      next.songs = next.songs.filter((s) => s.groupId !== groupId)
      show(next)
      if (rawSong?.groupId === groupId) choose(next.songs[0]?.id || '')
      return
    }
    let nextId = ''
    commit((d) => {
      d.groups = d.groups.filter((g) => g.id !== groupId)
      d.songs = d.songs.filter((s) => s.groupId !== groupId)
      nextId = d.songs[0]?.id || ''
    })
    if (rawSong?.groupId === groupId) choose(nextId)
  }

  async function deleteSongAction(songId: string): Promise<string> {
    if (authModeRef.current === 'users' && userRef.current?.role === 'group_admin') {
      if (stale() || blocked.current || deleting.current.size) throw Error('操作进行中，请稍后再试')
      if (saving.current && !(await saving.current)) throw Error('请先保存当前修改')
      if (stale() || blocked.current) throw Error('操作已取消')
      deleting.current.add(songId)
      clearTimeout(timer.current)
      try {
        const res = await conditionalWrite(songId, rev => deleteSongScoped(songId, rev), true)
        if (stale()) return ''
        dirtySongIds.current.delete(songId)
        const without = (db: WorkbenchDB) => db.songs.filter(s => s.id !== songId)
        baseline.current = { ...baseline.current, songs: without(baseline.current) }
        const next = { ...state.current, rev: continuousRev(res.rev), songs: without(state.current) }
        show(next)
        const nextId = next.songs[0]?.id || ''
        if (songId === rawSong?.id) choose(nextId)
        return nextId
      } catch (err) {
        if (err instanceof ConflictError || err instanceof AdminRequired) saveFailure(err)
        throw err
      } finally {
        deleting.current.delete(songId)
        if (!stale() && !blocked.current && pending.current) timer.current = window.setTimeout(flush, 400)
      }
    }
    let nextId = ''
    commit((d) => {
      d.songs = d.songs.filter((x) => x.id !== songId)
      nextId = d.songs[0]?.id || ''
    })
    if (songId === rawSong?.id) choose(nextId)
    return nextId
  }

  async function reorderLibraryAction(payload: {
    groupIds?: string[]
    songOrderByGroup?: Record<string, string[]>
  }): Promise<void> {
    // Optimistically update local state.
    const prev = state.current
    const next = structuredClone(prev)
    if (payload.groupIds) {
      const byId = new Map(next.groups.map((g) => [g.id, g]))
      const ordered: GroupPreset[] = []
      for (const gid of payload.groupIds) {
        const g = byId.get(gid)
        if (g) {
          ordered.push(g)
          byId.delete(gid)
        }
      }
      for (const g of byId.values()) ordered.push(g)
      next.groups = ordered
    }
    if (payload.songOrderByGroup) {
      for (const [gid, songIds] of Object.entries(payload.songOrderByGroup)) {
        const orderMap = new Map(songIds.map((sid, i) => [sid, i]))
        for (const s of next.songs) {
          if (s.groupId === gid && orderMap.has(s.id)) s.order = orderMap.get(s.id)!
        }
      }
    }
    show(next)
    if (authModeRef.current === 'users') {
      try {
        const res = await inSession(() => saveLibraryOrderApi(payload))
        applyServerRev(res.rev)
        const orders = new Map<string, number>()
        for (const ids of Object.values(payload.songOrderByGroup ?? {})) {
          ids.forEach((id, order) => orders.set(id, order))
        }
        confirmSongs(s => orders.has(s.id) ? { ...s, order: orders.get(s.id) } : s)
      } catch (err) {
        if (!stale() && state.current === next) show(prev)
        throw err
      }
    } else {
      try {
        const res = await inSession(() => saveLibraryOrderApi(payload))
        applyServerRev(res.rev)
        cacheLocalUpdate()
      } catch {
        commit((d) => {
          d.groups = next.groups
          const orders = new Map(next.songs.map((s) => [s.id, s.order]))
          d.songs.forEach((s) => {
            if (orders.has(s.id)) s.order = orders.get(s.id)
          })
        })
      }
    }
  }

  function applyAudioTracks(songId: string, audioTracks: AudioTrack[], rev?: number, songUpdatedAt?: string) {
    if (stale()) return
    const next = structuredClone(state.current)
    next.rev = continuousRev(rev)
    const s = next.songs.find((x) => x.id === songId)
    if (s) s.audioTracks = audioTracks
    confirmSongs(base => base.id === songId ? { ...base, audioTracks, updatedAt: songUpdatedAt ?? base.updatedAt } : base)
    show(next)
    cacheLocalUpdate()
  }

  function applyGroupLlmStatus(groupId: string, llm: GroupPreset['llm']) {
    if (stale()) return
    const next = structuredClone(state.current)
    const g = next.groups.find((x) => x.id === groupId)
    if (g) g.llm = llm
    show(next)
  }

  return {
    db,
    song: viewSong,
    rawSong,
    ready,
    error,
    authMode,
    currentUser,
    isLocal,
    isSuperAdmin,
    isGroupAdmin,
    isReviewer,
    isMember,
    isReadOnlyMember,
    useWholeDbSync,
    canEditFull,
    canEditAssignOnly,
    canEditAssign,
    canViewAssignHistory,
    canManageAssignHistory,
    canEditLight,
    canReview,
    canManageAudio,
    canManageUsers,
    canReorderGroups,
    canReorderSongs,
    canManageSettings,
    viewAssignVersionId,
    setViewAssignVersionId,
    isPreviewVersion,
    memberDraft,
    updateMemberDraftAssignments,
    setMemberDraftNote,
    undoMemberDraft,
    discardMemberDraftAction,
    saveMemberDraftAction,
    applySongFromServer,
    shareExpired,
    mergeSharedComment,
    status,
    login,
    load,
    loginWithPassword,
    logout,
    loggingOut,
    signingOut,
    conflictDetail,
    refreshFromServer,
    conflict,
    keepServer,
    recovering,
    clearHistory,
    choose,
    change,
    paintSong,
    commit,
    flush,
    undo,
    canUndo: canEditFull && !!rawSong && past.current.at(-1)?.song.id === rawSong.id,
    canRedo: canEditFull && !!rawSong && future.current.at(-1)?.song.id === rawSong.id,
    saveCommentAction,
    updateCommentAction,
    deleteCommentAction,
    patchReviewerEditsAction,
    saveGroupAction,
    deleteGroupAction,
    deleteSongAction,
    reorderLibraryAction,
    applyAudioTracks,
    applyGroupLlmStatus,
  }
}

import { useEffect, useRef, useState } from 'react'
import type { CustomDictEntry, ReviewComment, Song, WorkbenchDB } from '../types'
import {
  AdminRequired,
  ShareExpired,
  serverLibrary,
  serverRevision,
  setAdminToken,
  cacheDB,
  fetchDB,
  fetchSharedSong,
  persistDB,
  type Incoming,
} from './api'
import { now, uid } from './song'
import { prepareSongImport } from './backup'

type DictChange = { surface: string; before?: CustomDictEntry; after?: CustomDictEntry }
type HistoryEntry = { song: Song; dict: DictChange[] }

const sameEntry = (a?: CustomDictEntry, b?: CustomDictEntry) =>
  a?.surface === b?.surface && a?.reading === b?.reading && a?.note === b?.note

function comparable(db: WorkbenchDB) {
  const { songs, groups, customDict, settings } = db
  const { hasApiKey: _, hasStoredKey: __, storedEndpointMatches: ___, clearApiKey: ____, ...llm } = settings.llm
  return JSON.stringify({
    songs: songs.map(({ shareToken: _, ...song }) => song),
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
  const [shareExpired, setShareExpired] = useState(false)
  const shareSeq = useRef(0)
  const uncertain = useRef<WorkbenchDB | null>(null)
  const known = useRef(new Set<string>())
  const pending = useRef(false)
  const saving = useRef<Promise<boolean> | null>(null)
  const timer = useRef<number>(undefined)
  const [status, renderStatus] = useState('已保存')
  const statusRef = useRef(status)
  const [login, requireLogin] = useState(false)
  const [conflict, setConflict] = useState<WorkbenchDB>()
  const blocked = useRef(false)
  const [, historyChanged] = useState(0)
  function setStatus(value: string) {
    statusRef.current = value
    renderStatus(value)
  }
  function pause(local: WorkbenchDB) {
    blocked.current = true
    pending.current = false
    uncertain.current = null
    clearTimeout(timer.current)
    setStatus('版本冲突')
    setConflict(local)
  }
  const [recovering, setRecovering] = useState(false)
  async function keepServer(copyId?: string) {
    if (!conflict || recovering) return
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
    } catch {
      window.alert('无法读取服务器版本，请检查连接和管理员令牌。')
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
  const song = db.songs.find((s) => s.id === id) || db.songs[0]
  const activeSong = (data: WorkbenchDB) => data.songs.find(s => s.id === selected.current) || data.songs[0]
  function show(data: WorkbenchDB) {
    state.current = data
    render(data)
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
  async function flush(): Promise<boolean> {
    if (share !== null) return true
    if (blocked.current) return false
    clearTimeout(timer.current)
    if (saving.current) return saving.current
    saving.current = (async () => {
      if (!pending.current && statusRef.current.includes('重试')) {
        try {
          const fresh = await fetchDB()
          if (!fresh.backendOnline) return false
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
        } catch {
          return false
        }
      }
      while (pending.current) {
        pending.current = false
        // Retry the same uncertain PUT before attempting newer edits at its old revision.
        const snapshot = uncertain.current ?? state.current
        let result = await persistDB(snapshot, [...known.current])
        let reconciled: WorkbenchDB | undefined
        if (result === 'conflict' && uncertain.current) {
          try {
            const fresh = await serverLibrary()
            if (fresh.rev !== undefined && comparable(fresh) === comparable(snapshot) &&
                (!snapshot.settings.llm.clearApiKey || !fresh.settings.llm.hasStoredKey)) {
              const { hasApiKey = false, hasStoredKey = false, storedEndpointMatches = false } = fresh.settings.llm
              result = { rev: fresh.rev, added: [], hasApiKey, hasStoredKey, storedEndpointMatches }
              reconciled = fresh
            }
          } catch {}
        }
        if (result === 'conflict') {
          pause(state.current)
          return false
        }
        if (!result || result === 'error') {
          if (!result) uncertain.current = snapshot
          pending.current = true
          const cached = cacheDB(state.current, [...known.current])
          setStatus(!cached ? '保存失败 · 重试' : result === 'error' ? '服务器错误 · 重试' : '仅本地 · 重试')
          return false
        }
        uncertain.current = null
        const editedSinceSnapshot = state.current !== snapshot
        if (editedSinceSnapshot) pending.current = true
        const next = { ...(reconciled && !editedSinceSnapshot ? reconciled : state.current), rev: result.rev }
        if (reconciled && editedSinceSnapshot) {
          const tokens = new Map(reconciled.songs.map(s => [s.id, s.shareToken]))
          next.songs = next.songs.map(s => tokens.has(s.id) ? { ...s, shareToken: tokens.get(s.id) } : s)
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
        if (pending.current) cacheDB(state.current, [...known.current])
      }
      cacheDB(state.current)
      setStatus('已保存')
      return true
    })()
    try {
      return await saving.current
    } finally {
      saving.current = null
    }
  }
  function commit(fn: (draft: WorkbenchDB) => void) {
    if (blocked.current) return
    const data = structuredClone(state.current)
    const songs = data.songs
    fn(data)
    if (songs !== data.songs) {
      const tokens = new Map(state.current.songs.map(s => [s.id, s.shareToken]))
      data.songs = data.songs.map(s => {
        const token = tokens.get(s.id)
        if (token) return { ...s, shareToken: token }
        const { shareToken: _, ...rest } = s
        return rest
      })
    }
    const llm = data.settings.llm
    if (llm.endpoint !== state.current.settings.llm.endpoint || llm.clearApiKey) {
      llm.hasApiKey = false
      llm.storedEndpointMatches = false
    }
    if (share !== null) shareSeq.current++
    show(data)
    if (share !== null) return
    knownIds(data).forEach((k) => known.current.add(k))
    pending.current = true
    setStatus('保存中…')
    cacheDB(data, [...known.current])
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
      } else {
        const { db, backendOnline, pending: retry, conflict: stale } = await fetchDB()
        known.current = new Set(retry || knownIds(db))
        show(db)
        if (!backendOnline) setStatus('仅本地 · 重试')
        if (stale) pause(stale)
        if (retry) {
          pending.current = true
          void flush()
        }
      }
      requireLogin(false)
      setReady(true)
    } catch (e) {
      if (e instanceof AdminRequired) {
        requireLogin(true)
        if (token) setError('管理员令牌无效')
        return
      }
      setError((e as Error).message)
    }
  }
  useEffect(() => {
    void load()
    const leave = (e: BeforeUnloadEvent) => {
      if (pending.current || saving.current || blocked.current) {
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
      if (document.hidden || blocked.current) return
      if (share !== null) {
        await refreshShare(share)
        return
      }
      if (pending.current || saving.current || statusRef.current.includes('重试')) {
        await flush()
        return
      }
      const base = state.current
      const stable = () => state.current === base && !pending.current && !saving.current && !blocked.current
      try {
        const rev = await serverRevision()
        if (!stable()) return
        if (rev !== base.rev) {
          // Don't replace the model under a form or an active inline editor.
          const editing = () => document.querySelector('dialog[open], input:focus, textarea:focus, [contenteditable]:focus')
          if (editing()) return
          const fresh = await serverLibrary()
          if (!stable() || editing()) return
          known.current = new Set(knownIds(fresh))
          clearHistory()
          show(fresh)
          cacheDB(fresh)
          return
        }
        if (!song?.shareToken) return
        const refreshed = await fetchSharedSong(song.shareToken)
        if (!stable()) return
        merge(refreshed.comments.map((comment) => ({ songId: song.id, comment })))
      } catch {}
    }
    const interval = setInterval(sync, 20000)
    window.addEventListener('focus', sync)
    return () => {
      clearInterval(interval)
      window.removeEventListener('focus', sync)
    }
  }, [ready, song?.id, song?.shareToken])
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
    clearHistory()
    selected.current = value
    setId(value)
  }
  function change(fn: (song: Song, db: WorkbenchDB) => void, group?: string) {
    if (share !== null || !song || epoch !== historyEpoch.current || song.id !== activeSong(state.current)?.id) return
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
  function undo(redo = false) {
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
      // Song history does not roll back other reviewers or library settings.
      d.songs[idx] = {
        ...entry.song,
        comments: d.songs[idx].comments,
        shareToken: current.shareToken,
        updatedAt: now(),
      }
      stack.pop()
      last.current = ''
      target.push(inverse)
    })
  }
  return {
    db,
    song,
    ready,
    error,
    shareExpired,
    mergeSharedComment,
    status,
    login,
    load,
    conflict,
    keepServer,
    recovering,
    clearHistory,
    choose,
    change,
    commit,
    flush,
    undo,
    canUndo: !!song && past.current.at(-1)?.song.id === song.id,
    canRedo: !!song && future.current.at(-1)?.song.id === song.id,
  }
}

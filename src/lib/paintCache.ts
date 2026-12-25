import type { Song, WorkbenchDB } from '../types'

type Snapshot = { db: WorkbenchDB; pending?: string[] }
type Journal = { rev?: number; ids: string[]; pending: string[] }

const pendingKey = 'lyric_workbench_local_db_v1_pending'
const journalKey = pendingKey + '_paint'
const songKey = (id: string) => journalKey + ':' + id

// Retain this tab's already serialized, sanitized snapshot. The shared copy can
// be replaced by another tab even before the first stroke.
let prepared: string | undefined
let invalid = false
const missed = new Set<string>()

// Keep the last recoverable journal intact, but do not append to it after a
// failed full write: unrelated edits may no longer match its baseline.
export function invalidatePaint(): void {
  invalid = true
}

function readJournal(): Journal | undefined {
  const raw = sessionStorage.getItem(journalKey)
  if (!raw) return
  const data: Journal = JSON.parse(raw)
  if (!Array.isArray(data.ids) || !data.ids.length || !data.ids.every(id => typeof id === 'string') ||
      !Array.isArray(data.pending) || !data.pending.every(id => typeof id === 'string')) return
  return data
}

export function clearPaint(serialized?: string): void {
  prepared = serialized
  invalid = false
  missed.clear()
  try {
    // Remove by prefix even if the index is corrupt or a write was interrupted.
    // Storage.key() order may change when removing a key, so enumerate first.
    sessionStorage.removeItem(journalKey)
    const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i))
    for (const key of keys) if (key?.startsWith(songKey(''))) sessionStorage.removeItem(key)
    // A normal full cache write has already replaced or removed this slot.
    if (!serialized) sessionStorage.removeItem(pendingKey)
  } catch { /* Web storage can be disabled. */ }
}

// An offline legacy load may not have passed through cacheDB this session.
function fallback(db: WorkbenchDB) {
  return JSON.stringify({ db }, (key, value) => {
    if (key === 'shareToken') return undefined
    return key === 'apiKey' ? '' : value
  })
}

export function cachePaint(db: WorkbenchDB, song: Song, pending: string[]): boolean {
  if (invalid) return false
  if (writePaint(db, song, pending)) missed.delete(song.id)
  else missed.add(song.id)
  return missed.size === 0
}

function writePaint(db: WorkbenchDB, song: Song, pending: string[]): boolean {
  try {
    const current = readJournal()
    if (current && current.rev !== db.rev) return false
    const { shareToken: _, ...safe } = song
    const value = JSON.stringify(safe)
    const key = songKey(song.id)
    const known = current?.ids.includes(song.id)
    const ids = current?.ids ?? []
    const next = { rev: db.rev, ids: known ? ids : [...ids, song.id], pending }
    if (current && known && current.pending.length === pending.length && current.pending.every((id, i) => id === pending[i])) {
      // The common drag path is just one atomic replacement of the target song.
      sessionStorage.setItem(key, value)
      return true
    }

    // Pin a clean base in the same slot used for full drafts, never beside one.
    // Without a pending field this is not a replayable draft on its own.
    const pin = !current && !sessionStorage.getItem(pendingKey)
    if (pin) sessionStorage.setItem(pendingKey, prepared ?? fallback(db))
    const previous = known ? sessionStorage.getItem(key) : null
    try {
      sessionStorage.setItem(key, value)
      sessionStorage.setItem(journalKey, JSON.stringify(next))
    } catch {
      // Do not strand an unindexed song or sacrifice the previous recoverable edit.
      if (previous === null) sessionStorage.removeItem(key)
      else sessionStorage.setItem(key, previous)
      if (pin) sessionStorage.removeItem(pendingKey)
      return false
    }
    return true
  } catch {
    return false
  }
}

export function restorePaint(base: Snapshot | undefined): Snapshot | undefined {
  try {
    const journal = readJournal()
    if (!journal) {
      // Legacy/offline loads bypass cacheDB. Do any one-time serialization here,
      // not on the first pointer event. A pending snapshot is already private.
      prepared = base && !base.pending ? fallback(base.db) : undefined
      return base
    }
    // Always recover at the original revision. fetchDB compares it with the
    // server and handles conflicts rather than replaying onto a newer library.
    const pinned: Snapshot = base?.pending ? base : JSON.parse(sessionStorage.getItem(pendingKey) || 'null')
    if (!pinned?.db || pinned.db.rev !== journal.rev) return base
    const songs = pinned.db.songs.slice()
    for (const id of journal.ids) {
      const index = songs.findIndex(song => song.id === id)
      const delta: Song = JSON.parse(sessionStorage.getItem(songKey(id)) || 'null')
      if (index < 0 || delta?.id !== id || !Array.isArray(delta.sections) || !Array.isArray(delta.comments)) return base
      songs[index] = delta
    }
    return { db: { ...pinned.db, songs }, pending: journal.pending }
  } catch {
    return base
  }
}

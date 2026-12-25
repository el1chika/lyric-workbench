import type {
  AssignHistorySnapshot,
  AudioTrack,
  AuthUser,
  CustomDictEntry,
  GroupPreset,
  LLMSettings,
  MemberBinding,
  ReviewComment,
  Song,
  SongLanguage,
  UserRole,
  VocalMark,
  WorkbenchDB,
} from '../types'
import type { StructureProposal } from './structure'
import { clearPaint, invalidatePaint, restorePaint } from './paintCache.ts'

const FALLBACK_KEY = 'lyric_workbench_local_db_v1'

export type Incoming = { songId: string; comment: ReviewComment }
const pendingKey = FALLBACK_KEY + '_pending'
let adminToken = ''
let expectedUser = ''
export function bindSession(userId: string) {
  expectedUser = userId
}
export class LibraryError extends Error {}
export class AdminRequired extends Error {}
export class ConflictError extends Error {}
export class AssignConflictError extends ConflictError {
  constructor(message: string, public song?: Song, public rev?: number) {
    super(message)
  }
}

export function setAdminToken(value: string) {
  adminToken = value
}

async function adminFetch(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (adminToken) headers.set('Authorization', 'Bearer ' + adminToken)
  if (expectedUser && path !== '/api/auth/me') headers.set('x-workbench-user', expectedUser)
  const res = await fetch(path, { ...init, headers, credentials: 'same-origin', redirect: 'error' })
  if (res.status === 401) {
    const detail = await res.json().catch(() => null)
    throw new AdminRequired(detail?.error || '请输入管理员令牌')
  }
  return res
}

export function clearCachedDB() {
  clearPaint()
  try { sessionStorage.removeItem(pendingKey) } catch {}
  try {
    localStorage.removeItem(FALLBACK_KEY)
    localStorage.removeItem(pendingKey)
  } catch {}
}

export function cacheDB(db: WorkbenchDB, pending?: string[]) {
  let serialized: string | undefined
  try {
    const safe = {
      ...db,
      songs: db.songs.map(({ shareToken: _, ...song }) => song),
      groups: db.groups.map(group => group.llm ? { ...group, llm: { ...group.llm, apiKey: '' } } : group),
      settings: { ...db.settings, llm: { ...db.settings.llm, apiKey: '' } },
    }
    serialized = JSON.stringify({ db: safe, pending })
    if (pending !== undefined) {
      // Keep unpublished content and its replay metadata together, in this tab only.
      sessionStorage.setItem(pendingKey, serialized)
    } else {
      localStorage.setItem(FALLBACK_KEY, serialized)
      try { sessionStorage.removeItem(pendingKey) } catch {}
      localStorage.removeItem(pendingKey) // obsolete shared draft metadata
    }
    clearPaint(serialized)
    return true
  } catch {
    // A confirmed save is authoritative even if the shared offline cache is full.
    if (pending === undefined) {
      try { sessionStorage.removeItem(pendingKey) } catch {}
      clearPaint(serialized) // The private journal can still pin this exact base.
    } else invalidatePaint()
    return false
  }
}

function cachedLibrary(): { db: WorkbenchDB; pending?: string[] } | undefined {
  try {
    const draft = JSON.parse(sessionStorage.getItem(pendingKey) || 'null')
    if (draft?.db && Array.isArray(draft.pending)) {
      draft.db.settings.llm.apiKey = ''
      return draft
    }
  } catch {}
  try {
    const parsed = JSON.parse(localStorage.getItem(FALLBACK_KEY) || 'null')
    // Older builds overwrote the shared snapshot with drafts of unknown ownership.
    if (!parsed || parsed.pending !== undefined || localStorage.getItem(pendingKey)) return
    const db = parsed.db || parsed
    db.settings.llm.apiKey = ''
    return { db }
  } catch {
    return
  }
}

export async function fetchAuthMe(): Promise<{ authMode: 'local' | 'users'; user: AuthUser | null }> {
  const res = await adminFetch('/api/auth/me', { cache: 'no-store', signal: AbortSignal.timeout(10000) })
  if (!res.ok) {
    const detail = await res.json().catch(() => null)
    throw new LibraryError(detail?.error || '检查登录状态失败，HTTP ' + res.status)
  }
  const data = await res.json()
  if (data?.authMode !== 'users' && data?.authMode !== 'local') throw new LibraryError('无法确认登录模式')
  return {
    authMode: data.authMode,
    user: data?.user ?? null,
  }
}

export async function loginUser(username: string, password: string): Promise<{ user: AuthUser }> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '登录失败，请检查用户名和密码')
  return { user: data.user as AuthUser }
}

export async function logoutUser(): Promise<void> {
  const res = await adminFetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error('退出登录失败，请重试')
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const res = await adminFetch('/api/auth/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ currentPassword, newPassword }),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '修改密码失败')
}

export async function fetchUsers(): Promise<AuthUser[]> {
  const res = await adminFetch('/api/users', { cache: 'no-store', signal: AbortSignal.timeout(15000) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '读取用户列表失败')
  return Array.isArray(data) ? data : Array.isArray(data.users) ? data.users : []
}

export async function createUser(payload: {
  username: string
  displayName: string
  password: string
  role: UserRole
  groupIds: string[]
  memberBindings?: MemberBinding[]
  canAssignLyrics?: boolean
}): Promise<AuthUser> {
  const res = await adminFetch('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '创建用户失败')
  return (data.user || data) as AuthUser
}

export async function updateUser(
  id: string,
  payload: {
    displayName?: string
    role?: UserRole
    groupIds?: string[]
    memberBindings?: MemberBinding[]
    canAssignLyrics?: boolean
    disabled?: boolean
    password?: string
  }
): Promise<AuthUser> {
  const res = await adminFetch(`/api/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '更新用户失败')
  return (data.user || data) as AuthUser
}

export async function deleteUser(id: string): Promise<void> {
  const res = await adminFetch(`/api/users/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '删除用户失败')
}

function assignApiPath(songId: string) {
  return `/api/songs/${encodeURIComponent(songId)}`
}

async function assignApi<T>(path: string, method: 'GET' | 'PATCH' | 'POST' | 'DELETE', error: string, payload?: object): Promise<T> {
  const res = await adminFetch(path, {
    method,
    signal: AbortSignal.timeout(15000),
    ...(method === 'GET' ? { cache: 'no-store' as const } : {}),
    ...(payload === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 409 && method === 'PATCH') {
    throw new AssignConflictError(data.error || '歌割版本已更新', data.song, data.rev)
  }
  if (!res.ok) throw new Error(data.error || error)
  return data as T
}

export function saveMemberAssignmentsApi(songId: string, payload: {
  versionId?: string
  assignments: Record<string, string[]>
  note?: string
  baseVersionUpdatedAt?: string
  baseAssignmentsHash?: string
  force?: boolean
}) {
  return assignApi<{
    ok: true; rev: number; song: Song; versionId: string; versionName: string
    changedCount: number; snapshot?: AssignHistorySnapshot
  }>(`${assignApiPath(songId)}/member-assignments`, 'PATCH', '保存分词失败', payload)
}

export function fetchAssignHistoryApi(songId: string, versionId?: string) {
  const query = versionId ? `?versionId=${encodeURIComponent(versionId)}` : ''
  return assignApi<{ snapshots: AssignHistorySnapshot[]; canManage: boolean }>(
    `${assignApiPath(songId)}/assign-history${query}`, 'GET', '读取歌割历史失败',
  )
}

export function createAssignSnapshotApi(songId: string, payload: { versionId?: string; label: string }) {
  return assignApi<{ ok: true; snapshot: AssignHistorySnapshot }>(
    `${assignApiPath(songId)}/assign-history/snapshots`, 'POST', '创建歌割快照失败', payload,
  )
}

export function restoreAssignSnapshotApi(songId: string, snapshotId: string, payload: { targetVersionId?: string } = {}) {
  return assignApi<{
    ok: true; rev: number; song: Song; snapshot: AssignHistorySnapshot
    appliedTokens: number; skippedTokens: number; targetVersionId: string; targetVersionName: string
  }>(`${assignApiPath(songId)}/assign-history/${encodeURIComponent(snapshotId)}/restore`, 'POST', '恢复歌割快照失败', payload)
}

export function deleteAssignSnapshotApi(songId: string, snapshotId: string) {
  return assignApi<{ ok: true }>(
    `${assignApiPath(songId)}/assign-history/${encodeURIComponent(snapshotId)}`, 'DELETE', '删除歌割快照失败',
  )
}

export async function serverLibrary(): Promise<WorkbenchDB> {
  const res = await adminFetch('/api/db', { cache: 'no-store', signal: AbortSignal.timeout(30000) })
  if (!res.ok) {
    const detail = await res.json().catch(() => null)
    throw new LibraryError(detail?.error || '读取歌词库失败，HTTP ' + res.status)
  }
  return res.json()
}

export async function serverRevision(): Promise<number> {
  const res = await adminFetch('/api/db/rev', { cache: 'no-store', signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new LibraryError('无法检查服务器版本')
  return (await res.json()).rev
}

export async function fetchDB(cacheOnly = false): Promise<{
  db: WorkbenchDB
  backendOnline: boolean
  pending?: string[]
  conflict?: WorkbenchDB
}> {
  if (cacheOnly) {
    const local = restorePaint(cachedLibrary())
    if (!local) throw new LibraryError('无法确认登录状态，且本地暂无缓存。请检查连接后重试。')
    return { ...local, backendOnline: false }
  }
  let db: WorkbenchDB
  try {
    db = await serverLibrary()
  } catch (e) {
    if (e instanceof AdminRequired || e instanceof LibraryError) throw e
    const local = restorePaint(cachedLibrary())
    if (local) return { ...local, backendOnline: false }
    throw Error('后端服务未启动且本地暂无缓存数据')
  }
  const local = restorePaint(cachedLibrary())
  if (local?.pending) {
    if (local.db.rev === undefined || local.db.rev !== db.rev)
      return { db, backendOnline: true, conflict: local.db }
    // Only replay changes from this exact base. The server checks rev again on PUT.
    return { ...local, backendOnline: true }
  }
  cacheDB(db)
  return { db, backendOnline: true }
}

export async function persistDB(
  db: WorkbenchDB,
  knownComments: string[]
): Promise<{
  rev: number
  added: Incoming[]
  hasApiKey: boolean
  hasStoredKey: boolean
  storedEndpointMatches?: boolean
} | 'conflict' | 'error' | null> {
  try {
    const res = await adminFetch('/api/db', {
      method: 'PUT',
      signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...db, knownComments }),
    })
    if (res.status === 409) return 'conflict'
    return res.ok ? await res.json() : 'error'
  } catch (err) {
    if (err instanceof AdminRequired) throw err
    return null
  }
}

export class MissingBaseline extends ConflictError {}

function checkScopedResponse(res: Response, message?: string) {
  if (res.status === 428) throw new MissingBaseline('请先下载草稿，再刷新页面更新工作台')
  if (res.status === 409) throw new ConflictError(message || '服务器版本已更新')
}

export async function saveSongScoped(
  song: Song,
  knownComments: string[],
  rev: number
): Promise<{ rev: number; song?: Song; added?: Incoming[] }> {
  const res = await adminFetch(`/api/songs/${encodeURIComponent(song.id)}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json', 'x-library-rev': String(rev) },
    body: JSON.stringify({ ...song, knownComments }),
  })
  const data = await res.json().catch(() => ({}))
  checkScopedResponse(res, data.error)
  if (!res.ok) throw new Error(data.error || '保存歌曲失败')
  return data
}

export async function deleteSongScoped(songId: string, rev: number): Promise<{ rev: number; ok: boolean }> {
  const res = await adminFetch(`/api/songs/${encodeURIComponent(songId)}`, {
    method: 'DELETE',
    headers: { 'x-library-rev': String(rev) },
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  checkScopedResponse(res, data.error)
  if (!res.ok) throw new Error(data.error || '删除歌曲失败')
  return data
}

export async function createGroupApi(group: GroupPreset): Promise<{ group: GroupPreset; rev: number }> {
  const res = await adminFetch('/api/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(group),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '创建团体失败')
  return data
}

export async function updateGroupApi(
  group: GroupPreset,
  syncSongs = false
): Promise<{ group: GroupPreset; songs?: Song[]; rev: number }> {
  const res = await adminFetch(`/api/groups/${encodeURIComponent(group.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group, syncSongs }),
    signal: AbortSignal.timeout(20000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '更新团体失败')
  return data
}

export async function deleteGroupApi(groupId: string): Promise<{ ok: boolean; rev: number }> {
  const res = await adminFetch(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '删除团体失败')
  return data
}

export async function saveCustomDictApi(
  customDict: CustomDictEntry[],
  rev: number
): Promise<{ customDict: CustomDictEntry[]; rev: number }> {
  const res = await adminFetch('/api/custom-dict', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-library-rev': String(rev) },
    body: JSON.stringify({ customDict }),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  checkScopedResponse(res, data.error)
  if (!res.ok) throw new Error(data.error || '保存词库失败')
  return data
}

export async function saveLibraryOrderApi(payload: {
  groupIds?: string[]
  songOrderByGroup?: Record<string, string[]>
}): Promise<{ ok: boolean; rev: number }> {
  const res = await adminFetch('/api/library/order', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '保存排序失败')
  return data
}

export async function createCommentApi(
  songId: string,
  comment: ReviewComment
): Promise<{ comment: ReviewComment; rev: number }> {
  const res = await adminFetch(`/api/songs/${encodeURIComponent(songId)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(comment),
    signal: AbortSignal.timeout(20000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '提交批注失败')
  return data
}

export async function updateCommentApi(
  songId: string,
  commentId: string,
  patch: Partial<ReviewComment>
): Promise<{ comment: ReviewComment; rev: number }> {
  const res = await adminFetch(
    `/api/songs/${encodeURIComponent(songId)}/comments/${encodeURIComponent(commentId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(20000),
    }
  )
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '更新批注失败')
  return data
}

export async function deleteCommentApi(
  songId: string,
  commentId: string
): Promise<{ ok: boolean; rev: number; songUpdatedAt?: string }> {
  const res = await adminFetch(
    `/api/songs/${encodeURIComponent(songId)}/comments/${encodeURIComponent(commentId)}`,
    {
      method: 'DELETE',
      signal: AbortSignal.timeout(15000),
    }
  )
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '删除批注失败')
  return data
}

export async function saveReviewerEditsApi(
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
): Promise<{ song: Song; rev: number }> {
  const res = await adminFetch(`/api/songs/${encodeURIComponent(songId)}/reviewer-edits`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '保存审阅修正失败')
  return data
}

export function songAudioUrl(songId: string, trackId: string): string {
  return `/api/songs/${encodeURIComponent(songId)}/audio/${encodeURIComponent(trackId)}`
}

export function uploadSongAudioApi(
  songId: string,
  file: File,
  opts: { label?: string; isDefault?: boolean; onProgress?: (pct: number) => void } = {}
): Promise<{ track: AudioTrack; audioTracks: AudioTrack[]; rev: number; songUpdatedAt?: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api/songs/${encodeURIComponent(songId)}/audio`)
    xhr.withCredentials = true
    xhr.timeout = 180000
    if (adminToken) xhr.setRequestHeader('Authorization', 'Bearer ' + adminToken)
    if (expectedUser) xhr.setRequestHeader('x-workbench-user', expectedUser)
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
    xhr.setRequestHeader('X-Audio-Filename', encodeURIComponent(file.name))
    if (opts.label?.trim()) xhr.setRequestHeader('X-Audio-Label', encodeURIComponent(opts.label.trim()))
    if (opts.isDefault) xhr.setRequestHeader('X-Audio-Default', '1')
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && opts.onProgress) {
        opts.onProgress(Math.round((ev.loaded / ev.total) * 100))
      }
    }
    xhr.onload = () => {
      let data: Record<string, unknown> = {}
      try { data = JSON.parse(xhr.responseText || '{}') } catch {}
      if (xhr.status === 401) {
        reject(new AdminRequired(String(data.error || '请先登录')))
        return
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(String(data.error || `上传失败（HTTP ${xhr.status}）`)))
        return
      }
      resolve(data as { track: AudioTrack; audioTracks: AudioTrack[]; rev: number; songUpdatedAt?: string })
    }
    xhr.onerror = () => reject(new Error('网络错误，音频上传失败'))
    xhr.ontimeout = () => reject(new Error('上传或转码超时，请重试'))
    xhr.send(file)
  })
}

export async function updateSongAudioApi(
  songId: string,
  trackId: string,
  patch: { label?: string; isDefault?: boolean }
): Promise<{ track: AudioTrack; audioTracks: AudioTrack[]; rev: number; songUpdatedAt?: string }> {
  const res = await adminFetch(
    `/api/songs/${encodeURIComponent(songId)}/audio/${encodeURIComponent(trackId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(15000),
    }
  )
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '更新音轨失败')
  return data
}

export async function deleteSongAudioApi(
  songId: string,
  trackId: string
): Promise<{ ok: boolean; audioTracks: AudioTrack[]; rev: number; songUpdatedAt?: string }> {
  const res = await adminFetch(
    `/api/songs/${encodeURIComponent(songId)}/audio/${encodeURIComponent(trackId)}`,
    {
      method: 'DELETE',
      signal: AbortSignal.timeout(15000),
    }
  )
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '删除音轨失败')
  return data
}

export async function tokenizeLines(
  lines: string[],
  customDict: CustomDictEntry[],
  language: SongLanguage = 'ja'
): Promise<Array<Array<{ surface: string; reading?: string; romaji?: string; hasKanji?: boolean }>>> {
  const res = await adminFetch('/api/tokenize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines, customDict, language }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '分词服务不可用' }))
    throw new Error(err.error || '分词失败')
  }
  const data = await res.json()
  return data.lines
}

export async function parseUploadedFile(file: File): Promise<string> {
  // Base64 expands the payload by a third inside the 15 MiB JSON request.
  if (file.size > 11 * 1024 * 1024) throw Error('文件过大，请选择不超过 11 MiB 的文件')
  const buf = await file.arrayBuffer()
  const bytes = new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  const contentBase64 = btoa(binary)
  const res = await adminFetch('/api/parse-file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: file.name, contentBase64 }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '文件解析失败' }))
    throw new Error(err.error || '文件解析失败')
  }
  const data = await res.json()
  return data.text as string
}

export interface LlmSuggestion {
  lineIndex: number
  surface: string
  current?: string
  suggested?: string
  alternatives?: string[]
  reason?: string
}

export async function requestLlmReview(
  lines: string[],
  llm: LLMSettings,
  groupId?: string
): Promise<LlmSuggestion[]> {
  const res = await adminFetch('/api/llm-review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lines, llm, ...(groupId ? { groupId } : {}) }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data.error || 'LLM 复核失败')
  }
  return Array.isArray(data.suggestions) ? data.suggestions : []
}

export interface LlmTestResult {
  ok: boolean
  httpStatus?: number
  durationMs?: number
  model?: string
  resolvedIp?: string
  reply?: string
  phase?: string
  error?: string
}

export interface LlmModelsResult {
  ok: boolean
  models?: string[]
  durationMs?: number
  httpStatus?: number
  resolvedIp?: string
  phase?: string
  error?: string
}

export interface LlmLogEntry {
  id: string
  at: string
  task: 'test' | 'review' | 'structure' | 'models'
  ok: boolean
  phase: string
  httpStatus?: number
  durationMs: number
  model?: string
  resolvedIp?: string
  responseChars?: number
  target?: string
  error?: string
}

export interface LlmKeyStatus {
  hasApiKey: boolean
  hasStoredKey: boolean
  storedEndpointMatches: boolean
  cipher?: string
}

export async function saveLlmKey(
  endpoint: string,
  apiKey: string,
  groupId?: string
): Promise<LlmKeyStatus> {
  const res = await adminFetch('/api/llm-key', {
    method: 'PUT',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint, apiKey, ...(groupId ? { groupId } : {}) }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '保存 API Key 失败')
  return {
    hasApiKey: Boolean(data.hasApiKey),
    hasStoredKey: Boolean(data.hasStoredKey),
    storedEndpointMatches: Boolean(data.storedEndpointMatches),
    cipher: typeof data.cipher === 'string' ? data.cipher : undefined,
  }
}

export async function deleteLlmKey(groupId?: string): Promise<LlmKeyStatus> {
  const query = groupId ? `?groupId=${encodeURIComponent(groupId)}` : ''
  const res = await adminFetch('/api/llm-key' + query, {
    method: 'DELETE',
    signal: AbortSignal.timeout(15000),
    ...(groupId
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ groupId }) }
      : {}),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || '清除 API Key 失败')
  return {
    hasApiKey: Boolean(data.hasApiKey),
    hasStoredKey: Boolean(data.hasStoredKey),
    storedEndpointMatches: Boolean(data.storedEndpointMatches),
  }
}

export async function fetchLlmModels(llm: LLMSettings, groupId?: string): Promise<LlmModelsResult> {
  const res = await adminFetch('/api/llm-models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ llm, ...(groupId ? { groupId } : {}) }),
  })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok && !!data.ok, ...data }
}

export async function testLlmConnection(llm: LLMSettings, groupId?: string): Promise<LlmTestResult> {
  const res = await adminFetch('/api/llm-test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ llm, ...(groupId ? { groupId } : {}) }),
  })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok && !!data.ok, ...data }
}

export async function fetchLlmLogs(): Promise<LlmLogEntry[]> {
  const res = await adminFetch('/api/llm-logs', { cache: 'no-store' })
  if (!res.ok) throw new Error('读取日志失败')
  const data = await res.json()
  return Array.isArray(data.logs) ? data.logs : []
}

export async function clearLlmLogs(): Promise<void> {
  await adminFetch('/api/llm-logs', { method: 'DELETE' })
}

export class StructureError extends Error {
  constructor(message: string, public status?: number, public code?: string) {
    super(message)
    this.name = 'StructureError'
  }
}

export async function requestLlmStructure(payload: {
  lyrics: string
  translation?: string
  mode?: 'auto' | 'llm' | 'rules'
  llm?: LLMSettings
  groupId?: string
}): Promise<StructureProposal> {
  const res = await adminFetch('/api/llm-structure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new StructureError(data.error || '段落整理失败', res.status, typeof data.code === 'string' ? data.code : undefined)
  }
  return data as StructureProposal
}

export function shareUrl(token: string) {
  return `${window.location.origin}/?share=${encodeURIComponent(token)}`
}

export async function updateShare(
  songId: string,
  action: 'status' | 'create' | 'copy' | 'regenerate' | 'revoke',
  expectedToken?: string | null,
): Promise<string | null> {
  const res = await adminFetch(`/api/songs/${encodeURIComponent(songId)}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, expectedToken }),
    signal: AbortSignal.timeout(15000),
  })
  if (res.status === 409) throw new Error('分享状态已变更，请重新打开分享窗口')
  if (res.status === 404) throw new Error('服务器上找不到这首歌，请先保存')
  if (!res.ok) throw new Error('分享操作失败，请重试')
  const { shareToken } = await res.json()
  if (shareToken === null && (action === 'status' || action === 'revoke')) return null
  if (typeof shareToken !== 'string' || !shareToken) throw new Error('分享链接无效')
  return shareToken
}

export async function createShareLink(songId: string): Promise<string> {
  const token = await updateShare(songId, 'create')
  if (!token) throw new Error('生成分享链接失败')
  return shareUrl(token)
}

export class ShareExpired extends Error {}
export async function fetchSharedSong(token: string): Promise<Song> {
  const res = await fetch(`/api/share/${encodeURIComponent(token)}`, {
    credentials: 'same-origin',
    signal: AbortSignal.timeout(15000),
  })
  if (res.status === 404) throw new ShareExpired('分享链接无效或已失效')
  if (!res.ok) throw new Error('读取分享歌曲失败，HTTP ' + res.status)
  const data = await res.json()
  return data.song as Song
}

export async function submitSharedComment(token: string, payload: Record<string, unknown>) {
  const res = await fetch(`/api/share/${encodeURIComponent(token)}/comments`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw Error((await res.json().catch(() => ({}))).error || '提交批注失败')
  return res.json()
}

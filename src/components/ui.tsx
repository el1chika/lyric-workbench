import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { X, Check } from 'lucide-react'
import { formatLrcTime } from '../lib/kana'
import type { MemberDraftView, SaveMemberDraftResult } from '../lib/memberDraft'
import type {
  AudioTrack,
  AuthUser,
  GroupPreset,
  LyricLine,
  ReviewComment,
  Song,
  VocalMark,
  WorkbenchDB,
  WorkspaceMode,
} from '../types'

export type CommentDraft = { lineId: string; quote?: string; edit?: ReviewComment }
export type LoopRange = { start: number; end: number; label?: string; key?: string }
export interface Workspace {
  db: WorkbenchDB
  song: Song
  rawSong: Song
  shared: boolean
  mode: WorkspaceMode
  selected?: LyricLine
  previousLine?: LyricLine
  nextLine?: LyricLine
  stamp: (target?: LyricLine, restamp?: boolean) => void
  stamped: { id: string; seq: number }
  select: (id: string) => void
  jump: (id: string) => void
  audio: RefObject<HTMLAudioElement | null>
  playAt: (sec: number) => void
  loopRange: LoopRange | null
  setLoopRange: (start: number, end: number, label?: string, key?: string) => boolean
  clearLoop: () => void
  playingLine?: string
  notify: (message: string) => void
  compose: (draft: CommentDraft) => void
  change: (fn: (song: Song, db: WorkbenchDB) => void, group?: string) => void
  paintSong: (fn: (song: Song) => void, group: string) => void
  commit: (fn: (db: WorkbenchDB) => void) => void
  openSettings: () => void
  openGroup: (id: string) => void
  openVersions: () => void
  openAssignHistory: () => void
  openAudioTracks: () => void
  openUsers: () => void
  openPassword: () => void
  apiKey: string
  undo: (redo?: boolean) => void
  clearHistory: () => void
  canUndo: boolean
  canRedo: boolean
  // Auth & RBAC capabilities
  authMode: 'local' | 'users'
  currentUser: AuthUser | null
  isSuperAdmin: boolean
  isGroupAdmin: boolean
  isReviewer: boolean
  isMember: boolean
  isReadOnlyMember: boolean
  canEditFull: boolean
  canEditAssignOnly: boolean
  canEditAssign: boolean
  canViewAssignHistory: boolean
  canManageAssignHistory: boolean
  canEditLight: boolean
  canReview: boolean
  canManageAudio: boolean
  canManageUsers: boolean
  canReorderGroups: boolean
  canReorderSongs: (groupId: string) => boolean
  canManageSettings: boolean
  logout: () => Promise<void>
  loggingOut: boolean
  signingOut: boolean
  // Multi-version vocal assignment view
  viewAssignVersionId?: string
  setViewAssignVersionId: (id?: string) => void
  isPreviewVersion: boolean
  memberDraft: MemberDraftView | null
  updateMemberDraftAssignments: (updater: (assignments: Record<string, string[]>) => void, group?: string) => void
  setMemberDraftNote: (note: string) => void
  saveMemberDraftAction: (force?: boolean) => Promise<SaveMemberDraftResult>
  requestMemberDraftSave: () => Promise<void>
  discardMemberDraftAction: () => void
  undoMemberDraft: (redo?: boolean) => void
  // Scoped API actions
  applySongFromServer: (song: Song, rev?: number) => void
  saveCommentAction: (songId: string, comment: ReviewComment) => Promise<ReviewComment>
  updateCommentAction: (songId: string, commentId: string, patch: Partial<ReviewComment>) => Promise<ReviewComment | undefined>
  deleteCommentAction: (songId: string, commentId: string) => Promise<void>
  patchReviewerEditsAction: (
    songId: string,
    payload: {
      tokenEdits?: Array<{ lineId: string; tokenId: string; reading?: string; romaji?: string; marks?: VocalMark[] }>
      lineTimestamps?: Array<{ lineId: string; timestamp: number | null }>
    }
  ) => Promise<void>
  saveGroupAction: (group: GroupPreset, isNew: boolean, syncSongs?: boolean) => Promise<void>
  deleteGroupAction: (groupId: string) => Promise<void>
  deleteSongAction: (songId: string) => Promise<string>
  reorderLibraryAction: (payload: { groupIds?: string[]; songOrderByGroup?: Record<string, string[]> }) => Promise<void>
  applyAudioTracks: (songId: string, audioTracks: AudioTrack[], rev?: number, songUpdatedAt?: string) => void
  applyGroupLlmStatus: (groupId: string, llm: GroupPreset['llm']) => void
}
export const Studio = createContext<Workspace>(null!)
export const useStudio = () => useContext(Studio)
export function LineMeta({
  line,
  showTime = true,
  stamping = false,
}: {
  line: LyricLine
  showTime?: boolean
  stamping?: boolean
}) {
  const { selected, playingLine, mode, stamped, select, playAt } = useStudio()
  const time = line.timestamp === undefined ? '' : formatLrcTime(line.timestamp).slice(1, -1)
  const isStamped = stamped.id === line.id
  return (
    <div className="lineNo">
      <span className="lineCode">{line.code}</span>
      {showTime && time && (
        <span
          key={isStamped ? 's-' + stamped.seq : 'idle'}
          className={isStamped ? 'timeBadge stamped' : 'timeBadge'}
        >
          {mode === 'edit' ? (
            <button
              title="从此处播放"
              onClick={(e) => {
                e.stopPropagation()
                select(line.id)
                playAt(line.timestamp!)
              }}
            >
              {time}
            </button>
          ) : (
            time
          )}
        </span>
      )}
      {selected?.id === line.id && (
        <span className="lineTag targetTag">{stamping ? '待打点' : '已选中'}</span>
      )}
      {playingLine === line.id && (
        <span className="lineTag playTag">
          <i />
          播放中
        </span>
      )}
    </div>
  )
}
const ModalBusyContext = createContext<((delta: number) => void) | null>(null)
export function Modal({
  title,
  children,
  close,
  wide = false,
  compact = false,
  busy = false,
}: {
  title: string
  children: ReactNode
  close: () => void
  wide?: boolean
  compact?: boolean
  busy?: boolean
}) {
  // A dialog opened with showModal() does not inherit inert from its ancestors.
  const { signingOut } = useStudio()
  const ref = useRef<HTMLDialogElement>(null)
  const busyCountRef = useRef(0)
  const [busyCount, setBusyCount] = useState(0)
  const busyPropRef = useRef(busy)
  useLayoutEffect(() => {
    busyPropRef.current = busy
  }, [busy])
  const adjustBusy = useCallback((delta: number) => {
    busyCountRef.current = Math.max(0, busyCountRef.current + delta)
    setBusyCount(busyCountRef.current)
  }, [])
  const isBusy = busy || busyCount > 0
  const checkBusy = () => busyPropRef.current || busyCountRef.current > 0
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <ModalBusyContext.Provider value={adjustBusy}>
      <dialog
        ref={ref}
        className={wide ? 'wide' : compact ? 'compact' : ''}
        aria-label={title}
        inert={signingOut}
        onCancel={(e) => {
          e.preventDefault()
          if (!signingOut && !checkBusy()) close()
        }}
      >
        <div>
          <header>
            <h2>{title}</h2>
            <button title="关闭" disabled={isBusy} onClick={() => !checkBusy() && close()}>
              <X />
            </button>
          </header>
          {children}
        </div>
      </dialog>
    </ModalBusyContext.Provider>
  )
}
export function Field({
  label,
  children,
  group = false,
}: {
  label: string
  children: ReactNode
  group?: boolean
}) {
  if (group) {
    return (
      <div className="field" role="group" aria-label={label}>
        <span>{label}</span>
        {children}
      </div>
    )
  }
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  )
}
export function CheckBox({
  label,
  on,
  change,
}: {
  label: string
  on: boolean
  change: (on: boolean) => void
}) {
  return (
    <button type="button" className="check" role="checkbox" aria-checked={on} onClick={() => change(!on)}>
      <span>{on && <Check size={12} />}</span>
      {label}
    </button>
  )
}
export function Actions({
  save,
  close,
  label = '保存',
  disabled = false,
}: {
  save: () => void | Promise<void>
  close: () => void
  label?: string
  disabled?: boolean
}) {
  const adjustModalBusy = useContext(ModalBusyContext)
  const mounted = useRef(true)
  const reportedBusy = useRef(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (reportedBusy.current) {
        reportedBusy.current = false
        adjustModalBusy?.(-1)
      }
    }
  }, [adjustModalBusy])
  return (
    <>
      {err && (
        <p className="error" role="alert">
          {err}
        </p>
      )}
      <footer>
        <button className="border" disabled={busy} onClick={close}>
          取消
        </button>
        <button
          className="primary"
          disabled={disabled || busy}
          onClick={async () => {
            if (reportedBusy.current || disabled || busy) return
            reportedBusy.current = true
            adjustModalBusy?.(1)
            setBusy(true)
            setErr('')
            try {
              await save()
            } catch (e) {
              if (mounted.current) setErr((e as Error).message)
            } finally {
              if (reportedBusy.current) {
                reportedBusy.current = false
                adjustModalBusy?.(-1)
              }
              if (mounted.current) setBusy(false)
            }
          }}
        >
          {busy ? '处理中…' : label}
        </button>
      </footer>
    </>
  )
}
export async function copyText(value: string, notify: Workspace['notify']) {
  try {
    await navigator.clipboard.writeText(value)
    notify('已复制到剪贴板')
  } catch {
    window.prompt('请手动复制', value)
  }
}
export function Search({
  value,
  change,
  placeholder,
}: {
  value: string
  change: (v: string) => void
  placeholder: string
}) {
  return (
    <input
      type="search"
      placeholder={placeholder}
      aria-label={placeholder}
      value={value}
      onChange={(e) => change(e.target.value)}
    />
  )
}
// Attach once and invoke the current handler, including after audio time updates.
export function useWindowKey(handler: (e: KeyboardEvent) => void) {
  const current = useRef(handler)
  useLayoutEffect(() => {
    current.current = handler
  }, [handler])
  useEffect(() => {
    const listener = (e: KeyboardEvent) => current.current(e)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])
}
export function selectedQuote(row: Element | null) {
  const sel = window.getSelection()
  const lyric = row?.querySelector('.lyric')
  if (
    !lyric ||
    !sel?.rangeCount ||
    sel.isCollapsed ||
    !lyric.contains(sel.anchorNode) ||
    !lyric.contains(sel.focusNode)
  )
    return
  const range = sel.getRangeAt(0)
  if (range.commonAncestorContainer.parentElement?.closest('rt,sup')) return
  const fragment = range.cloneContents()
  fragment.querySelectorAll('rt,sup').forEach((el) => el.remove())
  return fragment.textContent?.trim() || undefined
}
export function editable(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('input,textarea,select,[contenteditable],dialog')
}

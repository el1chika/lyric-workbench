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
export type ToastTone = 'info' | 'success' | 'error'
export type ToastAction = { label: string; onClick: () => void }
export type ToastOptions = { tone?: ToastTone; action?: ToastAction; duration?: number }
export type ToastState = { id: number; message: string; tone: ToastTone; action?: ToastAction }
export interface ConfirmChoice {
  label: string
  value: string
  variant?: 'primary' | 'danger' | 'border'
}
export interface Workspace {
  db: WorkbenchDB
  song: Song
  rawSong: Song
  shared: boolean
  mode: WorkspaceMode
  selected?: LyricLine
  previousLine?: LyricLine
  nextLine?: LyricLine
  boothStamping: boolean
  canStampNow: boolean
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
  notify: (message: string, options?: ToastOptions) => void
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
  const { selected, playingLine, mode, shared, stamped, select, playAt } = useStudio()
  const time = line.timestamp === undefined ? '' : formatLrcTime(line.timestamp).slice(1, -1)
  const isStamped = stamped.id === line.id
  const clickableTime = mode === 'edit' || mode === 'review' || shared
  return (
    <div className="lineNo">
      <span className="lineCode">{line.code}</span>
      {showTime && time && (
        <span
          key={isStamped ? 's-' + stamped.seq : 'idle'}
          className={isStamped ? 'timeBadge stamped' : 'timeBadge'}
        >
          {clickableTime ? (
            <button
              type="button"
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
const ModalCloseContext = createContext<(() => void) | null>(null)
export function ConfirmDialog({
  title,
  message,
  details,
  choices,
  onResolve,
  closeValue = 'cancel',
}: {
  title: string
  message: string
  details?: string[]
  choices: ConfirmChoice[]
  onResolve: (value: string) => void
  closeValue?: string
}) {
  const { signingOut } = useStudio()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    try {
      if (!d.open) d.showModal?.()
    } catch {
      // Ignore in test DOM environments without showModal
    }
    return () => {
      try {
        if (d.open) d.close?.()
      } catch {
        // Ignore in test DOM environments
      }
    }
  }, [])
  return (
    <dialog
      ref={ref}
      className="compact confirmDialog"
      aria-label={title}
      inert={signingOut}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!signingOut) onResolve(closeValue)
      }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button type="button" title="关闭" aria-label="关闭" onClick={() => onResolve(closeValue)}>
            <X />
          </button>
        </header>
        <div className="confirmBody">
          <p>{message}</p>
          {details && details.length > 0 && (
            <ul className="confirmDetails">
              {details.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          )}
        </div>
        <footer className="confirmFooter">
          {choices.map((choice) => (
            <button
              key={choice.value}
              type="button"
              className={
                choice.variant === 'primary'
                  ? 'primary'
                  : choice.variant === 'danger'
                    ? 'dangerBtn'
                    : 'border'
              }
              onClick={() => onResolve(choice.value)}
            >
              {choice.label}
            </button>
          ))}
        </footer>
      </div>
    </dialog>
  )
}
export function ToastBar({
  toast,
  onDismiss,
}: {
  toast: ToastState | null
  onDismiss: (id: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null
    if (!el || !toast) return
    try {
      if (typeof el.showPopover === 'function') {
        if (el.matches?.(':popover-open')) el.hidePopover?.()
        el.showPopover()
      }
    } catch {
      // Fallback to fixed CSS positioning when Popover API is unavailable
    }
    return () => {
      try {
        if (typeof el.hidePopover === 'function' && el.matches?.(':popover-open')) {
          el.hidePopover()
        }
      } catch {
        // Ignore cleanup errors
      }
    }
  }, [toast?.id])
  if (!toast) return null
  const isError = toast.tone === 'error'
  return (
    <div
      ref={ref}
      {...({ popover: 'manual' } as Record<string, string>)}
      className={`toast toast-${toast.tone}${toast.action ? ' toast-interactive' : ''}`}
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
    >
      <span className="toastText">{toast.message}</span>
      {toast.action && (
        <button
          type="button"
          className="toastAction"
          onClick={() => {
            const action = toast.action
            onDismiss(toast.id)
            action?.onClick()
          }}
        >
          {toast.action.label}
        </button>
      )}
      {isError && (
        <button type="button" className="toastClose" aria-label="关闭提示" onClick={() => onDismiss(toast.id)}>
          <X size={14} />
        </button>
      )}
    </div>
  )
}
export function Modal({
  title,
  children,
  close,
  wide = false,
  compact = false,
  busy = false,
  dirty = false,
  confirmCloseMessage = '当前有未保存的修改，关闭后将丢失。确定要放弃修改并关闭吗？',
}: {
  title: string
  children: ReactNode
  close: () => void
  wide?: boolean
  compact?: boolean
  busy?: boolean
  dirty?: boolean
  confirmCloseMessage?: string
}) {
  // A dialog opened with showModal() does not inherit inert from its ancestors.
  const { signingOut } = useStudio()
  const ref = useRef<HTMLDialogElement>(null)
  const busyCountRef = useRef(0)
  const [busyCount, setBusyCount] = useState(0)
  const [confirmingClose, setConfirmingClose] = useState(false)
  const busyPropRef = useRef(busy)
  const dirtyRef = useRef(dirty)
  useLayoutEffect(() => {
    busyPropRef.current = busy
  }, [busy])
  useLayoutEffect(() => {
    dirtyRef.current = dirty
  }, [dirty])
  const adjustBusy = useCallback((delta: number) => {
    busyCountRef.current = Math.max(0, busyCountRef.current + delta)
    setBusyCount(busyCountRef.current)
  }, [])
  const isBusy = busy || busyCount > 0
  const checkBusy = () => busyPropRef.current || busyCountRef.current > 0
  const requestClose = useCallback(() => {
    if (signingOut || checkBusy()) return
    if (dirtyRef.current) {
      setConfirmingClose(true)
      return
    }
    close()
  }, [close, signingOut])
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <ModalBusyContext.Provider value={adjustBusy}>
      <ModalCloseContext.Provider value={requestClose}>
        <dialog
          ref={ref}
          className={wide ? 'wide' : compact ? 'compact' : ''}
          aria-label={title}
          inert={signingOut}
          onCancel={(e) => {
            if (e.target !== e.currentTarget) return
            e.preventDefault()
            requestClose()
          }}
        >
          <div>
            <header>
              <h2>{title}</h2>
              <button type="button" title="关闭" aria-label="关闭" disabled={isBusy} onClick={requestClose}>
                <X />
              </button>
            </header>
            {children}
          </div>
          {confirmingClose && (
            <ConfirmDialog
              title="放弃未保存的修改？"
              message={confirmCloseMessage}
              choices={[
                { label: '继续编辑', value: 'stay', variant: 'border' },
                { label: '放弃并关闭', value: 'discard', variant: 'danger' },
              ]}
              closeValue="stay"
              onResolve={(value) => {
                setConfirmingClose(false)
                if (value === 'discard') close()
              }}
            />
          )}
        </dialog>
      </ModalCloseContext.Provider>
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
  const requestModalClose = useContext(ModalCloseContext)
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
        <button type="button" className="border" disabled={busy} onClick={() => (requestModalClose ? requestModalClose() : close())}>
          取消
        </button>
        <button
          type="button"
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

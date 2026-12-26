import {
  PanelLeftOpen,
  ChevronDown,
  CloudCheck,
  CloudOff,
  Link2,
  Mic2,
  NotebookPen,
  FileText,
  MessageSquareText,
  Layers,
  AudioLines,
  History,
  UserRound,
  KeyRound,
  Users,
  LogOut,
  RefreshCw,
  HelpCircle,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { copyText, Modal, useStudio } from './ui'
import type { WorkspaceMode } from '../types'
import type { OpenDialog } from './Modals'
import { shareUrl, updateShare } from '../lib/api'
import { ensureAssignVersions } from '../lib/assignVersions'
import { SONG_LANGUAGE_SHORT } from '../lib/language'
import { now, uid } from '../lib/song'

const tabs = [
  ['edit', '编辑·歌割', NotebookPen],
  ['booth', '提词·练习', Mic2],
  ['review', '后期批阅', MessageSquareText],
  ['sheet', '排版·导出', FileText],
] as const

const ROLE_LABELS = {
  super_admin: '超管',
  group_admin: '团管',
  reviewer: '审阅',
  member: '成员',
} as const

export default function TopBar({
  mode,
  setMode,
  open,
  collapsed,
  collapse,
  status,
  flush,
  openShortcuts,
}: {
  mode: WorkspaceMode
  setMode: (m: WorkspaceMode) => void
  open: OpenDialog
  collapsed: boolean
  collapse: (v: boolean) => void
  status: string
  flush: () => Promise<boolean>
  openShortcuts?: () => void
}) {
  const {
    song,
    rawSong,
    db,
    commit,
    change,
    authMode,
    currentUser,
    canEditFull,
    canEditAssignOnly,
    canViewAssignHistory,
    memberDraft,
    requestMemberDraftSave,
    openAssignHistory,
    canManageAudio,
    canManageUsers,
    viewAssignVersionId,
    setViewAssignVersionId,
    openVersions,
    openAudioTracks,
    openUsers,
    openPassword,
    logout,
    loggingOut,
    notify,
  } = useStudio()
  const [sharing, setSharing] = useState<string>()
  const [token, setToken] = useState<string | null>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const userMenuRef = useRef<HTMLDivElement>(null)
  const userBtnRef = useRef<HTMLButtonElement>(null)
  const userMenuPanelRef = useRef<HTMLDivElement>(null)
  const shareReqRef = useRef(0)
  const songIdRef = useRef(song.id)
  useLayoutEffect(() => {
    songIdRef.current = song.id
  }, [song.id])
  useEffect(() => {
    shareReqRef.current++
    setToken(undefined)
    setMessage('')
    setBusy(false)
    return () => {
      shareReqRef.current++
    }
  }, [song.id])
  useEffect(() => {
    if (!userMenuOpen) return
    const items = () => {
      const panel = userMenuPanelRef.current
      if (!panel || typeof panel.querySelectorAll !== 'function') return []
      return Array.from(panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'))
    }
    items()[0]?.focus?.()
    const onDown = (e: MouseEvent) => {
      if (!userMenuRef.current?.contains?.(e.target as Node)) setUserMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setUserMenuOpen(false)
        userBtnRef.current?.focus?.()
        return
      }
      if (e.key === 'Tab') {
        setUserMenuOpen(false)
        return
      }
      if (!userMenuPanelRef.current?.contains?.(document.activeElement)) return
      const list = items()
      if (!list.length) return
      const idx = list.indexOf(document.activeElement as HTMLButtonElement)
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        list[(idx + 1) % list.length]?.focus?.()
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        list[(idx - 1 + list.length) % list.length]?.focus?.()
      } else if (e.key === 'Home') {
        e.preventDefault()
        e.stopPropagation()
        list[0]?.focus?.()
      } else if (e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        list[list.length - 1]?.focus?.()
      }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [userMenuOpen])

  const group = db.groups.find((g) => g.id === song.groupId)
  const versions = rawSong.assignVersions || []
  const activeVersionId =
    viewAssignVersionId && versions.some((v) => v.id === viewAssignVersionId)
      ? viewAssignVersionId
      : rawSong.activeAssignVersionId || versions[0]?.id || ''
  const activeVersion = versions.find((v) => v.id === activeVersionId)
  const activeVersionLabel = activeVersion
    ? `${activeVersion.name}${activeVersion.id === rawSong.activeAssignVersionId ? '（默认）' : ''}`
    : '默认版本'
  const audioCount = rawSong.audioTracks?.length || 0
  const saveIsError = status.includes('失败') || status.includes('错误') || status.includes('冲突')
  const saveIsSaving = status.includes('正在保存') || status.includes('保存中')
  const saveIsWarn =
    !saveIsError &&
    (saveIsSaving || status.includes('仅本地') || status.includes('重试') || status.includes('不可用'))
  const saveClass = 'save' + (saveIsError ? ' save-error' : saveIsWarn ? ' save-warn' : '')

  async function share(action: 'status' | 'create' | 'copy' | 'regenerate' | 'revoke') {
    if (busy || !canEditFull) return
    if (action === 'regenerate' && !window.confirm('重新生成分享链接？旧链接将立即失效。')) return
    if (action === 'revoke' && !window.confirm('关闭分享？旧链接将立即失效，已有批阅会保留。')) return
    const targetSongId = song.id
    const previousToken = rawSong.shareToken
    const expectedToken = action === 'status' ? undefined : token
    const reqId = ++shareReqRef.current
    const isCurrent = () => reqId === shareReqRef.current && songIdRef.current === targetSongId
    if (action === 'status') {
      setSharing(targetSongId)
      setToken(undefined)
    }
    setBusy(true)
    setMessage('')
    try {
      // An existing link must still be revocable if saving edits is blocked.
      const needsSave = action === 'create' || (action === 'status' && !previousToken)
      if (needsSave && !(await flush())) throw Error('请先连接服务器并保存')
      if (!isCurrent()) return
      const next = await updateShare(targetSongId, action, expectedToken)
      // Keep local song shareToken and comment polling aligned with server truth.
      if ((previousToken ?? null) !== next) {
        commit((d) => {
          const s = d.songs.find((s) => s.id === targetSongId)
          if (!s || (s.shareToken ?? null) === next || s.shareToken !== previousToken) return
          if (next) s.shareToken = next
          else delete s.shareToken
        })
      }
      if (!isCurrent()) return
      setToken(next)
      if (action === 'revoke') setMessage('已关闭分享，旧链接已失效')
      if (action === 'regenerate') setMessage('已生成新链接，旧链接已失效')
      if (next && (action === 'copy' || action === 'create')) {
        await copyText(shareUrl(next), (msg) => {
          if (isCurrent()) setMessage(msg)
        })
      }
    } catch (e) {
      if (!isCurrent()) return
      setToken(undefined)
      setMessage((e as Error).message)
    } finally {
      if (reqId === shareReqRef.current) setBusy(false)
    }
  }

  function handleVersionChange(val: string) {
    if (val === '__manage__') {
      if (!canEditFull) return
      if (versions.length === 0) {
        change((s) => {
          ensureAssignVersions(s, uid)
          s.updatedAt = now()
        })
      }
      openVersions()
      return
    }
    if (!val) {
      setViewAssignVersionId(undefined)
      return
    }
    if (val === rawSong.activeAssignVersionId) {
      setViewAssignVersionId(undefined)
    } else {
      setViewAssignVersionId(val)
      const target = versions.find((v) => v.id === val)
      if (target) notify(`已切换${canEditAssignOnly ? '' : '预览'}歌割版本：${target.name}`)
    }
  }

  const metaLine = [
    group?.name,
    song.language && song.language !== 'ja' ? SONG_LANGUAGE_SHORT[song.language] : undefined,
    song.bpm && song.bpm + ' BPM',
    song.musicalKey,
    song.version,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="top">
      {collapsed && (
        <button className="sidebarToggle" title="展开歌曲库" aria-label="展开歌曲库" onClick={() => collapse(false)}>
          <PanelLeftOpen />
        </button>
      )}
      <div className="identityGroup">
        {canEditFull ? (
          <button
            className="identity"
            aria-label={`编辑歌曲信息：${song.title}`}
            onClick={() => open({ type: 'meta' })}
          >
            <strong>{song.title}</strong>
            <span>
              {metaLine} <ChevronDown />
            </span>
          </button>
        ) : (
          <div className="identity staticIdentity">
            <strong>{song.title}</strong>
            <span>{metaLine}</span>
          </div>
        )}
        {(versions.length > 0 || canEditFull) && (
          <label className="versionPill" title={`歌割版本：${activeVersionLabel}`}>
            <Layers size={13} />
            <select
              aria-label="歌割版本"
              title={activeVersionLabel}
              value={activeVersionId}
              onChange={(e) => handleVersionChange(e.target.value)}
            >
              {versions.length === 0 ? (
                <option value="">默认版本</option>
              ) : (
                versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                    {v.id === rawSong.activeAssignVersionId ? '（默认）' : ''}
                  </option>
                ))
              )}
              {canEditFull && <option value="__manage__">管理歌割版本…</option>}
            </select>
          </label>
        )}
      </div>
      <nav>
        {tabs.map(([key, label, Icon]) => (
          <button
            className={mode === key ? 'current' : ''}
            aria-current={mode === key ? 'page' : undefined}
            key={key}
            onClick={() => setMode(key)}
          >
            <Icon />
            {label}
          </button>
        ))}
      </nav>
      <div className="flex tools">
        {canViewAssignHistory && (
          <button type="button" title="歌割历史" aria-label="歌割历史" className="border" onClick={openAssignHistory}>
            <History />
            <span>歌割历史</span>
          </button>
        )}
        {canEditAssignOnly && !!memberDraft?.dirtyCount && (
          <button
            type="button"
            className="save save-warn"
            title="保存分词草稿"
            aria-label={memberDraft.saving ? '正在保存分词' : `保存分词草稿（${memberDraft.dirtyCount} 处未提交）`}
            disabled={memberDraft.saving}
            onClick={() => void requestMemberDraftSave()}
          >
            {memberDraft.saving ? <RefreshCw className="spin" /> : memberDraft.savedAt ? <CloudCheck /> : <CloudOff />}
            <span>{memberDraft.saving ? '正在保存分词…' : `草稿 · ${memberDraft.dirtyCount} 处未提交`}</span>
          </button>
        )}
        {canEditFull && (
          <button title={status} aria-label={status} className={saveClass} onClick={() => void flush()}>
            {saveIsSaving ? <RefreshCw className="spin" /> : saveIsError || saveIsWarn ? <CloudOff /> : <CloudCheck />}
            <span>{status}</span>
          </button>
        )}
        {canManageAudio && mode !== 'sheet' && (
          <button
            title="管理服务器音轨 Demo"
            aria-label={audioCount > 0 ? `管理服务器音轨 Demo（${audioCount} 条）` : '管理服务器音轨 Demo'}
            className="border"
            onClick={openAudioTracks}
          >
            <AudioLines />
            <span>音轨{audioCount > 0 ? ` (${audioCount})` : ''}</span>
          </button>
        )}
        {canEditFull && (
          <button
            title="管理分享链接"
            aria-label="管理分享链接"
            className="border"
            disabled={busy}
            onClick={() => share('status')}
          >
            <Link2 />
            <span>分享</span>
          </button>
        )}
        {openShortcuts && (
          <button
            type="button"
            className="border shortcutsBtn"
            title="快捷键一览 (?)"
            aria-label="快捷键一览 (?)"
            onClick={openShortcuts}
          >
            <HelpCircle />
          </button>
        )}
        {authMode === 'users' && currentUser && (
          <div className="userMenuWrap" ref={userMenuRef}>
            <button
              ref={userBtnRef}
              type="button"
              className="border userBadgeBtn"
              aria-expanded={userMenuOpen}
              aria-haspopup="menu"
              aria-label={`账号菜单：${currentUser.displayName}（${ROLE_LABELS[currentUser.role]}）`}
              title={`${currentUser.displayName}（${ROLE_LABELS[currentUser.role]}）`}
              onClick={() => setUserMenuOpen((v) => !v)}
            >
              <UserRound size={15} />
              <span className="userDisplay">{currentUser.displayName}</span>
              <b className={'roleChip role-' + currentUser.role}>{ROLE_LABELS[currentUser.role]}</b>
              {canEditAssignOnly && <span className="permChip">可分词</span>}
            </button>
            {userMenuOpen && (
              <div className="userMenu" role="menu" ref={userMenuPanelRef}>
                <div className="userMenuHead">
                  <strong>{currentUser.displayName}</strong>
                  <small>@{currentUser.username}</small>
                </div>
                {canManageUsers && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    onClick={() => {
                      setUserMenuOpen(false)
                      openUsers()
                    }}
                  >
                    <Users size={15} />
                    用户管理
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => {
                    setUserMenuOpen(false)
                    openPassword()
                  }}
                >
                  <KeyRound size={15} />
                  修改密码
                </button>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="danger"
                  disabled={loggingOut}
                  onClick={() => {
                    setUserMenuOpen(false)
                    void logout()
                  }}
                >
                  <LogOut size={15} />
                  退出登录
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      {sharing === song.id && (
        <Modal
          title="分享批阅链接"
          busy={busy}
          close={() => {
            if (!busy) {
              shareReqRef.current++
              setSharing(undefined)
            }
          }}
        >
          <strong>{song.title}</strong>
          {token !== undefined && (
            <span>{token ? '分享已开启' : '分享已关闭'} · 拿到有效链接的人可以查看歌词并提交批阅（不包含定向私密意见与服务器音频）。</span>
          )}
          {token && (
            <input aria-label="分享链接" readOnly value={shareUrl(token)} onFocus={(e) => e.target.select()} />
          )}
          {(busy || message) && <span role="status">{busy ? '处理中…' : message}</span>}
          <footer style={{ flexWrap: 'wrap' }}>
            {token ? (
              <>
                <button className="danger" disabled={busy} onClick={() => share('revoke')}>关闭分享</button>
                <button className="border" disabled={busy} onClick={() => share('regenerate')}>重新生成</button>
                <button className="primary" disabled={busy} onClick={() => share('copy')}>复制链接</button>
              </>
            ) : token === null ? (
              <button className="primary" disabled={busy} onClick={() => share('create')}>开启分享并复制</button>
            ) : (
              <button disabled={busy} onClick={() => share('status')}>刷新状态</button>
            )}
          </footer>
        </Modal>
      )}
    </div>
  )
}

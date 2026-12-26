import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { exportFullBackup } from './lib/export'
import { Studio, editable, useWindowKey, type CommentDraft, type LoopRange } from './components/ui'
import { loopProblem } from './lib/practice'
import Sidebar from './components/Sidebar'
import TopBar from './components/TopBar'
import AudioBar from './components/AudioBar'
import EditorView from './components/EditorView'
import ReviewView from './components/ReviewView'
import ShareView from './components/ShareView'
import BoothView from './components/BoothView'
import SheetExportView from './components/SheetExportView'
import { WorkbenchModals, type DialogState } from './components/Modals'
import { share, useLibrary } from './lib/useLibrary'
import { findLine, linesOf } from './lib/song'
import { formatLrcTime } from './lib/kana'
import type { LyricLine, Song, WorkspaceMode } from './types'
import { Music2, Plus, PanelLeftOpen, AlertTriangle, LogOut, KeyRound, Users } from 'lucide-react'

const empty: Song = {
  id: '',
  groupId: '',
  title: '',
  members: [],
  sections: [],
  comments: [],
  createdAt: '',
  updatedAt: '',
}

const ROLE_LABELS = {
  super_admin: '超级管理员',
  group_admin: '团体管理员',
  reviewer: '审阅',
  member: '成员',
} as const

function UserLoginScreen({
  onLogin,
  initialError,
}: {
  onLogin: (username: string, password: string) => Promise<void>
  initialError?: string
}) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(initialError || '')
  return (
    <div className="loginPage">
      <form
        className="loginCard"
        onSubmit={async (e) => {
          e.preventDefault()
          if (busy) return
          setBusy(true)
          setErr('')
          try {
            await onLogin(username, password)
          } catch (error) {
            setErr((error as Error).message || '登录失败')
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="loginBrand">
          <img className="logo" src="/workbench.svg" alt="" width={40} height={40} />
          <div>
            <h2>歌词工作台</h2>
            <small>Lyric Workbench · 请登录账号</small>
          </div>
        </div>
        <label className="field">
          <span>用户名</span>
          <input
            required
            autoFocus
            name="username"
            autoComplete="username"
            placeholder="输入用户名"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </label>
        <label className="field">
          <span>密码</span>
          <input
            required
            name="password"
            type="password"
            autoComplete="current-password"
            placeholder="输入密码"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {err && <p className="error" role="alert">{err}</p>}
        <button className="primary loginSubmit" disabled={busy || !username.trim() || !password}>
          {busy ? '登录中…' : '登录'}
        </button>
      </form>
    </div>
  )
}

export default function App() {
  const lib = useLibrary()
  // The library can retain a draft across reauthentication; UI state and credentials must not survive it.
  const session = lib.login ? 'login' : JSON.stringify([lib.authMode, lib.currentUser?.id, lib.currentUser?.role, lib.isReadOnlyMember])
  return <SessionWorkspace key={session} lib={lib} />
}

function SessionWorkspace({ lib }: { lib: ReturnType<typeof useLibrary> }) {
  const { db, ready, error, change, commit, undo, canUndo, canRedo } = lib
  const song = lib.song || empty
  const rawSong = lib.rawSong || empty
  const shared = share !== null
  const [mode, setMode] = useState<WorkspaceMode>(shared || lib.isReadOnlyMember ? 'review' : 'edit')
  const [collapsed, collapse] = useState(() => window.innerWidth <= 1050)
  const [copyId, setCopyId] = useState('')
  const dialogSeq = useRef(0)
  const [dialog, setDialog] = useState<{ id: number; state: DialogState }>()
  function open(state: DialogState) {
    setDialog({ id: ++dialogSeq.current, state })
  }
  function closeDialog(id: number) {
    setDialog((cur) => (cur?.id === id ? undefined : cur))
  }
  const [message, setMessage] = useState('')
  const timeout = useRef<number>(undefined)
  const stampTimer = useRef<number>(undefined)
  // A recovered server snapshot can change endpoint without opening Settings.
  const [credential, setCredential] = useState({ endpoint: '', key: '' })
  const apiKey = credential.endpoint === db.settings.llm.endpoint ? credential.key : ''
  function setKey(key: string, endpoint: string) {
    setCredential({ key, endpoint })
  }
  const [selectedId, select] = useState('')
  const [playingLine, onLine] = useState<string>()
  const audio = useRef<HTMLAudioElement>(null)
  const [loopRange, updateLoop] = useState<LoopRange | null>(null)
  const [boothFiltered, setBoothFiltered] = useState(false)
  useLayoutEffect(() => {
    updateLoop(null)
    onLine(undefined)
  }, [song.id])
  const lines = linesOf(song)
  const index = Math.max(0, lines.findIndex((l) => l.id === selectedId))
  const selected = lines[index]
  const previousLine = lines[index - 1]
  const nextLine = lines[index + 1]
  const [stamped, setStamped] = useState({ id: '', seq: 0 })

  const workspaceTarget = JSON.stringify([lib.currentUser?.id, rawSong.id, lib.memberDraft?.versionId])
  const workspaceTargetRef = useRef(workspaceTarget)
  useLayoutEffect(() => {
    workspaceTargetRef.current = workspaceTarget
    return () => { workspaceTargetRef.current = '' }
  }, [workspaceTarget])

  useLayoutEffect(() => {
    document.title = !lib.login && ready && song.title ? song.title + ' · 歌词工作台' : '歌词工作台 · Lyric Workbench'
  }, [lib.login, ready, song.title])
  useEffect(
    () => () => {
      clearTimeout(timeout.current)
      clearTimeout(stampTimer.current)
    },
    []
  )
  function notify(text: string) {
    clearTimeout(timeout.current)
    setMessage(text)
    timeout.current = window.setTimeout(() => setMessage(''), 3200)
  }
  function choose(id: string) {
    lib.choose(id)
    select('')
    clearTimeout(stampTimer.current)
    setStamped((s) => ({ ...s, id: '' }))
    onLine(undefined)
    if (window.innerWidth <= 1050) collapse(true)
  }
  function clearLoop() {
    updateLoop(null)
  }
  function setLoopRange(start: number, end: number, label?: string, key?: string) {
    const el = audio.current
    const problem = !el?.src ? '请先加载 Demo 音频'
      : !Number.isFinite(el.duration) || el.duration <= 0 ? '请等待音频时长加载完成'
      : loopProblem(start, end, el.duration)
    if (problem) {
      notify(problem)
      return false
    }
    updateLoop(key !== undefined ? { start, end, label, key } : { start, end, label })
    playAt(start)
    return true
  }
  function playAt(sec: number) {
    if (!Number.isFinite(sec) || sec < 0) return notify('时间码无效')
    const el = audio.current
    if (!el?.src) return notify('请先加载 Demo 音频')
    if (Number.isFinite(el.duration) && el.duration > 0 && sec > el.duration) {
      return notify('时间码超出当前音频时长')
    }
    el.currentTime = sec
    void el.play().catch(() => notify('无法播放此音频'))
  }
  function jump(id: string) {
    select(id)
    requestAnimationFrame(() =>
      document.getElementById('row-' + id)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    )
  }
  function stamp(target: LyricLine | undefined = selected, restamp = false) {
    if (shared || !lib.canEditLight || !target) return
    if (mode === 'booth' && boothFiltered) return notify('请先开启打点模式，显示全部歌词后再打点')
    const player = audio.current
    if (!player?.src || !player.readyState) return notify('请先加载 Demo 音频')
    const time = player.currentTime
    if (lib.isReviewer) {
      void lib
        .patchReviewerEditsAction(rawSong.id, {
          lineTimestamps: [{ lineId: target.id, timestamp: time }],
        })
        .catch((err) => notify((err as Error).message || '打点保存失败'))
    } else {
      change((draft) => {
        const line = findLine(draft, target.id)
        if (line) line.timestamp = time
      })
    }
    setStamped((s) => ({ id: target.id, seq: s.seq + 1 }))
    clearTimeout(stampTimer.current)
    stampTimer.current = window.setTimeout(() => {
      setStamped((s) => ({ ...s, id: '' }))
    }, 1350)
    if (restamp) {
      notify('已重打 ' + target.code + ' · ' + formatLrcTime(time).slice(1, -1))
      return
    }
    const next = lines[lines.indexOf(target) + 1]
    if (next) jump(next.id)
    else {
      select(target.id)
      notify(target.code + ' 已打点 · 已到最后一行')
    }
  }
  function compose(draft: CommentDraft) {
    if (!shared && !lib.canReview) return
    open({ type: 'comment', draft })
  }
  async function openAssignHistory() {
    if (!lib.canViewAssignHistory) return
    if (lib.canEditFull && !(await lib.flush())) return notify('请先连接服务器并保存当前修改')
    if (workspaceTargetRef.current === workspaceTarget) open({ type: 'assign-history' })
  }
  async function requestMemberDraftSave() {
    if (!lib.memberDraft?.dirtyCount || lib.memberDraft.saving) return
    try {
      let result = await lib.saveMemberDraftAction()
      if (workspaceTargetRef.current !== workspaceTarget) return
      if ('conflict' in result) {
        const { message, serverSong, serverRev } = result
        if (window.confirm(`${message}\n\n用本地草稿覆盖服务器上的此歌割版本？已移除的词元和成员不会恢复。`)) {
          if (serverSong) lib.applySongFromServer(serverSong, serverRev)
          result = await lib.saveMemberDraftAction(true)
          if (workspaceTargetRef.current !== workspaceTarget) return
          if ('conflict' in result) return notify('歌割仍有冲突，本地草稿已保留')
        } else {
          if (serverSong && window.confirm('放弃本地草稿并查看服务器最新版本？选择取消可保留草稿。')) {
            lib.discardMemberDraftAction()
            lib.applySongFromServer(serverSong, serverRev)
            return notify('已放弃草稿并载入服务器版本')
          }
          return notify('未覆盖服务器版本，本地草稿已保留')
        }
      }
      if (result.ok) notify(`已保存分词 · ${result.changedCount} 处修改`)
    } catch (err) {
      if (workspaceTargetRef.current === workspaceTarget) notify((err as Error).message || '保存分词失败')
    }
  }
  useWindowKey((e) => {
    if (!ready || lib.login || lib.signingOut || lib.conflict || shared || document.querySelector('dialog[open]')) return
    const shortcut = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    if (shortcut && key === 's' && lib.canEditAssignOnly) {
      e.preventDefault()
      if (!e.repeat && lib.memberDraft?.dirtyCount) void requestMemberDraftSave()
      return
    }
    if (editable(e.target)) return
    if (shortcut && ['z', 'y', 's'].includes(key)) {
      if (key === 's') {
        e.preventDefault()
        if (lib.canEditFull) void lib.flush()
      } else if (lib.canEditAssignOnly) {
        e.preventDefault()
        lib.undoMemberDraft(key === 'y' || e.shiftKey)
      } else if (lib.canEditFull && !lib.isPreviewVersion) {
        e.preventDefault()
        undo(e.shiftKey || key === 'y')
      }
    }
    if ((mode === 'edit' || mode === 'booth') && selected && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault()
      const next = lines[lines.indexOf(selected) + (e.key === 'ArrowUp' ? -1 : 1)]
      if (next) jump(next.id)
    }
    if (
      lib.canEditLight &&
      (mode === 'booth' || mode === 'edit') &&
      !e.repeat &&
      !e.isComposing &&
      !e.defaultPrevented &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key.toLowerCase() === 't'
    ) {
      e.preventDefault()
      if (e.shiftKey) {
        if (previousLine) stamp(previousLine, true)
      } else {
        stamp()
      }
    }
  })

  if (lib.login) {
    if (lib.authMode === 'users') {
      return <UserLoginScreen onLogin={lib.loginWithPassword} initialError={error} />
    }
    return (
      <form
        className="empty"
        onSubmit={(e) => {
          e.preventDefault()
          const token = new FormData(e.currentTarget).get('token')
          if (typeof token === 'string') void lib.load(token.trim())
        }}
      >
        <h2>歌词工作台 · 管理员登录</h2>
        <label>
          管理员令牌
          <input required name="token" type="password" autoComplete="off" />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="primary">打开工作台</button>
      </form>
    )
  }
  if (lib.conflict)
    return (
      <div className="empty">
        <h2>本地草稿与服务器版本冲突</h2>
        {lib.authMode === 'users' ? (
          <p>已暂停保存。请先下载草稿，刷新或关闭页面会丢失未保存的修改。</p>
        ) : (
          <p>已暂停保存。继续前会在本机备份整份草稿，服务器上的歌曲和设置将保留。</p>
        )}
        {lib.conflictDetail && <p role="alert">{lib.conflictDetail}</p>}
        {lib.authMode === 'local' && lib.conflict.songs.length > 0 && (
          <div className="flex">
            <select aria-label="选择要保留的本地歌曲" value={copyId} onChange={e => setCopyId(e.target.value)}>
              <option value="">选择本地歌曲</option>
              {lib.conflict.songs.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
            </select>
            <button className="primary" disabled={!copyId || lib.recovering}
              onClick={() => void lib.keepServer(copyId)}>另存为新歌并打开</button>
          </div>
        )}
        <button
          className="border"
          onClick={() => exportFullBackup(lib.conflict!)}
        >
          {lib.authMode === 'users' ? '下载脱敏草稿' : '下载本地草稿'}
        </button>
        <button className="border" disabled={lib.recovering} onClick={() => void lib.keepServer()}>
          {lib.authMode === 'users' ? '放弃全部本地修改并打开服务器版本' : '备份草稿并打开服务器版本'}
        </button>
      </div>
    )
  if (shared && (!ready || !song.id)) {
    if (lib.shareExpired) {
      return (
        <div className="empty">
          <Music2 />
          <h2>分享链接已失效</h2>
          <p>{error || '此分享链接已过期、被重新生成或已关闭，请联系分享人获取新链接。'}</p>
        </div>
      )
    }
    return (
      <div className="empty">
        <Music2 />
        {error || '正在打开分享歌词…'}
        {error && (
          <button className="border" onClick={() => void lib.load()}>
            重试
          </button>
        )}
      </div>
    )
  }
  if (!shared && (error || !ready))
    return (
      <div className="empty">
        <Music2 />
        {error || '正在打开歌词工作台…'}
        {error && (
          <button className="border" onClick={() => location.reload()}>
            重试
          </button>
        )}
      </div>
    )
  const context = {
    db,
    song,
    rawSong,
    shared,
    mode,
    selected,
    previousLine,
    nextLine,
    stamp,
    stamped,
    select,
    jump,
    audio,
    playAt,
    loopRange,
    setLoopRange,
    clearLoop,
    playingLine,
    notify,
    compose,
    change,
    paintSong: lib.paintSong,
    commit,
    apiKey,
    undo,
    clearHistory: lib.clearHistory,
    canUndo,
    canRedo,
    openSettings: () => open({ type: 'settings' }),
    openGroup: (id: string) => open({ type: 'group', id }),
    openVersions: () => open({ type: 'versions' }),
    openAssignHistory: () => void openAssignHistory(),
    openAudioTracks: () => open({ type: 'audio' }),
    openUsers: () => open({ type: 'users' }),
    openPassword: () => open({ type: 'password' }),
    authMode: lib.authMode,
    currentUser: lib.currentUser,
    isSuperAdmin: lib.isSuperAdmin,
    isGroupAdmin: lib.isGroupAdmin,
    isReviewer: lib.isReviewer,
    isMember: lib.isMember,
    isReadOnlyMember: lib.isReadOnlyMember,
    canEditFull: lib.canEditFull,
    canEditAssignOnly: lib.canEditAssignOnly,
    canEditAssign: lib.canEditAssign,
    canViewAssignHistory: lib.canViewAssignHistory,
    canManageAssignHistory: lib.canManageAssignHistory,
    canEditLight: lib.canEditLight,
    canReview: lib.canReview,
    canManageAudio: lib.canManageAudio,
    canManageUsers: lib.canManageUsers,
    canReorderGroups: lib.canReorderGroups,
    canReorderSongs: lib.canReorderSongs,
    canManageSettings: lib.canManageSettings,
    logout: lib.logout,
    loggingOut: lib.loggingOut,
    signingOut: lib.signingOut,
    viewAssignVersionId: lib.viewAssignVersionId,
    setViewAssignVersionId: lib.setViewAssignVersionId,
    isPreviewVersion: lib.isPreviewVersion,
    memberDraft: lib.memberDraft,
    updateMemberDraftAssignments: lib.updateMemberDraftAssignments,
    setMemberDraftNote: lib.setMemberDraftNote,
    saveMemberDraftAction: lib.saveMemberDraftAction,
    requestMemberDraftSave,
    discardMemberDraftAction: lib.discardMemberDraftAction,
    undoMemberDraft: lib.undoMemberDraft,
    applySongFromServer: lib.applySongFromServer,
    saveCommentAction: lib.saveCommentAction,
    updateCommentAction: lib.updateCommentAction,
    deleteCommentAction: lib.deleteCommentAction,
    patchReviewerEditsAction: lib.patchReviewerEditsAction,
    saveGroupAction: lib.saveGroupAction,
    deleteGroupAction: lib.deleteGroupAction,
    deleteSongAction: lib.deleteSongAction,
    reorderLibraryAction: lib.reorderLibraryAction,
    applyAudioTracks: lib.applyAudioTracks,
    applyGroupLlmStatus: lib.applyGroupLlmStatus,
  }
  return (
    <Studio.Provider value={context}>
      <div className={'app ' + mode + (shared ? ' shared' : '')} inert={lib.signingOut}>
        {shared && lib.shareExpired && (
          <div
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              padding: '9px 18px',
              background: '#fff7eb',
              borderBottom: '1px solid #f3d29b',
              color: '#8c5211',
              fontSize: 13,
              flex: 'none',
            }}
          >
            <AlertTriangle size={16} />
            <span>
              分享链接已失效或已变更，无法提交新批阅；当前内容与未提交草稿已保留，请先复制保存后再向分享人索取新链接。
            </span>
          </div>
        )}
        <div className="workspace">
          {!shared && !collapsed && <Sidebar {...{ open, choose, collapse }} />}
          <main>
            {shared ? (
              <ShareView />
            ) : song.id ? (
              <>
                <TopBar
                  {...{ mode, setMode, open, collapsed, collapse }}
                  status={lib.status}
                  flush={lib.flush}
                />
                <div className="view" key={song.id}>
                  {mode === 'edit' ? (
                    <EditorView open={open} />
                  ) : mode === 'booth' ? (
                    <BoothView onFilterChange={setBoothFiltered} />
                  ) : mode === 'review' ? (
                    <ReviewView />
                  ) : (
                    <SheetExportView />
                  )}
                </div>
              </>
            ) : (
              <div className="empty">
                {collapsed && (
                  <button onClick={() => collapse(false)}>
                    <PanelLeftOpen />
                    打开歌曲库
                  </button>
                )}
                <Music2 size={36} />
                {lib.isSuperAdmin || (lib.canEditFull && db.groups.length > 0) ? (
                  <>
                    <h2>开始你的第一首歌</h2>
                    <button
                      className="primary"
                      onClick={() => open(db.groups.length ? { type: 'import' } : { type: 'group', id: '' })}
                    >
                      <Plus />
                      {db.groups.length ? '新建 / 导入歌曲' : '创建团体'}
                    </button>
                  </>
                ) : (
                  <>
                    <h2>暂无可查看的歌曲</h2>
                    <p>{lib.isGroupAdmin ? '请联系超级管理员为你分配团体。' : '请联系管理员为你分配团体或添加歌曲。'}</p>
                  </>
                )}
                {lib.authMode === 'users' && lib.currentUser && (
                  <div className="flex wrap" style={{ justifyContent: 'center' }}>
                    <small>
                      {lib.currentUser.displayName}（{ROLE_LABELS[lib.currentUser.role]}）
                    </small>
                    {lib.canManageUsers && (
                      <button className="border" onClick={() => open({ type: 'users' })}>
                        <Users />
                        用户管理
                      </button>
                    )}
                    <button className="border" onClick={() => open({ type: 'password' })}>
                      <KeyRound />
                      修改密码
                    </button>
                    <button className="border" disabled={lib.loggingOut} onClick={() => void lib.logout()}>
                      <LogOut />
                      退出登录
                    </button>
                  </div>
                )}
              </div>
            )}
          </main>
        </div>
        {song.id && <AudioBar key={song.id} onLine={onLine} />}
        {dialog && (
          <WorkbenchModals
            key={dialog.id}
            state={dialog.state}
            close={() => closeDialog(dialog.id)}
            setKey={setKey}
            choose={choose}
            mergeSharedComment={lib.mergeSharedComment}
            shareExpired={lib.shareExpired}
          />
        )}
        {message && (
          <div className="toast" role="status">
            {message}
          </div>
        )}
      </div>
    </Studio.Provider>
  )
}

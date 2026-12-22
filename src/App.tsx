import { useEffect, useRef, useState } from 'react'
import { exportFullBackup } from './lib/export'
import { Studio, editable, useWindowKey, type CommentDraft } from './components/ui'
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
import { Music2, Plus, PanelLeftOpen, AlertTriangle } from 'lucide-react'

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
export default function App() {
  const lib = useLibrary()
  const { db, ready, error, change, commit, undo, canUndo, canRedo } = lib
  const song = lib.song || empty
  const shared = share !== null
  const [mode, setMode] = useState<WorkspaceMode>(shared ? 'review' : 'edit')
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
  const lines = linesOf(song)
  const index = Math.max(0, lines.findIndex((l) => l.id === selectedId))
  const selected = lines[index]
  const previousLine = lines[index - 1]
  const nextLine = lines[index + 1]
  const [stamped, setStamped] = useState({ id: '', seq: 0 })
  useEffect(() => {
    document.title = song.title ? song.title + ' · 歌词工作台' : '歌词工作台 · Lyric Workbench'
  }, [song.title])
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
    setMode('edit')
    if (window.innerWidth <= 1050) collapse(true)
  }
  function playAt(sec: number) {
    if (!Number.isFinite(sec) || sec < 0) return notify('时间码无效')
    const el = audio.current
    if (!el?.src) return notify('请先加载本机 Demo 音频')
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
    if (shared || !target) return
    const player = audio.current
    if (!player?.src || !player.readyState) return notify('请先加载本机 Demo 音频')
    const time = player.currentTime
    change((draft) => {
      const line = findLine(draft, target.id)
      if (line) line.timestamp = time
    })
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
    open({ type: 'comment', draft })
  }
  useWindowKey((e) => {
    if (!ready || lib.conflict) return
    if (shared || editable(e.target) || document.querySelector('dialog[open]')) return
    if ((e.ctrlKey || e.metaKey) && ['z', 'y', 's'].includes(e.key.toLowerCase())) {
      e.preventDefault()
      if (e.key.toLowerCase() === 's') void lib.flush()
      else undo(e.shiftKey || e.key.toLowerCase() === 'y')
    }
    if ((mode === 'edit' || mode === 'booth') && selected && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault()
      const next = lines[lines.indexOf(selected) + (e.key === 'ArrowUp' ? -1 : 1)]
      if (next) jump(next.id)
    }
    if (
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
  if (lib.login)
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
  if (lib.conflict)
    return (
      <div className="empty">
        <h2>本地草稿与服务器版本冲突</h2>
        <p>已暂停保存。继续前会在本机备份整份草稿，服务器上的歌曲和设置将保留。</p>
        {lib.conflict.songs.length > 0 && (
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
          下载本地草稿
        </button>
        <button className="border" disabled={lib.recovering} onClick={() => void lib.keepServer()}>
          备份草稿并打开服务器版本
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
    playingLine,
    notify,
    compose,
    change,
    commit,
    apiKey,
    undo,
    clearHistory: lib.clearHistory,
    canUndo,
    canRedo,
    openSettings: () => open({ type: 'settings' }),
    openGroup: (id: string) => open({ type: 'group', id }),
  }
  return (
    <Studio.Provider value={context}>
      <div className={'app ' + mode + (shared ? ' shared' : '')}>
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
          {!shared && mode !== 'booth' && !collapsed && <Sidebar {...{ open, choose, collapse }} />}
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
                    <BoothView />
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
                <h2>开始你的第一首歌</h2>
                <button
                  className="primary"
                  onClick={() => open(db.groups.length ? { type: 'import' } : { type: 'group', id: '' })}
                >
                  <Plus />
                  {db.groups.length ? '新建 / 导入歌曲' : '创建团体'}
                </button>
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

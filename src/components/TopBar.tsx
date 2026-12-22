import {
  PanelLeftOpen,
  ChevronDown,
  CloudCheck,
  CloudOff,
  Link2,
  Download,
  Mic2,
  NotebookPen,
  FileText,
  MessageSquareText,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { copyText, Modal, useStudio } from './ui'
import type { WorkspaceMode } from '../types'
import type { OpenDialog } from './Modals'
import { shareUrl, updateShare } from '../lib/api'

const tabs = [
  ['edit', '编辑·歌割', NotebookPen],
  ['booth', '录音提词', Mic2],
  ['review', '后期批阅', MessageSquareText],
  ['sheet', '排版·导出', FileText],
] as const
export default function TopBar({
  mode,
  setMode,
  open,
  collapsed,
  collapse,
  status,
  flush,
}: {
  mode: WorkspaceMode
  setMode: (m: WorkspaceMode) => void
  open: OpenDialog
  collapsed: boolean
  collapse: (v: boolean) => void
  status: string
  flush: () => Promise<boolean>
}) {
  const { song, db, commit } = useStudio()
  const [sharing, setSharing] = useState<string>()
  const [token, setToken] = useState<string | null>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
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
  const group = db.groups.find((g) => g.id === song.groupId)
  async function share(action: 'status' | 'create' | 'copy' | 'regenerate' | 'revoke') {
    if (busy) return
    if (action === 'regenerate' && !window.confirm('重新生成分享链接？旧链接将立即失效。')) return
    if (action === 'revoke' && !window.confirm('关闭分享？旧链接将立即失效，已有批阅会保留。')) return
    const targetSongId = song.id
    const previousToken = song.shareToken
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
  return (
    <div className="top">
      {collapsed && mode !== 'booth' && (
        <button className="sidebarToggle" title="展开歌曲库" aria-label="展开歌曲库" onClick={() => collapse(false)}>
          <PanelLeftOpen />
        </button>
      )}
      <button className="identity" onClick={() => open({ type: 'meta' })}>
        <strong>{song.title}</strong>
        <span>
          {[group?.name, song.bpm && song.bpm + ' BPM', song.musicalKey, song.version]
            .filter(Boolean)
            .join(' · ')}{' '}
          <ChevronDown />
        </span>
      </button>
      <nav>
        {tabs.map(([key, label, Icon]) => (
          <button className={mode === key ? 'current' : ''} key={key} onClick={() => setMode(key)}>
            <Icon />
            {label}
          </button>
        ))}
      </nav>
      <div className="flex tools">
        <button title={status} className="save" onClick={() => void flush()}>
          {status.includes('重试') ? <CloudOff /> : <CloudCheck />}
          <span>{status}</span>
        </button>
        <button title="管理分享链接" className="border" disabled={busy} onClick={() => share('status')}>
          <Link2 />
          <span>分享</span>
        </button>
        <button title="导出" className="primary" onClick={() => setMode('sheet')}>
          <Download />
          <span>导出</span>
        </button>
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
            <span>{token ? '分享已开启' : '分享已关闭'} · 拿到有效链接的人可以查看歌词并提交批阅。</span>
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

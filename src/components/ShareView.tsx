import { Link2 } from 'lucide-react'
import { shareUrl } from '../lib/api'
import { copyText, useStudio } from './ui'
import ReviewView from './ReviewView'
export default function ShareView() {
  const { song, notify } = useStudio()
  async function copyLink() {
    const token = song.shareToken
    if (!token) return
    await copyText(shareUrl(token), notify)
    void fetch(`/api/share/${encodeURIComponent(token)}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(8000),
    })
      .then((res) => {
        if (res.status === 404 || res.status === 410) {
          notify('链接已复制，但该分享链接可能已失效', { tone: 'error' })
        }
      })
      .catch(() => {
        // Non-blocking check: ignore network/offline errors after copying.
      })
  }
  return (
    <>
      <header className="shareHeader">
        <img className="logo" src="/workbench.svg" alt="" width={36} height={36} />
        <strong>{song.title}</strong>
        <small>{[song.subtitle, song.version].filter(Boolean).join(' · ')}</small>
        <span className="push">歌词工作台 · 协作批阅</span>
        {song.shareToken && (
          <button className="border" onClick={copyLink}><Link2 />复制链接</button>
        )}
      </header>
      <div className="view">
        <ReviewView />
      </div>
    </>
  )
}

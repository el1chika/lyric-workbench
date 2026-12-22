import { Link2 } from 'lucide-react'
import { shareUrl } from '../lib/api'
import { copyText, useStudio } from './ui'
import ReviewView from './ReviewView'
export default function ShareView() {
  const { song, notify } = useStudio()
  async function copyLink() {
    const token = song.shareToken
    if (!token) return
    try {
      const res = await fetch(`/api/share/${encodeURIComponent(token)}`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(15000),
      })
      if (res.status === 404) return notify('分享链接已失效，请向分享人索取新链接')
      if (!res.ok) throw Error()
      await copyText(shareUrl(token), notify)
    } catch {
      notify('无法验证分享链接，请稍后重试')
    }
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

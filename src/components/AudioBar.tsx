import { useEffect, useLayoutEffect, useState, useRef } from 'react'
import {
  Pause,
  Play,
  FileAudio2,
  Rewind,
  FastForward,
  Timer,
  Repeat2,
  X,
  Volume2,
  Volume1,
  VolumeX,
} from 'lucide-react'
import { useStudio, editable, useWindowKey } from './ui'
import { formatTime } from '../lib/kana'
import { linesOf } from '../lib/song'
import { songAudioUrl } from '../lib/api'

export default function AudioBar({
  onLine,
  collapsed = false,
}: {
  onLine: (id?: string) => void
  collapsed?: boolean
}) {
  const { audio, song, rawSong, shared, selected, nextLine, stamp, notify, canStampNow,
    loopRange, setLoopRange, clearLoop: clearRange } = useStudio()
  const serverTracks = shared ? [] : rawSong.audioTracks || []
  const defaultTrack = serverTracks.find((t) => t.isDefault) || serverTracks[0]
  const picker = useRef<HTMLInputElement>(null)
  const [selectedTrackId, setSelectedTrackId] = useState<string>(() => defaultTrack?.id || '')
  const [localBlobUrl, setLocalBlobUrl] = useState('')
  const [localName, setLocalName] = useState('')
  const [time, setTime] = useState(0),
    [duration, setDuration] = useState(0),
    [speed, setSpeed] = useState(1)
  const [volume, setVolume] = useState(() => {
    try {
      const saved = localStorage.getItem('lyric_workbench_volume_v1')
      const n = saved === null ? 1 : Number(saved)
      return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 1
    } catch {
      return 1
    }
  })
  const [muted, setMuted] = useState(false)
  const [pendingA, setPendingA] = useState<number>()
  const a = loopRange?.start ?? pendingA
  const b = loopRange?.end
  const [playing, setPlaying] = useState(false)
  const loopTargetRef = useRef<number | null>(null)
  const hasSeekedRef = useRef(false)
  const loop = a !== undefined && b !== undefined

  // Keep selectedTrackId valid if server tracks are added/deleted.
  useEffect(() => {
    if (!serverTracks.length) {
      if (selectedTrackId) setSelectedTrackId('')
      return
    }
    if (!selectedTrackId || !serverTracks.some((t) => t.id === selectedTrackId)) {
      const next = serverTracks.find((t) => t.isDefault) || serverTracks[0]
      setSelectedTrackId(next.id)
    }
  }, [serverTracks, selectedTrackId])

  const activeServerTrack = serverTracks.find((t) => t.id === selectedTrackId)
  const src = localBlobUrl || (activeServerTrack ? songAudioUrl(song.id, activeServerTrack.id) : '')

  // A selected server track can disappear without a switch event (e.g. deletion in the track dialog).
  useLayoutEffect(() => {
    resetTransport()
  }, [src])
  useLayoutEffect(() => {
    if (loopRange) setPendingA(undefined)
    loopTargetRef.current = loopRange ? loopRange.start : null
  }, [loopRange])

  const lines = linesOf(song)
    .filter((l) => l.timestamp !== undefined)
    .sort((a, b) => a.timestamp! - b.timestamp!)
  const current = (playing || hasSeekedRef.current) && src ? lines.filter((l) => l.timestamp! <= time).at(-1)?.id : undefined
  useEffect(() => {
    onLine(current)
  }, [current, onLine])
  useEffect(() => {
    const el = audio.current
    if (!el) return
    el.volume = volume
    el.muted = muted
  }, [audio, volume, muted, src])
  useEffect(() => {
    try {
      localStorage.setItem('lyric_workbench_volume_v1', String(volume))
    } catch {
      // ignore storage errors
    }
  }, [volume])
  useEffect(
    () => () => {
      if (localBlobUrl) URL.revokeObjectURL(localBlobUrl)
    },
    [localBlobUrl]
  )
  function readDuration(el: HTMLAudioElement) {
    return Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0
  }
  function clearLoop() {
    loopTargetRef.current = null
    setPendingA(undefined)
    clearRange()
  }
  function resetTransport() {
    hasSeekedRef.current = false
    setPlaying(false)
    setTime(0)
    setDuration(0)
    clearLoop()
  }
  function seek(n: number, fromLoop = false) {
    const el = audio.current
    if (!src || !el || !Number.isFinite(n)) return
    const target = duration > 0 ? Math.max(0, Math.min(n, duration)) : Math.max(0, n)
    if (fromLoop) {
      loopTargetRef.current = target
    } else {
      hasSeekedRef.current = true
      loopTargetRef.current = null
      if (loop && (target < a || target >= b)) {
        clearLoop()
      }
    }
    el.currentTime = target
    setTime(target)
  }
  function toggle() {
    const el = audio.current!
    if (!src) return
    if (el.paused) void el.play().catch(() => notify('无法播放，请检查音频格式'))
    else el.pause()
  }
  useWindowKey((e) => {
    if (!src || e.defaultPrevented) return
    if (
      e.code === 'Space' &&
      e.target instanceof Element &&
      e.target.closest('button,[role="button"],[role="checkbox"],a,summary')
    )
      return
    if (editable(e.target) || document.querySelector('dialog[open]') || e.ctrlKey || e.metaKey || e.altKey)
      return
    if (e.code === 'Space' && !e.repeat) {
      e.preventDefault()
      toggle()
    }
    if (['ArrowLeft', 'ArrowRight'].includes(e.code)) {
      const el = audio.current
      if (!el) return
      e.preventDefault()
      seek(el.currentTime + (e.code === 'ArrowLeft' ? -5 : 5))
    }
  })
  useEffect(() => {
    if (!loop || !playing) return
    const timer = setInterval(() => {
      const el = audio.current
      if (el && !el.seeking && (el.currentTime >= b || el.currentTime < a - 0.15)) {
        loopTargetRef.current = a
        el.currentTime = a
      }
    }, 20)
    return () => clearInterval(timer)
  }, [playing, a, b, audio, loop])
  const pct = (s: number) => (duration ? (s / duration) * 100 : 0) + '%'
  const loopReadoutText = loop && loopRange
    ? loopRange.label || `${formatTime(loopRange.start)}–${formatTime(loopRange.end)}`
    : a !== undefined
      ? `A ${formatTime(a)} → 待设 B`
      : ''
  return (
    <footer className="player" hidden={collapsed}>
      <audio
        src={src || undefined}
        ref={audio}
        preload="metadata"
        controlsList="nodownload"
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          if (loop) {
            seek(a, true)
            void audio.current?.play().catch(() => notify('无法继续播放'))
          }
        }}
        onSeeking={(e) => {
          const cur = e.currentTarget.currentTime
          if (loopTargetRef.current !== null && Math.abs(cur - loopTargetRef.current) <= 0.1) {
            return
          }
          loopTargetRef.current = null
          if (loop && (cur < a || cur >= b)) {
            clearLoop()
          }
        }}
        onSeeked={(e) => {
          if (loopTargetRef.current !== null && Math.abs(e.currentTarget.currentTime - loopTargetRef.current) <= 0.1) {
            loopTargetRef.current = null
          }
          if (src) {
            hasSeekedRef.current = true
            setTime(e.currentTarget.currentTime)
          }
        }}
        onDurationChange={(e) => {
          const next = readDuration(e.currentTarget)
          setDuration(next)
          if (loop && b > next) clearLoop()
        }}
        onLoadedMetadata={(e) => {
          setDuration(readDuration(e.currentTarget))
          e.currentTarget.playbackRate = speed
          e.currentTarget.volume = volume
          e.currentTarget.muted = muted
        }}
        onError={() => src && notify('无法读取该音频，请尝试其他文件')}
      />
      <input
        ref={picker}
        hidden
        type="file"
        accept="audio/*,.mp3,.m4a,.wav"
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (!file) return
          setLocalBlobUrl(URL.createObjectURL(file))
          setLocalName(file.name)
          e.target.value = ''
        }}
      />
      {serverTracks.length > 0 && (
        <select
          className="trackSwitch"
          aria-label="切换音轨"
          value={localBlobUrl ? '__LOCAL__' : selectedTrackId}
          onChange={(e) => {
            const val = e.target.value
            if (val === '__LOCAL__') {
              picker.current?.click()
              return
            }
            setLocalBlobUrl('')
            setLocalName('')
            setSelectedTrackId(val)
          }}
        >
          {serverTracks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
              {t.isDefault ? '（默认）' : ''}
            </option>
          ))}
          {localBlobUrl && <option value="__LOCAL__">本机：{localName}</option>}
        </select>
      )}
      <button
        className="load border"
        aria-label="加载本机伴奏音频"
        title={localName || '选择本机伴奏音频临时试听，不会上传'}
        onClick={() => picker.current?.click()}
      >
        <FileAudio2 />
        <span>{localBlobUrl ? localName : serverTracks.length > 0 ? '本机音频' : '加载伴奏'}</span>
      </button>
      <div className="transport flex">
        <button title="后退 5 秒 (←)" disabled={!src} onClick={() => seek(time - 5)}>
          <Rewind />
        </button>
        <button
          className="play"
          disabled={!src}
          title={playing ? '暂停 (Space)' : '播放 (Space)'}
          onClick={toggle}
        >
          {playing ? <Pause /> : <Play />}
        </button>
        <button title="前进 5 秒 (→)" disabled={!src} onClick={() => seek(time + 5)}>
          <FastForward />
        </button>
      </div>
      <div className="progress flex">
        <span className="time">{formatTime(time)}</span>
        <div
          className="track"
          title={src ? '拖动或点击跳转播放进度（竖线为歌词/批注时间点）' : '请先加载伴奏音频'}
        >
          <div style={{ width: pct(time) }} />
          {duration > 0 &&
            [...lines, ...song.comments].map(
              (x) =>
                x.timestamp !== undefined &&
                x.timestamp <= duration && (
                  <i
                    key={x.id}
                    className={'body' in x ? 'noteTick' : ''}
                    title={
                      'body' in x
                        ? `批注时间点 · ${formatTime(x.timestamp)}`
                        : `歌词时间点 · ${x.code} ${formatTime(x.timestamp)}`
                    }
                    style={{ left: pct(x.timestamp) }}
                  />
                )
            )}
          {a !== undefined && <b style={{ left: pct(a), width: loop ? pct(b - a) : 2 }} />}
          <input
            type="range"
            aria-label="播放进度"
            aria-valuetext={formatTime(time)}
            min={0}
            max={duration || 1}
            step={0.01}
            disabled={!src}
            value={duration > 0 ? Math.min(time, duration) : time}
            onChange={(e) => seek(+e.target.value)}
          />
        </div>
        <span className="time">{formatTime(duration)}</span>
      </div>
      <span className="playerBreak" aria-hidden="true" />
      <div className="volume flex">
        <button
          type="button"
          title={muted || volume === 0 ? '取消静音' : '静音'}
          aria-label={muted || volume === 0 ? '取消静音' : '静音'}
          aria-pressed={muted}
          onClick={() => {
            if (muted || volume === 0) {
              setMuted(false)
              if (volume === 0) setVolume(0.8)
            } else {
              setMuted(true)
            }
          }}
        >
          {muted || volume === 0 ? <VolumeX size={16} /> : volume < 0.5 ? <Volume1 size={16} /> : <Volume2 size={16} />}
        </button>
        <input
          type="range"
          aria-label="音量"
          title={'音量 ' + Math.round((muted ? 0 : volume) * 100) + '%'}
          min={0}
          max={1}
          step={0.02}
          value={muted ? 0 : volume}
          onChange={(e) => {
            const v = +e.target.value
            setVolume(v)
            setMuted(v === 0)
          }}
        />
      </div>
      <select
        aria-label="播放速度"
        value={speed}
        onChange={(e) => {
          if (audio.current) audio.current.playbackRate = +e.target.value
          setSpeed(+e.target.value)
        }}
      >
        {[0.75, 0.85, 1, 1.1, 1.25].map((x) => (
          <option key={x} value={x}>
            {x}×
          </option>
        ))}
      </select>
      <div className="loop flex" title={loopRange?.label}>
        <Repeat2 />
        <button
          title={'设定 A ' + formatTime(a)}
          className={a !== undefined ? 'active' : ''}
          disabled={!duration}
          onClick={() => {
            if (!audio.current) return
            clearLoop()
            setPendingA(audio.current.currentTime)
          }}
        >
          A
        </button>
        <button
          title={'设定 B ' + formatTime(b)}
          className={loop ? 'active' : ''}
          disabled={a === undefined}
          onClick={() => {
            const el = audio.current
            if (el && a !== undefined) setLoopRange(a, el.currentTime)
          }}
        >
          B
        </button>
        <button
          title="清除循环"
          disabled={a === undefined}
          onClick={clearLoop}
        >
          <X size={14} />
        </button>
      </div>
      {loopReadoutText && (
        <span className="loopReadout" title={loopReadoutText} aria-live="polite">
          {loopReadoutText}
        </span>
      )}
      {canStampNow && (
        <button
          className="tint stamp"
          disabled={!selected || !duration}
          aria-keyshortcuts="T"
          title={
            '打点当前行 ' +
            (selected?.code || '') +
            (nextLine ? '，自动前进到 ' + nextLine.code : '') +
            ' (T)'
          }
          onClick={() => stamp()}
        >
          <Timer />
          打点 {selected?.code || '—'}
          {nextLine && <span>→ 下一行</span>}
        </button>
      )}
    </footer>
  )
}

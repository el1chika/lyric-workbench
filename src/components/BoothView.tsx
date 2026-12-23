import { useEffect, useState } from 'react'
import { Moon, Sun, Columns2, Square, Timer, Undo2 } from 'lucide-react'
import { useStudio, CheckBox, LineMeta } from './ui'
import RubyLine, { defaults, DisplayControls } from './RubyLine'

export default function BoothView() {
  const { song, playingLine, select, selected, audio, playAt, stamp, previousLine, canEditLight } = useStudio()
  const [options, set] = useState({ ...defaults, cn: false })
  const [dark, theme] = useState(false),
    [dual, layout] = useState(false),
    [times, show] = useState(true),
    [scroll, follow] = useState(true),
    [stamping, setStamping] = useState(false)
  const [size, scale] = useState(34)

  const activeStamping = canEditLight && stamping

  useEffect(() => {
    if (!canEditLight && stamping) setStamping(false)
  }, [canEditLight, stamping])

  useEffect(() => {
    document.body.classList.toggle('booth-dark', dark)
    return () => document.body.classList.remove('booth-dark')
  }, [dark])

  // While marking beats, the target line controls scrolling instead of the running playback clock.
  const followId = activeStamping ? selected?.id : scroll ? playingLine : undefined
  useEffect(() => {
    if (followId) document.getElementById('row-' + followId)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [followId, dual])

  return (
    <>
      <div className="boothControls flex wrap">
        {canEditLight && (
          <div className="stampControls flex">
            <button
              className={activeStamping ? 'primary' : 'border'}
              aria-pressed={activeStamping}
              onClick={() => setStamping(!stamping)}
            >
              <Timer />
              打点模式
            </button>
            {activeStamping && (
              <button
                className="border"
                disabled={!previousLine}
                onClick={() => stamp(previousLine, true)}
                title={
                  previousLine
                    ? '用当前时间重打 ' + previousLine.code + ' (Shift+T)'
                    : '用当前时间重打上一行 (Shift+T)'
                }
                aria-keyshortcuts="Shift+T"
              >
                <Undo2 />
                {previousLine ? '重打 ' + previousLine.code : '重打上一行'} <kbd>Shift+T</kbd>
              </button>
            )}
          </div>
        )}
        <DisplayControls options={options} set={set} language={song.language} />
        <CheckBox label="时间码" on={times} change={show} />
        {!activeStamping && <CheckBox label="自动滚动" on={scroll} change={follow} />}
        <button className="border" onClick={() => layout(!dual)}>
          {dual ? <Square /> : <Columns2 />}
          {dual ? '单栏' : '双栏'}
        </button>
        <div className="flex scale">
          <button onClick={() => scale(Math.max(18, size - 2))}>A−</button>
          <input
            type="range"
            aria-label="提词字号"
            min={18}
            max={72}
            value={size}
            onChange={(e) => scale(+e.target.value)}
          />
          <button onClick={() => scale(Math.min(72, size + 2))}>A+</button>
        </div>
        <button className="border" onClick={() => theme(!dark)}>
          {dark ? <Sun /> : <Moon />}
          {dark ? '浅色' : '深色'}
        </button>
      </div>
      <div className="scroll boothScroll">
        <div
          className={'boothText' + (dual ? ' dual' : '') + (activeStamping ? ' stampingMode' : '')}
          style={{ fontSize: size }}
        >
          {song.sections.map((s) => (
            <section key={s.id}>
              <header>
                <b className="code">{s.code}</b>
                {s.label}
              </header>
              {s.lines.map((line) => {
                const target = selected?.id === line.id
                return (
                  <div
                    key={line.id}
                    id={'row-' + line.id}
                    className={
                      'cue' +
                      (target ? ' selected' : '') +
                      (playingLine === line.id ? ' playing' : '') +
                      (line.gapBefore ? ' gap' : '')
                    }
                  >
                    <div
                      className="cueBody"
                      onClick={() => {
                        select(line.id)
                        if (!activeStamping && audio.current?.src && line.timestamp !== undefined) playAt(line.timestamp)
                      }}
                    >
                      <LineMeta line={line} showTime={times} stamping={activeStamping} />
                      <RubyLine line={line} members={song.members} options={options} language={song.language} />
                    </div>
                    {activeStamping && (
                      <button
                        className={'quickStamp ' + (target ? 'primary' : 'border')}
                        title={'打点 ' + line.code + (target ? ' (T)' : '')}
                        aria-keyshortcuts={target ? 'T' : undefined}
                        onClick={() => stamp(line)}
                      >
                        <Timer />
                        打点
                        {target && <kbd>T</kbd>}
                      </button>
                    )}
                  </div>
                )
              })}
            </section>
          ))}
        </div>
      </div>
      {activeStamping && (
        <div className="boothTouchStampBar" role="region" aria-label="快捷打点栏">
          <button
            type="button"
            className="border"
            disabled={!previousLine}
            onClick={() => stamp(previousLine, true)}
          >
            <Undo2 />
            {previousLine ? `重打上一行 (${previousLine.code})` : '重打上一行'}
          </button>
          <button
            type="button"
            className="primary"
            disabled={!selected}
            onClick={() => stamp()}
          >
            <Timer />
            {selected ? `打点当前行 (${selected.code})` : '打点当前行'}
          </button>
        </div>
      )}
    </>
  )
}

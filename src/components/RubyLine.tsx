import { Fragment, type ReactNode } from 'react'
import { getAssignmentStyle, getUniformLineAssign } from '../lib/assign'
import { isMemberLine, isMemberToken } from '../lib/practice'
import { splitRubySegments, tokenRomaji } from '../lib/kana'
import { VOCAL_MARK_LABELS } from '../lib/export'
import type { LyricLine, Member, SongLanguage } from '../types'
import { songHtmlLang } from '../lib/language'

import { CheckBox } from './ui'

const rubyLabels = { kana: '假名', romaji: '罗马音', off: '关闭' }
const displayLabels = { cn: '中文对照', colors: '歌割色块', marks: '演唱记号' }
export type RubyMode = keyof typeof rubyLabels
export type Display = { rubyMode: RubyMode } & Record<keyof typeof displayLabels, boolean>
export const defaults: Display = { rubyMode: 'kana', cn: true, colors: true, marks: true }

export function RubySwitch({ value, change }: { value: RubyMode; change: (mode: RubyMode) => void }) {
  return (
    <div className="rubySwitch segment" role="group" aria-label="顶部注音">
      {(Object.keys(rubyLabels) as RubyMode[]).map((mode) => (
        <button
          key={mode}
          type="button"
          aria-pressed={value === mode}
          className={value === mode ? 'chosen' : ''}
          onClick={() => change(mode)}
        >
          {rubyLabels[mode]}
        </button>
      ))}
    </div>
  )
}

export function DisplayControls({
  options,
  set,
  language,
}: {
  options: Display
  set: (next: Display) => void
  language?: SongLanguage
}) {
  const isJapanese = !language || language === 'ja'
  return (
    <>
      {isJapanese && <RubySwitch value={options.rubyMode} change={(rubyMode) => set({ ...options, rubyMode })} />}
      {(Object.keys(displayLabels) as (keyof typeof displayLabels)[]).map((k) => (
        <CheckBox key={k} label={displayLabels[k]} on={options[k]} change={(v) => set({ ...options, [k]: v })} />
      ))}
    </>
  )
}

function paint(ids: string[] | undefined, members: Member[]) {
  const { background, borderColor, names, isAll } = getAssignmentStyle(ids, members)
  return {
    title: names.join(' / ') || undefined,
    className: background ? ' painted' + (isAll ? ' unison' : '') : '',
    style: { background, borderColor },
  }
}

export default function RubyLine({
  line,
  members,
  options = defaults,
  language,
  interactive = false,
  focusable = true,
  tokenLevel = false,
  focusMemberId,
  includeAll = true,
  badges,
}: {
  line: LyricLine
  members: Member[]
  options?: Display
  language?: SongLanguage
  interactive?: boolean
  focusable?: boolean
  tokenLevel?: boolean
  focusMemberId?: string
  includeAll?: boolean
  badges?: ReactNode
}) {
  const uniform = options.colors && !tokenLevel ? getUniformLineAssign(line.tokens) : undefined
  const full = paint(uniform, members)
  const focusClass = (mine: boolean) => mine ? ' focusSelf' : ' focusDim'
  const lineFocus = focusMemberId && uniform ? focusClass(isMemberLine(line, focusMemberId, includeAll)) : ''
  const isZh = language === 'zh'
  const isEn = line.isEnglish || language === 'en'
  const isJapanese = !language || language === 'ja'
  const effectiveRubyMode: RubyMode = !isJapanese && options.rubyMode === 'romaji' ? 'kana' : options.rubyMode
  const rtLang = (roman: string) => (isZh ? 'zh-Latn' : roman ? 'ja-Latn' : 'ja')
  return (
    <div className="lyric">
      <div
        lang={line.isEnglish ? 'en' : songHtmlLang(language)}
        className={'jp' + (isEn ? ' en' : '') + (isZh && !line.isEnglish ? ' zh' : '')}
      >
        <span {...full} className={'phrase' + full.className + lineFocus}>
          {line.tokens.map((t, i) => {
            const roman = effectiveRubyMode === 'romaji' ? tokenRomaji(t) : ''
            const segments = effectiveRubyMode === 'kana' ? splitRubySegments(t.surface, t.reading) : [{text:t.surface,rt:roman}]
            const part = paint(options.colors && !uniform ? t.assign : undefined, members)
            const tokenFocus = focusMemberId && !uniform ? focusClass(isMemberToken(t, focusMemberId, includeAll)) : ''
            return (
              <Fragment key={t.id}>
                <span
                  {...part}
                  className={'token' + (roman ? ' latinRuby' : '') + part.className + tokenFocus}
                  data-token={interactive ? i : undefined}
                  role={interactive && focusable ? 'button' : undefined}
                  tabIndex={interactive && focusable ? 0 : undefined}
                  onKeyDown={
                    interactive && focusable
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            e.currentTarget.click()
                          }
                        }
                      : undefined
                  }
                >
                  {segments.map((s, j) =>
                    s.rt ? (
                      <ruby key={j}>
                        {s.text}
                        <rt lang={rtLang(roman)}>{s.rt}</rt>
                      </ruby>
                    ) : (
                      s.text
                    )
                  )}
                  {options.marks &&
                    t.marks?.map((m) => (
                      <sup className="mark" key={m} title={VOCAL_MARK_LABELS[m]?.label}>
                        {VOCAL_MARK_LABELS[m]?.symbol}
                      </sup>
                    ))}
                  {options.marks && t.breakAfter && <sup className="mark">/</sup>}
                </span>
                {line.lineBreakAfter?.includes(i) && i < line.tokens.length - 1 && <br />}
              </Fragment>
            )
          })}
        </span>
        {badges}
      </div>
      {options.cn && line.translation && <div className="cn">{line.translation}</div>}
    </div>
  )
}

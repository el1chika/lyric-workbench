import { Fragment, useState, type ReactNode } from 'react'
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
export type Display = { rubyMode: RubyMode; tags?: boolean } & Record<keyof typeof displayLabels, boolean>
export const defaults: Display = { rubyMode: 'kana', cn: true, colors: true, marks: true, tags: false }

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
      <CheckBox label="成员代号" on={!!options.tags} change={(tags) => set({ ...options, tags })} />
    </>
  )
}

function paint(ids: string[] | undefined, members: Member[], showTags?: boolean) {
  const { background, borderColor, color, names, isAll, tagLabel } = getAssignmentStyle(ids, members)
  const assignTag = showTags && tagLabel && !isAll ? tagLabel : undefined
  return {
    title: names.join(' / ') || undefined,
    className: background ? ' painted' + (isAll ? ' unison' : '') : '',
    style: background ? { background, borderColor, color } : undefined,
    'data-assign-tag': assignTag,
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
  const full = paint(uniform, members, options.tags)
  const focusClass = (mine: boolean) => mine ? ' focusSelf' : ' focusDim'
  const lineFocus = focusMemberId && uniform ? focusClass(isMemberLine(line, focusMemberId, includeAll)) : ''
  const isZh = language === 'zh'
  const isEn = line.isEnglish || language === 'en'
  const isJapanese = !language || language === 'ja'
  const effectiveRubyMode: RubyMode = !isJapanese && options.rubyMode === 'romaji' ? 'kana' : options.rubyMode
  const rtLang = (roman: string) => (isZh ? 'zh-Latn' : roman ? 'ja-Latn' : 'ja')
  const firstNonBlank = line.tokens.findIndex((t) => /\S/.test(t.surface))
  const defaultActiveIdx = firstNonBlank >= 0 ? firstNonBlank : 0
  const [activeTokenIdx, setActiveTokenIdx] = useState(defaultActiveIdx)
  const currentActiveIdx = line.tokens[activeTokenIdx] ? activeTokenIdx : defaultActiveIdx
  const isRoving = interactive && focusable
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
            const part = paint(options.colors && !uniform ? t.assign : undefined, members, options.tags)
            const tokenFocus = focusMemberId && !uniform ? focusClass(isMemberToken(t, focusMemberId, includeAll)) : ''
            return (
              <Fragment key={t.id}>
                <span
                  {...part}
                  className={'token' + (roman ? ' latinRuby' : '') + part.className + tokenFocus}
                  data-token={interactive ? i : undefined}
                  role={isRoving ? 'button' : undefined}
                  tabIndex={isRoving ? (i === currentActiveIdx ? 0 : -1) : undefined}
                  onFocus={isRoving ? () => setActiveTokenIdx(i) : undefined}
                  onKeyDown={
                    isRoving
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            e.currentTarget.click()
                            return
                          }
                          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return
                          const container = e.currentTarget.closest('.lyric')
                          if (!container) return
                          const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-token]'))
                          if (!nodes.length) return
                          const pos = nodes.indexOf(e.currentTarget)
                          const nextPos =
                            e.key === 'Home'
                              ? 0
                              : e.key === 'End'
                                ? nodes.length - 1
                                : e.key === 'ArrowRight'
                                  ? (pos + 1) % nodes.length
                                  : (pos - 1 + nodes.length) % nodes.length
                          const target = nodes[nextPos]
                          if (!target) return
                          e.preventDefault()
                          e.stopPropagation()
                          const nextIdx = Number(target.dataset.token)
                          if (!Number.isNaN(nextIdx)) setActiveTokenIdx(nextIdx)
                          target.focus()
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

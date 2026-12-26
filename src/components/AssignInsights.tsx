import { useId, useMemo, useState, type ReactNode } from 'react'
import { PanelRight } from 'lucide-react'
import { computeAssignStats } from '../lib/assignStats'
import { auditAssignments } from '../lib/assignAudit'
import { useStudio } from './ui'
import './assign-insights.css'

const buckets = { solo: '独唱', multi: '多人', all: 'ALL', unassigned: '未分配' } as const
const severity = { error: '错误', warn: '注意', info: '提示' }
const tabs = { line: '行属性', stats: '歌割统计', audit: '体检' }
type Tab = keyof typeof tabs
type Locate = { locate: (id: string) => void }

function Stats({ locate }: Locate) {
  const { song } = useStudio()
  const stats = useMemo(() => computeAssignStats(song), [song])
  const unit = song.language === 'en' ? '词' : song.language === 'zh' ? '字' : '拍（按读音计字）'
  return (
    <div className="assignInsights">
      <h3>全曲 · {stats.totalUnits} {unit}</h3>
      <p>各类占全曲有效歌词的比例，合唱只计一次。</p>
      <div className="assignBuckets">
        {(Object.keys(buckets) as (keyof typeof buckets)[]).map(key => (
          <div key={key}>
            <span>{buckets[key]}</span><b>{stats.units[key]}</b>
            <span>{Number(stats.percent[key].toFixed(1))}%</span>
            <i aria-hidden="true" style={{ width: `${stats.percent[key]}%` }} />
          </div>
        ))}
      </div>
      {stats.estimatedSeconds !== undefined && (
        <p>可估算部分约 {stats.estimatedSeconds.toFixed(1)} 秒。仅计有起止时间的行，每行最多 12 秒，按行内歌词量分摊。</p>
      )}
      <h3>成员参与量</h3>
      <p>多人和 ALL 按每人全额计入，参与行数去重。</p>
      {(() => {
        const totals = stats.members.map(m => m.soloUnits + m.multiUnits + m.allUnits)
        const maxUnits = Math.max(0, ...totals)
        return stats.members.map((m, i) => {
          const memberTotal = totals[i]
          const barWidth = maxUnits > 0 ? (memberTotal / maxUnits) * 100 : 0
          const share = stats.totalUnits > 0 ? Number(((memberTotal / stats.totalUnits) * 100).toFixed(1)) : 0
          return (
            <div key={m.memberId} className="assignMember">
              <div>
                <i aria-hidden="true" style={{ background: song.members[i].color }} />
                <strong>{song.members[i].name}</strong>
                <span>{m.lineCount} 行 · {share}%{m.estimatedSeconds !== undefined && ` · 约 ${m.estimatedSeconds.toFixed(1)} 秒`}</span>
              </div>
              <div className="insightBarTrack" aria-hidden="true">
                <div className="insightBarFill" style={{ width: `${barWidth}%`, background: song.members[i].color }} />
              </div>
              <div className="assignMemberMeta">
                独唱 {m.soloUnits} · 多人 {m.multiUnits} · ALL {m.allUnits}
              </div>
            </div>
          )
        })
      })()}
      <h3>段落分布</h3>
      <p>成员数字依次为独唱 / 多人。点击段落定位到首行。</p>
      {stats.sections.map(({ sectionId, lineId, units, members }, i) => (
        <button type="button" className="assignLocate" key={sectionId} disabled={!lineId}
          onClick={() => lineId && locate(lineId)}>
          <strong>{song.sections[i].code} · {song.sections[i].label}</strong>
          <span>ALL {units.all} · 未分配 {units.unassigned}</span>
          <span>{members.flatMap((m, j) => m.soloUnits || m.multiUnits
            ? [`${song.members[j].name} ${m.soloUnits}/${m.multiUnits}`] : []).join('　')}</span>
        </button>
      ))}
    </div>
  )
}

function Audit({ locate, onShowStats }: Locate & { onShowStats: () => void }) {
  const { song } = useStudio()
  const issues = useMemo(() => auditAssignments(song), [song])
  const lineCodeById = useMemo(
    () => new Map(song.sections.flatMap(s => s.lines).map(l => [l.id, l.code])),
    [song]
  )
  return (
    <div className="assignInsights">
      <h3>{issues.length ? `共 ${issues.length} 项 · 定位或查看统计` : '未发现歌割问题'}</h3>
      {issues.map(issue => {
        const isSongLevel = issue.code === 'no-solo' || issue.code === 'imbalance'
        if (isSongLevel) {
          return (
            <div className="assignAuditCard" key={issue.id}>
              <strong><span data-level={issue.severity}>{severity[issue.severity]}</span>{issue.title}</strong>
              <span>{issue.detail}</span>
              <button type="button" className="assignAuditAction" onClick={onShowStats}>
                查看统计
              </button>
            </div>
          )
        }
        const lineCode = lineCodeById.get(issue.lineId)
        return (
          <button type="button" className="assignLocate" key={issue.id} onClick={() => locate(issue.lineId)}>
            <strong><span data-level={issue.severity}>{severity[issue.severity]}</span>{issue.title}</strong>
            <span>{issue.detail}</span>
            <span className="assignActionHint">{lineCode ? `定位 ${lineCode}` : '定位'}</span>
          </button>
        )
      })}
    </div>
  )
}

export default function AssignInsights({ hide, children }: { hide: () => void; children: ReactNode }) {
  const { canEditLight, jump } = useStudio()
  const id = useId()
  const available: Tab[] = canEditLight ? ['line', 'stats', 'audit'] : ['stats', 'audit']
  const [tab, setTab] = useState(available[0])
  const active = available.includes(tab) ? tab : available[0]
  function locate(lineId: string) {
    jump(lineId)
    if (window.innerWidth <= 1100) hide()
  }
  return (
    <aside className="inspector assignInspector" aria-label="歌割与工具">
      <header>
        <div role="tablist" aria-label="歌割与工具">
          {available.map((key, index) => (
            <button type="button" key={key} role="tab" id={`${id}-${key}`} aria-selected={active === key}
              aria-controls={`${id}-panel-${key}`} tabIndex={active === key ? 0 : -1}
              onClick={() => setTab(key)} onKeyDown={event => {
                const n = available.length
                const target = { ArrowLeft: (index + n - 1) % n, ArrowRight: (index + 1) % n, Home: 0, End: n - 1 }
                if (!Object.hasOwn(target, event.key)) return
                event.preventDefault()
                const next = available[target[event.key as keyof typeof target]]
                setTab(next)
                document.getElementById(`${id}-${next}`)?.focus()
              }}>
              {tabs[key]}
            </button>
          ))}
        </div>
        <button type="button" title="收起右栏" aria-label="收起右栏" onClick={hide}><PanelRight /></button>
      </header>
      {available.map(key => (
        <div key={key} role="tabpanel" tabIndex={0} id={`${id}-panel-${key}`} aria-labelledby={`${id}-${key}`}
          hidden={active !== key}>
          {/* Do not calculate either report while painting with the properties panel open. */}
          {active === key && (key === 'line' ? children : key === 'stats' ? <Stats locate={locate} /> : <Audit locate={locate} onShowStats={() => setTab('stats')} />)}
        </div>
      ))}
    </aside>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ArrowRight, RotateCcw, Trash2 } from 'lucide-react'
import type { AssignHistoryKind, AssignHistorySnapshot, Member, UserRole } from '../types'
import {
  createAssignSnapshotApi,
  deleteAssignSnapshotApi,
  fetchAssignHistoryApi,
  restoreAssignSnapshotApi,
} from '../lib/api'
import {
  computeAssignmentDiff,
  formatMemberNames,
  getVersionAssignments,
  isSameAssignList,
  type AssignmentDiffResult,
  type LineDiffItem,
} from '../lib/assignHistoryDiff'
import { CheckBox, Field, Modal, useStudio } from './ui'

const KIND_LABELS: Record<AssignHistoryKind, string> = {
  manual: '手动快照',
  auto: '自动留痕',
  restore: '回滚记录',
  baseline: '变更前基准',
}

const ROLE_LABELS: Record<UserRole, string> = {
  super_admin: '超管',
  group_admin: '团管',
  reviewer: '审阅',
  member: '成员',
}

const VIEW_MODES = [
  ['current', '对比当前版本'],
  ['previous', '对比上一条历史'],
  ['snapshot', '仅看此快照'],
] as const

type ViewMode = (typeof VIEW_MODES)[number][0]
type Action = 'create' | 'restore' | 'delete'
type HistoryState = {
  versionId: string
  status: 'loading' | 'error' | 'ready'
  snapshots: AssignHistorySnapshot[]
  canManage: boolean
  error?: string
}

function snapshotTitle(snapshot: AssignHistorySnapshot) {
  return snapshot.label || KIND_LABELS[snapshot.kind]
}

function timeInfo(value: string) {
  const date = new Date(value)
  const timestamp = date.getTime()
  if (!Number.isFinite(timestamp)) return { local: '时间未知', relative: '' }
  const pad = (n: number) => String(n).padStart(2, '0')
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000))
  if (minutes < 1) return { local, relative: '刚刚' }
  if (minutes < 60) return { local, relative: `${minutes} 分钟前` }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return { local, relative: `${hours} 小时前` }
  return { local, relative: `${Math.floor(hours / 24)} 天前` }
}

function SnapshotByline({ snapshot }: { snapshot: AssignHistorySnapshot }) {
  const { local, relative } = timeInfo(snapshot.updatedAt)
  return (
    <span className="assignHistoryByline">
      <span>{snapshot.authorName || '未知作者'}</span>
      {snapshot.authorRole && (
        <span className={'roleChip role-' + snapshot.authorRole}>{ROLE_LABELS[snapshot.authorRole]}</span>
      )}
      <time dateTime={snapshot.updatedAt} title={`创建于 ${timeInfo(snapshot.createdAt).local}`}>{local}</time>
      {relative && <span>{relative}</span>}
    </span>
  )
}

function SnapshotBadges({ snapshot }: { snapshot: AssignHistorySnapshot }) {
  return (
    <span className="assignHistoryBadges">
      <span className={'miniBadge historyKindBadge ' + snapshot.kind}>{KIND_LABELS[snapshot.kind]}</span>
      <span className="miniBadge assignHistoryVersionBadge">{snapshot.assignVersionName || '默认版本'}</span>
    </span>
  )
}

function MemberPills({ ids, members }: { ids: string[]; members: Member[] }) {
  const names = formatMemberNames(ids, members)
  if (names.length === 0) return <span className="diffAssignPill is-empty">未分配</span>
  return (
    <span className="diffAssignPills">
      {names.map(({ id, label, color, isAll, missing }) => (
        <span
          key={id}
          className={'diffAssignPill' + (isAll ? ' is-all' : missing ? ' is-missing' : '')}
          style={color ? ({ '--history-member-color': color } as CSSProperties) : undefined}
        >
          {color && <i aria-hidden="true" />}
          {label}
        </span>
      ))}
    </span>
  )
}

function AssignmentTransition({ before, after, members }: { before: string[]; after: string[]; members: Member[] }) {
  return (
    <span className="diffTransition">
      <MemberPills ids={before} members={members} />
      <ArrowRight size={12} aria-label="变为" role="img" />
      <MemberPills ids={after} members={members} />
    </span>
  )
}

function DiffLines({ lines, members, snapshotOnly }: { lines: LineDiffItem[]; members: Member[]; snapshotOnly: boolean }) {
  const sections: LineDiffItem[][] = []
  for (const line of lines) {
    const section = sections.at(-1)
    if (section?.[0].sectionId === line.sectionId) {
      section.push(line)
    } else {
      sections.push([line])
    }
  }
  return (
    <div className="assignHistoryDiffLines">
      {sections.map((section) => (
        <section className="diffSection" key={section[0].sectionId}>
          <h4><code>{section[0].sectionCode}</code>{section[0].sectionLabel}</h4>
          {section.map((line) => (
            <div className="diffLine" key={line.lineId}>
              <span className="diffLineCode">{line.lineCode}</span>
              <div className="diffTokens">
                {line.tokens.map((token) => (
                  token.changed && !snapshotOnly ? (
                    <span className={'diffChip diff-' + token.kind} key={token.tokenId}>
                      <span className="diffTokenSurface">{token.surface || '(空词块)'}</span>
                      <AssignmentTransition before={token.before} after={token.after} members={members} />
                    </span>
                  ) : snapshotOnly && token.surface.trim() ? (
                    <span className="diffChip diffSnapshotToken" key={token.tokenId}>
                      <span className="diffTokenSurface">{token.surface}</span>
                      <MemberPills ids={token.after} members={members} />
                    </span>
                  ) : (
                    <span
                      className={'diffToken' + (token.after.length ? ' assigned' : '')}
                      key={token.tokenId}
                      title={token.after.length ? formatMemberNames(token.after, members).map(({ label }) => label).join('、') : undefined}
                    >
                      {token.surface}
                    </span>
                  )
                ))}
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  )
}

function DiffOrphans({ orphans, members, snapshotOnly }: { orphans: AssignmentDiffResult['orphans']; members: Member[]; snapshotOnly: boolean }) {
  if (!orphans.length) return null
  return (
    <details className="diffOrphans">
      <summary>已变更或删除的旧词块 <span>{orphans.length}</span></summary>
      <p>当前歌词中已找不到这些词块，回滚时不会恢复它们。</p>
      <ul>
        {orphans.map(({ tokenId, surface, before, after }) => (
          <li key={tokenId}>
            <span className="diffTokenSurface">{surface}</span>
            {snapshotOnly ? <MemberPills ids={after} members={members} /> : (
              <AssignmentTransition before={before} after={after} members={members} />
            )}
          </li>
        ))}
      </ul>
    </details>
  )
}

function HistoryContent({ studio, close }: { studio: ReturnType<typeof useStudio>; close: () => void }) {
  const { rawSong, notify, canManageAssignHistory, viewAssignVersionId, setViewAssignVersionId, applySongFromServer } = studio
  const { id: songId, members } = rawSong
  const versions = rawSong.assignVersions ?? []
  const [filterVersionId, setFilterVersionId] = useState('')
  const [targetOverride, setTargetOverride] = useState<string>()
  const targetVersionId = [targetOverride, viewAssignVersionId, rawSong.activeAssignVersionId, versions[0]?.id]
    .find((id) => id && versions.some((version) => version.id === id)) || ''
  const [label, setLabel] = useState('')
  const [history, setHistory] = useState<HistoryState>()
  const [selectedId, setSelectedId] = useState<string>()
  const [restoreTarget, setRestoreTarget] = useState<{ snapshotId: string; versionId: string }>()
  const [mode, setMode] = useState<ViewMode>('current')
  const [onlyChanged, setOnlyChanged] = useState(true)
  const [action, setAction] = useState<Action>()
  const [actionError, setActionError] = useState('')
  const requestSequence = useRef(0)
  const actionPending = useRef(false)
  const mounted = useRef(false)

  const reloadHistory = useCallback(async (preferredId?: string) => {
    const sequence = ++requestSequence.current
    setHistory((old) => ({ versionId: filterVersionId, status: 'loading', snapshots: [], canManage: old?.canManage ?? false }))
    try {
      const result = await fetchAssignHistoryApi(songId, filterVersionId || undefined)
      if (sequence !== requestSequence.current) return
      const snapshots = [...result.snapshots].sort((a, b) =>
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || Date.parse(b.createdAt) - Date.parse(a.createdAt)
      )
      setHistory({ versionId: filterVersionId, status: 'ready', snapshots, canManage: result.canManage })
      setSelectedId((old) => snapshots.find(({ id }) => id === (preferredId ?? old))?.id ?? snapshots[0]?.id)
    } catch (error) {
      if (sequence !== requestSequence.current) return
      setHistory((old) => ({
        versionId: filterVersionId,
        status: 'error',
        snapshots: [],
        canManage: old?.canManage ?? false,
        error: error instanceof Error ? `无法加载歌割历史：${error.message}` : '无法加载歌割历史，请重试。',
      }))
    }
  }, [songId, filterVersionId])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    void reloadHistory()
    return () => { requestSequence.current += 1 }
  }, [reloadHistory])

  const canManage = canManageAssignHistory && history?.canManage === true
  const currentHistory = history?.versionId === filterVersionId ? history : undefined
  const snapshots = currentHistory?.snapshots ?? []
  const selectedIndex = Math.max(snapshots.findIndex(({ id }) => id === selectedId), 0)
  const selected = snapshots[selectedIndex]
  const previous = selected && snapshots.find((item, index) => index > selectedIndex && item.assignVersionId === selected.assignVersionId)
  const originalVersion = versions.find(({ id }) => id === selected?.assignVersionId)
  const originalVersionDeleted = !!selected && versions.length > 0 && !originalVersion
  const restoreOverride = restoreTarget?.snapshotId === selected?.id ? restoreTarget?.versionId : undefined
  const defaultCompareVersion =
    versions.find(({ id }) => id === rawSong.activeAssignVersionId)
    ?? originalVersion
    ?? versions[0]
  const compareVersion =
    (restoreOverride ? versions.find(({ id }) => id === restoreOverride) : undefined)
    ?? defaultCompareVersion
  const restoreTargetVersionId = compareVersion?.id ?? (!versions.length && selected?.assignVersionId === 'default' ? 'default' : undefined)
  const restoreTargetVersionName = compareVersion?.name || selected?.assignVersionName || '默认版本'
  const targetDiffersFromSnapshot =
    Boolean(selected && compareVersion && compareVersion.id !== selected.assignVersionId)
  const activeMode = mode === 'current' && !restoreTargetVersionId ? 'snapshot'
    : mode === 'previous' && !previous ? (restoreTargetVersionId ? 'current' : 'snapshot') : mode
  const diff = useMemo(() => {
    if (!selected) return undefined
    if (activeMode === 'snapshot') {
      return computeAssignmentDiff(rawSong, selected.assignments, selected.assignments, selected.tokenSurfaces)
    }
    if (activeMode === 'previous' && previous) {
      return computeAssignmentDiff(rawSong, previous.assignments, selected.assignments, {
        ...previous.tokenSurfaces,
        ...selected.tokenSurfaces,
      })
    }
    return computeAssignmentDiff(rawSong, selected.assignments, getVersionAssignments(rawSong, restoreTargetVersionId), selected.tokenSurfaces)
  }, [selected, activeMode, previous, rawSong, restoreTargetVersionId])

  async function runAction(kind: Action, execute: () => Promise<void>) {
    if (!canManage || actionPending.current) return
    actionPending.current = true
    setAction(kind)
    setActionError('')
    try {
      await execute()
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : '操作失败，请重试。')
    } finally {
      actionPending.current = false
      if (mounted.current) setAction(undefined)
    }
  }

  function createSnapshot() {
    const name = label.trim()
    if (!name) return
    void runAction('create', async () => {
      const { snapshot } = await createAssignSnapshotApi(songId, { versionId: targetVersionId || undefined, label: name })
      if (!mounted.current) return
      setLabel('')
      if (filterVersionId && filterVersionId !== snapshot.assignVersionId) {
        setSelectedId(snapshot.id)
        setFilterVersionId(versions.some(({ id }) => id === snapshot.assignVersionId) ? snapshot.assignVersionId : '')
      } else {
        await reloadHistory(snapshot.id)
      }
      notify('已保存歌割快照')
    })
  }

  function restoreSnapshot(snapshot: AssignHistorySnapshot) {
    if (!canManage || !restoreTargetVersionId || actionPending.current) return
    const deletedVersionNotice = originalVersionDeleted ? `快照原属的版本「${snapshot.assignVersionName || '默认版本'}」已删除。` : ''
    if (!window.confirm(`${deletedVersionNotice}用快照「${snapshotTitle(snapshot)}」恢复目标版本「${restoreTargetVersionName}」的歌割？系统会先确保目标版本当前的歌割已自动备份，再应用历史分配。`)) return
    void runAction('restore', async () => {
      const res = await restoreAssignSnapshotApi(songId, snapshot.id, { targetVersionId: restoreTargetVersionId })
      if (!mounted.current) return
      applySongFromServer(res.song, res.rev)
      setViewAssignVersionId(res.targetVersionId !== res.song.activeAssignVersionId ? res.targetVersionId : undefined)
      await reloadHistory(res.snapshot.id)
      const skipped = res.skippedTokens > 0 ? `；有 ${res.skippedTokens} 处旧词块已变更或移除，未能恢复` : ''
      notify(`已回滚「${res.targetVersionName}」的歌割${skipped}`)
    })
  }

  function deleteSnapshot(snapshot: AssignHistorySnapshot) {
    if (!canManage || actionPending.current) return
    if (!window.confirm(`确定删除「${snapshotTitle(snapshot)}」？这条历史记录将永久移除，当前歌割不会改变。`)) return
    void runAction('delete', async () => {
      await deleteAssignSnapshotApi(songId, snapshot.id)
      if (!mounted.current) return
      await reloadHistory()
      notify('已删除歌割快照')
    })
  }

  const snapshotOnly = activeMode === 'snapshot'
  const orphanChanges = diff?.orphans.filter(({ before, after }) => !isSameAssignList(before, after)).length ?? 0
  const lines = diff?.lines.filter((line) => snapshotOnly || !onlyChanged || line.changedCount > 0) ?? []
  const loading = !currentHistory || currentHistory.status === 'loading'
  const disabled = !!action

  return (
    <Modal title="歌割历史" close={close} wide busy={disabled}>
      <div className="assignHistoryModal">
        <div className="assignHistoryTop">
          <Field label="筛选歌割版本">
            <select value={filterVersionId} disabled={disabled} onChange={(event) => setFilterVersionId(event.target.value)}>
              <option value="">全部歌割版本</option>
              {versions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </Field>
          {canManage && (
            <form className="assignHistorySnapshotForm" onSubmit={(event) => { event.preventDefault(); createSnapshot() }}>
              {versions.length > 1 && (
                <Field label="快照版本">
                  <select value={targetVersionId} disabled={disabled} onChange={(event) => setTargetOverride(event.target.value)}>
                    {versions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                  </select>
                </Field>
              )}
              <Field label="手动快照名称">
                <input
                  value={label}
                  disabled={disabled}
                  maxLength={120}
                  placeholder="输入快照名称，如：排练前定稿"
                  onChange={(event) => setLabel(event.target.value)}
                />
              </Field>
              <button type="submit" className="border" disabled={disabled || !label.trim()}>
                {action === 'create' ? '保存中…' : '保存手动快照'}
              </button>
            </form>
          )}
        </div>
        {actionError && <p className="assignHistoryError error" role="alert">{actionError}</p>}
        {!loading && currentHistory?.status === 'ready' && snapshots.length === 0 ? (
          <div className="assignHistoryEmptyView" role="status">
            <strong>{filterVersionId ? '当前筛选的歌割版本还没有历史记录' : '还没有歌割历史记录'}</strong>
            <p>
              {canManage
                ? '每次修改歌割或回滚时会自动留痕，你也可以在上方输入名称点击「保存手动快照」创建基准点。'
                : '当管理员修改歌割或保存手动快照后，这里会按时间线记录并支持对比。'}
            </p>
            {filterVersionId && (
              <button type="button" className="border" onClick={() => setFilterVersionId('')}>
                查看全部歌割版本
              </button>
            )}
          </div>
        ) : (
        <div className="assignHistoryLayout" aria-busy={loading}>
          <section className="assignHistoryTimeline" aria-label="快照列表">
            <div className="assignHistoryListHead"><h3>时间线</h3>{currentHistory?.status === 'ready' && <small>{snapshots.length} 条</small>}</div>
            <div className="assignHistoryList">
              {loading ? <p className="assignHistoryEmpty" role="status">正在加载歌割历史…</p>
                : currentHistory.status === 'error' ? (
                  <div className="assignHistoryEmpty">
                    <p className="error" role="alert">{currentHistory.error}</p>
                    <button type="button" className="border" disabled={disabled} onClick={() => void reloadHistory()}>重试</button>
                  </div>
                ) : snapshots.map((snapshot) => (
                  <button
                    type="button"
                    key={snapshot.id}
                    className="assignHistoryCard"
                    aria-pressed={snapshot.id === selected?.id}
                    disabled={disabled}
                    onClick={() => { setSelectedId(snapshot.id); setActionError('') }}
                  >
                    <SnapshotBadges snapshot={snapshot} />
                    {snapshot.label && <strong>{snapshot.label}</strong>}
                    {snapshot.summary && <span className="assignHistoryCardSummary">{snapshot.summary}</span>}
                    <SnapshotByline snapshot={snapshot} />
                  </button>
                ))}
            </div>
          </section>
          <section className="assignHistoryDetail" aria-label="快照详情">
            {selected && diff ? (
              <>
                <div className="assignHistoryDetailHead">
                  <div className="assignHistoryHeading">
                    <SnapshotBadges snapshot={selected} />
                    <h3>{snapshotTitle(selected)}</h3>
                    {selected.summary && <p>{selected.summary}</p>}
                    <SnapshotByline snapshot={selected} />
                  </div>
                  {canManage && (
                    <div className="assignHistoryActions">
                      <button
                        type="button"
                        className="primary"
                        disabled={disabled || !restoreTargetVersionId}
                        title={!restoreTargetVersionId ? '没有可恢复的歌割版本' : undefined}
                        onClick={() => restoreSnapshot(selected)}
                      >
                        <RotateCcw />{action === 'restore' ? '回滚中…' : '回滚到此版本'}
                      </button>
                      <button type="button" className="border danger" disabled={disabled} onClick={() => deleteSnapshot(selected)}>
                        <Trash2 />{action === 'delete' ? '删除中…' : '删除'}
                      </button>
                    </div>
                  )}
                </div>
                <div className="assignHistoryCompare">
                  {versions.length > 0 && (
                    <div className="assignHistoryTarget">
                      <Field label={canManage ? '回滚目标版本' : '对比目标版本'}>
                        <select
                          aria-label={canManage ? '回滚目标版本' : '对比目标版本'}
                          value={restoreTargetVersionId}
                          disabled={disabled}
                          onChange={(event) => setRestoreTarget({ snapshotId: selected.id, versionId: event.target.value })}
                        >
                          {versions.map(({ id, name }) => (
                            <option key={id} value={id}>
                              {name}{id === rawSong.activeAssignVersionId ? '（当前默认）' : ''}
                            </option>
                          ))}
                        </select>
                      </Field>
                      {originalVersionDeleted ? (
                        <p>原版本「{selected.assignVersionName || '默认版本'}」已删除。{canManage ? '请确认上方回滚目标版本。' : '请确认上方对比目标版本。'}</p>
                      ) : targetDiffersFromSnapshot ? (
                        <p>快照来自「{selected.assignVersionName || '默认版本'}」，当前将{canManage ? '回滚覆写' : '对比'}「{restoreTargetVersionName}」。</p>
                      ) : (
                        <p>默认指向当前活动版本，可显式改选其他版本{canManage ? '进行回滚' : '进行对比'}。</p>
                      )}
                    </div>
                  )}
                  <div className="assignHistoryModes" role="group" aria-label="比较方式">
                    {VIEW_MODES.map(([id, text]) => (
                      <button
                        type="button"
                        key={id}
                        aria-pressed={id === activeMode}
                        disabled={(id === 'previous' && !previous) || (id === 'current' && !restoreTargetVersionId)}
                        onClick={() => setMode(id)}
                      >{text}</button>
                    ))}
                  </div>
                  <p className="assignHistoryDirection">
                    {activeMode === 'current' ? `历史快照 → 当前版本「${restoreTargetVersionName}」` : activeMode === 'previous' ? '上一条历史 → 所选快照' : '显示此快照保存的歌割'}
                    {activeMode === 'previous' && previous && <small>{snapshotTitle(previous)} · {timeInfo(previous.updatedAt).local}</small>}
                    {!restoreTargetVersionId && <small>没有可对比或恢复的歌割版本。</small>}
                  </p>
                </div>
                <div className="assignHistorySummary">
                  <div>
                    <strong>{snapshotOnly ? `共 ${diff.lines.length} 行、${diff.totalTokens} 处当前词块`
                      : diff.changedTokens || orphanChanges ? `共 ${diff.changedLines} 行、${diff.changedTokens} 处词块有差异`
                      : activeMode === 'current' ? '与当前歌割完全一致' : '与上一条历史的歌割完全一致'}</strong>
                    {!!orphanChanges && <small>另有 {orphanChanges} 处旧词块分配不同</small>}
                  </div>
                  {!snapshotOnly && <CheckBox label="仅显示有变更的行" on={onlyChanged} change={setOnlyChanged} />}
                </div>
                <div className="assignHistoryDiffScroll">
                  {lines.length > 0 ? <DiffLines lines={lines} members={members} snapshotOnly={snapshotOnly} /> : (
                    <p className="assignHistoryEmpty">{diff.lines.length ? '当前歌词中没有分配变化的行。' : '当前歌曲还没有歌词行。'}</p>
                  )}
                  <DiffOrphans orphans={diff.orphans} members={members} snapshotOnly={snapshotOnly} />
                </div>
              </>
            ) : <p className="assignHistoryEmpty">选中一条快照，即可查看当时的歌割分配。</p>}
          </section>
        </div>
        )}
      </div>
    </Modal>
  )
}

export function AssignHistoryModal({ close }: { close: () => void }) {
  const studio = useStudio()
  return <HistoryContent key={studio.rawSong.id} studio={studio} close={close} />
}

export default AssignHistoryModal

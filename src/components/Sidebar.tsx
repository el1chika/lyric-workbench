import { useEffect, useRef, useState, type DragEvent } from 'react'
import {
  PanelLeftClose,
  Plus,
  FolderPlus,
  BookOpenText,
  Settings2,
  Users,
  Music2,
  Trash2,
  ChevronDown,
  Search as SearchIcon,
  ArrowUp,
  ArrowDown,
  GripVertical,
  ArrowUpDown,
  Check,
} from 'lucide-react'
import { useStudio, Search, editable } from './ui'
import type { OpenDialog } from './Modals'
import { linesOf, sortSongs, textOf, type SongSortMode } from '../lib/song'
import type { Song } from '../types'

function lyricHitSnippet(song: Song, needle: string): string | null {
  if (!needle || song.title.toLowerCase().includes(needle)) return null
  for (const line of linesOf(song)) {
    const raw = textOf(line).trim()
    if (!raw) continue
    const idx = raw.toLowerCase().indexOf(needle)
    if (idx < 0) continue
    if (raw.length <= 24) return raw
    if (idx <= 16) return raw.slice(0, 24) + '…'
    const start = Math.max(0, idx - 8)
    const end = Math.min(raw.length, start + 24)
    return '…' + raw.slice(start, end) + (end < raw.length ? '…' : '')
  }
  return null
}

const SORT_KEY = 'lyric_workbench_sort_mode_v1'

function loadSortMode(): SongSortMode {
  try {
    const val = localStorage.getItem(SORT_KEY)
    if (val === 'updated' || val === 'title' || val === 'custom') return val
  } catch {}
  return 'custom'
}

export default function Sidebar({
  open,
  choose,
  collapse,
}: {
  open: OpenDialog
  choose: (id: string) => void
  collapse: (b: boolean) => void
}) {
  const {
    song,
    db,
    isSuperAdmin,
    canEditFull,
    canManageSettings,
    canManageUsers,
    canReorderGroups,
    canReorderSongs,
    openSettings,
    openGroup,
    openUsers,
    deleteSongAction,
    reorderLibraryAction,
    notify,
  } = useStudio()
  const [q, search] = useState(''),
    [fold, setFold] = useState<string[]>([])
  const [sortMode, setSortMode] = useState<SongSortMode>(loadSortMode)
  const [reordering, setReordering] = useState(false)
  const [dragGroupId, setDragGroupId] = useState<string | null>(null)
  const [dragSong, setDragSong] = useState<{ groupId: string; songId: string } | null>(null)
  const [overKey, setOverKey] = useState<string | null>(null)
  const searchWrapRef = useRef<HTMLDivElement>(null)

  const needle = q.trim().toLowerCase()
  const allowCustomReorder = sortMode === 'custom' && !needle
  const canReorderAnyGroup = canReorderGroups && db.groups.length > 1
  const canReorderAnySong = db.groups.some(
    (g) => canReorderSongs(g.id) && db.songs.filter((s) => s.groupId === g.id).length > 1
  )
  const showReorderToggle = allowCustomReorder && (canReorderAnyGroup || canReorderAnySong)
  const isReordering = showReorderToggle && reordering

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editable(e.target) || document.querySelector('dialog[open]')) return
      const isSlash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey
      const isCmdK = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k'
      if (!isSlash && !isCmdK) return
      const input = searchWrapRef.current?.querySelector('input')
      if (!input) return
      e.preventDefault()
      input.focus()
      input.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!showReorderToggle && reordering) {
      setReordering(false)
      setDragGroupId(null)
      setDragSong(null)
      setOverKey(null)
    }
  }, [showReorderToggle, reordering])

  function updateSortMode(next: SongSortMode) {
    setSortMode(next)
    if (next !== 'custom') setReordering(false)
    try { localStorage.setItem(SORT_KEY, next) } catch {}
  }

  const groupsWithSongs = db.groups.map((g) => ({
    group: g,
    list: sortSongs(
      db.songs.filter(
        (s) =>
          s.groupId === g.id &&
          (!needle ||
            [s.title, s.subtitle, g.name, ...linesOf(s).map(textOf)]
              .join(' ')
              .toLowerCase()
              .includes(needle))
      ),
      sortMode
    ),
  }))
  const visibleGroups = needle ? groupsWithSongs.filter((x) => x.list.length > 0) : groupsWithSongs
  const visibleCount = visibleGroups.reduce((sum, x) => sum + x.list.length, 0)

  function openDialog(state: Parameters<OpenDialog>[0]) {
    if (window.innerWidth <= 1050) collapse(true)
    open(state)
  }

  async function moveGroup(groupId: string, step: -1 | 1) {
    const ids = db.groups.map((g) => g.id)
    const idx = ids.indexOf(groupId)
    const targetIdx = idx + step
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return
    const nextIds = [...ids]
    const [moved] = nextIds.splice(idx, 1)
    nextIds.splice(targetIdx, 0, moved)
    try {
      await reorderLibraryAction({ groupIds: nextIds })
    } catch (e) {
      notify((e as Error).message || '团体排序失败')
    }
  }

  async function dropGroup(targetGroupId: string) {
    if (!dragGroupId || dragGroupId === targetGroupId) return
    const ids = db.groups.map((g) => g.id)
    const from = ids.indexOf(dragGroupId)
    const to = ids.indexOf(targetGroupId)
    if (from < 0 || to < 0) return
    ids.splice(from, 1)
    ids.splice(to, 0, dragGroupId)
    setDragGroupId(null)
    setOverKey(null)
    try {
      await reorderLibraryAction({ groupIds: ids })
    } catch (e) {
      notify((e as Error).message || '团体排序失败')
    }
  }

  async function moveSong(groupId: string, songId: string, step: -1 | 1) {
    const ids = sortSongs(db.songs.filter((s) => s.groupId === groupId), 'custom').map((s) => s.id)
    const idx = ids.indexOf(songId)
    const targetIdx = idx + step
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return
    const [moved] = ids.splice(idx, 1)
    ids.splice(targetIdx, 0, moved)
    try {
      await reorderLibraryAction({ songOrderByGroup: { [groupId]: ids } })
    } catch (e) {
      notify((e as Error).message || '歌曲排序失败')
    }
  }

  async function dropSong(groupId: string, targetSongId: string) {
    if (!dragSong || dragSong.groupId !== groupId || dragSong.songId === targetSongId) return
    const ids = sortSongs(db.songs.filter((s) => s.groupId === groupId), 'custom').map((s) => s.id)
    const from = ids.indexOf(dragSong.songId)
    const to = ids.indexOf(targetSongId)
    if (from < 0 || to < 0) return
    ids.splice(from, 1)
    ids.splice(to, 0, dragSong.songId)
    setDragSong(null)
    setOverKey(null)
    try {
      await reorderLibraryAction({ songOrderByGroup: { [groupId]: ids } })
    } catch (e) {
      notify((e as Error).message || '歌曲排序失败')
    }
  }

  return (
    <>
      <div className="shade" aria-hidden="true" onClick={() => collapse(true)} />
      <aside className="sidebar" aria-label="歌曲库">
        <header>
          <img className="logo" src="/workbench.svg" alt="" width={36} height={36} />
          <div>
            <strong>歌词工作台</strong>
            <small>Lyric Workbench</small>
          </div>
          <button className="push" title="收起歌曲库" onClick={() => collapse(true)}>
            <PanelLeftClose />
          </button>
        </header>
        {canEditFull && (isSuperAdmin || db.groups.length > 0) && (
          <button
            className="primary newSong"
            onClick={() => openDialog(db.groups.length ? { type: 'import' } : { type: 'group', id: '' })}
          >
            <Plus />
            新建 / 导入歌曲
          </button>
        )}
        <div
          className="search"
          ref={searchWrapRef}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              search('')
              ;(e.target as HTMLElement).blur()
            }
          }}
        >
          <SearchIcon />
          <Search
            value={q}
            change={(val) => {
              search(val)
              if (val.trim()) setReordering(false)
            }}
            placeholder="搜索歌曲或歌词 (/)"
          />
        </div>
        <div className="sortBar">
          <ArrowUpDown size={13} />
          <select
            aria-label="歌曲排序方式"
            value={sortMode}
            onChange={(e) => updateSortMode(e.target.value as SongSortMode)}
          >
            <option value="custom">自定义顺序</option>
            <option value="updated">最近更新</option>
            <option value="title">歌名 A–Z</option>
          </select>
          {showReorderToggle && (
            <button
              type="button"
              className={'sortToggleBtn ' + (isReordering ? 'primary' : 'border')}
              aria-pressed={isReordering}
              title={isReordering ? '完成排序' : '调整团体和歌曲顺序'}
              onClick={() => setReordering((v) => !v)}
            >
              {isReordering ? <Check size={12} /> : null}
              {isReordering ? '完成' : '排序'}
            </button>
          )}
        </div>
        <div className="library">
          <header>
            歌曲库
            {isSuperAdmin && (
              <button
                title="新建团体"
                className="push"
                onClick={() => {
                  if (window.innerWidth <= 1050) collapse(true)
                  openGroup('')
                }}
              >
                <FolderPlus />
              </button>
            )}
          </header>
          {visibleGroups.map(({ group: g, list }, gIdx) => {
            const hidden = !needle && fold.includes(g.id)
            const canDragGroup = isReordering && canReorderGroups && db.groups.length > 1
            const canSortSongs = isReordering && canReorderSongs(g.id) && list.length > 1
            const canManageThisGroup = canReorderSongs(g.id)
            return (
              <section
                key={g.id}
                className={overKey === 'g:' + g.id ? 'dragOverGroup' : ''}
                draggable={canDragGroup}
                onDragStart={(e: DragEvent) => {
                  if (!canDragGroup || dragSong) return
                  setDragGroupId(g.id)
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', 'group:' + g.id)
                }}
                onDragOver={(e: DragEvent) => {
                  if (dragGroupId && dragGroupId !== g.id) {
                    e.preventDefault()
                    setOverKey('g:' + g.id)
                  }
                }}
                onDragLeave={() => {
                  if (overKey === 'g:' + g.id) setOverKey(null)
                }}
                onDrop={(e: DragEvent) => {
                  if (dragGroupId && dragGroupId !== g.id) {
                    e.preventDefault()
                    void dropGroup(g.id)
                  }
                }}
                onDragEnd={() => {
                  setDragGroupId(null)
                  setOverKey(null)
                }}
              >
                <header className="groupHeader">
                  {canDragGroup && (
                    <span className="dragHandle" title="拖动调整团体顺序" aria-hidden="true">
                      <GripVertical size={13} />
                    </span>
                  )}
                  <button
                    className="groupName"
                    title={g.name}
                    aria-expanded={!hidden}
                    onClick={() => setFold(hidden ? fold.filter((f) => f !== g.id) : [...fold, g.id])}
                  >
                    <ChevronDown className={hidden ? 'fold' : ''} />
                    <span className="groupLabelText">{g.name}</span>
                    <small>{list.length}</small>
                  </button>
                  {isReordering ? (
                    canDragGroup && (
                      <div className="groupActions">
                        <button
                          className="miniOrderBtn"
                          title="团体上移"
                          aria-label={`${g.name}上移`}
                          disabled={gIdx === 0}
                          onClick={() => void moveGroup(g.id, -1)}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          className="miniOrderBtn"
                          title="团体下移"
                          aria-label={`${g.name}下移`}
                          disabled={gIdx === visibleGroups.length - 1}
                          onClick={() => void moveGroup(g.id, 1)}
                        >
                          <ArrowDown size={12} />
                        </button>
                      </div>
                    )
                  ) : (
                    canManageThisGroup && (
                      <div className="groupActions">
                        <button
                          title="管理团体与 AI 配置"
                          onClick={() => {
                            if (window.innerWidth <= 1050) collapse(true)
                            openGroup(g.id)
                          }}
                        >
                          <Users />
                        </button>
                        <button title="在此团体新建歌曲" onClick={() => openDialog({ type: 'import', id: g.id })}>
                          <Plus />
                        </button>
                      </div>
                    )
                  )}
                </header>
                {!hidden &&
                  list.map((s, sIdx) => {
                    const hitSnippet = lyricHitSnippet(s, needle)
                    return (
                    <div
                      className={
                        'songItem flex ' +
                        (s.id === song.id ? 'active ' : '') +
                        (isReordering ? 'reordering ' : '') +
                        (overKey === 's:' + s.id ? 'dragOverSong' : '')
                      }
                      key={s.id}
                      draggable={canSortSongs}
                      onDragStart={(e: DragEvent) => {
                        if (!canSortSongs) return
                        e.stopPropagation()
                        setDragSong({ groupId: g.id, songId: s.id })
                        e.dataTransfer.effectAllowed = 'move'
                        e.dataTransfer.setData('text/plain', 'song:' + s.id)
                      }}
                      onDragOver={(e: DragEvent) => {
                        if (dragSong && dragSong.groupId === g.id && dragSong.songId !== s.id) {
                          e.preventDefault()
                          e.stopPropagation()
                          setOverKey('s:' + s.id)
                        }
                      }}
                      onDragLeave={() => {
                        if (overKey === 's:' + s.id) setOverKey(null)
                      }}
                      onDrop={(e: DragEvent) => {
                        if (dragSong && dragSong.groupId === g.id && dragSong.songId !== s.id) {
                          e.preventDefault()
                          e.stopPropagation()
                          void dropSong(g.id, s.id)
                        }
                      }}
                      onDragEnd={() => {
                        setDragSong(null)
                        setOverKey(null)
                      }}
                    >
                      {canSortSongs && (
                        <span className="dragHandle" title="拖动调整歌曲顺序" aria-hidden="true">
                          <GripVertical size={12} />
                        </span>
                      )}
                      <button
                        className="songSelectBtn"
                        title={s.title}
                        aria-current={s.id === song.id ? 'page' : undefined}
                        onClick={() => choose(s.id)}
                      >
                        <Music2 />
                        {hitSnippet ? (
                          <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1, textAlign: 'left' }}>
                            <span>{s.title}</span>
                            <small
                              className="searchHit"
                              style={{
                                display: 'block',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                fontSize: 11,
                                fontWeight: 450,
                                color: 'var(--muted)',
                              }}
                            >
                              命中：{hitSnippet}
                            </small>
                          </span>
                        ) : (
                          <span>{s.title}</span>
                        )}
                      </button>
                      {isReordering ? (
                        canSortSongs && (
                          <div className="songOrderBtns">
                            <button
                              className="miniOrderBtn"
                              title="上移"
                              aria-label={`${s.title}上移`}
                              disabled={sIdx === 0}
                              onClick={() => void moveSong(g.id, s.id, -1)}
                            >
                              <ArrowUp size={12} />
                            </button>
                            <button
                              className="miniOrderBtn"
                              title="下移"
                              aria-label={`${s.title}下移`}
                              disabled={sIdx === list.length - 1}
                              onClick={() => void moveSong(g.id, s.id, 1)}
                            >
                              <ArrowDown size={12} />
                            </button>
                          </div>
                        )
                      ) : (
                        canManageThisGroup && (
                          <button
                            className="danger songDelBtn"
                            title="删除歌曲"
                            onClick={async () => {
                              if (!confirm('删除《' + s.title + '》及其所有批注？此操作无法撤销。')) return
                              try {
                                await deleteSongAction(s.id)
                              } catch (e) {
                                notify((e as Error).message || '删除歌曲失败')
                              }
                            }}
                          >
                            <Trash2 />
                          </button>
                        )
                      )}
                    </div>
                  )})}
              </section>
            )
          })}
          {needle && visibleCount === 0 && <p className="noHits">没有找到歌曲</p>}
        </div>
        {(canEditFull || canManageUsers || canManageSettings) && (
          <footer>
            {canEditFull && (
              <button onClick={() => openDialog({ type: 'dict' })}>
                <BookOpenText />
                常用词库<small className="push">{db.customDict.length}</small>
              </button>
            )}
            {canManageUsers && (
              <button
                onClick={() => {
                  if (window.innerWidth <= 1050) collapse(true)
                  openUsers()
                }}
              >
                <Users />
                用户管理
              </button>
            )}
            {canManageSettings && (
              <button
                onClick={() => {
                  if (window.innerWidth <= 1050) collapse(true)
                  openSettings()
                }}
              >
                <Settings2 />
                设置
              </button>
            )}
          </footer>
        )}
      </aside>
    </>
  )
}

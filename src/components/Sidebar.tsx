import { useState } from 'react'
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
} from 'lucide-react'
import { useStudio, Search } from './ui'
import type { OpenDialog } from './Modals'
import { linesOf, textOf } from '../lib/song'

export default function Sidebar({
  open,
  choose,
  collapse,
}: {
  open: OpenDialog
  choose: (id: string) => void
  collapse: (b: boolean) => void
}) {
  const { song, db, commit, openSettings, openGroup } = useStudio()
  const [q, search] = useState(''),
    [fold, setFold] = useState<string[]>([])
  const needle = q.trim().toLowerCase()
  const groupsWithSongs = db.groups.map((g) => ({
    group: g,
    list: db.songs.filter(
      (s) =>
        s.groupId === g.id &&
        (!needle ||
          [s.title, s.subtitle, g.name, ...linesOf(s).map(textOf)]
            .join(' ')
            .toLowerCase()
            .includes(needle))
    ),
  }))
  const visibleGroups = needle ? groupsWithSongs.filter((x) => x.list.length > 0) : groupsWithSongs
  const visibleCount = visibleGroups.reduce((sum, x) => sum + x.list.length, 0)
  function openDialog(state: Parameters<OpenDialog>[0]) {
    if (window.innerWidth <= 1050) collapse(true)
    open(state)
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
        <button
          className="primary newSong"
          onClick={() => openDialog(db.groups.length ? { type: 'import' } : { type: 'group', id: '' })}
        >
          <Plus />
          新建 / 导入歌曲
        </button>
        <div className="search">
          <SearchIcon />
          <Search value={q} change={search} placeholder="搜索歌曲或歌词" />
        </div>
        <div className="library">
          <header>
            歌曲库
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
          </header>
          {visibleGroups.map(({ group: g, list }) => {
            const hidden = !needle && fold.includes(g.id)
            return (
              <section key={g.id}>
                <header>
                  <button
                    className="groupName"
                    onClick={() => setFold(hidden ? fold.filter((f) => f !== g.id) : [...fold, g.id])}
                  >
                    <ChevronDown className={hidden ? 'fold' : ''} />
                    {g.name}
                    <small>{list.length}</small>
                  </button>
                  <button
                    className="push"
                    title="管理团体成员"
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
                </header>
                {!hidden &&
                  list.map((s) => (
                    <div className={'songItem flex ' + (s.id === song.id ? 'active' : '')} key={s.id}>
                      <button onClick={() => choose(s.id)}>
                        <Music2 />
                        <span>{s.title}</span>
                      </button>
                      <button
                        className="danger"
                        title="删除歌曲"
                        onClick={() => {
                          if (!confirm('删除《' + s.title + '》及其所有批注？此操作无法撤销。')) return
                          let next = ''
                          commit((d) => {
                            d.songs = d.songs.filter((x) => x.id !== s.id)
                            next = d.songs[0]?.id || ''
                          })
                          if (s.id === song.id) choose(next)
                        }}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  ))}
              </section>
            )
          })}
          {needle && visibleCount === 0 && <p className="noHits">没有找到歌曲</p>}
        </div>
        <footer>
          <button onClick={() => openDialog({ type: 'dict' })}>
            <BookOpenText />
            常用词库<small className="push">{db.customDict.length}</small>
          </button>
          <button
            onClick={() => {
              if (window.innerWidth <= 1050) collapse(true)
              openSettings()
            }}
          >
            <Settings2 />
            设置
          </button>
        </footer>
      </aside>
    </>
  )
}

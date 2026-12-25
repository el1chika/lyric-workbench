// Synthetic, in-memory useLibrary driver. Each mount has private globals (including its timers),
// so two mounts can share localStorage without accidentally sharing a tab or a React state slot.
import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import { buildSync } from 'esbuild'

const bundle = buildSync({
  absWorkingDir: import.meta.dirname, entryPoints: ['../src/lib/useLibrary.ts'],
  format: 'cjs', bundle: true, write: false, external: ['react'],
}).outputFiles[0].text
const runModule = compileFunction(bundle, [
  'module', 'require', 'window', 'document', 'location', 'localStorage', 'sessionStorage',
  'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'confirm', 'alert',
])

const date = '2026-01-01T00:00:00.000Z'
export function makeSong(id = 'a') {
  return {
    id, groupId: 'g', title: `Song ${id}`, createdAt: date, updatedAt: date, comments: [],
    members: [{ id: 'm1', name: 'One', color: '#aabbcc' }, { id: 'm2', name: 'Two', color: '#ccbbaa' }],
    sections: [{ id: 's1', code: '1A', label: 'Verse', kind: 'verse', lines: [{
      id: 'l1', code: 'L01', tokens: ['甲', '乙', '丙'].map((surface, i) => ({ id: `t${i + 1}`, surface })),
    }] }],
    activeAssignVersionId: 'v1', assignVersions: [{
      id: 'v1', name: 'Main', assignments: {}, marks: {}, createdAt: date, updatedAt: date,
    }],
  }
}
export function makeDB() {
  const songs = [makeSong('a'), makeSong('b')]
  return {
    version: 1, rev: 7, songs, customDict: [],
    groups: [{ id: 'g', name: 'Group', members: structuredClone(songs[0].members), createdAt: date }],
    settings: { reviewerName: '', llm: { endpoint: '', apiKey: '', model: '' } },
  }
}
export function makeUser(role = 'group_admin', id = 'alice') {
  return { id, username: id, displayName: id, role, groupIds: ['g'], canAssignLyrics: role === 'member',
    createdAt: date, updatedAt: date }
}
export function makeStorage() {
  const data = new Map()
  return {
    writes: [], get length() { return data.size }, key: i => [...data.keys()][i] ?? null,
    getItem: key => data.get(key) ?? null,
    setItem(key, value) {
      data.set(key, String(value))
      this.writes.push({ key, value: String(value) })
    },
    removeItem: key => data.delete(key), clear: () => data.clear(),
  }
}

// Only supply the React primitives imported by this hook; never replace the hook or API module.
// Render on read to batch synchronous calls. Layout effects precede passive effects, with cleanup.
function renderer() {
  const slots = []
  let index, layout, passive, result, dirty = true
  const slot = () => slots[index++] ??= {}
  const changed = (s, deps) => !deps || !s.deps || deps.length !== s.deps.length ||
    deps.some((value, i) => !Object.is(s.deps[i], value))
  function effect(queue, fn, deps) {
    const s = slot()
    if (!changed(s, deps)) return
    s.deps = deps
    queue.push(() => { s.cleanup?.(); s.cleanup = fn() })
  }
  const hooks = {
    useState(initial) {
      const s = slot()
      if (!s.set) {
        s.value = typeof initial === 'function' ? initial() : initial
        s.set = next => {
          const value = typeof next === 'function' ? next(s.value) : next
          if (!Object.is(value, s.value)) { s.value = value; dirty = true }
        }
      }
      return [s.value, s.set]
    },
    useRef: current => slot().ref ??= { current },
    useMemo(fn, deps) {
      const s = slot()
      if (changed(s, deps)) { s.value = fn(); s.deps = deps }
      return s.value
    },
    useEffect: (fn, deps) => effect(passive, fn, deps),
    useLayoutEffect: (fn, deps) => effect(layout, fn, deps),
  }
  return {
    hooks,
    read(useLibrary) {
      for (let pass = 0; dirty; pass++) {
        assert.ok(pass < 30, 'useLibrary did not settle')
        index = 0; dirty = false; layout = []; passive = []
        result = useLibrary()
        for (const run of [...layout, ...passive]) run()
      }
      return result
    },
    unmount() { for (const s of slots) s.cleanup?.() },
  }
}

function clock() {
  let now = 0, id = 0
  const timers = new Map()
  function add(fn, delay = 0, interval = 0) {
    timers.set(++id, { fn, due: now + delay, interval })
    return id
  }
  return {
    setTimeout: (fn, ms) => add(fn, ms), setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: key => timers.delete(key), clearInterval: key => timers.delete(key),
    tick(ms) {
      const end = now + ms
      for (;;) {
        const first = [...timers].sort((a, b) => a[1].due - b[1].due)[0]
        if (!first || first[1].due > end) break
        const [key, timer] = first
        now = timer.due
        if (timer.interval) timer.due += timer.interval
        else timers.delete(key)
        timer.fn()
      }
      now = end
    },
  }
}

// Model the wire contract, including a strict version check, not client retry or merge policy.
function respond(server, { method, path, headers, body }) {
  const { db, user, authMode } = server
  const json = Response.json
  const conflict = () => json({ error: 'stale', rev: db.rev }, { status: 409 })
  switch (`${method} ${path}`) {
    case 'GET /api/auth/me': return json({ user, authMode })
    case 'POST /api/auth/login': return json({ user })
    case 'POST /api/auth/logout': return json({ ok: true })
    case 'GET /api/db': return json(db)
    case 'GET /api/db/rev': return json({ rev: db.rev })
    case 'PUT /api/db': {
      if (body.rev !== db.rev) return conflict()
      const { knownComments, ...next } = structuredClone(body)
      server.db = { ...next, rev: db.rev + 1 }
      return json({ rev: server.db.rev, added: [], hasApiKey: false, hasStoredKey: false, storedEndpointMatches: false })
    }
    case 'PUT /api/groups/g': return json({ rev: ++db.rev, group: body.group, songs: db.songs })
    case 'POST /api/songs/a/comments':
      db.songs[0].updatedAt = body.createdAt
      db.songs[0].comments.push(body)
      return json({ rev: ++db.rev, comment: body })
    case 'PATCH /api/songs/a/member-assignments':
      return json({ ok: true, rev: ++db.rev, song: db.songs[0], versionId: 'v1', versionName: 'Main', changedCount: 1 })
  }
  const songPath = /^\/api\/songs\/([^/]+)$/.exec(path)
  if ((songPath && ['PUT', 'DELETE'].includes(method)) || (path === '/api/custom-dict' && method === 'PUT')) {
    const rev = headers.get('x-library-rev') ?? body?.rev
    if (rev == null) return json({ error: 'missing revision' }, { status: 428 })
    if (Number(rev) !== db.rev) return conflict()
    if (!songPath) {
      db.customDict = body.customDict
      return json({ rev: ++db.rev, customDict: db.customDict })
    }
    const id = decodeURIComponent(songPath[1])
    const i = db.songs.findIndex(song => song.id === id)
    if (method === 'DELETE') {
      if (i >= 0) db.songs.splice(i, 1)
      return json({ rev: ++db.rev, ok: true })
    }
    const { knownComments, rev: _, ...song } = structuredClone(body)
    const added = (db.songs[i]?.comments || []).filter(c => !knownComments.includes(c.id))
    song.comments.push(...added.filter(c => !song.comments.some(existing => existing.id === c.id)))
    db.songs[i < 0 ? db.songs.length : i] = song
    return json({ rev: ++db.rev, song, added: added.map(comment => ({ songId: id, comment })) })
  }
  throw Error(`Unhandled request: ${method} ${path}`)
}

export async function mountLibrary(t, options = {}) {
  const { role = 'group_admin', db = makeDB(), localStorage = makeStorage(), sessionStorage = makeStorage() } = options
  const server = { db: structuredClone(db), authMode: role === 'local' ? 'local' : 'users',
    user: role === 'local' ? null : makeUser(role) }
  const requests = [], alerts = [], confirms = [], overrides = [], unexpected = []
  const window = Object.assign(new EventTarget(), clock(), {
    location: { search: '' }, localStorage, sessionStorage,
    alert(message) { alerts.push(message) },
    confirm(message) { confirms.push(message); return options.confirm?.(message) ?? true },
  })
  const document = Object.assign(new EventTarget(), { hidden: false, querySelector: () => null })
  async function fetch(path, init = {}) {
    const req = { method: init.method || 'GET', path, headers: new Headers(init.headers),
      body: init.body && JSON.parse(init.body) }
    requests.push(req)
    const index = overrides.findIndex(o => o.method === req.method && o.path === path)
    const handler = index >= 0 ? overrides.splice(index, 1)[0].handler : options.fetch
    const next = () => {
      try { return respond(server, req) } catch (error) { unexpected.push(error); throw error }
    }
    return handler ? handler(req, next) : next()
  }
  const view = renderer(), module = { exports: {} }
  runModule(module, name => { assert.equal(name, 'react'); return view.hooks }, window, document,
    window.location, localStorage, sessionStorage, fetch, window.setTimeout, window.clearTimeout,
    window.setInterval, window.clearInterval, window.confirm, window.alert)
  const h = {
    localStorage, sessionStorage, server, requests, alerts, confirms, document, tick: window.tick,
    get lib() { return view.read(module.exports.useLibrary) },
    async settle() { void h.lib; await nextTurn(); return h.lib },
    emit(type) {
      const event = new Event(type, { cancelable: true })
      if (type === 'beforeunload') Object.defineProperty(event, 'returnValue', { writable: true })
      const target = type === 'visibilitychange' ? document : window
      target.dispatchEvent(event)
      return event
    },
    once(method, path, handler) { overrides.push({ method, path, handler }) },
    hold(method, path) {
      const gate = Promise.withResolvers()
      h.once(method, path, async (_req, next) => { const response = next(); await gate.promise; return response })
      return gate.resolve
    },
    unmount() { view.unmount(); if (unexpected.length) throw unexpected[0] },
  }
  t?.after(h.unmount)
  await h.settle()
  if (!options.expectLoadFailure) assert.ok(h.lib.ready, h.lib.error || 'Synthetic library did not load')
  return h
}

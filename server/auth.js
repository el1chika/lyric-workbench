import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { writeAtomic } from './secrets.js'

export const ROLES = ['super_admin', 'group_admin', 'reviewer', 'member']
const COOKIE = 'lyric_sid'
const SESSION_SECONDS = 14 * 24 * 60 * 60
const LOGIN_WINDOW = 15 * 60 * 1000
const LOGIN_LIMIT = 10
const USERNAME = /^[a-zA-Z0-9._-]{2,32}$/
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const dummySalt = 'lyric-workbench-unknown-user'
const dummyHash = Buffer.alloc(64)
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const now = () => new Date().toISOString()
const fail = (status, message) => Object.assign(new Error(message), { status, publicMessage: message })
export const localAdmin = Object.freeze({ id: 'local_admin', username: 'local_admin', displayName: 'Local', role: 'super_admin', groupIds: [] })
export const validUsername = (value) => typeof value === 'string' && USERNAME.test(value)
const validPassword = (value) => typeof value === 'string' && value.length >= 8 && value.length <= 1024

export const canAccessGroup = (user, groupId) => Boolean(user && (
  user.role === 'super_admin' ||
  (user.role === 'reviewer' && !user.groupIds.length) || user.groupIds.includes(groupId)
))
export const canEditSongFull = (user, song) => ['super_admin', 'group_admin'].includes(user?.role) && canAccessGroup(user, song.groupId)
export const canEditSongLight = (user, song) => ['super_admin', 'group_admin', 'reviewer'].includes(user?.role) && canAccessGroup(user, song.groupId)
export const canEditAssignOnly = (user, song) => Boolean(user && user.role === 'member' && user.canAssignLyrics === true && canAccessGroup(user, song.groupId))
export const canViewAssignHistory = (user, song) => canAccessGroup(user, song.groupId)
export const canManageAssignHistory = canEditSongFull
export const canManageAudio = canEditSongFull
export const canManageUser = (actor, targetRole, targetGroupIds) => actor?.role === 'super_admin' || (
  actor?.role === 'group_admin' && ['reviewer', 'member'].includes(targetRole) &&
  targetGroupIds.length > 0 && targetGroupIds.every((id) => actor.groupIds.includes(id))
)

export function filterSongForUser(song, user) {
  if (user.role === 'member') {
    const { shareToken, notes, ...visible } = song
    const bound = new Set(user.memberBindings?.filter(({ groupId }) => groupId === song.groupId).map(({ memberId }) => memberId))
    visible.comments = song.comments.filter((comment) => !comment.targetMemberIds?.length || comment.targetMemberIds.some((id) => bound.has(id)))
    return visible
  }
  if (user.role === 'reviewer') {
    const { shareToken, ...visible } = song
    return visible
  }
  return song
}

export function filterDbForUser(db, user) {
  if (user.role === 'super_admin') return db
  return {
    ...db,
    groups: db.groups.filter((group) => canAccessGroup(user, group.id)),
    songs: db.songs.filter((song) => canAccessGroup(user, song.groupId)).map((song) => filterSongForUser(song, user)),
    settings: {
      ...db.settings,
      llm: { endpoint: '', model: '', apiKey: '', hasApiKey: false, hasStoredKey: false, hasGlobalFallback: Boolean(db.settings.llm.hasGlobalFallback) },
    },
  }
}

function passwordFields(password) {
  const salt = randomBytes(16).toString('hex')
  return { salt, passwordHash: scryptSync(password, salt, 64).toString('hex') }
}

function passwordMatches(password, user) {
  if (typeof password !== 'string' || password.length > 1024) return false
  const expected = user ? Buffer.from(user.passwordHash, 'hex') : dummyHash
  const actual = scryptSync(password, user?.salt ?? dummySalt, 64)
  return expected.length === actual.length && timingSafeEqual(expected, actual) && Boolean(user)
}

function publicUser(user) {
  if (!user) return null
  const { id, username, displayName, role, groupIds, memberBindings, disabled, createdAt, updatedAt } = user
  return { id, username, displayName, role, groupIds, memberBindings, disabled, createdAt, updatedAt,
    ...(role === 'member' ? { canAssignLyrics: Boolean(user.canAssignLyrics) } : {}),
  }
}

function readRecords(file, label, valid, missing) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(value) || !value.every(valid)) throw new Error('Invalid records')
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return missing
    throw new Error(`Cannot read ${label}; check or restore the file before restarting`)
  }
}

function validUser(value) {
  return value && typeof value.id === 'string' && validUsername(value.username) && ROLES.includes(value.role) &&
    Array.isArray(value.groupIds) && value.groupIds.every((id) => typeof id === 'string') &&
    (!Object.hasOwn(value, 'memberBindings') || (Array.isArray(value.memberBindings) && value.memberBindings.every((b) => b && typeof b.groupId === 'string' && typeof b.memberId === 'string'))) &&
    (!Object.hasOwn(value, 'canAssignLyrics') || typeof value.canAssignLyrics === 'boolean') &&
    /^[a-f0-9]{128}$/.test(value.passwordHash) && /^[a-f0-9]{32}$/.test(value.salt)
}

function normalizedDetails(body, current) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Invalid user')
  const displayName = body.displayName ?? current?.displayName ?? body.username
  const role = body.role ?? current?.role
  const groupIds = body.groupIds ?? current?.groupIds ?? []
  const disabled = body.disabled ?? current?.disabled ?? false
  const assignPermissionSpecified = Object.hasOwn(body, 'canAssignLyrics')
  if (assignPermissionSpecified && typeof body.canAssignLyrics !== 'boolean') throw fail(400, 'Invalid user details')
  const currentAssignPermission = current?.role === 'member' ? current.canAssignLyrics : undefined
  const canAssignLyrics = role === 'member' ? (assignPermissionSpecified ? body.canAssignLyrics : currentAssignPermission) : undefined
  if (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 120 || !ROLES.includes(role) ||
    !Array.isArray(groupIds) || groupIds.some((id) => typeof id !== 'string' || !id || id.length > 200) ||
    typeof disabled !== 'boolean') throw fail(400, 'Invalid user details')
  const normalizedGroups = [...new Set(groupIds)]
  const bindingsSpecified = Object.hasOwn(body, 'memberBindings')
  const bindingInput = bindingsSpecified ? body.memberBindings : (current?.memberBindings ?? []).filter((b) => normalizedGroups.includes(b.groupId))
  if (!Array.isArray(bindingInput) || bindingInput.some((b) => !b || !normalizedGroups.includes(b.groupId) || typeof b.memberId !== 'string' || !b.memberId || b.memberId.length > 200)) {
    throw fail(400, 'Invalid member bindings')
  }
  const memberBindings = role === 'member' ? bindingInput.map(({ groupId, memberId }) => ({ groupId, memberId })) : undefined
  return { displayName: displayName.trim(), role, groupIds: normalizedGroups, memberBindings, disabled, canAssignLyrics }
}

export function openAuth(root, env = process.env) {
  const mode = env.AUTH_MODE === 'users' ? 'users' : 'local'
  if (mode === 'local') return { mode, authenticate: () => localAdmin }
  const usersFile = path.join(root, 'users.json')
  const sessionsFile = path.join(root, 'sessions.json')
  let users = readRecords(usersFile, 'users.json', validUser, null)
  const persist = (file, records) => writeAtomic(file, JSON.stringify(records, null, 2))
  if (users === null) {
    const username = env.INIT_ADMIN_USER
    const password = env.INIT_ADMIN_PASS
    if (!validUsername(username) || !validPassword(password)) {
      throw new Error('AUTH_MODE=users requires INIT_ADMIN_USER (2–32 letters, digits, dots, underscores or hyphens) and INIT_ADMIN_PASS (at least 8 characters) for first startup')
    }
    const timestamp = now()
    users = [{ id: randomUUID(), username, displayName: username, role: 'super_admin', groupIds: [], disabled: false, createdAt: timestamp, updatedAt: timestamp, ...passwordFields(password) }]
    persist(usersFile, users)
  }
  let sessions = readRecords(sessionsFile, 'sessions.json', (s) => s && /^[a-f0-9]{64}$/.test(s.hash) && typeof s.userId === 'string' && Number.isSafeInteger(s.expiresAt), [])
  const failures = new Map()
  let lastPrune = 0
  const activeSession = (s) => s.expiresAt > Date.now()
  function saveSessions(next) {
    persist(sessionsFile, next)
    sessions = next
  }
  function sessionToken(req) {
    const value = req.get('cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
    return TOKEN.test(value ?? '') ? value : null
  }
  function authenticate(req) {
    const token = sessionToken(req)
    if (!token) return null
    const session = sessions.find((s) => s.hash === sha256(token) && activeSession(s))
    return session ? publicUser(users.find((user) => user.id === session.userId && !user.disabled)) : null
  }
  function setCookie(req, res, token, seconds) {
    const forwarded = req.get('x-forwarded-proto')?.split(',')[0].trim().toLowerCase()
    const secure = env.COOKIE_SECURE === 'true' || ((env.COOKIE_SECURE === 'auto' || !env.COOKIE_SECURE) && (req.secure || forwarded === 'https'))
    res.set('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${seconds}${secure ? '; Secure' : ''}`)
  }
  function createSession(req, res, userId, revokeExisting = false) {
    const token = randomBytes(32).toString('base64url')
    const previousToken = sessionToken(req)
    const previousHash = previousToken && sha256(previousToken)
    saveSessions([...sessions.filter((s) => activeSession(s) && s.hash !== previousHash && (!revokeExisting || s.userId !== userId)), {
      hash: sha256(token), userId, expiresAt: Date.now() + SESSION_SECONDS * 1000,
    }])
    setCookie(req, res, token, SESSION_SECONDS)
  }
  function login(req, res) {
    const username = req.body?.username
    const password = req.body?.password
    const canonical = validUsername(username) ? username.toLowerCase() : null
    const keys = [`ip:${req.ip}`, ...(canonical ? [`user:${canonical}`] : [])]
    const time = Date.now()
    if (time - lastPrune > 60_000) {
      for (const [key, times] of failures) if (times.at(-1) <= time - LOGIN_WINDOW) failures.delete(key)
      lastPrune = time
    }
    const recent = keys.map((key) => (failures.get(key) ?? []).filter((at) => at > time - LOGIN_WINDOW))
    const retry = recent.reduce((max, times) => times.length >= LOGIN_LIMIT ? Math.max(max, times[0] + LOGIN_WINDOW - time) : max, 0)
    if (retry > 0) {
      res.set('Retry-After', String(Math.ceil(retry / 1000)))
      throw fail(429, 'Too many login attempts')
    }
    const user = canonical && users.find((row) => row.username.toLowerCase() === canonical)
    if (!passwordMatches(password, user) || user.disabled) {
      keys.forEach((key, index) => failures.set(key, [...recent[index], time]))
      throw fail(401, 'Invalid username or password')
    }
    createSession(req, res, user.id)
    return publicUser(user)
  }
  function logout(req, res) {
    const token = sessionToken(req)
    if (token) {
      const hash = sha256(token)
      const next = sessions.filter((s) => s.hash !== hash && activeSession(s))
      if (next.length !== sessions.length) saveSessions(next)
    }
    setCookie(req, res, '', 0)
  }
  function updateUsers(next, revokeId) {
    if (!next.some((user) => user.role === 'super_admin' && !user.disabled)) throw fail(409, 'Cannot remove the last active super administrator')
    // Revoke before committing permissions/password: a disk error must not leave a stale live session.
    if (revokeId && sessions.some((s) => s.userId === revokeId)) saveSessions(sessions.filter((s) => s.userId !== revokeId && activeSession(s)))
    persist(usersFile, next)
    users = next
  }
  function changePassword(req, res) {
    const { currentPassword, newPassword } = req.body ?? {}
    const user = users.find((row) => row.id === req.user?.id && !row.disabled)
    if (!user || !passwordMatches(currentPassword, user)) throw fail(403, 'Current password is incorrect')
    if (!validPassword(newPassword)) throw fail(400, 'Password must be at least 8 characters')
    const next = { ...user, ...passwordFields(newPassword), updatedAt: now() }
    updateUsers(users.map((row) => row === user ? next : row), user.id)
    createSession(req, res, user.id, true)
  }
  function listUsers(actor) {
    if (!['super_admin', 'group_admin'].includes(actor.role)) throw fail(403, 'Forbidden')
    return users.filter((user) => canManageUser(actor, user.role, user.groupIds)).map(publicUser)
  }
  function createUser(actor, body) {
    if (!['super_admin', 'group_admin'].includes(actor.role)) throw fail(403, 'Forbidden')
    const details = normalizedDetails(body)
    if (!canManageUser(actor, details.role, details.groupIds)) throw fail(403, 'Forbidden')
    if (!validUsername(body.username) || !validPassword(body.password)) throw fail(400, 'Invalid username or password (at least 8 characters)')
    if (users.some((user) => user.username.toLowerCase() === body.username.toLowerCase())) throw fail(409, 'Username already exists')
    const timestamp = now()
    const user = { ...details, id: randomUUID(), username: body.username, createdAt: timestamp, updatedAt: timestamp, ...passwordFields(body.password) }
    updateUsers([...users, user])
    return publicUser(user)
  }
  function manageableUser(actor, id) {
    if (!['super_admin', 'group_admin'].includes(actor.role)) throw fail(403, 'Forbidden')
    const user = users.find((row) => row.id === id)
    if (!user) throw fail(404, 'User not found')
    if (!canManageUser(actor, user.role, user.groupIds)) throw fail(403, 'Forbidden')
    return user
  }
  function updateUser(actor, id, body) {
    const user = manageableUser(actor, id)
    const details = normalizedDetails(body, user)
    if (!canManageUser(actor, details.role, details.groupIds)) throw fail(403, 'Forbidden')
    const password = body.password
    if (password !== undefined && !validPassword(password)) throw fail(400, 'Password must be at least 8 characters')
    const next = { ...user, ...details, ...(password === undefined ? {} : passwordFields(password)), updatedAt: now() }
    const revoke = password !== undefined || details.disabled !== user.disabled || details.role !== user.role
    updateUsers(users.map((row) => row === user ? next : row), revoke ? user.id : undefined)
    return publicUser(next)
  }
  function deleteUser(actor, id) {
    const user = manageableUser(actor, id)
    if (actor.id === id) throw fail(403, 'Cannot delete your own account')
    updateUsers(users.filter((row) => row !== user), user.id)
  }
  return { mode, authenticate, login, logout, changePassword, listUsers, createUser, updateUser, deleteUser }
}

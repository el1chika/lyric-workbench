import assert from 'node:assert/strict'
import test from 'node:test'
import { sameDictBase, sameSongBase } from '../src/lib/saveBaseline.ts'

const start = '2026-01-01T00:00:00.000Z'
const later = '2026-01-01T00:00:01.000Z'
const guest = {
  id: 'guest', lineId: 'GLOBAL', body: 'Comment', category: 'other', status: 'open',
  quote: '', suggestion: '', author: 'Guest', createdAt: later,
}
const song = {
  id: 'song', groupId: 'group', title: 'Demo', createdAt: start, updatedAt: start,
  members: [{ id: 'm', name: 'Member', color: '#fff' }],
  sections: [{ id: 's', code: 'A', label: 'Verse', kind: 'verse', lines: [
    { id: 'l', code: 'L01', tokens: [{ id: 't', surface: 'Hi', assign: ['m'] }] },
  ] }],
  activeAssignVersionId: 'v', assignVersions: [{
    id: 'v', name: 'Main', assignments: { t: ['m'] }, marks: {}, createdAt: start, updatedAt: start,
  }],
  comments: [{ ...guest, id: 'old', createdAt: start, authorUserId: 'reviewer' }],
}

test('a new song can retry only if its id is still absent; deletion and recreation conflict', () => {
  assert.equal(sameSongBase(song, structuredClone(song)), true)
  assert.equal(sameSongBase(undefined, undefined), true)
  assert.equal(sameSongBase(undefined, song), false)
  assert.equal(sameSongBase(song, undefined), false)
  assert.equal(sameSongBase(song, { ...song, createdAt: later }), false)
  assert.equal(sameSongBase(song, { ...song, updatedAt: later }), false)
})

test('server-owned share links and audio do not invalidate an otherwise identical song', () => {
  const remote = structuredClone(song)
  remote.sections[0].lines[0].tokens[0] = { surface: 'Hi', assign: ['m'], id: 't' }
  remote.shareToken = 'changed'
  assert.equal(sameSongBase(song, remote), true)
  remote.audioTracks = [{ id: 'a', label: 'Audio', filename: 'demo.mp3', bitrateKbps: 128, sizeBytes: 42, uploadedAt: later }]
  remote.updatedAt = later
  assert.equal(sameSongBase(song, remote), true)
  assert.equal(sameSongBase(song, { ...remote, notes: 'edited' }), false)
})

test('only new guest comments may be appended without invalidating the song', () => {
  const remote = { ...song, comments: [...song.comments, guest], updatedAt: later }
  assert.equal(sameSongBase(song, remote), true)
  assert.equal(sameSongBase(remote, song), false)
  const next = { ...guest, id: 'another', createdAt: '2026-01-01T00:00:02.000Z' }
  assert.equal(sameSongBase(song, { ...remote, updatedAt: next.createdAt }), false)
  assert.equal(sameSongBase(song, { ...remote, comments: [...remote.comments, next], updatedAt: next.createdAt }), true)
  for (const change of [
    { id: 'old' }, { authorUserId: 'user' }, { status: 'resolved' }, { updatedAt: later },
    { targetMemberIds: ['m'] }, { assignVersionId: 'v' },
  ]) {
    assert.equal(sameSongBase(song, { ...remote, comments: [...song.comments, { ...guest, ...change }] }), false)
  }
  assert.equal(sameSongBase(song, { ...remote, comments: [...remote.comments, guest] }), false)
  assert.equal(sameSongBase(song, { ...remote, comments: [guest, ...song.comments] }), false)
})

test('a guest append cannot mask changes to old comments, song content or assignments', () => {
  for (const change of [
    s => { s.comments[0].status = 'resolved' },
    s => { s.comments[0].body = 'edited' },
    s => { s.comments.shift() },
    s => { s.createdAt = later },
    s => { s.groupId = 'different' },
    s => { s.order = 2 },
    s => { s.sections[0].lines[0].tokens[0].surface = 'Hello' },
    s => { s.sections[0].lines[0].tokens[0].assign = ['ALL'] },
    s => { s.assignVersions[0].assignments.t = ['ALL'] },
    s => { s.assignVersions[0].marks.t = ['breath'] },
    s => { s.assignVersions[0].updatedAt = later },
  ]) {
    const remote = structuredClone(song)
    remote.comments.push(guest)
    remote.updatedAt = later
    change(remote)
    assert.equal(sameSongBase(song, remote), false, String(change))
  }
})

test('dictionary compares ordered entries including notes, independent of object key order', () => {
  const a = { surface: 'A', reading: 'a', note: 'first' }
  const b = { surface: 'B', reading: 'b' }
  assert.equal(sameDictBase([], []), true)
  assert.equal(sameDictBase([a, b], [{ note: 'first', reading: 'a', surface: 'A' }, { ...b }]), true)
  assert.equal(sameDictBase([a, b], [b, a]), false)
  assert.equal(sameDictBase([a], [a, b]), false)
  assert.equal(sameDictBase([a], [{ ...a, reading: 'other' }]), false)
  assert.equal(sameDictBase([a], [{ ...a, note: 'updated' }]), false)
})

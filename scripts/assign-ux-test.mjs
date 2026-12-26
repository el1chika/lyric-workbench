// node --test scripts/assign-ux-test.mjs — unit tests for member short tags, contrast colors, and assignment styles.
import assert from 'node:assert/strict'
import test from 'node:test'
import { contrastTextColor, getAssignmentStyle, memberShortTag } from '../src/lib/assign.ts'

test('memberShortTag assigns unique 1-char initials, 2-char disambiguation, and globally deduplicates collisions', () => {
  const simple = [
    { id: 'm1', name: 'Alice', color: '#ffd6e0' },
    { id: 'm2', name: 'Bob', color: '#d6e4ff' },
    { id: 'm3', name: 'Cara', color: '#d6f5d6' },
  ]
  assert.deepEqual(
    simple.map(m => memberShortTag(m, simple)),
    ['A', 'B', 'C']
  )

  const twoChar = [
    { id: 'm1', name: '星野柚', color: '#ffd6e0' },
    { id: 'm2', name: '星野苍', color: '#d6e4ff' },
    { id: 'm3', name: '星川月', color: '#d6f5d6' },
  ]
  // All three share '星'; '星野' collides so only '星川' resolves at 2 chars, others fall back to unique numbered tags.
  const twoTags = twoChar.map(m => memberShortTag(m, twoChar))
  assert.equal(new Set(twoTags).size, 3)
  assert.equal(twoTags[2], '星川')

  // Distinct 2-char prefixes disambiguate cleanly.
  const distinctTwo = [
    { id: 'm1', name: '星野', color: '#ffd6e0' },
    { id: 'm2', name: '星川', color: '#d6e4ff' },
  ]
  assert.deepEqual(
    distinctTwo.map(m => memberShortTag(m, distinctTwo)),
    ['星野', '星川']
  )

  // Collision scenario: [A2foo, Alice, Alina] must produce 3 globally distinct tags.
  const colliding = [
    { id: 'm1', name: 'A2foo', color: '#ffd6e0' },
    { id: 'm2', name: 'Alice', color: '#d6e4ff' },
    { id: 'm3', name: 'Alina', color: '#d6f5d6' },
  ]
  const collidingTags = colliding.map(m => memberShortTag(m, colliding))
  assert.equal(new Set(collidingTags).size, 3, `expected 3 distinct tags, got ${collidingTags.join(', ')}`)
  assert.equal(collidingTags[0], 'A2')
  assert.deepEqual(collidingTags, ['A2', 'A1', 'A3'])
})

test('contrastTextColor picks readable foregrounds and falls back safely on invalid/empty inputs', () => {
  for (const light of ['#ffffff', '#fff', '#f8fafc', '#ffd6e0', '#fef08a', '#dcfce7']) {
    assert.equal(contrastTextColor(light), '#1d2233', `expected dark ink for ${light}`)
  }
  for (const dark of ['#111827', '#1d4ed8', '#4c1d95']) {
    assert.equal(contrastTextColor(dark), '#ffffff', `expected white ink for ${dark}`)
  }
  for (const invalid of [undefined, '', '   ', 'not-a-color', '#12', '#12345', 'rgb(0,0,0)']) {
    assert.equal(contrastTextColor(invalid), '#1d2233', `expected safe fallback for ${String(invalid)}`)
  }
})

test('getAssignmentStyle handles empty, single, multi-member, and ALL assignments', () => {
  const members = [
    { id: 'm1', name: 'A2foo', color: '#111827' },
    { id: 'm2', name: 'Alice', color: '#ffd6e0' },
    { id: 'm3', name: 'Bob', color: '#1d4ed8' },
  ]

  assert.deepEqual(getAssignmentStyle(undefined, members), { names: [], tags: [] })
  assert.deepEqual(getAssignmentStyle([], members), { names: [], tags: [] })
  assert.deepEqual(getAssignmentStyle(['missing'], members), { names: [], tags: [] })

  const single = getAssignmentStyle(['m1'], members)
  assert.equal(single.color, '#ffffff')
  assert.equal(single.background, '#111827')
  assert.deepEqual(single.tags, ['A2'])
  assert.equal(single.tagLabel, 'A2')
  assert.deepEqual(single.names, ['A2foo'])

  const multi = getAssignmentStyle(['m1', 'm3'], members)
  assert.equal(multi.isMulti, true)
  assert.equal(multi.color, '#ffffff')
  assert.match(multi.background, /^linear-gradient\(125deg,/)
  assert.deepEqual(multi.tags, ['A2', 'B'])
  assert.equal(multi.tagLabel, 'A2/B')
  assert.deepEqual(multi.names, ['A2foo', 'Bob'])

  const all = getAssignmentStyle(['ALL'], members)
  assert.equal(all.isAll, true)
  assert.equal(all.color, '#23253a')
  assert.deepEqual(all.tags, ['ALL'])
  assert.equal(all.tagLabel, 'ALL')
  assert.deepEqual(all.names, ['ALL'])
})

// node scripts/paint-bench.mjs — synchronous hook work, not render time or FPS.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { paintRange } from '../src/lib/paint.ts'
import { makeDB, makeSong, mountLibrary } from './library-harness.mjs'

const warmup = 5, samples = 21
const point = index => ({ id: `l${Math.floor(index / 20)}`, i: index % 20 })

function library(size) {
  const db = makeDB()
  db.songs = Array.from({ length: size }, (_, i) => {
    const song = makeSong(`song-${i}`)
    song.sections[0].lines = Array.from({ length: 20 }, (_, row) => ({
      id: `l${row}`, code: `L${row + 1}`,
      tokens: Array.from({ length: 20 }, (_, column) => ({
        id: `t${row * 20 + column}`, surface: '词', reading: 'ことば',
      })),
    }))
    return song
  })
  return db
}

async function measure(role, size, method) {
  const h = await mountLibrary(null, { role, db: library(size) })
  try {
    const times = []
    for (let i = 0; i < warmup + samples; i++) {
      const range = { word: true, from: i ? point(i - 1) : undefined, to: point(i) }
      const paint = song => paintRange(song, range, ['m1', 'm2'])
      const update = h.lib[method]
      const start = performance.now()
      update(paint, 'drag')
      const elapsed = performance.now() - start
      if (i >= warmup) times.push(elapsed)
    }
    const { assignments } = h.lib.rawSong.assignVersions[0]
    assert.equal(Object.keys(assignments).length, warmup + samples)
    assert.deepEqual(assignments[`t${warmup + samples - 1}`], ['m1', 'm2'])
    return times.sort((a, b) => a - b)[Math.floor(samples / 2)]
  } finally {
    await h.unmount()
  }
}

console.log(`${process.version} | 400 tokens/song | ${warmup} warmups, ${samples} samples | median ms/token crossing (not FPS)`)
console.log('role\tsongs\tchange (ms)\tpaintSong (ms)')
for (const role of ['group_admin', 'local']) {
  for (const size of [1, 15, 50, 100]) {
    const before = await measure(role, size, 'change')
    const after = await measure(role, size, 'paintSong')
    console.log(`${role}\t${size}\t${before.toFixed(3)}\t${after.toFixed(3)}`)
  }
}

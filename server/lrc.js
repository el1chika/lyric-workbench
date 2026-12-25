// Shared by Express and the browser. Keep parsing independent of the DOM and Node APIs.
const timeTag = /^\[(\d{1,6}):([0-5]\d)(?:[.:](\d{1,3}))?\]/
const infoTag = /^\[(ti|ar|al|au|by|offset|re|ve|length|bpm|tool|language|la|id|kana|lyricist|composer|arranger):([^\]]*)\]$/i
const split = text => text.trimEnd().split(/\r\n?|\n/).map(line => line.trim())

function readTags(lines) {
  const metadata = {}
  let offset = 0
  for (const line of lines) {
    const tag = infoTag.exec(line)
    if (!tag) continue
    const key = tag[1].toLowerCase()
    const value = tag[2].trim()
    if (!value) continue
    if (key === 'ti') metadata.title = value
    if (key === 'ar') metadata.artist = value
    if (key === 'bpm' && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(+value) && +value > 0) metadata.bpm = +value
    if (key === 'offset' && /^[+-]?\d+$/.test(value) && Number.isSafeInteger(+value)) offset = +value
  }
  return { metadata, offset }
}

export function readLrcMetadata(source) {
  return readTags(split(source)).metadata
}

function limitExceeded() {
  throw new RangeError('LRC 展开后最多 500 行、50000 字符，请精简后重试。')
}

function scan(lines, parseHeader) {
  let count = 0
  let chars = 0
  const rows = []
  for (const [index, line] of lines.entries()) {
    if (infoTag.test(line)) continue
    const times = []
    let text = line
    let tag
    while ((tag = timeTag.exec(text))) {
      if (++count > 500) limitExceeded()
      times.push(+tag[1] * 60000 + +tag[2] * 1000 + Number((tag[3] || '').padEnd(3, '0')))
      text = text.slice(tag[0].length).trimStart()
    }
    if (times.length && !text) continue
    if (text && !times.length && ++count > 500) limitExceeded()
    chars += text.length * Math.max(1, times.length)
    if (chars > 50000) limitExceeded()
    // A timed word like “Chorus” is a lyric, but an explicit [1C] still starts a section.
    const header = text && (!times.length || /^(?:【|\[)/.test(text)) && parseHeader(text)
    const heading = !!header && (!times.length || header.autoKey !== 'CUSTOM')
    if (heading) times.length = 0
    rows.push({ index, text, times, heading, custom: header?.autoKey === 'CUSTOM', cn: '' })
  }
  return rows
}

function script(text) {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja'
  const letters = text.replace(/[^\p{Letter}]/gu, '')
  if (/^\p{Script=Han}{2,}$/u.test(letters)) return 'zh'
  if (/^[A-Za-z]{2,}$/.test(letters)) return 'en'
  return ''
}

function pairRows(rows) {
  // Count every raw time, including overlaps with a third, multi-tagged line.
  // Comparing before offset clamping avoids turning different times into a false pair at zero.
  const occurrences = new Map()
  for (const { times } of rows) {
    for (const ms of times) occurrences.set(ms, (occurrences.get(ms) || 0) + 1)
  }
  let paired = 0
  for (let i = 0; i + 1 < rows.length; i++) {
    const first = rows[i], second = rows[i + 1]
    if (second.index !== first.index + 1 || !first.times.length || first.times.length !== second.times.length) continue
    if (!first.times.every((ms, k) => ms === second.times[k] && occurrences.get(ms) === 2)) continue
    const a = script(first.text), b = script(second.text)
    if (!a || !b || (a === 'zh') === (b === 'zh')) continue
    if (a === 'zh') [first.text, second.text] = [second.text, first.text]
    first.cn = second.text
    second.skip = true
    paired += first.times.length
    i++
  }
  return paired
}

function expand(rows, offset) {
  const result = []
  let timed = []
  let multi = false
  function flush() {
    // Don't reorder ordinary songs, or move repeats across blanks, sections or untimed lyrics.
    if (multi) timed.sort((a, b) => a.timestamp - b.timestamp)
    result.push(...timed)
    timed = []
    multi = false
  }
  for (const row of rows) {
    if (row.skip) continue
    if (!row.times.length) {
      flush()
      result.push({ jp: row.text, cn: row.cn })
      continue
    }
    if (row.times.length > 1) multi = true
    for (const ms of row.times) timed.push({ jp: row.text, cn: row.cn, timestamp: Math.max(0, ms - offset) / 1000 })
  }
  flush()
  return result
}

export class LrcAlignmentError extends Error {
  constructor() {
    super('译文与原词的行数或时间码不匹配，请核对后重试。')
    this.name = 'LrcAlignmentError'
  }
}

function alignManual(raw, manual, offset, translationOffset) {
  const headers = new Set(raw.filter(row => row.heading).map(row => row.text))
  const lyrics = raw.filter(row => row.text && !row.heading)
  const captions = manual.filter(row => !row.heading || (row.custom && !headers.has(row.text)))
  const timed = captions.some(row => row.times.length)
  if (!timed) {
    // One untimed translation per source row follows every occurrence of that row.
    const aligned = captions.length > lyrics.length ? captions.filter(row => row.text) : captions
    if (aligned.length <= lyrics.length) {
      aligned.forEach((row, i) => { lyrics[i].cn = row.text })
      return expand(raw, offset)
    }
  }

  const rows = expand(raw, offset)
  const targets = rows.filter(row => row.jp && (row.timestamp !== undefined || !headers.has(row.jp)))
  let supplied = expand(captions, translationOffset)
  if (supplied.length > targets.length) supplied = supplied.filter(row => row.jp)
  // Match sparse and out-of-order translations first, in occurrence order at duplicate times.
  const byTime = new Map()
  for (const target of targets) {
    if (target.timestamp === undefined) continue
    if (!byTime.has(target.timestamp)) byTime.set(target.timestamp, [])
    byTime.get(target.timestamp).push(target)
  }
  const unmatched = []
  let reordered = false
  supplied.forEach((caption, i) => {
    if (!caption.jp) return
    const target = byTime.get(caption.timestamp)?.shift()
    if (!target) unmatched.push(i)
    else {
      target.cn = caption.jp
      if (target !== targets[i]) reordered = true
    }
  })
  // Missing tags and small differences are safe by position only if no exact match disagrees.
  if (unmatched.length && (reordered || supplied.length !== targets.length)) throw new LrcAlignmentError()
  for (const i of unmatched) {
    const t1 = targets[i].timestamp
    const t2 = supplied[i].timestamp
    if (t1 !== undefined && t2 !== undefined && Math.abs(t1 - t2) > 2) throw new LrcAlignmentError()
    targets[i].cn = supplied[i].jp
  }
  return rows
}

/** Untimed headings and blank rows remain in the stream for the existing section parsers. */
export function parseLrc(source, translation = '', parseHeader = () => null) {
  const original = split(source)
  const translated = translation.trim() ? split(translation) : []
  const hasTag = line => timeTag.test(line) || infoTag.test(line)
  if (!original.some(hasTag) && !translated.some(hasTag)) {
    return { isLrc: false, hasTiming: false, metadata: {}, rows: [], pairedCount: 0 }
  }
  if (source.length + translation.length > 50000) limitExceeded()
  const { metadata, offset } = readTags(original)
  const raw = scan(original, parseHeader)
  const manual = scan(translated, parseHeader)
  const pairedCount = translated.length ? 0 : pairRows(raw)
  const rows = manual.length ? alignManual(raw, manual, offset, readTags(translated).offset) : expand(raw, offset)
  if (rows.reduce((n, row) => n + row.jp.length + row.cn.length, 0) > 50000) limitExceeded()
  return {
    isLrc: true,
    hasTiming: rows.some(row => row.timestamp !== undefined) || manual.some(row => row.times.length > 0),
    metadata,
    rows,
    pairedCount,
  }
}

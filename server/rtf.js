const ignored = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'latentstyles',
  'generator',
  'pict',
  'fldinst',
  'header',
  'headerl',
  'headerr',
  'headerf',
  'footer',
  'footerl',
  'footerr',
  'footerf',
  'object',
  'filetbl',
])

const punctuation = new Map(Object.entries({
  emdash: '—', endash: '–', bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”',
}))

export function decodeRtfBuffer(buffer) {
  const src = buffer.toString('latin1')
  const cp = src.match(/\\ansicpg(932|936|950)\b/)?.[1]
  const encoding = { 932: 'shift_jis', 936: 'gb18030', 950: 'big5' }[cp] || 'windows-1252'
  const decoder = new TextDecoder(encoding)
  const bytes = [],
    out = [],
    stack = []
  let state = { uc: 1, skip: false },
    fallback = 0
  function flush() {
    if (bytes.length) out.push(decoder.decode(Uint8Array.from(bytes)))
    bytes.length = 0
  }
  // A hex escape, escaped brace, or control word is one fallback character.
  const controls = /\\(?:'([0-9a-fA-F]{2})|([a-zA-Z]+)(-?\d+)? ?|(\r\n|[\s\S]))/y
  for (let i = 0; i < src.length; ) {
    const ch = src[i]
    if (ch === '{' || ch === '}') {
      flush()
      fallback = 0
      if (ch === '{') {
        stack.push(state)
        state = { ...state }
      } else state = stack.pop() || { uc: 1, skip: false }
      i++
      continue
    }
    if (ch !== '\\') {
      i++
      if (ch === '\r' || ch === '\n' || state.skip) continue
      if (fallback) fallback--
      else bytes.push(ch.charCodeAt(0))
      continue
    }
    controls.lastIndex = i
    const m = controls.exec(src)
    if (!m) break
    i = controls.lastIndex
    const [, hex, word, param, symbol] = m
    if (word === 'bin') i += Math.max(0, Number(param) || 0)
    if (state.skip) continue
    if (symbol === '*' || ignored.has(word)) {
      flush()
      state.skip = true
      continue
    }
    if (fallback) {
      fallback--
      continue
    }
    if (hex) {
      bytes.push(parseInt(hex, 16))
      continue
    }
    flush()
    if (word === 'uc' && param !== undefined) state.uc = Math.max(0, Number(param))
    else if (word === 'u' && param !== undefined) {
      out.push(String.fromCharCode(Number(param)))
      fallback = state.uc
    } else if (word === 'par' || word === 'line' || symbol?.match(/[\r\n]/)) out.push('\n')
    else if (word === 'tab') out.push('\t')
    else if (punctuation.has(word)) out.push(punctuation.get(word))
    else if (symbol === '~') out.push(' ')
    else if (symbol && '\\{}'.includes(symbol)) out.push(symbol)
  }
  flush()
  return out
    .join('')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

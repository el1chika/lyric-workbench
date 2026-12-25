import { parseLrc } from './lrc.js'

const VALID_KINDS = new Set(['verse', 'prechorus', 'chorus', 'bridge', 'outro', 'other'])

export const KIND_LABELS = {
  verse: '主歌',
  prechorus: '预副歌',
  chorus: '副歌',
  bridge: '桥段',
  outro: '尾声',
  other: '其他',
}

const KIND_BY_LABEL = new Map(Object.entries(KIND_LABELS).map(([kind, text]) => [text, kind]))

function matchKindLabel(label) {
  return KIND_BY_LABEL.get(label)
}

function toHalfWidth(str) {
  return String(str || '')
    .replace(/\u3000/g, ' ')
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
}

function stripTrailingColon(str) {
  return str.replace(/[\s:：\-—]+$/, '').trim()
}

/**
 * Match a normalized header core (already stripped of outer brackets and trailing colons).
 * Returns { kind, explicitNum, explicitCode, defaultCodePrefix, baseLabel } or null.
 */
function matchKnownHeaderCore(rawCore, extraLabel = '') {
  const core = stripTrailingColon(toHalfWidth(rawCore))
  if (!core || core.length > 36) return null
  const labelSuffix = stripTrailingColon(extraLabel)

  // 1. Intro / イントロ / 前奏
  const introMatch = core.match(/^(?:イントロ|intro|前奏)(?:([-_.])([0-9A-Za-z]+)|\s+(\d+))?$/i)
  if (introMatch) {
    const sub = introMatch[1] ? `${introMatch[1]}${introMatch[2]}` : introMatch[3] ? `-${introMatch[3]}` : ''
    return {
      kind: 'other',
      code: `Intro${sub}`,
      label: labelSuffix || rawCore.trim(),
      autoKey: null,
    }
  }

  // 2. Outro / Ending / アウトロ / 尾声 / 结尾
  const outroMatch = core.match(/^(?:アウトロ|outro|ending|尾声|结尾|結尾)(?:([-_.])([0-9A-Za-z]+)|\s+(\d+))?$/i)
  if (outroMatch) {
    const sub = outroMatch[1] ? `${outroMatch[1]}${outroMatch[2]}` : outroMatch[3] ? `-${outroMatch[3]}` : ''
    return {
      kind: 'outro',
      code: `Outro${sub}`,
      label: labelSuffix || rawCore.trim(),
      autoKey: null,
    }
  }

  // 3. Final Chorus / Last Chorus / 大サビ / ラスサビ / ラストサビ / 3C
  if (/^(?:大サビ|ラスサビ|ラストサビ|final\s*[- ]?chorus|last\s*[- ]?chorus|终副歌|終副歌)$/i.test(core)) {
    return {
      kind: 'chorus',
      code: '3C',
      label: labelSuffix || rawCore.trim(),
      autoKey: null,
    }
  }

  // 4. 落ちサビ / Dメロ / 間奏 / 间奏 / Bridge / Interlude / 桥段 / Cメロ / standalone D
  if (/^(?:落ちサビ|おちサビ|おちさび|D\s*メロ|間奏|间奏|bridge|interlude|桥段|橋段)(?:[-_.\s]\d+)?$/i.test(core)) {
    return {
      kind: 'bridge',
      code: 'D',
      label: labelSuffix || rawCore.trim(),
      autoKey: null,
    }
  }
  if (/^(?:C\s*メロ)(?:[-_.\s]\d+)?$/i.test(core)) {
    return {
      kind: 'bridge',
      code: 'C',
      label: labelSuffix || rawCore.trim(),
      autoKey: null,
    }
  }
  const dCodeMatch = core.match(/^D((?:[-_.][0-9A-Za-z]+|['′])?)$/i)
  if (dCodeMatch) {
    const sub = dCodeMatch[1] || ''
    return {
      kind: 'bridge',
      code: `D${sub}`,
      label: labelSuffix || (sub ? `Bridge ${sub.replace(/^[-_.]/, '')}` : 'Bridge'),
      autoKey: null,
    }
  }

  // 5. Explicit section codes like 1A, 1A-1, 1A-2, 2B, 2C', 3C, 1D
  const codeMatch = core.match(/^(\d+)([A-D])((?:[-_.][0-9A-Za-z]+|['′])?)$/i)
  if (codeMatch) {
    const num = Number(codeMatch[1])
    const letter = codeMatch[2].toUpperCase()
    const sub = codeMatch[3] || ''
    const kindMap = { A: 'verse', B: 'prechorus', C: 'chorus', D: 'bridge' }
    const defaultLabelMap = {
      A: `Verse ${num}${sub}`,
      B: `Pre-Chorus ${num}${sub}`,
      C: num >= 3 ? `Final Chorus${sub}` : `Chorus ${num}${sub}`,
      D: `Bridge${sub}`,
    }
    return {
      kind: kindMap[letter],
      code: `${num}${letter}${sub}`,
      label: labelSuffix || defaultLabelMap[letter],
      autoKey: null,
      seqLetter: letter,
      seqNum: num,
    }
  }

  // 6. Aメロ / 1Aメロ / 2Aメロ / Aメロ1 / Verse / Verse 1 / Verse 1-1 / 主歌 / 主歌1
  const aMatch =
    core.match(/^(\d+)\s*A\s*メロ((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^A\s*メロ\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:verse|主歌)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(\d+)\s*(?:verse|主歌)((?:[-_.][0-9A-Za-z]+)?)$/i)
  if (aMatch) {
    const num = aMatch[1] ? Number(aMatch[1]) : null
    const sub = aMatch[2] || ''
    return {
      kind: 'verse',
      code: num ? `${num}A${sub}` : '',
      label: labelSuffix || rawCore.trim(),
      autoKey: num ? null : 'A',
      seqLetter: 'A',
      seqNum: num,
    }
  }

  // 7. Bメロ / 1Bメロ / 2Bメロ / Bメロ1 / Pre-Chorus / PreChorus / 预副歌
  const bMatch =
    core.match(/^(\d+)\s*B\s*メロ((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^B\s*メロ\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:pre\s*[- ]?\s*chorus|prechorus|预副歌|預副歌)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(\d+)\s*(?:pre\s*[- ]?\s*chorus|prechorus|预副歌|預副歌)((?:[-_.][0-9A-Za-z]+)?)$/i)
  if (bMatch) {
    const num = bMatch[1] ? Number(bMatch[1]) : null
    const sub = bMatch[2] || ''
    return {
      kind: 'prechorus',
      code: num ? `${num}B${sub}` : '',
      label: labelSuffix || rawCore.trim(),
      autoKey: num ? null : 'B',
      seqLetter: 'B',
      seqNum: num,
    }
  }

  // 8. サビ / 1サビ / 2サビ / サビ1 / Chorus / Chorus 1 / 副歌
  const cMatch =
    core.match(/^(\d+)\s*(?:サビ|さび)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:サビ|さび)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(?:chorus|副歌)\s*(\d*)((?:[-_.][0-9A-Za-z]+)?)$/i) ||
    core.match(/^(\d+)\s*(?:chorus|副歌)((?:[-_.][0-9A-Za-z]+)?)$/i)
  if (cMatch) {
    const num = cMatch[1] ? Number(cMatch[1]) : null
    const sub = cMatch[2] || ''
    return {
      kind: 'chorus',
      code: num ? `${num}C${sub}` : '',
      label: labelSuffix || rawCore.trim(),
      autoKey: num ? null : 'C',
      seqLetter: 'C',
      seqNum: num,
    }
  }

  return null
}

/**
 * Recognizes Japanese & English section headers (bracketed or standalone).
 * Does NOT match normal lyric lines that merely contain words like サビ or Bridge.
 */
export function parseSectionHeader(rawLine) {
  const trimmed = String(rawLine || '').trim()
  if (!trimmed || trimmed.length > 60) return null

  // Optional leading bullet/hash like "■サビ" or "# 1A"
  const unprefixed = trimmed.replace(/^[■◆▼▽●○★☆#＃]+\s*/, '').trim()

  // Case 1: Square or lenticular brackets: [tag] optionalLabel or 【tag】 optionalLabel
  const strongBracket = unprefixed.match(/^(?:\[([^\]]+)\]|【([^】]+)】)\s*(.*)$/)
  if (strongBracket) {
    const inside = (strongBracket[1] || strongBracket[2] || '').trim()
    const rest = stripTrailingColon(strongBracket[3] || '')
    if (!inside || rest.length > 36) return null
    // Reject if trailing text looks like a full Japanese lyric sentence with sentence punctuation
    if (/[。！？!?]/.test(rest)) return null

    const known = matchKnownHeaderCore(inside, rest)
    if (known) return known

    // If inside is unknown, maybe the trailing part (or a slash-separated part like "Aメロ / Verse 1-1") is known
    if (rest) {
      const restKnown =
        matchKnownHeaderCore(rest, '') ||
        rest
          .split(/\s*[/／]\s*/)
          .map((part) => matchKnownHeaderCore(part, ''))
          .find(Boolean)
      if (restKnown) {
        const useInsideCode = inside.length <= 12 && !/[。！？!?、,\s]/.test(inside)
        return {
          ...restKnown,
          code: useInsideCode ? inside : restKnown.code,
          autoKey: useInsideCode ? null : restKnown.autoKey,
          label: rest,
        }
      }
      if (inside.length <= 12 && !/[。！？!?、,\s]/.test(inside)) {
        const restKind = matchKindLabel(rest)
        if (restKind) {
          return {
            kind: restKind,
            code: inside,
            label: rest,
            autoKey: null,
          }
        }
        if (/^(?:\d{2,3}|[A-Za-z0-9]{1,4}(?:[-_.][A-Za-z0-9]{1,4})?)$/.test(inside) && !/[。！？!?、,]/.test(rest)) {
          return {
            kind: 'other',
            code: inside,
            label: rest,
            autoKey: null,
          }
        }
      }
    }

    if (!rest && /^\d{2,3}$/.test(inside)) {
      return {
        kind: 'other',
        code: inside,
        label: inside,
        autoKey: null,
      }
    }

    // Generic custom square-bracket header like [Guitar Solo] or 【台詞】 (short, no trailing lyric)
    if (!rest && inside.length <= 20 && !/[。！？!?、,]/.test(inside)) {
      return {
        kind: 'other',
        code: '',
        label: inside,
        autoKey: 'CUSTOM',
      }
    }
    return null
  }

  // Case 2: Parentheses or angle brackets: (...) （...） <...> ＜...＞
  // Only accept if the inner text matches a KNOWN section header (avoids matching backing vocals like "(Yeah!)").
  const softBracket = unprefixed.match(/^(?:\(([^)]+)\)|（([^）]+)）|<([^>]+)>|＜([^＞]+)＞)\s*(.*)$/)
  if (softBracket) {
    const inside = (softBracket[1] || softBracket[2] || softBracket[3] || softBracket[4] || '').trim()
    const rest = stripTrailingColon(softBracket[5] || '')
    if (!inside || rest.length > 30 || /[。！？!?]/.test(rest)) return null
    return matchKnownHeaderCore(inside, rest)
  }

  // Case 3: Standalone unbracketed line (must match a known header pattern entirely)
  return matchKnownHeaderCore(unprefixed, '')
}

/**
 * Auto-assign A3 print columns (1 | 2 | 3) sensibly.
 * Standard J-Pop structure: Intro/1A/1B/1C -> 1, 2A/2B/2C -> 2, C/D/3C/Outro -> 3.
 * Custom / unnumbered structures balance evenly by cumulative line count.
 */
export function assignSectionColumns(sections) {
  if (!sections.length) return sections
  const standardCount = sections.filter((s) =>
    /^(?:intro|outro|[1-3][a-c]|c|d)(?:[-_.][0-9a-z]+|['′])?$/i.test(String(s.code || '').trim())
  ).length
  const useStandard = standardCount >= Math.max(2, Math.ceil(sections.length * 0.5))

  if (useStandard) {
    let lastCol = 1
    return sections.map((s) => {
      const code = String(s.code || '').trim().toUpperCase()
      let col = lastCol
      if (/^INTRO(?:[-_.][0-9A-Z]+)?$/.test(code) || /^1[A-C](?:[-_.][0-9A-Z]+|['′])?$/.test(code)) col = 1
      else if (/^2[A-C](?:[-_.][0-9A-Z]+|['′])?$/.test(code)) col = 2
      else if (/^(?:C|D|3[A-C]|OUTRO)(?:[-_.][0-9A-Z]+|['′])?$/.test(code)) col = 3
      else if (s.kind === 'bridge' || s.kind === 'outro') col = Math.max(2, lastCol)
      col = Math.max(1, Math.min(3, col))
      lastCol = Math.max(lastCol, col)
      return { ...s, column: col }
    })
  }

  const totalLines = sections.reduce((sum, s) => sum + s.lines.length, 0)
  let count = 0
  return sections.map((s) => {
    const col = Math.min(2, Math.floor((count * 3) / Math.max(1, totalLines))) + 1
    count += s.lines.length
    return { ...s, column: col }
  })
}

/**
 * Offline rule-based parser for raw Japanese lyrics + optional Chinese translation.
 */
export function parseStructureByRules(rawLyrics, rawTranslation = '', prepared) {
  const splitLines = (text) =>
    String(text || '')
      .replace(/\r\n?/g, '\n')
      .trimEnd()
      .split('\n')
      .map((l) => l.trim())

  const lrc = prepared ?? parseLrc(rawLyrics, rawTranslation, parseSectionHeader)
  const original = lrc.isLrc ? lrc.rows.map(row => row.jp) : splitLines(rawLyrics)
  const translated = !lrc.isLrc && rawTranslation ? splitLines(rawTranslation) : []

  // Index alignment is safe only when both sides have the same structural roles.
  const role = (line) => !line ? 'blank' : parseSectionHeader(line) ? 'header' : 'lyric'
  const originalRoles = original.map(role)
  const translatedRoles = translated.map(role)
  const lyricLineCount = originalRoles.filter((value) => value === 'lyric').length
  const cnNoHeaders = translated.filter((_, i) => translatedRoles[i] !== 'header')
  const equalLength = translated.length === original.length
  const adjustedAlignment = equalLength && originalRoles.some((value, i) => value !== translatedRoles[i])
  const alignedCn = !rawTranslation.trim()
    ? []
    : equalLength && !adjustedAlignment
      ? translated.filter((_, i) => originalRoles[i] === 'lyric')
      : adjustedAlignment || cnNoHeaders.length > lyricLineCount
        ? cnNoHeaders.filter(Boolean)
        : cnNoHeaders

  const counters = { A: 0, B: 0, C: 0 }
  const sections = []
  let current = null
  let lineIdx = 0
  let recognizedHeaders = 0

  function startSection(parsed) {
    let code = parsed?.code || ''
    let label = parsed?.label || ''
    const kind = parsed?.kind && VALID_KINDS.has(parsed.kind) ? parsed.kind : 'other'

    if (parsed?.seqLetter && parsed?.seqNum) {
      counters[parsed.seqLetter] = Math.max(counters[parsed.seqLetter] || 0, parsed.seqNum)
    } else if (parsed?.autoKey && ['A', 'B', 'C'].includes(parsed.autoKey)) {
      counters[parsed.autoKey] = (counters[parsed.autoKey] || 0) + 1
      code = `${counters[parsed.autoKey]}${parsed.autoKey}`
    }

    if (!code) {
      code = String(sections.length + 1).padStart(2, '0')
    }
    if (!label) {
      label = KIND_LABELS[kind] || `段落 ${sections.length + 1}`
    }

    current = {
      code,
      label,
      kind,
      column: 1,
      lines: [],
    }
    sections.push(current)
  }

  for (const [index, row] of original.entries()) {
    if (!row) {
      if (current?.lines.length) current = null
      continue
    }
    const prepared = lrc.rows[index]
    const header = prepared?.timestamp === undefined ? parseSectionHeader(row) : null
    if (header) {
      recognizedHeaders++
      // If previous section has no lines yet, replace it rather than keeping an empty shell
      if (current && current.lines.length === 0) sections.pop()
      startSection(header)
      continue
    }
    if (!current) {
      startSection(null)
    }
    current.lines.push(prepared ?? {
      jp: row,
      cn: (alignedCn[lineIdx] || '').trim(),
    })
    lineIdx++
  }

  // Remove any trailing empty section
  const nonEmpty = sections.filter((s) => s.lines.length > 0)
  if (!nonEmpty.length) {
    return {
      sections: [],
      notes: '未识别到有效歌词内容。',
      engine: 'rules',
    }
  }

  // If single anonymous block with no headers, give friendly default 1A / Verse 1
  if (nonEmpty.length === 1 && recognizedHeaders === 0 && nonEmpty[0].code === '01') {
    nonEmpty[0].code = '1A'
    nonEmpty[0].label = 'Verse 1'
    nonEmpty[0].kind = 'verse'
  }

  const withColumns = assignSectionColumns(nonEmpty)
  const totalLines = withColumns.reduce((n, s) => n + s.lines.length, 0)
  const alignedCount = withColumns.reduce((n, s) => n + s.lines.filter((l) => l.cn).length, 0)
  const noteParts = [`离线规则已整理为 ${withColumns.length} 个段落、${totalLines} 行歌词`]
  if (recognizedHeaders > 0) noteParts.push(`识别 ${recognizedHeaders} 处段落标记`)
  if (lrc.pairedCount) noteParts.push(`已配对 ${lrc.pairedCount} 行同时间译文`)
  if (!lrc.isLrc && rawTranslation.trim()) {
    const rawCnCount = cnNoHeaders.filter(Boolean).length
    if (adjustedAlignment) noteParts.push('中日文空行或段落标记位置不同，已调整对齐，建议核对')
    if (alignedCount !== totalLines || rawCnCount !== totalLines) {
      noteParts.push(`已对齐 ${alignedCount} 行中文译文（译文共 ${rawCnCount} 行，建议核对）`)
    } else {
      noteParts.push(`已完整对齐 ${alignedCount} 行中文译文`)
    }
  }

  return {
    sections: withColumns,
    notes: noteParts.join('，') + '。',
    engine: 'rules',
  }
}

export function buildStructurePrompt(lyrics, translation = '', locked) {
  if (locked) {
    // The model only suggests boundaries. Times and paired/manual translations stay local.
    lyrics = locked.sections.map(section => section.lines.map(line => line.jp).join('\n')).join('\n\n')
    translation = ''
  }
  const parts = [
    '你是专业日文歌词排版与中日对齐助手（面向偶像团体 / J-Pop 录棚歌割工作台）。',
    '任务：',
    '1. 识别或合理划分段落（如 イントロ/Intro、Aメロ/1A/2A、Bメロ/1B/2B、サビ/1C/2C、落ちサビ/Cメロ/Dメロ/間奏/Bridge->D、大サビ/ラスサビ/Final Chorus->3C、アウトロ/Outro）。',
    locked
      ? '2. 原文已经打点。仅允许划分段落，必须逐行原样返回每个非空行，保持顺序和重复行，严禁拆分、合并、改写、删减或新增歌词。'
      : '2. 整理分行，使每行符合自然演唱断句；严禁凭空编造、改写或遗漏原歌词文字。',
    '3. 如果提供了中文译文，请将中文逐行精准对齐到对应日文行（cn 字段）；未提供译文时 cn 留空字符串 ""，不要自行翻译。',
    '4. 合理分配 A3 打印栏位 column（1、2 或 3）：通常 1A/1B/1C 放第 1 栏，2A/2B/2C 放第 2 栏，D/3C/Outro 放第 3 栏。',
    '5. 严格只输出一个合法 JSON 对象，不要 markdown 代码块或额外解释，格式：',
    '{"sections":[{"code":"1A","label":"Aメロ / Verse 1","kind":"verse","column":1,"lines":[{"jp":"日文歌词","cn":"对应中文"}]}],"notes":"简短整理说明"}',
    '其中 kind 只能是 "verse" | "prechorus" | "chorus" | "bridge" | "outro" | "other"。',
    '',
    '日文原文：',
    lyrics.trim(),
  ]
  if (translation && translation.trim()) {
    parts.push('', '中文译文（待对齐）：', translation.trim())
  }
  return parts.join('\n')
}

/**
 * Strictly validates and sanitizes LLM JSON output for /api/llm-structure.
 */
export function sanitizeLlmStructure(rawContent, locked) {
  if (!locked) return sanitizeSections(rawContent)
  const fallback = () => ({ ...locked, notes: 'AI 未完整保留原歌词的逐行内容和顺序，已回退到离线规则。' + locked.notes })
  let result
  try {
    result = sanitizeSections(rawContent, true)
  } catch {
    return fallback()
  }
  const original = locked.sections.flatMap(section => section.lines)
  const suggested = result.sections.flatMap(section => section.lines)
  if (original.length !== suggested.length || suggested.some((line, i) => line.jp !== original[i].jp)) return fallback()
  let index = 0
  for (const section of result.sections) section.lines = section.lines.map(() => original[index++])
  return result
}

function sanitizeSections(rawContent, strict = false) {
  let parsed = rawContent
  if (typeof rawContent === 'string') {
    const cleaned = rawContent
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
    const match = cleaned.match(/\{[\s\S]*\}/)
    if (!match) throw new Error('Invalid JSON structure')
    parsed = JSON.parse(match[0])
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sections)) {
    throw new Error('Missing sections array')
  }

  const sections = []
  let totalLines = 0
  let needsAutoColumn = false
  let truncatedLines = false
  let truncatedText = false

  for (const rawSec of parsed.sections.slice(0, 50)) {
    if (!rawSec || typeof rawSec !== 'object' || !Array.isArray(rawSec.lines)) continue
    const kind = VALID_KINDS.has(rawSec.kind) ? rawSec.kind : 'other'
    const rawLines = []
    for (const item of rawSec.lines) {
      if (!item || typeof item !== 'object') continue
      const jp = typeof item.jp === 'string' ? item.jp.trim() : ''
      if (!jp) continue
      if (totalLines >= 500) {
        truncatedLines = true
        break
      }
      const cn = typeof item.cn === 'string' ? item.cn.trim() : ''
      const jpChars = Array.from(jp)
      const cnChars = Array.from(cn)
      if (jpChars.length > 500 || cnChars.length > 500) truncatedText = true
      rawLines.push({ jp: jpChars.slice(0, 500).join(''), cn: cnChars.slice(0, 500).join('') })
      totalLines++
    }
    if (!rawLines.length) continue
    const code =
      typeof rawSec.code === 'string' && rawSec.code.trim()
        ? rawSec.code.trim().slice(0, 24)
        : String(sections.length + 1).padStart(2, '0')
    const label =
      typeof rawSec.label === 'string' && rawSec.label.trim()
        ? rawSec.label.trim().slice(0, 60)
        : KIND_LABELS[kind]
    const col = Number(rawSec.column)
    const validCol = col === 1 || col === 2 || col === 3 ? col : null
    if (!validCol) needsAutoColumn = true
    sections.push({
      code,
      label,
      kind,
      column: validCol || 1,
      lines: rawLines,
    })
  }

  if (!sections.length) {
    throw new Error('Empty sanitized sections')
  }

  const finalSections = needsAutoColumn ? assignSectionColumns(sections) : sections
  const notes =
    typeof parsed.notes === 'string' && parsed.notes.trim()
      ? parsed.notes.trim().slice(0, 500)
      : `AI 已整理为 ${finalSections.length} 个段落、${totalLines} 行歌词。`

  const warnings = []
  if (parsed.sections.length > 50) warnings.push('仅保留前 50 个段落')
  if (truncatedLines) warnings.push('仅保留前 500 行歌词')
  if (truncatedText) warnings.push('超长歌词或译文行已截为 500 字符')
  if (strict && warnings.length) throw new Error('Truncated timed proposal')
  return {
    sections: finalSections,
    notes: warnings.length ? `${notes}\n警告：${warnings.join('；')}。` : notes,
    engine: 'llm',
  }
}

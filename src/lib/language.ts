import type { SongLanguage, Token } from '../types'
import { containsKanji } from './kana'
import { parseLrc } from '../../server/lrc.js'

export const SONG_LANGUAGE_LABELS: Record<SongLanguage, string> = {
  ja: '日文（自动假名）',
  zh: '中文（单字）',
  en: '英文（按词）',
}

export const SONG_LANGUAGE_SHORT: Record<SongLanguage, string> = {
  ja: '日文',
  zh: '中文',
  en: '英文',
}

export function songHtmlLang(language?: SongLanguage): string {
  if (language === 'zh') return 'zh-CN'
  if (language === 'en') return 'en'
  return 'ja'
}

/**
 * Automatically detect whether raw lyrics are Japanese, Chinese/Cantonese, or English.
 * Ignores bracketed section headers (e.g. [1A], 【サビ】) so Japanese section labels
 * do not misclassify Chinese lyrics as Japanese.
 */
export function detectSongLanguage(rawText: string): SongLanguage {
  let lines: string[]
  try {
    const lrc = parseLrc(rawText)
    lines = lrc.isLrc ? lrc.rows.map(row => row.jp) : rawText.split(/\r?\n/)
  } catch (error) {
    // Detection runs while typing. The import action reports any expansion limit error.
    if (error instanceof RangeError) return 'ja'
    throw error
  }
  let kanaCount = 0
  let kanjiCount = 0
  let latinCount = 0

  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    // Skip obvious bracketed section header lines so e.g. 【サビ】 on a Chinese song doesn't skew detection
    if (/^(?:\[[^\]]+\]|【[^】]+】)\s*(?:[^。！？!?]{0,24})$/.test(trimmed)) continue
    for (const ch of trimmed) {
      if (/[\u3041-\u3096\u30a1-\u30f6]/.test(ch)) kanaCount++
      else if (containsKanji(ch)) kanjiCount++
      else if (/[A-Za-z]/.test(ch)) latinCount++
    }
  }

  const cjkTotal = kanaCount + kanjiCount
  if (kanaCount >= 2 && (kanaCount >= 6 || (cjkTotal > 0 && kanaCount / cjkTotal >= 0.05))) {
    return 'ja'
  }
  if (kanjiCount >= 2) {
    return 'zh'
  }
  if (latinCount > 0 && kanaCount === 0 && kanjiCount === 0) {
    return 'en'
  }
  return 'ja'
}

/**
 * Local single-character tokenizer for Chinese/Cantonese lyrics (and word split for English),
 * matching the server's zh-char / en-word tokenizer when offline or used as fallback.
 */
export function tokenizeNonJapaneseLine(line: string): Omit<Token, 'id'>[] {
  const chunks = String(line || '').match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[ \t]+|[\s\S]/gu) || []
  return chunks.map((surface) => (containsKanji(surface) ? { surface, hasKanji: true } : { surface }))
}

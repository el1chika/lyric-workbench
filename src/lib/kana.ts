// Kana conversion & Hepburn-style romaji utilities

export function katakanaToHiragana(str: string): string {
  return str.replace(/[\u30a1-\u30f6]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60)
  );
}

export function containsKanji(str: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff\u3005\u3007]/.test(str);
}

export function containsKana(str: string): boolean {
  return /[\u3040-\u30ff]/.test(str);
}

const DIGRAPHS: Record<string, string> = {
  きゃ: 'kya', きゅ: 'kyu', きょ: 'kyo',
  しゃ: 'sha', しゅ: 'shu', しょ: 'sho',
  ちゃ: 'cha', ちゅ: 'chu', ちょ: 'cho',
  にゃ: 'nya', にゅ: 'nyu', にょ: 'nyo',
  ひゃ: 'hya', ひゅ: 'hyu', ひょ: 'hyo',
  みゃ: 'mya', みゅ: 'myu', みょ: 'myo',
  りゃ: 'rya', りゅ: 'ryu', りょ: 'ryo',
  ぎゃ: 'gya', ぎゅ: 'gyu', ぎょ: 'gyo',
  じゃ: 'ja', じゅ: 'ju', じょ: 'jo',
  びゃ: 'bya', びゅ: 'byu', びょ: 'byo',
  ぴゃ: 'pya', ぴゅ: 'pyu', ぴょ: 'pyo',
  ふぁ: 'fa', ふぃ: 'fi', ふぇ: 'fe', ふぉ: 'fo',
  てぃ: 'ti', でぃ: 'di', うぃ: 'wi', うぇ: 'we', うぉ: 'wo',
  ゔぁ: 'va', ゔぃ: 'vi', ゔぇ: 've', ゔぉ: 'vo', ゔ: 'vu',
  しぇ: 'she', じぇ: 'je', ちぇ: 'che'
};

const MONOGRAPHS: Record<string, string> = {
  あ: 'a', い: 'i', う: 'u', え: 'e', お: 'o',
  か: 'ka', き: 'ki', く: 'ku', け: 'ke', こ: 'ko',
  さ: 'sa', し: 'shi', す: 'su', せ: 'se', そ: 'so',
  た: 'ta', ち: 'chi', つ: 'tsu', て: 'te', と: 'to',
  な: 'na', に: 'ni', ぬ: 'nu', ね: 'ne', の: 'no',
  は: 'ha', ひ: 'hi', ふ: 'fu', へ: 'he', ほ: 'ho',
  ま: 'ma', み: 'mi', む: 'mu', め: 'me', も: 'mo',
  や: 'ya', ゆ: 'yu', よ: 'yo',
  ら: 'ra', り: 'ri', る: 'ru', れ: 're', ろ: 'ro',
  わ: 'wa', を: 'o', ん: 'n', ゐ: 'i', ゑ: 'e',
  が: 'ga', ぎ: 'gi', ぐ: 'gu', げ: 'ge', ご: 'go',
  ざ: 'za', じ: 'ji', ず: 'zu', ぜ: 'ze', ぞ: 'zo',
  だ: 'da', ぢ: 'ji', づ: 'zu', で: 'de', ど: 'do',
  ば: 'ba', び: 'bi', ぶ: 'bu', べ: 'be', ぼ: 'bo',
  ぱ: 'pa', ぴ: 'pi', ぷ: 'pu', ぺ: 'pe', ぽ: 'po',
  ぁ: 'a', ぃ: 'i', ぅ: 'u', ぇ: 'e', ぉ: 'o',
  ゃ: 'ya', ゅ: 'yu', ょ: 'yo', ゎ: 'wa',
  '？': '?', '！': '!', '、': ',', '。': '.', '　': ' '
};

export function kanaToRomaji(input: string, isParticle = false): string {
  const hira = katakanaToHiragana(input);
  if (isParticle && hira === 'は') return 'wa';
  if (isParticle && hira === 'へ') return 'e';
  if (isParticle && hira === 'を') return 'o';

  let out = '';
  let i = 0;
  while (i < hira.length) {
    const ch = hira[i];
    if (ch === 'っ') {
      const nextTwo = hira.slice(i + 1, i + 3);
      const nextOne = hira[i + 1];
      const nextRoman = DIGRAPHS[nextTwo] || (nextOne ? MONOGRAPHS[nextOne] : '');
      if (nextRoman && /^[bcdfghjklmnpqrstvwxyz]/.test(nextRoman)) {
        out += nextRoman[0] === 'c' ? 't' : nextRoman[0];
      }
      i++;
      continue;
    }
    if (ch === 'ー') {
      const lastVowel = out.match(/[aeiou](?!.*[aeiou])/i);
      if (lastVowel) out += lastVowel[0];
      i++;
      continue;
    }
    const two = hira.slice(i, i + 2);
    if (DIGRAPHS[two]) {
      out += DIGRAPHS[two];
      i += 2;
      continue;
    }
    if (MONOGRAPHS[ch] !== undefined) {
      out += MONOGRAPHS[ch];
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function tokenSurfaceText(surface: string): string {
  return surface;
}

export function linePlainText(tokens: { surface: string }[]): string {
  return tokens.map(t => t.surface).join('').replace(/\s+/g, ' ').trim();
}

export function lineReadingText(tokens: { surface: string; reading?: string }[]): string {
  return tokens.map(t => (t.reading && t.reading.trim()) || t.surface).join('').trim();
}

/** A reading for one Japanese token. Empty means render the original text without ruby. */
export function tokenRomaji(token: { surface: string; reading?: string; romaji?: string }): string {
  const surface = token.surface.trim()
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3005\u3007]/u.test(surface)) return ''
  const override = token.romaji?.trim()
  if (override) return override
  const source = token.reading?.trim() || surface
  if (containsKanji(source)) return ''
  return kanaToRomaji(source, /^(は|へ|を)$/.test(surface)).trim()
}

/**
 * Splits a token with kanji + trailing okurigana into clean ruby pieces:
 * e.g. surface="新しい", reading="あたらしい" -> [{kanji:"新", rt:"あたら"}, {plain:"しい"}]
 */
export function splitRubySegments(surface: string, reading?: string): Array<{ text: string; rt?: string }> {
  if (!reading || !containsKanji(surface)) {
    return [{ text: surface }];
  }
  const hiraReading = katakanaToHiragana(reading.trim());
  const normSurface = katakanaToHiragana(surface);
  if (!hiraReading || hiraReading === normSurface) {
    return [{ text: surface }];
  }

  // Strip common prefix kana (e.g. お互い -> お + 互い)
  let prefixLen = 0;
  while (
    prefixLen < surface.length &&
    prefixLen < hiraReading.length &&
    !containsKanji(surface[prefixLen]) &&
    katakanaToHiragana(surface[prefixLen]) === hiraReading[prefixLen]
  ) {
    prefixLen++;
  }

  // Strip common suffix okurigana (e.g. 新しい -> 新 + しい)
  let suffixLen = 0;
  while (
    suffixLen < surface.length - prefixLen &&
    suffixLen < hiraReading.length - prefixLen &&
    !containsKanji(surface[surface.length - 1 - suffixLen]) &&
    katakanaToHiragana(surface[surface.length - 1 - suffixLen]) === hiraReading[hiraReading.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const prefix = surface.slice(0, prefixLen);
  const core = surface.slice(prefixLen, surface.length - suffixLen);
  const suffix = surface.slice(surface.length - suffixLen);
  const coreRt = hiraReading.slice(prefixLen, hiraReading.length - suffixLen);
  if (!coreRt) return [{text:surface,rt:hiraReading}];

  const segments: Array<{ text: string; rt?: string }> = [];
  if (prefix) segments.push({ text: prefix });
  if (core && coreRt && containsKanji(core)) {
    segments.push({ text: core, rt: coreRt });
  } else if (core) {
    segments.push({ text: core });
  }
  if (suffix) segments.push({ text: suffix });
  return segments;
}

export function formatTime(sec?: number): string {
  if (sec === undefined || sec === null || !Number.isFinite(sec) || sec < 0) return '--:--';
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function formatLrcTime(sec: number): string {
  const ms = Math.round(Math.max(0, sec) * 1000);
  const m = Math.floor(ms / 60000);
  const s = Math.floor(ms / 1000) % 60;
  // Keep the usual centisecond format unless that would change the cue.
  const fraction = String(ms % 1000).padStart(3, '0').replace(/0$/, '');
  return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${fraction}]`;
}

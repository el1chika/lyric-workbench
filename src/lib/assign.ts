import type { Member, Token } from '../types';

function parseHexColor(hex?: string): [number, number, number] | null {
  if (!hex) return null;
  const cleaned = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const r = parseInt(cleaned[0] + cleaned[0], 16);
    const g = parseInt(cleaned[1] + cleaned[1], 16);
    const b = parseInt(cleaned[2] + cleaned[2], 16);
    return [r, g, b];
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    const r = parseInt(cleaned.slice(0, 2), 16);
    const g = parseInt(cleaned.slice(2, 4), 16);
    const b = parseInt(cleaned.slice(4, 6), 16);
    return [r, g, b];
  }
  return null;
}

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(lumA: number, lumB: number): number {
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

const DARK_TEXT_LUM = relativeLuminance([0x1d, 0x22, 0x33]);

/**
 * Returns a WCAG-friendly foreground color ('#1d2233' or '#ffffff') for the given 3/6-digit hex background.
 * Invalid or empty inputs fall back to '#1d2233'.
 */
export function contrastTextColor(hex?: string): '#1d2233' | '#ffffff' {
  const rgb = parseHexColor(hex);
  if (!rgb) return '#1d2233';
  const lum = relativeLuminance(rgb);
  return contrastRatio(lum, 1) >= contrastRatio(lum, DARK_TEXT_LUM) ? '#ffffff' : '#1d2233';
}

function compactNameChars(name: string): string[] {
  return Array.from(name.replace(/\s+/g, ''));
}

function buildMemberTagMap(members: Member[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  const charsById = new Map<string, string[]>();
  const initialCount = new Map<string, number>();

  for (const m of members) {
    const chars = compactNameChars(m.name);
    charsById.set(m.id, chars);
    const initial = chars[0] || '?';
    initialCount.set(initial, (initialCount.get(initial) || 0) + 1);
  }

  // First pass: assign unique 1-char initials
  for (const m of members) {
    const chars = charsById.get(m.id) || [];
    if (!chars.length) continue;
    const initial = chars[0];
    if ((initialCount.get(initial) || 0) === 1 && !used.has(initial)) {
      result.set(m.id, initial);
      used.add(initial);
    }
  }

  // Second pass: assign unique 2-char prefixes where available
  const twoCount = new Map<string, number>();
  for (const m of members) {
    if (result.has(m.id)) continue;
    const chars = charsById.get(m.id) || [];
    if (chars.length >= 2) {
      const two = chars.slice(0, 2).join('');
      twoCount.set(two, (twoCount.get(two) || 0) + 1);
    }
  }
  for (const m of members) {
    if (result.has(m.id)) continue;
    const chars = charsById.get(m.id) || [];
    if (chars.length >= 2) {
      const two = chars.slice(0, 2).join('');
      if (twoCount.get(two) === 1 && !used.has(two)) {
        result.set(m.id, two);
        used.add(two);
      }
    }
  }

  // Third pass: deterministic globally-unique fallback initial + number
  for (const m of members) {
    if (result.has(m.id)) continue;
    const chars = charsById.get(m.id) || [];
    const initial = chars[0] || '?';
    let suffix = 1;
    while (used.has(`${initial}${suffix}`)) suffix += 1;
    const tag = `${initial}${suffix}`;
    result.set(m.id, tag);
    used.add(tag);
  }

  return result;
}

/**
 * Returns a concise, globally unique non-color short code for a member within their group.
 */
export function memberShortTag(member: Member, members: Member[]): string {
  const list = members.some(m => m.id === member.id) ? members : [...members, member];
  return buildMemberTagMap(list).get(member.id) || '?';
}

/**
 * Generates CSS background style for member assignment:
 * - Single member -> solid pastel block
 * - Multiple members -> crisp diagonal multi-color stripe gradient
 * - 'ALL' -> soft warm neutral highlight with subtle dashed/accent border
 */
export function getAssignmentStyle(
  assign: string[] | undefined,
  members: Member[]
): {
  background?: string;
  borderColor?: string;
  color?: string;
  isAll?: boolean;
  isMulti?: boolean;
  names: string[];
  tags: string[];
  tagLabel?: string;
} {
  if (!assign || assign.length === 0) return { names: [], tags: [] };
  if (assign.includes('ALL')) {
    return {
      isAll: true,
      background: 'linear-gradient(135deg, #fff8e8 0%, #f4f6fb 100%)',
      borderColor: '#d9be7a',
      color: '#23253a',
      names: ['ALL'],
      tags: ['ALL'],
      tagLabel: 'ALL'
    };
  }

  const matched = [...new Set(assign)]
    .map(id => members.find(m => m.id === id))
    .filter((m): m is Member => Boolean(m));

  if (matched.length === 0) return { names: [], tags: [] };
  if (matched.length === 1) {
    const tag = memberShortTag(matched[0], members);
    return {
      background: matched[0].color,
      color: contrastTextColor(matched[0].color),
      names: [matched[0].name],
      tags: [tag],
      tagLabel: tag
    };
  }

  const n = matched.length;
  const stops: string[] = [];
  let lumSum = 0;
  matched.forEach((m, i) => {
    const start = Number(((i * 100) / n).toFixed(2));
    const end = Number((((i + 1) * 100) / n).toFixed(2));
    stops.push(`${m.color} ${start}%`, `${m.color} ${end}%`);
    const rgb = parseHexColor(m.color);
    lumSum += rgb ? relativeLuminance(rgb) : 0.85;
  });
  const avgLum = lumSum / n;
  const color: '#1d2233' | '#ffffff' =
    contrastRatio(avgLum, 1) >= contrastRatio(avgLum, DARK_TEXT_LUM) ? '#ffffff' : '#1d2233';
  const tags = matched.map(m => memberShortTag(m, members));

  return {
    isMulti: true,
    background: `linear-gradient(125deg, ${stops.join(', ')})`,
    color,
    names: matched.map(m => m.name),
    tags,
    tagLabel: tags.join('/')
  };
}

/** Computes a line-level assignment if all non-whitespace tokens share the exact same assignment */
export function getUniformLineAssign(tokens: Token[]): string[] | undefined {
  const real = tokens.filter(t => t.surface.trim() !== '');
  if (real.length === 0) return undefined;
  const first = real[0].assign;
  if (!first || first.length === 0) return undefined;
  const key = [...first].sort().join(',');
  for (let i = 1; i < real.length; i++) {
    const a = real[i].assign;
    if (!a || [...a].sort().join(',') !== key) return undefined;
  }
  return first;
}

export function sameAssign(a?: string[], b?: string[]): boolean {
  const ka = (a || []).slice().sort().join(',');
  const kb = (b || []).slice().sort().join(',');
  return ka === kb;
}

import type { Member, Token } from '../types';

/**
 * Generates CSS background style for member assignment:
 * - Single member -> solid pastel block
 * - Multiple members -> crisp diagonal multi-color stripe gradient
 * - 'ALL' -> soft warm neutral highlight with subtle dashed/accent border
 */
export function getAssignmentStyle(
  assign: string[] | undefined,
  members: Member[]
): { background?: string; borderColor?: string; isAll?: boolean; isMulti?: boolean; names: string[] } {
  if (!assign || assign.length === 0) return { names: [] };
  if (assign.includes('ALL')) {
    return {
      isAll: true,
      background: 'linear-gradient(135deg, #fff8e8 0%, #f4f6fb 100%)',
      borderColor: '#d9be7a',
      names: ['ALL']
    };
  }

  const matched = [...new Set(assign)]
    .map(id => members.find(m => m.id === id))
    .filter((m): m is Member => Boolean(m));

  if (matched.length === 0) return { names: [] };
  if (matched.length === 1) {
    return {
      background: matched[0].color,
      names: [matched[0].name]
    };
  }

  const n = matched.length;
  const stops: string[] = [];
  matched.forEach((m, i) => {
    const start = Number(((i * 100) / n).toFixed(2));
    const end = Number((((i + 1) * 100) / n).toFixed(2));
    stops.push(`${m.color} ${start}%`, `${m.color} ${end}%`);
  });

  return {
    isMulti: true,
    background: `linear-gradient(125deg, ${stops.join(', ')})`,
    names: matched.map(m => m.name)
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

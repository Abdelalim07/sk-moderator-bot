const MARKS = /\p{M}+/gu;
const WORDS = /[^\p{L}\p{N}]+/gu;

export function normalizeEntityName(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(MARKS, '')
    .toLocaleLowerCase('und')
    .replace(WORDS, '');
}

function editDistance(left, right) {
  if (left === right) return 0;
  if (!left) return right.length;
  if (!right) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function scoreName(query, candidate) {
  if (!query || !candidate) return 0;
  if (query === candidate) return 1;
  if (candidate.startsWith(query) || query.startsWith(candidate)) return 0.9;
  if (candidate.includes(query) || query.includes(candidate)) return 0.86;
  return 1 - editDistance(query, candidate) / Math.max(query.length, candidate.length);
}

export function resolveNamedEntity(items, requested, {
  getName = item => item?.name,
  minimumScore = 0.68,
  ambiguityGap = 0.08
} = {}) {
  const query = normalizeEntityName(requested);
  if (!query) return { status: 'missing', requested: String(requested ?? '') };

  const candidates = (Array.isArray(items) ? items : [])
    .map(item => ({ item, name: String(getName(item) ?? ''), normalized: normalizeEntityName(getName(item)) }))
    .filter(candidate => candidate.normalized)
    .map(candidate => ({ ...candidate, score: scoreName(query, candidate.normalized) }))
    .filter(candidate => candidate.score >= minimumScore)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  if (!candidates.length) return { status: 'missing', requested: String(requested) };
  const exact = candidates.filter(candidate => candidate.normalized === query);
  if (exact.length === 1) return { status: 'matched', item: exact[0].item, name: exact[0].name };
  if (exact.length > 1) {
    return { status: 'ambiguous', options: exact.slice(0, 5).map(candidate => candidate.name) };
  }
  if (candidates.length > 1 && candidates[0].score - candidates[1].score < ambiguityGap) {
    return { status: 'ambiguous', options: candidates.slice(0, 5).map(candidate => candidate.name) };
  }
  return { status: 'matched', item: candidates[0].item, name: candidates[0].name };
}

const STYLE_PREFIX = /^\s*(?:\p{Extended_Pictographic}(?:\uFE0F|\uFE0E|\u200D\p{Extended_Pictographic})*)\s*([·•・|丨—-])\s*/u;

export function inferChannelName(requestedName, siblingNames = []) {
  const raw = String(requestedName ?? '').normalize('NFKC').trim();
  if (!raw) throw new Error('Channel name is required.');
  const explicitStyle = STYLE_PREFIX.exec(raw);
  const separators = new Map();
  for (const sibling of siblingNames) {
    const match = STYLE_PREFIX.exec(String(sibling ?? ''));
    if (match) separators.set(match[1], (separators.get(match[1]) || 0) + 1);
  }
  const separator = [...separators.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const prefix = explicitStyle ? explicitStyle[0].trim() : separator ? '🤖' + separator : '';
  const base = explicitStyle ? raw.slice(explicitStyle[0].length) : raw;
  const normalized = base
    .toLocaleLowerCase('und')
    .replace(/\s+/gu, '-')
    .replace(/[^\p{L}\p{N}_-]/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '');
  if (!normalized) throw new Error('Channel name must contain letters or numbers.');
  return prefix + normalized.slice(0, Math.max(1, 90 - prefix.length));
}

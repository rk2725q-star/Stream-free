const SAFE_ALNUM = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function fnv1aHash32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Generates a deterministic, URL-safe 8-character TV stream code that begins with
 * recognizable uppercase letters from the movie/series title followed by a unique
 * hash suffix (e.g. "Fall 2 DeadPoint" -> "FALL8K3P").
 */
export function computeTvShortCode(
  title: string,
  contentId: string,
  episodeId?: string,
): string {
  const lettersOnly = (title || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  let prefix = lettersOnly.slice(0, 4);
  if (prefix.length < 2) {
    prefix = `${prefix}SV`.slice(0, 2);
  }
  const suffixLen = 8 - prefix.length;
  const seed = `${contentId}::${episodeId || 'main'}`;
  let h1 = fnv1aHash32(seed);
  let h2 = fnv1aHash32(`${seed}::salt`);
  let suffix = '';
  for (let i = 0; i < suffixLen; i += 1) {
    const val = (h1 ^ (h2 >>> (i * 3))) >>> 0;
    suffix += SAFE_ALNUM[val % SAFE_ALNUM.length];
    h1 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 + 0xc2b2ae35, 0x27d4eb2f) >>> 0;
  }
  return `${prefix}${suffix}`.slice(0, 8);
}

export function normalizeTvCodeInput(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 8);
}

export function formatTvCodeDisplay(code: string): string {
  const clean = normalizeTvCodeInput(code);
  if (clean.length <= 4) return clean;
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

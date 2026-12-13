const SAFE_DIGITS = '23456789';
const SAFE_ALNUM = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function fnv1aHash32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function buildCodeWithLength(
  title: string,
  contentId: string,
  episodeId: string | undefined,
  totalLength: 5 | 8,
): string {
  // Use A-Z letters only for the recognizable movie prefix so every code fits
  // ^[A-Z]{2,4}[2-9][A-Z2-9]+$ cleanly and never collides with lowercase SPA routes.
  const lettersOnly = (title || '').toUpperCase().replace(/[^A-Z]/g, '');
  const maxPrefix = totalLength === 5 ? 3 : 4;
  let prefix = lettersOnly.slice(0, maxPrefix);
  if (prefix.length < 2) {
    prefix = `${prefix}SV`.slice(0, 2);
  }
  const suffixLen = totalLength - prefix.length;
  const seed = `${contentId}::${episodeId || 'main'}`;
  let h1 = fnv1aHash32(seed);
  let h2 = fnv1aHash32(`${seed}::salt`);
  let suffix = '';
  for (let i = 0; i < suffixLen; i += 1) {
    const val = (h1 ^ (h2 >>> (i * 3))) >>> 0;
    // First suffix char is always a digit [2-9] so root /:code never matches words
    const alphabet = i === 0 ? SAFE_DIGITS : SAFE_ALNUM;
    suffix += alphabet[val % alphabet.length];
    h1 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 + 0xc2b2ae35, 0x27d4eb2f) >>> 0;
  }
  return `${prefix}${suffix}`.slice(0, totalLength);
}

/**
 * Generates a compact 5-character TV stream code that begins with recognizable
 * letters from the movie/series title plus a unique alphanumeric suffix
 * (e.g. "Fall 2 DeadPoint" -> "FAL3H").
 */
export function computeTvShortCode(
  title: string,
  contentId: string,
  episodeId?: string,
): string {
  return buildCodeWithLength(title, contentId, episodeId, 5);
}

/** Legacy 8-character code kept for backwards compatibility with earlier shared codes. */
export function computeLegacyTvShortCode8(
  title: string,
  contentId: string,
  episodeId?: string,
): string {
  return buildCodeWithLength(title, contentId, episodeId, 8);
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
  if (clean.length <= 5) return clean;
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

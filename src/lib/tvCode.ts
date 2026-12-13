const SAFE_DIGITS = '23456789';
const SAFE_LETTERS_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const SAFE_ALNUM_UPPER = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function fnv1aHash32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function buildLegacyCodeWithLength(
  title: string,
  contentId: string,
  episodeId: string | undefined,
  totalLength: 5 | 8,
): string {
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
    const alphabet = i === 0 ? SAFE_DIGITS : SAFE_ALNUM_UPPER;
    suffix += alphabet[val % alphabet.length];
    h1 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 + 0xc2b2ae35, 0x27d4eb2f) >>> 0;
  }
  return `${prefix}${suffix}`.slice(0, totalLength);
}

/**
 * Generates an easy-to-type 6–7 character mixed-case movie code like "Fall68c"
 * (2–4 movie letters + 2 digits + 1 letter). Always matches case-insensitively.
 */
export function computeTvShortCode(
  title: string,
  contentId: string,
  episodeId?: string,
): string {
  const lettersOnly = (title || '').replace(/[^a-zA-Z]/g, '');
  let rawPrefix = lettersOnly.slice(0, 4).toLowerCase();
  if (rawPrefix.length < 2) {
    rawPrefix = `${rawPrefix}sv`.slice(0, 2);
  }
  const displayPrefix = rawPrefix.charAt(0).toUpperCase() + rawPrefix.slice(1);
  const seed = `${contentId}::${episodeId || 'main'}`;
  const h1 = fnv1aHash32(seed);
  const h2 = fnv1aHash32(`${seed}::tv7`);
  const d1 = SAFE_DIGITS[h1 % SAFE_DIGITS.length];
  const d2 = SAFE_DIGITS[(h1 >>> 4) % SAFE_DIGITS.length];
  const ch = SAFE_LETTERS_LOWER[h2 % SAFE_LETTERS_LOWER.length];
  return `${displayPrefix}${d1}${d2}${ch}`;
}

export function computeLegacyTvShortCode5(
  title: string,
  contentId: string,
  episodeId?: string,
): string {
  return buildLegacyCodeWithLength(title, contentId, episodeId, 5);
}

export function computeLegacyTvShortCode8(
  title: string,
  contentId: string,
  episodeId?: string,
): string {
  return buildLegacyCodeWithLength(title, contentId, episodeId, 8);
}

export function normalizeTvCodeInput(raw: string): string {
  return (raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 8);
}

export function formatTvCodeDisplay(code: string): string {
  const cleaned = (code || '').trim().replace(/[^a-zA-Z0-9]/g, '');
  return cleaned.slice(0, 8);
}

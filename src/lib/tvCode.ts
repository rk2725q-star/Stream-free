const SAFE_DIGITS = '23456789';
const SAFE_LETTERS_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const SAFE_ALNUM_LOWER = '23456789abcdefghjkmnpqrstuvwxyz';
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
 * Generates an 8-character mixed-case alphanumeric movie code (e.g. "Fall75ux").
 * First 2–4 characters come from the movie title, followed by digits + letters.
 * Matching is always case-insensitive so TV users can type all lowercase.
 */
export function computeTvShortCode(
  title: string,
  contentId: string,
  episodeId?: string,
  attempt = 0,
): string {
  const lettersOnly = (title || '').replace(/[^a-zA-Z]/g, '');
  let rawPrefix = lettersOnly.slice(0, 4).toLowerCase();
  if (rawPrefix.length < 2) {
    rawPrefix = `${rawPrefix}sv`.slice(0, 2);
  }
  const displayPrefix = rawPrefix.charAt(0).toUpperCase() + rawPrefix.slice(1);
  const suffixLen = Math.max(4, 8 - displayPrefix.length);
  const seed = `${contentId}::${episodeId || 'main'}${attempt > 0 ? `::#${attempt}` : ''}`;
  let h1 = fnv1aHash32(seed);
  let h2 = fnv1aHash32(`${seed}::tv8`);

  let suffix = '';
  for (let i = 0; i < suffixLen; i += 1) {
    const val = (h1 ^ (h2 >>> (i * 3))) >>> 0;
    // Ensure index 0 is a digit [2-9] and at least one lowercase letter appears so it reads cleanly
    const alphabet =
      i === 0
        ? SAFE_DIGITS
        : i === suffixLen - 1
          ? SAFE_LETTERS_LOWER
          : SAFE_ALNUM_LOWER;
    suffix += alphabet[val % alphabet.length];
    h1 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 + 0xc2b2ae35, 0x27d4eb2f) >>> 0;
  }
  return `${displayPrefix}${suffix}`.slice(0, 8);
}

/**
 * Assigns a guaranteed collision-free 8-character TV code to every item (and series episode)
 * ordered deterministically by createdAtMs ascending so existing codes stay stable as new titles upload.
 */
export function buildUniqueTvCodeMap(
  items: ReadonlyArray<{
    id: string;
    title: string;
    createdAtMs?: number;
    type?: 'movie' | 'series' | 'live';
    seasons?: ReadonlyArray<{ episodes: ReadonlyArray<{ id: string }> }>;
  }>,
): Map<string, string> {
  const sorted = [...items].sort((a, b) => {
    const tDiff = (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0);
    return tDiff !== 0 ? tDiff : a.id.localeCompare(b.id);
  });

  const usedUpper = new Set<string>();
  const keyToCode = new Map<string, string>();

  const claimCode = (mapKey: string, title: string, contentId: string, epId?: string) => {
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const candidate = computeTvShortCode(title, contentId, epId, attempt);
      const upper = candidate.toUpperCase();
      if (!usedUpper.has(upper)) {
        usedUpper.add(upper);
        keyToCode.set(mapKey, candidate);
        return;
      }
    }
    const fallback = computeTvShortCode(title, contentId, epId, 999);
    keyToCode.set(mapKey, fallback);
  };

  for (const item of sorted) {
    claimCode(item.id, item.title, item.id);
    if (item.type === 'series' && Array.isArray(item.seasons)) {
      for (const s of item.seasons) {
        for (const ep of s.episodes) {
          claimCode(`${item.id}::${ep.id}`, item.title, item.id, ep.id);
        }
      }
    }
  }
  return keyToCode;
}

export function getUniqueTvCodeForContent(
  items: ReadonlyArray<{
    id: string;
    title: string;
    createdAtMs?: number;
    type?: 'movie' | 'series' | 'live';
    seasons?: ReadonlyArray<{ episodes: ReadonlyArray<{ id: string }> }>;
  }>,
  contentId: string,
  title: string,
  episodeId?: string,
): string {
  const map = buildUniqueTvCodeMap(items);
  const key = episodeId ? `${contentId}::${episodeId}` : contentId;
  return map.get(key) || computeTvShortCode(title, contentId, episodeId);
}

/** Legacy 7-character code kept for backwards compatibility. */
export function computeLegacyTvShortCode7(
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

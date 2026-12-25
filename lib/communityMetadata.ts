import { isFamelackUrl, isLiveChannelUrlHint, resolveFamelackChannel } from './liveChannels.js';

export type StreamQuality = 'SD' | 'HD' | 'FHD' | '4K';

export type PrintType = 'HD' | 'HQ';

export const QUALITY_RANK: Record<StreamQuality, number> = {
  SD: 1,
  HD: 2,
  FHD: 3,
  '4K': 4,
};

const EXPLICIT_CAM_RE =
  /\b(hq-?cam|hq-?dvd|predvd|pre-?dvd|hdcam|hd-?cam|camrip|cam-?rip|cam|telesync|hdts|ts-?rip|telecine|dvdscr|screener|s-?print|theatre|theater|v2\s*hq)\b/i;

const THEATRE_PRINT_RE =
  /\b(hq|hqrip|hq-?cam|hq-?dvd|predvd|pre-?dvd|hdcam|hd-?cam|camrip|cam-?rip|cam|telesync|hdts|ts-?rip|telecine|dvdscr|screener|line\s*audio|clean\s*audio|s-?print|theatre|theater|v2\s*hq)\b/i;

const TRUE_HD_PRINT_RE =
  /\b(web-?dl|webrip|web-?hd|hdrip|hd-?rip|bluray|blu-?ray|bdrip|brrip|hdtv|remux|truehd|untouched|amzn|netflix|\bnf\b|dsnp|hotstar|zee5|sonyliv|aha|sunnxt|jiocinema|jiohotstar|atvp)\b/i;

/** Detects whether a torrent/stream filename is a True HD release or a Theatre/HQ cam/PreDVD print. */
export function inferPrintTypeFromTextOrUrl(input?: string): {
  printType: PrintType | 'unknown';
  label: string | null;
} {
  if (!input) return { printType: 'unknown', label: null };
  let decoded = input;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    // Keep raw text
  }
  const normalized = decoded.replace(/[._+[\]()-]+/g, ' ');
  if (EXPLICIT_CAM_RE.test(normalized)) {
    return { printType: 'HQ', label: 'Theatre / HQ Print (CAM / PreDVD)' };
  }
  if (TRUE_HD_PRINT_RE.test(normalized)) {
    return { printType: 'HD', label: 'True HD Print (WEB-DL / HDRip / BluRay)' };
  }
  if (THEATRE_PRINT_RE.test(normalized)) {
    return { printType: 'HQ', label: 'Theatre / HQ Print (CAM / PreDVD)' };
  }
  return { printType: 'unknown', label: null };
}

export function parseSizeBytesFromTextOrUrl(input?: string): number | undefined {
  if (!input) return undefined;
  let decoded = input;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    // Keep raw text
  }
  const m = /(\d+(?:\.\d+)?)\s*(gb|mb|tb)\b/i.exec(decoded);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = m[2].toLowerCase();
  if (unit === 'tb') return Math.round(val * 1e12);
  if (unit === 'gb') return Math.round(val * 1e9);
  return Math.round(val * 1e6);
}

export function inferQualityFromTextOrUrl(input?: string): StreamQuality | null {
  if (!input) return null;
  let decoded = input;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    // Keep raw text
  }
  const normalized = decoded.replace(/[._+[\]()-]+/g, ' ').toLowerCase();
  if (/\b(2160p|4k|uhd)\b/.test(normalized)) return '4K';
  if (/\b(1080p|fhd|full\s*hd)\b/.test(normalized)) return 'FHD';
  if (/\b(720p|hdrip|hd\s*rip)\b/.test(normalized) || /\bhd\b/.test(normalized)) return 'HD';
  if (/\b(480p|360p|240p|sd|dvdrip|hdcam|camrip|predvd|telesync|hdts)\b/.test(normalized)) return 'SD';
  return null;
}

export interface AutoMetadataCandidate {
  id: string;
  title: string;
  year: number;
  type: 'movie' | 'series' | 'live';
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  collections?: string[];
  description: string;
  thumbnailUrl: string;
  thumbnailAspect: '16:9' | 'portrait' | 'generated';
  country?: string;
  cast?: string[];
  director?: string;
  source: 'cinemeta' | 'tvmaze' | 'wikipedia';
}

export interface AutoMetadataResult {
  title: string;
  year: number;
  type: 'movie' | 'series' | 'live';
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  collections?: string[];
  description: string;
  thumbnailUrl: string;
  thumbnailAspect: '16:9' | 'portrait' | 'generated';
  quality?: StreamQuality | null;
  qualitySource?: 'url' | 'hls' | 'header' | 'torrent' | null;
  printType?: PrintType | 'unknown';
  printLabel?: string | null;
  sizeBytes?: number;
  matchConfidence: 'verified' | 'partial' | 'none';
  matchedSource: 'cinemeta' | 'tvmaze' | 'wikipedia' | 'fallback';
  country?: string;
  cast?: string[];
  director?: string;
  candidates?: AutoMetadataCandidate[];
}

const KNOWN_GENRE_KEYWORDS: Array<{ pattern: RegExp; genre: string }> = [
  { pattern: /\baction\b/i, genre: 'Action' },
  { pattern: /\bthriller\b|\bsuspense\b/i, genre: 'Thriller' },
  { pattern: /\bhorror\b|\bsupernatural\b|\bzombie\b/i, genre: 'Horror' },
  { pattern: /\bsci-?fi\b|\bscience fiction\b/i, genre: 'Sci-Fi' },
  { pattern: /\bcrime\b|\bgangster\b|\bheist\b/i, genre: 'Crime' },
  { pattern: /\bmystery\b|\bdetective\b/i, genre: 'Mystery' },
  { pattern: /\bcomedy\b|\bhumou?r\b/i, genre: 'Comedy' },
  { pattern: /\bromance\b|\bromantic\b/i, genre: 'Romance' },
  { pattern: /\bfantasy\b|\bmytholog/i, genre: 'Fantasy' },
  { pattern: /\badventure\b|\bsurvival\b/i, genre: 'Adventure' },
  { pattern: /\banimation\b|\banime\b|\banimated\b/i, genre: 'Animation' },
  { pattern: /\bhistorical\b|\bperiod\b|\bbiographical\b/i, genre: 'Historical' },
  { pattern: /\bdocumentary\b/i, genre: 'Documentary' },
  { pattern: /\bdrama\b/i, genre: 'Drama' },
];

const URL_LANG_TOKENS: Array<{ pattern: RegExp; name: string }> = [
  { pattern: /\b(tam|tamil)\b/i, name: 'Tamil' },
  { pattern: /\b(tel|telugu|telegu)\b/i, name: 'Telugu' },
  { pattern: /\b(hin|hindi)\b/i, name: 'Hindi' },
  { pattern: /\b(mal|malayalam)\b/i, name: 'Malayalam' },
  { pattern: /\b(kan|kannada)\b/i, name: 'Kannada' },
  { pattern: /\b(eng|english)\b/i, name: 'English' },
  { pattern: /\b(kor|korean)\b/i, name: 'Korean' },
  { pattern: /\b(jpn|jap|japanese)\b/i, name: 'Japanese' },
];

const WIKI_USER_AGENT = 'StreamVaultApp/2.0 (https://streamvault-gray.vercel.app)';
const MIN_LANDSCAPE_RATIO = 1.42;

export function normalizeDuplicateKey(title: string, year: number): string {
  const cleaned = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(4k|2160p|1080p|720p|480p|bluray|web-?dl|hdrip|dvdrip|x264|x265|hevc|esub)\b/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return `${cleaned || 'untitled'}::${Number.isInteger(year) ? year : 0}`;
}

/** Strict title normalization used to eliminate cross-movie false matches. */
export function normalizeTitleForMatch(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stripLeadingArticle(normalized: string): string {
  return normalized.replace(/^(the|a|an)\s+/i, '').trim();
}

/** Collapses spaced single-letter initialisms ("o m operation mole" -> "om operation mole"). */
function collapseInitialisms(normalized: string): string {
  const tokens = normalized.split(' ').filter(Boolean);
  const out: string[] = [];
  let buf = '';
  for (const tok of tokens) {
    if (tok.length === 1 && /^[a-z]$/.test(tok)) {
      buf += tok;
    } else {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      out.push(tok);
    }
  }
  if (buf) out.push(buf);
  return out.join(' ');
}

function extractMainSubtitlePrefix(rawTitle: string): string | null {
  const match = rawTitle.match(/^([^:–-]+?)\s*(?::| - | – )\s*(.+)$/);
  return match && match[1] ? match[1].trim() : null;
}

/**
 * Computes how strictly a candidate title matches the query title.
 * Returns null if unrelated (for example "How to Train Your Dragon" must NOT match "Dragon").
 */
export function scoreTitleMatch(
  queryTitle: string,
  candidateTitle: string,
  yearDiff: number,
): 'exact' | 'article' | 'prefix' | null {
  const q = normalizeTitleForMatch(queryTitle);
  const c = normalizeTitleForMatch(candidateTitle);
  if (!q || !c) return null;
  if (q === c) return 'exact';

  const qc = collapseInitialisms(q);
  const cc = collapseInitialisms(c);
  if (qc && qc === cc) return 'exact';

  const qa = stripLeadingArticle(q);
  const ca = stripLeadingArticle(c);
  if (qa && qa === ca) return 'article';

  const qca = stripLeadingArticle(qc);
  const cca = stripLeadingArticle(cc);
  if (qca && qca === cca) return 'article';

  if (yearDiff === 0) {
    // Allow subtitle prefix when exact year matches (e.g. "Suzhal" -> "Suzhal the Vortex")
    if (qc.length >= 4 && (cc.startsWith(`${qc} `) || qc.startsWith(`${cc} `))) {
      const extraWords = Math.abs(cc.split(' ').length - qc.split(' ').length);
      if (extraWords <= 3) return 'prefix';
    }
    // Short acronyms/dotted titles (2-3 chars like "OM", "O.M", "KGF") only match explicit subtitles
    if (qc.length >= 2) {
      const cMain = extractMainSubtitlePrefix(candidateTitle);
      if (cMain) {
        const cMainMatch = scoreTitleMatch(queryTitle, cMain, 0);
        if (cMainMatch === 'exact' || cMainMatch === 'article') return 'prefix';
      }
      const qMain = extractMainSubtitlePrefix(queryTitle);
      if (qMain) {
        const qMainMatch = scoreTitleMatch(qMain, candidateTitle, 0);
        if (qMainMatch === 'exact' || qMainMatch === 'article') return 'prefix';
      }
    }
  }
  return null;
}

function parseReleaseYearRange(
  releaseInfo: string | undefined,
  fallbackYear?: string,
): { startYear: number; endYear: number } | null {
  const raw = String(releaseInfo || fallbackYear || '').trim();
  const years = raw.match(/\b(19\d{2}|20\d{2}|2100)\b/g);
  if (!years || years.length === 0) return null;
  const startYear = Number(years[0]);
  const hasOpenRange = /[-–]\s*$/.test(raw);
  const endYear = years.length > 1 ? Number(years[1]) : hasOpenRange ? new Date().getFullYear() + 1 : startYear;
  return { startYear, endYear };
}

function evaluateYearDiff(
  requestedYear: number,
  releaseInfo: string | undefined,
  type: 'movie' | 'series',
): number | null {
  const range = parseReleaseYearRange(releaseInfo);
  if (!range) return null;
  if (type === 'series') {
    const startDiff = Math.abs(range.startYear - requestedYear);
    if (startDiff <= 1) return startDiff;
    if (requestedYear >= range.startYear && requestedYear <= range.endYear) return 1;
    return null;
  }
  const diff = Math.abs(range.startYear - requestedYear);
  return diff <= 1 ? diff : null;
}

export function inferLanguageFromUrl(streamUrl?: string): string | null {
  if (!streamUrl) return null;
  let decoded = streamUrl;
  try {
    decoded = decodeURIComponent(streamUrl);
  } catch {
    // Keep raw URL
  }
  const normalized = decoded.replace(/[._+[\]()-]+/g, ' ');
  const found: string[] = [];
  for (const item of URL_LANG_TOKENS) {
    if (item.pattern.test(normalized)) {
      found.push(item.name);
    }
  }
  if (found.length > 1) {
    return `Multi Audio (${found.join(', ')})`.slice(0, 80);
  }
  if (found.length === 1) {
    return found[0];
  }
  if (/\b(tamilmv|moviesda|tamilrockers|tamilyogi)\b/i.test(normalized)) {
    return 'Tamil';
  }
  if (/\b(multi|dual)\b/i.test(normalized)) {
    return 'Multi Audio';
  }
  return null;
}

function mapLanguageTokenToIndustry(token: string): string | null {
  const t = token.trim().toLowerCase();
  if (!t) return null;
  if (/\b(tamil|kollywood)\b/.test(t)) return 'Tamil (Kollywood)';
  if (/\b(telugu|telegu|tollywood)\b/.test(t)) return 'Telugu (Tollywood)';
  if (/\b(kannada|karnataka|sandalwood)\b/.test(t)) return 'Kannada (Karnataka)';
  if (/\b(malayalam|mollywood)\b/.test(t)) return 'Malayalam (Mollywood)';
  if (/\b(hindi|bollywood)\b/.test(t)) return 'Hindi (Bollywood)';
  if (/\b(english|american|british|hollywood)\b/.test(t)) return 'Hollywood';
  return null;
}

function determineFilmIndustry(opts: {
  canonicalLanguage?: string;
  wikiLanguage?: string | null;
  country?: string;
  urlLanguage?: string | null;
  languageHint?: string;
  fallbackText?: string;
}): string {
  const country = (opts.country || '').toLowerCase();
  const isIndia = /\bindia\b/.test(country);
  const isAnglophone =
    /\b(united states|united kingdom|usa|uk|canada|australia|ireland|new zealand)\b/.test(country);

  // 1. If origin country is clearly non-Indian Anglophone (US/UK/etc.), classify as Hollywood even for multi-audio dubs
  if (isAnglophone && !isIndia) {
    return 'Hollywood';
  }

  // 2. Wikipedia lead sentence states the exact original Indian industry ("Indian Kannada-language film")
  if (opts.wikiLanguage) {
    const fromWiki = mapLanguageTokenToIndustry(opts.wikiLanguage);
    if (fromWiki) return fromWiki;
  }

  // 3. Non-Indian, non-Anglophone foreign origin (Spain, Japan, Korea, France, etc.)
  if (country && !isIndia && !isAnglophone) {
    return 'World Cinema';
  }

  // 4. IMDb/Cinemeta language list preserves original primary language first (e.g. "Kannada, Hindi, Tamil")
  if (opts.canonicalLanguage) {
    const tokens = opts.canonicalLanguage.split(/[,/|]+/).map((s) => s.trim()).filter(Boolean);
    for (const tok of tokens) {
      const mapped = mapLanguageTokenToIndustry(tok);
      if (mapped && (isIndia ? mapped !== 'Hollywood' : true)) {
        return mapped;
      }
      if (!isIndia) break;
    }
  }

  // 5. Fallback / hint / Indian entry without language field
  const hintChain = [opts.languageHint || '', opts.urlLanguage || '', opts.fallbackText || ''].join(' ');
  const foundIndian: string[] = [];
  for (const [regex, label] of [
    [/\b(tamil|tam|kollywood)\b/i, 'Tamil (Kollywood)'],
    [/\b(telugu|telegu|tel|tollywood)\b/i, 'Telugu (Tollywood)'],
    [/\b(kannada|kan|sandalwood|karnataka)\b/i, 'Kannada (Karnataka)'],
    [/\b(malayalam|mal|mollywood)\b/i, 'Malayalam (Mollywood)'],
    [/\b(hindi|hin|bollywood)\b/i, 'Hindi (Bollywood)'],
  ] as Array<[RegExp, string]>) {
    if (regex.test(hintChain) && !foundIndian.includes(label)) {
      foundIndian.push(label);
    }
  }

  // If multiple Indian languages in a fallback string, preserve order in text unless Pan-Indian
  if (/\bpan-?india\b/i.test(hintChain)) return 'Pan-Indian';
  if (foundIndian.length === 1) return foundIndian[0];
  if (foundIndian.length > 1) {
    // Pick earliest mentioned language token in languageHint / urlLanguage
    const firstHint = (opts.languageHint || opts.urlLanguage || '').replace(/^Multi Audio\s*\(?/i, '');
    const orderedTokens = firstHint.split(/[,+/|()\s]+/).filter(Boolean);
    for (const tok of orderedTokens) {
      const mapped = mapLanguageTokenToIndustry(tok);
      if (mapped && mapped !== 'Hollywood') return mapped;
    }
    return isIndia ? 'Pan-Indian' : foundIndian[0];
  }

  if (/\b(english|american|british|hollywood)\b/i.test(hintChain)) {
    return 'Hollywood';
  }
  return isIndia ? 'Pan-Indian' : 'World Cinema';
}

function extractIndianLanguageFromText(text: string): string | null {
  const checks: Array<{ pattern: RegExp; lang: string }> = [
    { pattern: /\btamil-?language\b|\btamil film\b|\btamil cinema\b|\bindian tamil\b/i, lang: 'Tamil' },
    { pattern: /\btelugu-?language\b|\btelugu film\b|\bindian telugu\b/i, lang: 'Telugu' },
    { pattern: /\bmalayalam-?language\b|\bmalayalam film\b|\bindian malayalam\b/i, lang: 'Malayalam' },
    { pattern: /\bhindi-?language\b|\bhindi film\b|\bindian hindi\b/i, lang: 'Hindi' },
    { pattern: /\bkannada-?language\b|\bkannada film\b|\bindian kannada\b/i, lang: 'Kannada' },
  ];
  for (const item of checks) {
    if (item.pattern.test(text)) return item.lang;
  }
  return null;
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function formatMinutesToDuration(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '2h 05m';
  const rounded = Math.round(minutes);
  const hrs = Math.floor(rounded / 60);
  const mins = rounded % 60;
  return hrs > 0 ? `${hrs}h ${String(mins).padStart(2, '0')}m` : `${mins}m`;
}

function extractGenresFromText(text: string, fallback: string[] = ['Drama']): string[] {
  const matched: string[] = [];
  for (const entry of KNOWN_GENRE_KEYWORDS) {
    if (entry.pattern.test(text) && !matched.includes(entry.genre)) {
      matched.push(entry.genre);
    }
    if (matched.length >= 4) break;
  }
  return matched.length > 0 ? matched : fallback;
}

function inferCollectionsFromMetadata(opts: {
  title: string;
  description?: string;
  wikiExtract?: string;
  streamUrlHint?: string;
}): string[] {
  const combined = `${opts.title} ${opts.wikiExtract || ''} ${opts.description || ''} ${opts.streamUrlHint || ''}`;
  const cols: string[] = [];
  if (
    /marvel cinematic universe|\bmcu\b|produced by marvel studios|marvel studios|\bmarvel\b|\b(wakanda|asgard|tony stark|thanos|avengers|peter parker|doctor strange|shang-chi|spider[-_. ]?man|iron[-_. ]?man|captain[-_. ]?america|thor[-_. ]?(?:love|ragnarok|dark)|guardians[-_. ]?of[-_. ]?the[-_. ]?galaxy|ant[-_. ]?man|deadpool|thunderbolts|fantastic[-_. ]?four)\b/i.test(
      combined,
    )
  ) {
    cols.push('MCU');
  }
  if (
    /dc extended universe|\bdceu\b|dc universe \(dcu\)|\bdc studios\b|\bdc films\b|based on dc comics|\bjustice league\b|\b(gotham|arkham|metropolis|krypton|bruce wayne|clark kent|diana prince|arthur curry|batman|superman|aquaman|wonder[-_. ]?woman|shazam|black[-_. ]?adam|the[-_. ]?flash)\b/i.test(
      combined,
    )
  ) {
    cols.push('DC');
  }
  return cols;
}

function normalizeGenresList(rawGenres: string[] | undefined, fallbackText: string): string[] {
  const normalized: string[] = [];
  const pushUnique = (g: string) => {
    const trimmed = g.trim();
    if (!trimmed) return;
    if (!normalized.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      normalized.push(trimmed);
    }
  };

  for (const raw of rawGenres || []) {
    const clean = raw.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (lower.includes('&')) {
      for (const part of clean.split('&')) {
        normalizeGenresList([part], '').forEach(pushUnique);
      }
      continue;
    }
    if (/science\s*fiction|sci-?fi/.test(lower)) pushUnique('Sci-Fi');
    else if (/^history$|^historical$/.test(lower)) pushUnique('Historical');
    else if (/^romantic$|^romance$/.test(lower)) pushUnique('Romance');
    else if (/^supernatural$|^horror$/.test(lower)) pushUnique('Horror');
    else if (/^anime$|^animation$|^animated$/.test(lower)) pushUnique('Animation');
    else if (/^mysteries$|^mystery$/.test(lower)) pushUnique('Mystery');
    else if (/^thrillers$|^thriller$|^suspense$/.test(lower)) pushUnique('Thriller');
    else pushUnique(clean.charAt(0).toUpperCase() + clean.slice(1));
  }

  if (normalized.length === 0) {
    return extractGenresFromText(fallbackText);
  }
  if (normalized.length === 1 && normalized[0] === 'Drama' && fallbackText) {
    const extracted = extractGenresFromText(fallbackText, []);
    for (const extra of extracted) {
      pushUnique(extra);
    }
  }
  return normalized.slice(0, 5);
}

function parseImageHeaderDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  // WebP
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') {
    const tag = buf.slice(12, 16).toString();
    if (tag === 'VP8X' && buf.length >= 30) {
      return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (tag === 'VP8 ' && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (tag === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
  }
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i < buf.length - 9; ) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

async function probeImageRatio(
  url: string,
): Promise<{ ok: boolean; ratio?: number }> {
  if (!url || !/^https:\/\//i.test(url)) return { ok: false };
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-32767' },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/')) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body?.getReader();
    if (reader) {
      while (total < 32768) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        total += value.byteLength;
      }
      await reader.cancel().catch(() => undefined);
    }
    const buf = Buffer.concat(chunks);
    const dims = parseImageHeaderDimensions(buf);
    if (dims && dims.width > 0 && dims.height > 0) {
      return { ok: true, ratio: dims.width / dims.height };
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

interface CinemetaMetaRaw {
  id?: string;
  name?: string;
  type?: string;
  releaseInfo?: string;
  year?: string;
  imdbRating?: string;
  runtime?: string;
  country?: string;
  language?: string;
  genres?: string[];
  description?: string;
  background?: string;
  poster?: string;
  cast?: string[];
  director?: string[];
}

interface ImdbSuggestionMatch {
  id: string;
  name: string;
  yDiff: number;
  tMatch: 'exact' | 'article' | 'prefix';
  imageUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
}

async function queryImdbSuggestionIds(
  title: string,
  year: number,
  type: 'movie' | 'series',
): Promise<ImdbSuggestionMatch[]> {
  try {
    const clean = title.trim();
    const firstChar = (clean.toLowerCase().match(/[a-z0-9]/) || ['x'])[0];
    const url = `https://v3.sg.media-imdb.com/suggestion/${firstChar}/${encodeURIComponent(clean)}.json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3200) });
    if (!res.ok) return [];

    const data = (await res.json()) as {
      d?: Array<{
        id?: string;
        l?: string;
        qid?: string;
        y?: number;
        yr?: string;
        i?: { imageUrl?: string; width?: number; height?: number };
      }>;
    };

    const rows = Array.isArray(data.d) ? data.d : [];
    const matched: ImdbSuggestionMatch[] = [];

    for (const row of rows) {
      if (!row.id || !/^tt\d+$/i.test(row.id) || !row.l) continue;
      const qid = (row.qid || '').toLowerCase();
      if (type === 'movie') {
        if (qid && !/^(movie|tvmovie|short|video)$/.test(qid)) continue;
      } else {
        if (qid && !/^(tvseries|tvminiseries)$/.test(qid)) continue;
      }

      const rel = row.yr || (typeof row.y === 'number' ? String(row.y) : undefined);
      const yDiff = evaluateYearDiff(year, rel, type);
      if (yDiff === null) continue;

      const tMatch = scoreTitleMatch(clean, row.l, yDiff);
      if (!tMatch) continue;

      matched.push({
        id: row.id,
        name: row.l,
        yDiff,
        tMatch,
        imageUrl: row.i?.imageUrl,
        imageWidth: row.i?.width,
        imageHeight: row.i?.height,
      });
    }

    return matched;
  } catch {
    return [];
  }
}

async function queryCinemetaCandidates(
  title: string,
  year: number,
  type: 'movie' | 'series',
): Promise<
  Array<{
    meta: CinemetaMetaRaw;
    titleMatch: 'exact' | 'article' | 'prefix';
    yearDiff: number;
    verifiedBgUrl: string;
    bgRatio?: number;
    verifiedPosterUrl: string;
  }>
> {
  try {
    const [searchRes, imdbMatches] = await Promise.all([
      fetch(
        `https://v3-cinemeta.strem.io/catalog/${type}/top/search=${encodeURIComponent(title)}.json`,
        { signal: AbortSignal.timeout(3800) },
      ).catch(() => null),
      queryImdbSuggestionIds(title, year, type),
    ]);

    const rawList: Array<{ id?: string; name?: string; releaseInfo?: string }> = [];
    if (searchRes && searchRes.ok) {
      const data = (await searchRes.json()) as {
        metas?: Array<{ id?: string; name?: string; releaseInfo?: string }>;
      };
      if (Array.isArray(data.metas)) rawList.push(...data.metas);
    }

    const mergedById = new Map<
      string,
      {
        id: string;
        yDiff: number;
        tMatch: 'exact' | 'article' | 'prefix';
        imdbFallbackPoster?: string;
        imdbName?: string;
      }
    >();

    for (const entry of rawList) {
      if (!entry.id || !entry.name) continue;
      const yDiff = evaluateYearDiff(year, entry.releaseInfo, type);
      if (yDiff === null) continue;
      const tMatch = scoreTitleMatch(title, entry.name, yDiff);
      if (!tMatch) continue;
      mergedById.set(entry.id, { id: entry.id, yDiff, tMatch, imdbName: entry.name });
    }

    for (const im of imdbMatches) {
      const existing = mergedById.get(im.id);
      if (!existing) {
        mergedById.set(im.id, {
          id: im.id,
          yDiff: im.yDiff,
          tMatch: im.tMatch,
          imdbFallbackPoster: im.imageUrl,
          imdbName: im.name,
        });
      } else {
        existing.imdbFallbackPoster = existing.imdbFallbackPoster || im.imageUrl;
      }
    }

    const strictMatches = Array.from(mergedById.values())
      .sort((a, b) => {
        const tRank = { exact: 0, article: 1, prefix: 2 };
        return a.yDiff - b.yDiff || tRank[a.tMatch] - tRank[b.tMatch];
      })
      .slice(0, 4);

    if (strictMatches.length === 0) return [];

    const enriched = await Promise.all(
      strictMatches.map(async ({ id, yDiff, tMatch, imdbFallbackPoster, imdbName }) => {
        try {
          const metaRes = await fetch(
            `https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(id)}.json`,
            { signal: AbortSignal.timeout(3200) },
          );
          let meta: CinemetaMetaRaw | undefined;
          if (metaRes.ok) {
            const payload = (await metaRes.json()) as { meta?: CinemetaMetaRaw };
            meta = payload.meta;
          }
          if ((!meta || !meta.name) && imdbName) {
            meta = {
              id,
              name: imdbName,
              year: String(year),
              background: `https://live.metahub.space/background/medium/${id}/img`,
              poster: imdbFallbackPoster,
            };
          }
          if (!meta || !meta.name) return null;

          // Double-check year and type on full meta object too
          const fullYearDiff = evaluateYearDiff(year, meta.releaseInfo || meta.year, type);
          const effectiveYearDiff = fullYearDiff ?? yDiff;
          if (effectiveYearDiff > 1) return null;

          const posterCandidate = meta.poster || imdbFallbackPoster || '';
          const [bgProbe, posterProbe] = await Promise.all([
            meta.background
              ? probeImageRatio(meta.background)
              : Promise.resolve<{ ok: boolean; ratio?: number }>({ ok: false }),
            posterCandidate
              ? probeImageRatio(posterCandidate)
              : Promise.resolve<{ ok: boolean; ratio?: number }>({ ok: false }),
          ]);

          const hasLandscapeBg = bgProbe.ok && (!bgProbe.ratio || bgProbe.ratio >= MIN_LANDSCAPE_RATIO);
          return {
            meta,
            titleMatch: tMatch,
            yearDiff: effectiveYearDiff,
            verifiedBgUrl: hasLandscapeBg && meta.background ? meta.background : '',
            bgRatio: bgProbe.ratio,
            verifiedPosterUrl: posterProbe.ok && posterCandidate ? posterCandidate : '',
          };
        } catch {
          return null;
        }
      }),
    );

    return enriched.filter((x): x is NonNullable<typeof x> => Boolean(x));
  } catch {
    return [];
  }
}

async function queryTvMazeSeries(
  title: string,
  year: number,
): Promise<{
  title: string;
  year: number;
  thumbnailUrl: string;
  thumbnailAspect: '16:9' | 'portrait';
  description: string;
  genre?: string[];
  duration?: string;
  language?: string;
  imdb?: number;
} | null> {
  try {
    const res = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`, {
      signal: AbortSignal.timeout(3200),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{
      show?: {
        id?: number;
        name?: string;
        premiered?: string;
        ended?: string | null;
        genres?: string[];
        averageRuntime?: number;
        runtime?: number;
        language?: string;
        rating?: { average?: number | null };
        image?: { original?: string; medium?: string };
        summary?: string;
      };
    }>;
    if (!Array.isArray(rows) || rows.length === 0) return null;

    const strictMatches = rows
      .map((row) => {
        const show = row.show;
        if (!show?.name) return null;
        const rangeStr = `${(show.premiered || '').slice(0, 4)}-${(show.ended || '').slice(0, 4)}`;
        const yDiff = evaluateYearDiff(year, rangeStr, 'series');
        if (yDiff === null) return null;
        const tMatch = scoreTitleMatch(title, show.name, yDiff);
        if (!tMatch) return null;
        return { show, yDiff, tMatch };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => a.yDiff - b.yDiff);

    const best = strictMatches[0]?.show;
    if (!best) return null;

    let landscapeBg = '';
    if (best.id) {
      try {
        const imgRes = await fetch(`https://api.tvmaze.com/shows/${best.id}/images`, {
          signal: AbortSignal.timeout(2500),
        });
        if (imgRes.ok) {
          const images = (await imgRes.json()) as Array<{
            type?: string;
            resolutions?: { original?: { url?: string; width?: number; height?: number } };
          }>;
          const bgs = (Array.isArray(images) ? images : []).filter((img) => {
            const orig = img.resolutions?.original;
            if (!orig?.url) return false;
            const w = orig.width || 0;
            const h = orig.height || 0;
            return w > 0 && h > 0 && w / h >= MIN_LANDSCAPE_RATIO;
          });
          const preferredBg =
            bgs.find((i) => i.type === 'background') ||
            bgs.find((i) => i.type === 'banner') ||
            bgs[0];
          landscapeBg = preferredBg?.resolutions?.original?.url || '';
        }
      } catch {
        // Fall back to poster if needed
      }
    }

    const posterUrl = best.image?.original || best.image?.medium || '';
    const runtimeMin = best.averageRuntime || best.runtime;
    const imdb =
      typeof best.rating?.average === 'number' && best.rating.average > 0
        ? Number(Math.min(10, best.rating.average).toFixed(1))
        : undefined;

    return {
      title: best.name!.trim(),
      year: Number((best.premiered || '').slice(0, 4)) || year,
      thumbnailUrl: landscapeBg || posterUrl,
      thumbnailAspect: landscapeBg ? '16:9' : 'portrait',
      description: best.summary ? stripHtmlTags(best.summary).slice(0, 650) : '',
      genre: Array.isArray(best.genres) && best.genres.length > 0 ? best.genres.slice(0, 4) : undefined,
      duration: runtimeMin ? `${Math.round(runtimeMin)}m / ep` : undefined,
      language: best.language?.trim() || undefined,
      imdb,
    };
  } catch {
    return null;
  }
}

interface WikiBatchPage {
  title: string;
  extract: string;
  thumbnailUrl: string;
  thumbnailAspect: '16:9' | 'portrait';
  detectedLanguage: string | null;
}

async function queryWikipediaBatch(
  title: string,
  year: number,
  type: 'movie' | 'series',
): Promise<WikiBatchPage[]> {
  const candidates =
    type === 'series'
      ? [
          `${title} (${year} TV series)`,
          `${title} (TV series)`,
          `${title} (Indian TV series)`,
          title,
        ]
      : [
          `${title} (${year} film)`,
          `${title} (${year} Indian film)`,
          `${title} (${year} Tamil film)`,
          `${title} (${year} Hindi film)`,
          `${title} (${year} Telugu film)`,
          `${title} (${year} Malayalam film)`,
          `${title} (${year} Kannada film)`,
          `${title} (${year} American film)`,
          `${title} (film)`,
          title,
        ];

  try {
    const url =
      `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(candidates.join('|'))}` +
      `&prop=extracts|pageimages&exintro=1&explaintext=1&exsentences=5&piprop=original|thumbnail&pithumbsize=1280&redirects=1&format=json`;
    const res = await fetch(url, {
      headers: { 'User-Agent': WIKI_USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(2800),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            missing?: string;
            title?: string;
            extract?: string;
            original?: { source?: string; width?: number; height?: number };
            thumbnail?: { source?: string; width?: number; height?: number };
          }
        >;
      };
    };

    const pages = Object.values(data.query?.pages || {});
    const verified: WikiBatchPage[] = [];

    for (const page of pages) {
      if (page.missing !== undefined || !page.title || !page.extract) continue;
      const extract = page.extract.trim();
      const lower = extract.toLowerCase();
      if (lower.includes('may refer to:') || lower.includes('disambiguation')) continue;

      const tMatch = scoreTitleMatch(title, page.title, 0);
      if (!tMatch) continue;

      const isTvExtract = /\b(television series|tv series|miniseries|web series|streaming series)\b/i.test(extract);
      const isFilmExtract = /\b(film|motion picture|movie)\b/i.test(extract) && !isTvExtract;
      if (type === 'movie' && !isFilmExtract) continue;
      if (type === 'series' && !isTvExtract) continue;

      const yearMatched =
        extract.includes(String(year)) ||
        extract.includes(String(year - 1)) ||
        extract.includes(String(year + 1)) ||
        page.title.includes(String(year));
      if (!yearMatched) continue;

      const origW = page.original?.width || page.thumbnail?.width || 0;
      const origH = page.original?.height || page.thumbnail?.height || 0;
      const thumbUrl = page.thumbnail?.source || page.original?.source || '';
      const isLandscape = origW > 0 && origH > 0 && origW / origH >= MIN_LANDSCAPE_RATIO;

      verified.push({
        title: page.title,
        extract: extract.slice(0, 650),
        thumbnailUrl: thumbUrl,
        thumbnailAspect: isLandscape ? '16:9' : 'portrait',
        detectedLanguage: extractIndianLanguageFromText(`${page.title} ${extract}`),
      });
    }

    if (verified.length > 0) return verified;

    // Fallback: full-text MediaWiki search for slight spelling variants, subtitles, or regional titles
    const searchQuery = `${title} ${year} ${type === 'series' ? 'TV series' : 'film'}`;
    const srRes = await fetch(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(searchQuery)}&srlimit=4&format=json`,
      {
        headers: { 'User-Agent': WIKI_USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(2600),
      },
    ).catch(() => null);
    if (!srRes || !srRes.ok) return [];
    const srData = (await srRes.json()) as {
      query?: { search?: Array<{ title?: string }> };
    };
    const searchTitles = (srData.query?.search || [])
      .map((s) => s.title?.trim() || '')
      .filter((t) => t && !/^list of /i.test(t))
      .slice(0, 3);
    if (searchTitles.length === 0) return [];

    const detailRes = await fetch(
      `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(searchTitles.join('|'))}` +
        `&prop=extracts|pageimages&exintro=1&explaintext=1&exsentences=5&piprop=original|thumbnail&pithumbsize=1280&redirects=1&format=json`,
      {
        headers: { 'User-Agent': WIKI_USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(2600),
      },
    ).catch(() => null);
    if (!detailRes || !detailRes.ok) return [];
    const detailData = (await detailRes.json()) as typeof data;
    for (const page of Object.values(detailData.query?.pages || {})) {
      if (page.missing !== undefined || !page.title || !page.extract) continue;
      const extract = page.extract.trim();
      const lower = extract.toLowerCase();
      if (lower.includes('may refer to:') || lower.includes('disambiguation')) continue;
      const tMatch = scoreTitleMatch(title, page.title, 0);
      if (!tMatch) continue;
      const isTvExtract = /\b(television series|tv series|miniseries|web series|streaming series)\b/i.test(extract);
      const isFilmExtract = /\b(film|motion picture|movie)\b/i.test(extract) && !isTvExtract;
      if (type === 'movie' && !isFilmExtract) continue;
      if (type === 'series' && !isTvExtract) continue;
      const yearMatched =
        extract.includes(String(year)) ||
        page.title.includes(String(year));
      if (!yearMatched) continue;
      const origW = page.original?.width || page.thumbnail?.width || 0;
      const origH = page.original?.height || page.thumbnail?.height || 0;
      const thumbUrl = page.thumbnail?.source || page.original?.source || '';
      const isLandscape = origW > 0 && origH > 0 && origW / origH >= MIN_LANDSCAPE_RATIO;
      verified.push({
        title: page.title,
        extract: extract.slice(0, 650),
        thumbnailUrl: thumbUrl,
        thumbnailAspect: isLandscape ? '16:9' : 'portrait',
        detectedLanguage: extractIndianLanguageFromText(`${page.title} ${extract}`),
      });
    }

    return verified;
  } catch {
    return [];
  }
}

/**
 * Fallback lookup via Wikidata aliases (catches multilingual/dubbed titles that map to a canonical IMDb tt-ID).
 */
async function queryWikidataAliasImdbId(
  title: string,
  year: number,
  type: 'movie' | 'series',
): Promise<string | null> {
  try {
    const res = await fetch(
      `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(title.trim())}&language=en&format=json&limit=5`,
      {
        headers: { 'User-Agent': WIKI_USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(2600),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      search?: Array<{ id?: string; label?: string; description?: string }>;
    };
    const hits = (data.search || []).filter((item) => {
      if (!item.id) return false;
      const desc = (item.description || '').toLowerCase();
      const matchesType =
        type === 'series'
          ? /\b(television|tv|web)\s+series|miniseries\b/.test(desc)
          : /\b(film|movie|motion picture)\b/.test(desc);
      const matchesYear = desc.includes(String(year));
      return matchesType && matchesYear;
    });
    if (hits.length === 0) return null;
    const qid = hits[0].id!;
    const entityRes = await fetch(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qid)}&props=claims&format=json`,
      {
        headers: { 'User-Agent': WIKI_USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(2600),
      },
    );
    if (!entityRes.ok) return null;
    const entityData = (await entityRes.json()) as {
      entities?: Record<
        string,
        { claims?: { P345?: Array<{ mainsnak?: { datavalue?: { value?: string } } }> } }
      >;
    };
    const imdbId = entityData.entities?.[qid]?.claims?.P345?.[0]?.mainsnak?.datavalue?.value;
    return imdbId && /^tt\d+$/i.test(imdbId) ? imdbId : null;
  } catch {
    return null;
  }
}

function buildLanguagePreferenceScore(
  candidate: {
    country?: string;
    language?: string;
    description?: string;
    cast?: string[];
    director?: string[];
    imdb?: number;
    titleMatch?: 'exact' | 'article' | 'prefix';
    yearDiff?: number;
    thumbnailAspect?: '16:9' | 'portrait' | 'generated';
    searchRank?: number;
  },
  hintText: string,
): number {
  let score = 0;

  // Title & Year exactness are top priority so 2022 exact titles never lose to 2021/2023 indie/article clones
  if (candidate.titleMatch === 'exact') score += 60;
  else if (candidate.titleMatch === 'article') score += 15;

  if (candidate.yearDiff === 0) score += 85;
  else if (typeof candidate.yearDiff === 'number' && candidate.yearDiff <= 0.5) score += 20;

  // Verified 16:9 artwork & rich catalog completeness
  if (candidate.thumbnailAspect === '16:9') score += 24;
  else if (candidate.thumbnailAspect === 'portrait') score += 10;

  if (candidate.description && candidate.description.length > 40) score += 8;
  if (candidate.cast && candidate.cast.length > 0) score += 5;
  if (typeof candidate.searchRank === 'number') {
    score += Math.max(0, 10 - candidate.searchRank * 3);
  }

  const h = hintText.toLowerCase();
  const cCountry = (candidate.country || '').toLowerCase();
  const cLang = (candidate.language || '').toLowerCase();
  const cDesc = (candidate.description || '').toLowerCase();

  const wantsIndian =
    /\b(tam|tamil|tel|telugu|telegu|hin|hindi|mal|malayalam|kan|kannada|india|tamilmv|moviesda|tamilrockers)\b/.test(
      h,
    );
  const wantsEnglishOnly =
    /\b(eng|english)\b/.test(h) &&
    !/\b(tam|tamil|tel|telugu|telegu|hin|hindi|mal|malayalam|kan|kannada|multi|dual)\b/.test(h);

  if (wantsIndian) {
    if (cCountry.includes('india')) score += 45;
    else if (cCountry) score -= 25;
  } else if (wantsEnglishOnly) {
    if (/\b(united states|united kingdom|canada|australia|new zealand)\b/.test(cCountry)) score += 40;
    else if (cCountry.includes('india')) score -= 20;
  }

  for (const tok of ['tamil', 'telugu', 'hindi', 'malayalam', 'kannada', 'english']) {
    if (h.includes(tok) && (cLang.includes(tok) || cDesc.includes(tok))) {
      score += 30;
    }
  }

  score += (candidate.imdb || 0) * 1.2;
  return score;
}

export async function fetchAutoMetadata(input: {
  title: string;
  year: number;
  type: 'movie' | 'series' | 'live';
  streamUrlHint?: string;
  languageHint?: string;
}): Promise<AutoMetadataResult> {
  const cleanTitle = input.title.trim();
  const year = Number.isInteger(input.year) ? input.year : new Date().getFullYear();
  const type = input.type === 'series' ? 'series' : input.type === 'live' ? 'live' : 'movie';

  if (type === 'live' || (input.streamUrlHint && isFamelackUrl(input.streamUrlHint))) {
    const famelack = input.streamUrlHint ? await resolveFamelackChannel(input.streamUrlHint).catch(() => null) : null;
    if (famelack) {
      return {
        title: famelack.title || cleanTitle,
        year,
        type: 'live',
        imdb: 8.2,
        duration: 'LIVE 24/7',
        genre: famelack.genre,
        language: (input.languageHint && input.languageHint.trim()) || famelack.languageLabel,
        industry: famelack.industry,
        description: famelack.description,
        thumbnailUrl: '',
        thumbnailAspect: 'generated',
        quality: 'HD',
        qualitySource: 'hls',
        printType: 'HD',
        printLabel: 'Official Live Channel Stream (.m3u8)',
        matchConfidence: 'verified',
        matchedSource: 'wikipedia',
        country: famelack.country,
        candidates: [],
      };
    }

    const urlLanguage = inferLanguageFromUrl(input.streamUrlHint);
    const liveLang = (input.languageHint && input.languageHint.trim()) || urlLanguage || 'Live Audio';
    const inferredIndustry =
      liveLang && liveLang !== 'Live Audio'
        ? determineFilmIndustry({ urlLanguage, languageHint: input.languageHint, fallbackText: cleanTitle })
        : 'Live TV';
    const isLikelyHls = Boolean(input.streamUrlHint && (isLiveChannelUrlHint(input.streamUrlHint) || /\.m3u8(\?|$)/i.test(input.streamUrlHint)));
    return {
      title: cleanTitle || 'Live TV Channel',
      year,
      type: 'live',
      imdb: 8.0,
      duration: 'LIVE 24/7',
      genre: ['Live TV', 'Entertainment'],
      language: liveLang.slice(0, 80),
      industry: inferredIndustry,
      description: `${cleanTitle || 'Live Channel'} — 24/7 Live TV stream on StreamVault.`,
      thumbnailUrl: '',
      thumbnailAspect: 'generated',
      quality: inferQualityFromTextOrUrl(input.streamUrlHint) || 'HD',
      qualitySource: isLikelyHls ? 'hls' : 'url',
      printType: 'HD',
      printLabel: 'Live Stream Feed',
      matchConfidence: 'none',
      matchedSource: 'fallback',
      candidates: [],
    };
  }

  const urlLanguage = inferLanguageFromUrl(input.streamUrlHint);
  const urlQuality = inferQualityFromTextOrUrl(input.streamUrlHint);
  const urlPrint = inferPrintTypeFromTextOrUrl(input.streamUrlHint);
  const urlSizeBytes = parseSizeBytesFromTextOrUrl(input.streamUrlHint);
  const combinedHint = [input.languageHint || '', urlLanguage || '', input.streamUrlHint || ''].join(' ');

  const [initialCinemetaHits, tvMazeHit, initialWikiPages] = await Promise.all([
    queryCinemetaCandidates(cleanTitle, year, type),
    type === 'series' ? queryTvMazeSeries(cleanTitle, year) : Promise.resolve(null),
    queryWikipediaBatch(cleanTitle, year, type),
  ]);

  let cinemetaHits = initialCinemetaHits;
  // If direct Cinemeta/IMDb lookup missed, try Wikidata alias -> IMDb ID -> Cinemeta enrichment
  if (cinemetaHits.length === 0 && !tvMazeHit) {
    const aliasImdbId = await queryWikidataAliasImdbId(cleanTitle, year, type);
    if (aliasImdbId) {
      const metaRes = await fetch(
        `https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(aliasImdbId)}.json`,
        { signal: AbortSignal.timeout(3000) },
      ).catch(() => null);
      if (metaRes && metaRes.ok) {
        const payload = (await metaRes.json()) as { meta?: CinemetaMetaRaw };
        const m = payload.meta;
        if (m && m.name) {
          cinemetaHits = [
            {
              meta: m,
              titleMatch: 'exact',
              yearDiff: evaluateYearDiff(year, m.releaseInfo || m.year, type) ?? 0,
              verifiedBgUrl: m.background || '',
              verifiedPosterUrl: m.poster || '',
            },
          ];
        }
      }
    }
  }

  let wikiPages = initialWikiPages;
  const canonicalPrimary = cinemetaHits[0]?.meta.name?.trim();
  if (
    wikiPages.length === 0 &&
    canonicalPrimary &&
    normalizeTitleForMatch(canonicalPrimary) !== normalizeTitleForMatch(cleanTitle)
  ) {
    wikiPages = await queryWikipediaBatch(canonicalPrimary, year, type);
  }

  const scoredCandidates: Array<{
    candidate: AutoMetadataCandidate;
    rankScore: number;
  }> = [];

  for (let idx = 0; idx < cinemetaHits.length; idx += 1) {
    const hit = cinemetaHits[idx];
    const m = hit.meta;
    const cYear = parseReleaseYearRange(m.releaseInfo, m.year)?.startYear || year;
    const country = m.country?.trim() || '';

    // Try matching this exact Cinemeta entry with a Wikipedia page (director/keyword overlap) to nail exact regional language
    const dirTokens = (m.director || []).map((d) => d.toLowerCase());
    const matchedWiki =
      wikiPages.find((wp) => dirTokens.some((d) => d && wp.extract.toLowerCase().includes(d))) ||
      wikiPages.find((wp) => {
        if (country.toLowerCase().includes('india')) {
          return wp.detectedLanguage !== null || wp.extract.toLowerCase().includes('indian');
        }
        return !wp.extract.toLowerCase().includes('indian');
      });

    const detectedLang =
      (input.languageHint && input.languageHint.trim()) ||
      urlLanguage ||
      (m.language && m.language.trim()) ||
      matchedWiki?.detectedLanguage ||
      (country && !country.toLowerCase().includes('india')
        ? /\b(united states|united kingdom|canada|australia|ireland|new zealand)\b/i.test(country)
          ? 'English'
          : country.split(',')[0].trim()
        : 'Multi Audio');

    const desc =
      (m.description && m.description.trim().length > 20 ? m.description.trim() : '') ||
      (matchedWiki?.extract || '') ||
      `${m.name || cleanTitle} (${cYear}) — Community stream in StreamVault.`;

    const mins = parseInt((m.runtime || '').replace(/[^\d]/g, ''), 10);
    const duration =
      type === 'series'
        ? mins > 5
          ? `${mins}m / ep`
          : tvMazeHit?.duration || '45m / ep'
        : mins > 10
          ? formatMinutesToDuration(mins)
          : '2h 05m';

    const imdbRaw = Number(m.imdbRating);
    const imdb = Number.isFinite(imdbRaw) && imdbRaw > 0 ? Number(Math.min(10, imdbRaw).toFixed(1)) : 7.2;

    const genres = normalizeGenresList(
      Array.isArray(m.genres) && m.genres.length > 0 ? m.genres : undefined,
      `${desc} ${matchedWiki?.extract || ''}`,
    );

    let thumbUrl = hit.verifiedBgUrl;
    let thumbAspect: '16:9' | 'portrait' | 'generated' = hit.verifiedBgUrl ? '16:9' : 'generated';
    if (!thumbUrl && type === 'series' && tvMazeHit?.thumbnailAspect === '16:9' && tvMazeHit.thumbnailUrl) {
      thumbUrl = tvMazeHit.thumbnailUrl;
      thumbAspect = '16:9';
    }
    if (!thumbUrl && hit.verifiedPosterUrl) {
      thumbUrl = hit.verifiedPosterUrl;
      thumbAspect = 'portrait';
    }

    const industry = determineFilmIndustry({
      canonicalLanguage: m.language,
      wikiLanguage: matchedWiki?.detectedLanguage,
      country,
      urlLanguage,
      languageHint: input.languageHint,
      fallbackText: `${matchedWiki?.extract || ''} ${desc}`,
    });

    const collections = inferCollectionsFromMetadata({
      title: m.name || cleanTitle,
      description: desc,
      wikiExtract: matchedWiki?.extract,
      streamUrlHint: input.streamUrlHint,
    });

    const cand: AutoMetadataCandidate = {
      id: m.id || `cm-${cYear}`,
      title: (m.name || cleanTitle).trim(),
      year: cYear,
      type,
      imdb,
      duration,
      genre: genres,
      language: detectedLang.slice(0, 80),
      industry,
      ...(collections.length > 0 ? { collections } : {}),
      description: desc.slice(0, 650),
      thumbnailUrl: thumbUrl,
      thumbnailAspect: thumbUrl ? thumbAspect : 'generated',
      country: country || undefined,
      cast: Array.isArray(m.cast) ? m.cast.slice(0, 3) : undefined,
      director: Array.isArray(m.director) && m.director[0] ? m.director[0] : undefined,
      source: 'cinemeta',
    };

    const rankScore = buildLanguagePreferenceScore(
      {
        country: cand.country,
        language: cand.language,
        description: cand.description,
        cast: cand.cast,
        director: cand.director ? [cand.director] : [],
        imdb: cand.imdb,
        titleMatch: hit.titleMatch,
        yearDiff: hit.yearDiff,
        thumbnailAspect: cand.thumbnailAspect,
        searchRank: idx,
      },
      combinedHint,
    );
    scoredCandidates.push({ candidate: cand, rankScore });
  }

  scoredCandidates.sort((a, b) => b.rankScore - a.rankScore);
  const candidates: AutoMetadataCandidate[] = scoredCandidates.map((entry) => entry.candidate);

  // Add TVMaze hit if series wasn't covered by Cinemeta
  if (type === 'series' && tvMazeHit && candidates.length === 0) {
    const lang = (input.languageHint && input.languageHint.trim()) || urlLanguage || tvMazeHit.language || 'English';
    candidates.push({
      id: `tvmaze-${tvMazeHit.year}`,
      title: tvMazeHit.title,
      year: tvMazeHit.year,
      type: 'series',
      imdb: tvMazeHit.imdb || 7.4,
      duration: tvMazeHit.duration || '45m / ep',
      genre: normalizeGenresList(tvMazeHit.genre, tvMazeHit.description),
      language: lang.slice(0, 80),
      industry: determineFilmIndustry({
        canonicalLanguage: tvMazeHit.language,
        urlLanguage,
        languageHint: input.languageHint,
        fallbackText: tvMazeHit.description,
      }),
      description: tvMazeHit.description || `${tvMazeHit.title} (${tvMazeHit.year})`,
      thumbnailUrl: tvMazeHit.thumbnailUrl,
      thumbnailAspect: tvMazeHit.thumbnailUrl ? tvMazeHit.thumbnailAspect : 'generated',
      source: 'tvmaze',
    });
  }

  // Add strict Wikipedia hits ONLY if neither Cinemeta nor TVMaze found anything
  if (candidates.length === 0 && wikiPages.length > 0) {
    for (const wp of wikiPages.slice(0, 3)) {
      const lang = (input.languageHint && input.languageHint.trim()) || urlLanguage || wp.detectedLanguage || 'English';
      candidates.push({
        id: `wiki-${wp.title}`,
        title: cleanTitle,
        year,
        type,
        imdb: 7.2,
        duration: type === 'series' ? '1 Season · 1 Ep' : '2h 05m',
        genre: normalizeGenresList(undefined, wp.extract),
        language: lang.slice(0, 80),
        industry: determineFilmIndustry({
          wikiLanguage: wp.detectedLanguage,
          urlLanguage,
          languageHint: input.languageHint,
          fallbackText: wp.extract,
        }),
        description: wp.extract,
        thumbnailUrl: wp.thumbnailUrl,
        thumbnailAspect: wp.thumbnailUrl ? wp.thumbnailAspect : 'generated',
        source: 'wikipedia',
      });
    }
  }

  if (candidates.length > 0) {
    const best = candidates[0];
    return {
      title: cleanTitle,
      year,
      type,
      imdb: best.imdb,
      duration: best.duration,
      genre: best.genre,
      language: best.language,
      industry: best.industry,
      ...(best.collections && best.collections.length > 0 ? { collections: best.collections } : {}),
      description: best.description,
      thumbnailUrl: best.thumbnailUrl,
      thumbnailAspect: best.thumbnailAspect,
      quality: urlQuality,
      qualitySource: urlQuality ? (/^magnet:/i.test(input.streamUrlHint || '') ? 'torrent' : 'url') : null,
      printType: urlPrint.printType,
      printLabel: urlPrint.label,
      ...(urlSizeBytes ? { sizeBytes: urlSizeBytes } : {}),
      matchConfidence: 'verified',
      matchedSource: best.source,
      country: best.country,
      cast: best.cast,
      director: best.director,
      candidates,
    };
  }

  // Safe clean fallback when no verified exact title+year+type match exists (never attach a wrong movie poster!)
  const fallbackLang = (input.languageHint && input.languageHint.trim()) || urlLanguage || 'Multi Audio';
  const fallbackCols = inferCollectionsFromMetadata({
    title: cleanTitle,
    streamUrlHint: input.streamUrlHint,
  });
  return {
    title: cleanTitle,
    year,
    type,
    imdb: 7.2,
    duration: type === 'series' ? '1 Season · 1 Ep' : '2h 05m',
    genre: ['Drama'],
    language: fallbackLang.slice(0, 80),
    industry: determineFilmIndustry({
      urlLanguage,
      languageHint: input.languageHint,
      fallbackText: `${cleanTitle} ${fallbackCols.includes('MCU') || fallbackCols.includes('DC') ? 'hollywood' : ''}`,
    }),
    ...(fallbackCols.length > 0 ? { collections: fallbackCols } : {}),
    description: `${cleanTitle} (${year}) — Community cloud stream saved in StreamVault 15 PB Vault.`,
    thumbnailUrl: '',
    thumbnailAspect: 'generated',
    quality: urlQuality,
    qualitySource: urlQuality ? (/^magnet:/i.test(input.streamUrlHint || '') ? 'torrent' : 'url') : null,
    printType: urlPrint.printType,
    printLabel: urlPrint.label,
    ...(urlSizeBytes ? { sizeBytes: urlSizeBytes } : {}),
    matchConfidence: 'none',
    matchedSource: 'fallback',
    candidates: [],
  };
}

export function scoreCommunityCopyQuality(item: {
  uploadSource?: 'admin' | 'community';
  quality?: StreamQuality;
  sizeBytes?: number;
  thumbnailUrl?: string;
  streamUrl?: string;
  language?: string;
  description?: string;
  seasons?: Array<{ episodes: unknown[] }>;
}): number {
  if (item.uploadSource !== 'community') return 10000;
  const resolvedQuality = item.quality || inferQualityFromTextOrUrl(item.streamUrl) || 'HD';
  // 1,000 pts per quality band (SD=1000, HD=2000, FHD=3000, 4K=4000) so size bonus stays strictly within its quality tier
  let score = QUALITY_RANK[resolvedQuality] * 1000;
  const effectiveBytes =
    typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) && item.sizeBytes > 0
      ? item.sizeBytes
      : parseSizeBytesFromTextOrUrl(item.streamUrl) || 0;
  if (effectiveBytes > 0) {
    // 40 pts per GB (2.0GB = +80, 2.5GB = +100, 3.0GB = +120; capped at 800 so it never crosses tiers)
    score += Math.min(800, Math.round((effectiveBytes / 1e9) * 40));
  }
  const url = (item.streamUrl || '').toLowerCase();
  if (/\.(mp4|m3u8)(\?|$)/i.test(url)) score += 4;
  else if (/\.mkv(\?|$)/i.test(url) || url.includes('/ff_get/')) score += 2;
  const lang = `${item.language || ''} ${url}`.toLowerCase();
  if (/multi|dual|\+|%2b/.test(lang)) score += 2;
  if (item.thumbnailUrl && item.thumbnailUrl.trim().length > 0) score += 2;
  if (item.description && item.description.trim().length > 45) score += 1;
  if (Array.isArray(item.seasons)) {
    const epCount = item.seasons.reduce((sum, s) => sum + (s.episodes?.length || 0), 0);
    score += Math.min(10, epCount);
  }
  return score;
}

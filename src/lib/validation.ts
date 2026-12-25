import type { SeriesSeason, StreamQuality } from '../types/streamvault';

// Validation constants synchronized across frontend and Telegram-backed server
export const VALIDATION_RULES = {
  TITLE_MIN: 1,
  TITLE_MAX: 160,
  DURATION_MIN: 1,
  DURATION_MAX: 60,
  LANGUAGE_MIN: 1,
  LANGUAGE_MAX: 80,
  INDUSTRY_MIN: 1,
  INDUSTRY_MAX: 60,
  DESCRIPTION_MIN: 1,
  DESCRIPTION_MAX: 2000,
  GENRE_MAX_ITEMS: 8,
  GENRE_ITEM_MAX: 40,
  SEASONS_MAX: 30,
  SEASON_TITLE_MAX: 80,
  EPISODES_PER_SEASON_MAX: 100,
  EPISODE_DURATION_MAX: 40,
  YEAR_MIN: 1900,
  YEAR_MAX: 2100,
  IMDB_MIN: 0,
  IMDB_MAX: 10,
  URL_MAX: 4000,
  THUMBNAIL_MAX: 250000,
  STREAM_URL_REGEX: /^(https?:\/\/.+|magnet:\?.*xt=urn:(?:btih|btmh):.+|tg:\/\/msg\/\d+(?:\?.*)?|\/(?:f|api\/(?:tg|files|torrent\/native)\/stream)\/.+)$/i,
  THUMBNAIL_URL_REGEX: /^(https?:\/\/.+|data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$|\/src\/assets\/images\/.+|\/uploads\/.+|\/api\/tg\/(?:media|stream)\/\d+|\/api\/tg\/file\/[A-Za-z0-9_-]{8,220})$/,
  ID_REGEX: /^[a-zA-Z0-9_-]+$/,
} as const;

export const STREAM_QUALITY_OPTIONS: Array<{
  value: StreamQuality;
  label: string;
  shortLabel: string;
}> = [
  { value: 'SD', label: 'SD (480p)', shortLabel: 'SD' },
  { value: 'HD', label: 'HD (720p)', shortLabel: 'HD' },
  { value: 'FHD', label: 'FHD (1080p)', shortLabel: 'FHD' },
  { value: '4K', label: '4K (UHD)', shortLabel: '4K' },
];

export const LANGUAGE_OPTIONS = [
  'Tamil',
  'Telugu',
  'Hindi',
  'Malayalam',
  'Kannada',
  'English',
] as const;

export const INDUSTRY_OPTIONS = [
  'Tamil (Kollywood)',
  'Telugu (Tollywood)',
  'Kannada (Karnataka)',
  'Malayalam (Mollywood)',
  'Hindi (Bollywood)',
  'Hollywood',
  'Pan-Indian',
  'World Cinema',
] as const;

export const COLLECTION_OPTIONS = ['MCU', 'DC'] as const;

const CLIENT_EXPLICIT_CAM_RE =
  /\b(hq-?cam|hq-?dvd|predvd|pre-?dvd|hdcam|hd-?cam|camrip|cam-?rip|cam|telesync|hdts|ts-?rip|telecine|dvdscr|screener|s-?print|theatre|theater|v2\s*hq)\b/i;

const CLIENT_THEATRE_PRINT_RE =
  /\b(hq|hqrip|hq-?cam|hq-?dvd|predvd|pre-?dvd|hdcam|hd-?cam|camrip|cam-?rip|cam|telesync|hdts|ts-?rip|telecine|dvdscr|screener|line\s*audio|clean\s*audio|s-?print|theatre|theater|v2\s*hq)\b/i;

const CLIENT_TRUE_HD_PRINT_RE =
  /\b(web-?dl|webrip|web-?hd|hdrip|hd-?rip|bluray|blu-?ray|bdrip|brrip|hdtv|remux|truehd|untouched|amzn|netflix|\bnf\b|dsnp|hotstar|zee5|sonyliv|aha|sunnxt|jiocinema|jiohotstar|atvp)\b/i;

export function inferClientPrintType(input?: string): 'HD' | 'HQ' | 'unknown' {
  if (!input) return 'unknown';
  let decoded = input;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    // Keep raw
  }
  const normalized = decoded.replace(/[._+[\]()-]+/g, ' ');
  if (CLIENT_EXPLICIT_CAM_RE.test(normalized)) return 'HQ';
  // "HQ HDRip", "HQ WEB-DL", "HQ Rip" are Real HD prints in Indian/Tamil release naming, not theatre prints.
  if (CLIENT_TRUE_HD_PRINT_RE.test(normalized)) return 'HD';
  if (CLIENT_THEATRE_PRINT_RE.test(normalized)) return 'HQ';
  return 'unknown';
}

export function formatBytesCompact(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function inferIndustryFromLanguage(language?: string): string {
  const lang = (language || '').trim().toLowerCase();
  if (lang.includes('tamil')) return 'Tamil (Kollywood)';
  if (lang.includes('telugu') || lang.includes('telegu')) return 'Telugu (Tollywood)';
  if (lang.includes('kannada') || lang.includes('karnataka')) return 'Kannada (Karnataka)';
  if (lang.includes('malayalam')) return 'Malayalam (Mollywood)';
  if (lang.includes('hindi')) return 'Hindi (Bollywood)';
  if (lang.includes('english')) return 'Hollywood';
  return 'World Cinema';
}

export const GENRE_OPTIONS = [
  'Action',
  'Thriller',
  'Horror',
  'Sci-Fi',
  'Drama',
  'Crime',
  'Mystery',
  'Comedy',
  'Romance',
  'Fantasy',
  'Adventure',
  'Animation',
  'Historical',
  'Documentary',
  'Live TV',
  'News',
  'Sports',
  'Music',
  'Entertainment',
] as const;

export function summarizeSeriesDuration(seasons?: SeriesSeason[]): string {
  if (!seasons || seasons.length === 0) return 'Series';
  const totalEpisodes = seasons.reduce((acc, s) => acc + s.episodes.length, 0);
  const seasonLabel = `${seasons.length} ${seasons.length === 1 ? 'Season' : 'Seasons'}`;
  const epLabel = `${totalEpisodes} ${totalEpisodes === 1 ? 'Ep' : 'Eps'}`;
  return `${seasonLabel} · ${epLabel}`;
}

export function validateContentInput(input: {
  title: string;
  type: string;
  year: number;
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry?: string;
  description: string;
  thumbnailUrl: string;
  streamUrl: string;
  seasons?: SeriesSeason[];
}): string | null {
  const title = input.title.trim();
  if (title.length < VALIDATION_RULES.TITLE_MIN || title.length > VALIDATION_RULES.TITLE_MAX) {
    return `Title must be between ${VALIDATION_RULES.TITLE_MIN} and ${VALIDATION_RULES.TITLE_MAX} characters.`;
  }
  if (input.type !== 'movie' && input.type !== 'series' && input.type !== 'live') {
    return 'Type must be movie, series, or live.';
  }
  if (!Number.isInteger(input.year) || input.year < VALIDATION_RULES.YEAR_MIN || input.year > VALIDATION_RULES.YEAR_MAX) {
    return `Year must be an integer between ${VALIDATION_RULES.YEAR_MIN} and ${VALIDATION_RULES.YEAR_MAX}.`;
  }
  if (Number.isNaN(input.imdb) || input.imdb < VALIDATION_RULES.IMDB_MIN || input.imdb > VALIDATION_RULES.IMDB_MAX) {
    return 'IMDb rating must be between 0 and 10.';
  }
  const duration = input.duration.trim();
  if (duration.length < VALIDATION_RULES.DURATION_MIN || duration.length > VALIDATION_RULES.DURATION_MAX) {
    return `Duration must be between 1 and ${VALIDATION_RULES.DURATION_MAX} characters.`;
  }
  if (!Array.isArray(input.genre) || input.genre.length === 0 || input.genre.length > VALIDATION_RULES.GENRE_MAX_ITEMS) {
    return `Select between 1 and ${VALIDATION_RULES.GENRE_MAX_ITEMS} genres.`;
  }
  const language = input.language.trim();
  if (language.length < VALIDATION_RULES.LANGUAGE_MIN || language.length > VALIDATION_RULES.LANGUAGE_MAX) {
    return `Language must be between 1 and ${VALIDATION_RULES.LANGUAGE_MAX} characters.`;
  }
  const industry = (input.industry || '').trim();
  if (industry.length < VALIDATION_RULES.INDUSTRY_MIN || industry.length > VALIDATION_RULES.INDUSTRY_MAX) {
    return `Industry must be between 1 and ${VALIDATION_RULES.INDUSTRY_MAX} characters.`;
  }
  const description = input.description.trim();
  if (description.length < VALIDATION_RULES.DESCRIPTION_MIN || description.length > VALIDATION_RULES.DESCRIPTION_MAX) {
    return `Description must be between 1 and ${VALIDATION_RULES.DESCRIPTION_MAX} characters.`;
  }
  const thumb = input.thumbnailUrl.trim();
  if (!thumb || thumb.length > VALIDATION_RULES.THUMBNAIL_MAX || !VALIDATION_RULES.THUMBNAIL_URL_REGEX.test(thumb)) {
    return 'Please upload a thumbnail or provide a valid image URL (under 250 KB).';
  }
  const stream = input.streamUrl.trim();
  if (!stream || stream.length > VALIDATION_RULES.URL_MAX || !VALIDATION_RULES.STREAM_URL_REGEX.test(stream)) {
    return `Stream URL must be http(s) or a magnet link (max ${VALIDATION_RULES.URL_MAX} characters).`;
  }
  if (!/^(magnet:|tg:\/\/|\/(?:f|api\/(?:tg|files|torrent\/native)\/stream)\/)/i.test(stream)) {
    try {
      const normalizedHttp = /\s/.test(stream) ? stream.replace(/ /g, '%20') : stream;
      const parsedStream = new URL(normalizedHttp);
      const streamPath = parsedStream.pathname.toLowerCase();
      if (/\.(zip|rar|7z)$/.test(streamPath) || streamPath.includes('/get_zip_')) {
        return 'Archive links (.zip/.rar) cannot stream. Provide the inner direct video stream URL, magnet link, or Telegram Vault file instead.';
      }
    } catch {
      return 'Stream URL is not a valid URL.';
    }
  }

  if (input.type === 'series' && input.seasons !== undefined) {
    if (!Array.isArray(input.seasons) || input.seasons.length === 0 || input.seasons.length > VALIDATION_RULES.SEASONS_MAX) {
      return `Add between 1 and ${VALIDATION_RULES.SEASONS_MAX} seasons for a series.`;
    }
    for (const season of input.seasons) {
      if (!Number.isInteger(season.seasonNumber) || season.seasonNumber < 1 || season.seasonNumber > 50) {
        return 'Each season number must be between 1 and 50.';
      }
      const sTitle = (season.title || '').trim();
      if (!sTitle || sTitle.length > VALIDATION_RULES.SEASON_TITLE_MAX) {
        return `Season ${season.seasonNumber} title must be between 1 and ${VALIDATION_RULES.SEASON_TITLE_MAX} characters.`;
      }
      if (!Array.isArray(season.episodes) || season.episodes.length === 0 || season.episodes.length > VALIDATION_RULES.EPISODES_PER_SEASON_MAX) {
        return `Season ${season.seasonNumber} must have at least 1 episode (max ${VALIDATION_RULES.EPISODES_PER_SEASON_MAX}).`;
      }
      for (const ep of season.episodes) {
        const epTitle = (ep.title || '').trim();
        const epDur = (ep.duration || '').trim();
        const epUrl = (ep.streamUrl || '').trim();
        if (!ep.id || !VALIDATION_RULES.ID_REGEX.test(ep.id)) {
          return `Season ${season.seasonNumber} Episode ${ep.episodeNumber} has an invalid ID.`;
        }
        if (!epTitle || epTitle.length > VALIDATION_RULES.TITLE_MAX) {
          return `Season ${season.seasonNumber} Episode ${ep.episodeNumber} needs a title.`;
        }
        if (!epDur || epDur.length > VALIDATION_RULES.EPISODE_DURATION_MAX) {
          return `Season ${season.seasonNumber} Episode ${ep.episodeNumber} needs a duration (e.g. 42m).`;
        }
        if (!epUrl || epUrl.length > VALIDATION_RULES.URL_MAX || !VALIDATION_RULES.STREAM_URL_REGEX.test(epUrl)) {
          return `Season ${season.seasonNumber} Episode ${ep.episodeNumber} needs a valid http/https stream URL.`;
        }
      }
    }
  }

  return null;
}

export const USER_FREE_STORAGE_PB = 15;
export const USER_BASELINE_STORAGE_TB = 1000;
export const USER_STORAGE_MULTIPLIER = 15; // 15 PB (15,000 TB) = 15x larger than 1,000 TB
export const USER_TOTAL_STORAGE_BYTES = USER_FREE_STORAGE_PB * 1000 * 1000 * 1000 * 1000 * 1000;

export function estimateItemStorageBytes(item: {
  type: 'movie' | 'series' | 'live';
  quality?: StreamQuality;
  sizeBytes?: number;
  streamUrl?: string;
  title?: string;
  seasons?: SeriesSeason[];
}): number {
  if (typeof item.sizeBytes === 'number' && Number.isFinite(item.sizeBytes) && item.sizeBytes > 0) {
    return item.sizeBytes;
  }
  const textHint = `${item.streamUrl || ''} ${item.title || ''}`;
  const sizeMatch = /(\d+(?:\.\d+)?)\s*(gb|mb|tb)\b/i.exec(textHint);
  if (sizeMatch) {
    const val = Number(sizeMatch[1]);
    const unit = sizeMatch[2].toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      if (unit === 'tb') return Math.round(val * 1e12);
      if (unit === 'gb') return Math.round(val * 1e9);
      if (unit === 'mb') return Math.round(val * 1e6);
    }
  }
  const perItemGb =
    item.quality === '4K'
      ? 8.5
      : item.quality === 'FHD'
        ? 2.4
        : item.quality === 'HD'
          ? 1.4
          : item.quality === 'SD'
            ? 0.7
            : 1.8;
  if (item.type === 'series') {
    const eps = (item.seasons || []).reduce((sum, s) => sum + (s.episodes?.length || 0), 0) || 1;
    return Math.round(eps * Math.max(0.45, perItemGb * 0.45) * 1e9);
  }
  return Math.round(perItemGb * 1e9);
}

export function computeVaultUsageStats(
  items: Array<{
    type: 'movie' | 'series' | 'live';
    quality?: StreamQuality;
    sizeBytes?: number;
    streamUrl?: string;
    title?: string;
    seasons?: SeriesSeason[];
  }>,
): {
  usedBytes: number;
  usedLabel: string;
  usedPercent: number;
  usedPercentLabel: string;
  freePercentLabel: string;
} {
  const usedBytes = items.reduce((acc, it) => acc + estimateItemStorageBytes(it), 0);
  const usedPercent = (usedBytes / USER_TOTAL_STORAGE_BYTES) * 100;
  const freePercent = Math.max(0, 100 - usedPercent);

  const usedTb = usedBytes / 1e12;
  const usedGb = usedBytes / 1e9;
  const usedLabel =
    usedTb >= 1
      ? `${usedTb.toFixed(2)} TB`
      : usedGb >= 1
        ? `${usedGb.toFixed(1)} GB`
        : `${Math.round(usedBytes / 1e6)} MB`;

  const usedPercentLabel =
    usedBytes === 0
      ? '0.0000%'
      : usedPercent < 0.0001
        ? `${usedPercent.toFixed(6)}%`
        : usedPercent < 0.01
          ? `${usedPercent.toFixed(4)}%`
          : `${usedPercent.toFixed(2)}%`;

  const freePercentLabel =
    usedBytes === 0
      ? '100%'
      : freePercent > 99.999
        ? `${freePercent.toFixed(6)}%`
        : freePercent > 99.9
          ? `${freePercent.toFixed(4)}%`
          : `${freePercent.toFixed(2)}%`;

  return {
    usedBytes,
    usedLabel,
    usedPercent,
    usedPercentLabel,
    freePercentLabel,
  };
}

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

export function validateUserPublishInput(input: {
  title: string;
  type: string;
  year: number;
  streamUrl: string;
  seasons?: SeriesSeason[];
}): string | null {
  const title = input.title.trim();
  if (title.length < VALIDATION_RULES.TITLE_MIN || title.length > VALIDATION_RULES.TITLE_MAX) {
    return `Movie / Series name must be between ${VALIDATION_RULES.TITLE_MIN} and ${VALIDATION_RULES.TITLE_MAX} characters.`;
  }
  if (input.type !== 'movie' && input.type !== 'series' && input.type !== 'live') {
    return 'Select Movie, Series, or Live Channel.';
  }
  if (!Number.isInteger(input.year) || input.year < VALIDATION_RULES.YEAR_MIN || input.year > VALIDATION_RULES.YEAR_MAX) {
    return `Release year must be between ${VALIDATION_RULES.YEAR_MIN} and ${VALIDATION_RULES.YEAR_MAX}.`;
  }
  const stream = input.streamUrl.trim();
  if (!stream || stream.length > VALIDATION_RULES.URL_MAX || !VALIDATION_RULES.STREAM_URL_REGEX.test(stream)) {
    return `Stream URL must be http(s) or a magnet link (max ${VALIDATION_RULES.URL_MAX} characters).`;
  }
  if (!/^(magnet:|tg:\/\/|\/(?:f|api\/(?:tg|files|torrent\/native)\/stream)\/)/i.test(stream)) {
    try {
      const normalizedHttp = /\s/.test(stream) ? stream.replace(/ /g, '%20') : stream;
      const parsedStream = new URL(normalizedHttp);
      const streamPath = parsedStream.pathname.toLowerCase();
      if (/\.(zip|rar|7z)$/.test(streamPath) || streamPath.includes('/get_zip_')) {
        return 'Archive links (.zip/.rar) cannot stream. Copy the inner video stream URL instead.';
      }
    } catch {
      return 'Stream URL is not a valid URL.';
    }
  }
  if (input.type === 'series' && input.seasons !== undefined) {
    for (const season of input.seasons) {
      for (const ep of season.episodes) {
        const epUrl = (ep.streamUrl || '').trim();
        if (!epUrl || !VALIDATION_RULES.STREAM_URL_REGEX.test(epUrl)) {
          return `Season ${season.seasonNumber} Episode ${ep.episodeNumber} needs a valid http/https stream URL.`;
        }
      }
    }
  }
  return null;
}

export function sanitizeSlugId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const suffix = Math.random().toString(36).slice(2, 7);
  return `${base || 'title'}-${suffix}`;
}

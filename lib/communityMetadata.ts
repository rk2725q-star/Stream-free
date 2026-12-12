export interface AutoMetadataResult {
  title: string;
  year: number;
  type: 'movie' | 'series';
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  description: string;
  thumbnailUrl: string;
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
  { pattern: /\banimation\b|\banime\b/i, genre: 'Animation' },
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
  if (/\b(multi|dual)\b/i.test(normalized)) {
    return 'Multi Audio';
  }
  return null;
}

function inferIndustryFromLangOrText(language: string, textHint = ''): string {
  const combined = `${language} ${textHint}`.toLowerCase();
  if (combined.includes('tamil')) return 'Tamil (Kollywood)';
  if (combined.includes('telugu') || combined.includes('telegu')) return 'Telugu (Tollywood)';
  if (combined.includes('kannada')) return 'Kannada (Karnataka)';
  if (combined.includes('malayalam')) return 'Malayalam (Mollywood)';
  if (combined.includes('hindi')) return 'Hindi (Bollywood)';
  if (combined.includes('english') || combined.includes('american') || combined.includes('british')) {
    return 'Hollywood';
  }
  return 'World Cinema';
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
    if (matched.length >= 3) break;
  }
  return matched.length > 0 ? matched : fallback;
}

async function queryTvMaze(title: string, year: number): Promise<Partial<AutoMetadataResult> | null> {
  try {
    const res = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(title)}`, {
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{
      show?: {
        name?: string;
        premiered?: string;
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

    const cleanLower = title.trim().toLowerCase();
    const ranked = [...rows]
      .filter((r) => r.show)
      .sort((a, b) => {
        const ya = Number((a.show?.premiered || '').slice(0, 4)) || 0;
        const yb = Number((b.show?.premiered || '').slice(0, 4)) || 0;
        const diffA = Math.abs(ya - year) + (a.show?.name?.toLowerCase() === cleanLower ? 0 : 2);
        const diffB = Math.abs(yb - year) + (b.show?.name?.toLowerCase() === cleanLower ? 0 : 2);
        return diffA - diffB;
      });

    const best = ranked[0]?.show;
    if (!best) return null;

    const summary = best.summary ? stripHtmlTags(best.summary).slice(0, 650) : '';
    const genres = Array.isArray(best.genres) && best.genres.length > 0 ? best.genres.slice(0, 4) : undefined;
    const runtimeMin = best.averageRuntime || best.runtime;
    const imdb =
      typeof best.rating?.average === 'number' && best.rating.average > 0
        ? Number(Math.min(10, best.rating.average).toFixed(1))
        : undefined;

    return {
      title: best.name?.trim() || title,
      thumbnailUrl: best.image?.original || best.image?.medium || '',
      description: summary,
      genre: genres,
      duration: runtimeMin ? `${Math.round(runtimeMin)}m / ep` : undefined,
      language: best.language?.trim() || undefined,
      imdb,
    };
  } catch {
    return null;
  }
}

async function queryItunesMovie(title: string, year: number): Promise<Partial<AutoMetadataResult> | null> {
  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(title)}&media=movie&entity=movie&limit=8`,
      { signal: AbortSignal.timeout(3500) },
    );
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      results?: Array<{
        trackName?: string;
        releaseDate?: string;
        primaryGenreName?: string;
        trackTimeMillis?: number;
        artworkUrl100?: string;
        longDescription?: string;
        shortDescription?: string;
      }>;
    };
    const results = payload.results || [];
    if (results.length === 0) return null;

    const cleanLower = title.trim().toLowerCase();
    const ranked = [...results].sort((a, b) => {
      const ya = Number((a.releaseDate || '').slice(0, 4)) || 0;
      const yb = Number((b.releaseDate || '').slice(0, 4)) || 0;
      const namePenaltyA = (a.trackName || '').toLowerCase().includes(cleanLower) ? 0 : 3;
      const namePenaltyB = (b.trackName || '').toLowerCase().includes(cleanLower) ? 0 : 3;
      return Math.abs(ya - year) + namePenaltyA - (Math.abs(yb - year) + namePenaltyB);
    });

    const best = ranked[0];
    const bestYear = Number((best.releaseDate || '').slice(0, 4)) || 0;
    if (bestYear && Math.abs(bestYear - year) > 3) return null;

    const poster = best.artworkUrl100 ? best.artworkUrl100.replace(/100x100bb/i, '600x600bb') : '';
    const desc = (best.longDescription || best.shortDescription || '').trim().slice(0, 650);
    const mins = best.trackTimeMillis ? best.trackTimeMillis / 60_000 : 0;
    const genreList = best.primaryGenreName ? [best.primaryGenreName] : undefined;

    return {
      title: best.trackName?.trim() || title,
      thumbnailUrl: poster,
      description: desc,
      genre: genreList ? extractGenresFromText(`${genreList.join(' ')} ${desc}`, genreList) : undefined,
      duration: mins > 10 ? formatMinutesToDuration(mins) : undefined,
    };
  } catch {
    return null;
  }
}

async function queryWikipediaSummary(
  title: string,
  year: number,
  type: 'movie' | 'series',
): Promise<Partial<AutoMetadataResult> | null> {
  const candidates =
    type === 'series'
      ? [`${title} (${year} TV series)`, `${title} (TV series)`, title]
      : [`${title} (${year} film)`, `${title} (${year} movie)`, `${title} (film)`, title];

  for (const pageTitle of candidates) {
    try {
      const res = await fetch(
        `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle.replace(/\s+/g, '_'))}`,
        {
          headers: { Accept: 'application/json', 'User-Agent': 'StreamVault/1.0' },
          signal: AbortSignal.timeout(2500),
        },
      );
      if (!res.ok) continue;
      const data = (await res.json()) as {
        type?: string;
        title?: string;
        extract?: string;
        thumbnail?: { source?: string };
      };
      if (data.type === 'disambiguation' || !data.extract) continue;
      const extract = data.extract.trim();
      const lower = extract.toLowerCase();
      const looksRelevant =
        lower.includes('film') ||
        lower.includes('movie') ||
        lower.includes('series') ||
        lower.includes('television') ||
        lower.includes(String(year));
      if (!looksRelevant) continue;

      return {
        thumbnailUrl: data.thumbnail?.source || '',
        description: extract.slice(0, 650),
        genre: extractGenresFromText(extract),
        industry: inferIndustryFromLangOrText('', extract),
      };
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export async function fetchAutoMetadata(input: {
  title: string;
  year: number;
  type: 'movie' | 'series';
  streamUrlHint?: string;
}): Promise<AutoMetadataResult> {
  const cleanTitle = input.title.trim();
  const year = Number.isInteger(input.year) ? input.year : new Date().getFullYear();
  const type = input.type === 'series' ? 'series' : 'movie';

  const [primary, wiki] = await Promise.all([
    type === 'series' ? queryTvMaze(cleanTitle, year) : queryItunesMovie(cleanTitle, year),
    queryWikipediaSummary(cleanTitle, year, type),
  ]);

  const urlLanguage = inferLanguageFromUrl(input.streamUrlHint);
  const language =
    urlLanguage ||
    primary?.language ||
    (wiki?.industry && wiki.industry.includes('Tamil')
      ? 'Tamil'
      : wiki?.industry && wiki.industry.includes('Telugu')
        ? 'Telugu'
        : wiki?.industry && wiki.industry.includes('Hindi')
          ? 'Hindi'
          : wiki?.industry && wiki.industry.includes('Malayalam')
            ? 'Malayalam'
            : wiki?.industry && wiki.industry.includes('Kannada')
              ? 'Kannada'
              : 'English');

  const description =
    (primary?.description && primary.description.length > 20 ? primary.description : '') ||
    (wiki?.description && wiki.description.length > 20 ? wiki.description : '') ||
    `${cleanTitle} (${year}) — Community cloud stream saved in StreamVault 15 PB Vault.`;

  const genre =
    (primary?.genre && primary.genre.length > 0 ? primary.genre : null) ||
    (wiki?.genre && wiki.genre.length > 0 ? wiki.genre : null) ||
    extractGenresFromText(description);

  const thumbnailUrl = primary?.thumbnailUrl || wiki?.thumbnailUrl || '';
  const industry = inferIndustryFromLangOrText(language, `${wiki?.industry || ''} ${description}`);

  return {
    title: cleanTitle,
    year,
    type,
    imdb: primary?.imdb || 7.2,
    duration: primary?.duration || (type === 'series' ? '1 Season · 1 Ep' : '2h 05m'),
    genre: genre.slice(0, 4),
    language: language.slice(0, 80),
    industry,
    description,
    thumbnailUrl,
  };
}

export function scoreCommunityCopyQuality(item: {
  uploadSource?: 'admin' | 'community';
  thumbnailUrl?: string;
  streamUrl?: string;
  language?: string;
  description?: string;
  seasons?: Array<{ episodes: unknown[] }>;
}): number {
  if (item.uploadSource !== 'community') return 1000;
  let score = 0;
  if (item.thumbnailUrl && item.thumbnailUrl.trim().length > 0) score += 3;
  const url = (item.streamUrl || '').toLowerCase();
  if (/\.(mp4|m3u8)(\?|$)/i.test(url)) score += 3;
  else if (/\.mkv(\?|$)/i.test(url) || url.includes('/ff_get/')) score += 1;
  const lang = `${item.language || ''} ${url}`.toLowerCase();
  if (/multi|dual|\+|%2b/.test(lang)) score += 2;
  if (item.description && item.description.trim().length > 45) score += 1;
  if (Array.isArray(item.seasons)) {
    const epCount = item.seasons.reduce((sum, s) => sum + (s.episodes?.length || 0), 0);
    score += Math.min(10, epCount);
  }
  return score;
}

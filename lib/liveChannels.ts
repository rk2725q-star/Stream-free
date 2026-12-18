export interface ResolvedLiveChannelInfo {
  provider: 'famelack' | 'hls' | 'iptv';
  nanoid?: string;
  title: string;
  streamUrl: string;
  alternativeStreamUrls: string[];
  youtubeUrl?: string;
  country?: string;
  languages: string[];
  languageLabel: string;
  industry: string;
  genre: string[];
  description: string;
  kind: 'hls' | 'video' | 'embed';
}

interface FamelackChannelEntry {
  nanoid?: string;
  name?: string;
  sources?: {
    streams?: string[];
    youtube?: string[];
  };
  stream_urls?: string[];
  youtube_urls?: string[];
  languages?: string[];
  language?: string;
  country?: string;
  isGeoBlocked?: boolean;
}

const FAMELACK_LANG_NAMES: Record<string, string> = {
  tam: 'Tamil',
  ta: 'Tamil',
  tel: 'Telugu',
  te: 'Telugu',
  hin: 'Hindi',
  hi: 'Hindi',
  mal: 'Malayalam',
  ml: 'Malayalam',
  kan: 'Kannada',
  kn: 'Kannada',
  eng: 'English',
  en: 'English',
  mar: 'Marathi',
  ben: 'Bengali',
  pan: 'Punjabi',
  guj: 'Gujarati',
  urd: 'Urdu',
  ara: 'Arabic',
  spa: 'Spanish',
  fra: 'French',
  fre: 'French',
  deu: 'German',
  ger: 'German',
  kor: 'Korean',
  jpn: 'Japanese',
  rus: 'Russian',
  por: 'Portuguese',
  ita: 'Italian',
  tur: 'Turkish',
  ind: 'Indonesian',
};

const FAMELACK_COUNTRY_NAMES: Record<string, string> = {
  uk: 'UK',
  gb: 'UK',
  us: 'USA',
  in: 'India',
  ca: 'Canada',
  au: 'Australia',
  ae: 'UAE',
  sg: 'Singapore',
  my: 'Malaysia',
  fr: 'France',
  de: 'Germany',
  jp: 'Japan',
  kr: 'South Korea',
};

const famelackFeedCache = new Map<string, { items: FamelackChannelEntry[]; expiresAt: number }>();
const resolvedLiveCache = new Map<string, { info: ResolvedLiveChannelInfo; expiresAt: number }>();

async function fetchJsonCached<T>(url: string, timeoutMs = 8000): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'StreamVault/2.0',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function fetchFamelackBucket(bucketUrl: string): Promise<FamelackChannelEntry[]> {
  const cached = famelackFeedCache.get(bucketUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.items;
  }
  const raw = await fetchJsonCached<FamelackChannelEntry[]>(bucketUrl);
  const items = Array.isArray(raw) ? raw : [];
  if (items.length > 0) {
    if (famelackFeedCache.size > 80) famelackFeedCache.clear();
    famelackFeedCache.set(bucketUrl, { items, expiresAt: Date.now() + 5 * 60_000 });
  }
  return items;
}

function mapLanguageCodes(codes: string[]): string[] {
  const seen = new Set<string>();
  const priorityOrder = ['Tamil', 'Telugu', 'Hindi', 'Malayalam', 'Kannada', 'English'];
  const mapped: string[] = [];
  for (const raw of codes) {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean) continue;
    const label = FAMELACK_LANG_NAMES[clean] || clean.toUpperCase();
    if (!seen.has(label)) {
      seen.add(label);
      mapped.push(label);
    }
  }
  mapped.sort((a, b) => {
    const ia = priorityOrder.indexOf(a);
    const ib = priorityOrder.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return 0;
  });
  return mapped;
}

function inferLiveIndustryAndGenres(
  channelName: string,
  languages: string[],
  country?: string,
  categoryHint?: string,
): { industry: string; genre: string[] } {
  const combined = `${channelName} ${categoryHint || ''}`.toLowerCase();
  const genres = new Set<string>(['Live TV']);

  if (/news|bbc|cnn|ndtv|aaj|republic|sky news|al jazeera|times now|polimer|puthiya|sun news|thanthi/i.test(combined)) {
    genres.add('News');
  }
  if (/sport|cricket|football|espn|sky sports|star sports|sony ten|bein|dazn|f1/i.test(combined)) {
    genres.add('Sports');
  }
  if (/music|mtv|vh1|9xm|sun music|isai/i.test(combined)) {
    genres.add('Music');
  }
  if (/movie|cinema|ktv|star gold|sony max|hbo|tcm|film/i.test(combined)) {
    genres.add('Movies');
  }
  if (/kids|cartoon|disney|nick|pogo|chutti|cn\b/i.test(combined)) {
    genres.add('Animation');
  }
  if (/doc|discovery|nat geo|history|animal|science/i.test(combined)) {
    genres.add('Documentary');
  }
  if (genres.size === 1) {
    genres.add('Entertainment');
  }

  let industry = 'Live TV';
  if (languages.includes('Tamil')) industry = 'Tamil (Kollywood)';
  else if (languages.includes('Telugu')) industry = 'Telugu (Tollywood)';
  else if (languages.includes('Malayalam')) industry = 'Malayalam (Mollywood)';
  else if (languages.includes('Kannada')) industry = 'Kannada (Karnataka)';
  else if (languages.includes('Hindi')) industry = 'Hindi (Bollywood)';
  else if (languages.includes('English') || /\b(uk|us|ca|au)\b/i.test(country || '')) industry = 'Hollywood';

  return { industry, genre: Array.from(genres).slice(0, 4) };
}

export function isFamelackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return /(^|\.)famelack\.com$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function isLiveChannelUrlHint(rawUrl: string): boolean {
  const clean = (rawUrl || '').trim();
  if (!clean) return false;
  if (isFamelackUrl(clean)) return true;
  if (/\.m3u8?(\?|$)/i.test(clean) && !/(movies|series|episode|s\d+e\d+)/i.test(clean)) {
    return /live|tv|channel|iptv|smil|playlist|pluto|rakuten|samsung/i.test(clean);
  }
  return false;
}

export async function resolveFamelackChannel(rawUrl: string): Promise<ResolvedLiveChannelInfo | null> {
  const cleanUrl = rawUrl.trim();
  if (!isFamelackUrl(cleanUrl)) return null;

  const cached = resolvedLiveCache.get(cleanUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.info;
  }

  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const scope = ['tv', 'radio', 'webcams'].includes(segments[0].toLowerCase())
    ? segments[0].toLowerCase()
    : 'tv';
  const rest = ['tv', 'radio', 'webcams'].includes(segments[0].toLowerCase()) ? segments.slice(1) : segments;
  if (rest.length === 0) return null;

  const nanoid = rest[rest.length - 1];
  const bucketKey = rest.length >= 2 ? rest[rest.length - 2].toLowerCase() : '';
  const root = `https://data.famelack.com/${scope}`;

  const candidateFeedUrls: string[] = [];
  if (bucketKey) {
    candidateFeedUrls.push(`${root}/countries/${encodeURIComponent(bucketKey)}.json`);
    candidateFeedUrls.push(`${root}/categories/${encodeURIComponent(bucketKey)}.json`);
    candidateFeedUrls.push(`${root}/languages/${encodeURIComponent(bucketKey)}.json`);
  }

  let matched: FamelackChannelEntry | undefined;
  for (const feedUrl of candidateFeedUrls) {
    const list = await fetchFamelackBucket(feedUrl);
    matched = list.find((item) => item?.nanoid === nanoid);
    if (matched) break;
  }

  // Fallback: scan countries index if URL omitted country bucket
  if (!matched) {
    const countryMeta = await fetchJsonCached<Record<string, { hasChannels?: boolean }>>(
      `${root}/countries_metadata.json`,
      6000,
    );
    if (countryMeta) {
      const codes = Object.keys(countryMeta).filter((k) => countryMeta[k]?.hasChannels !== false);
      const priorityCodes = ['in', 'uk', 'us', 'ca', 'au', 'ae', 'sg', 'my'].filter((c) =>
        codes.some((x) => x.toLowerCase() === c),
      );
      const ordered = [
        ...priorityCodes,
        ...codes.filter((c) => !priorityCodes.includes(c.toLowerCase())),
      ].slice(0, 24);
      for (let i = 0; i < ordered.length && !matched; i += 6) {
        const batch = ordered.slice(i, i + 6);
        const results = await Promise.all(
          batch.map((c) => fetchFamelackBucket(`${root}/countries/${encodeURIComponent(c.toLowerCase())}.json`)),
        );
        for (const list of results) {
          const hit = list.find((item) => item?.nanoid === nanoid);
          if (hit) {
            matched = hit;
            break;
          }
        }
      }
    }
  }

  if (!matched) return null;

  const streams = (
    Array.isArray(matched.sources?.streams)
      ? matched.sources!.streams
      : Array.isArray(matched.stream_urls)
        ? matched.stream_urls
        : []
  )
    .map((u) => String(u || '').trim())
    .filter((u) => /^https?:\/\//i.test(u));

  const youtubes = (
    Array.isArray(matched.sources?.youtube)
      ? matched.sources!.youtube
      : Array.isArray(matched.youtube_urls)
        ? matched.youtube_urls
        : []
  )
    .map((u) => String(u || '').trim())
    .filter((u) => /^https?:\/\//i.test(u));

  const primaryStream = streams[0] || youtubes[0] || '';
  if (!primaryStream) return null;

  const channelName = String(matched.name || 'Live Channel').trim();
  const countryCode = String(matched.country || bucketKey || '').toLowerCase() || undefined;
  const rawLangs = Array.isArray(matched.languages)
    ? matched.languages
    : matched.language
      ? [matched.language]
      : [];
  const languages = mapLanguageCodes(rawLangs);
  const languageLabel = languages.length > 0 ? languages.join(', ') : 'Live Audio';
  const { industry, genre } = inferLiveIndustryAndGenres(channelName, languages, countryCode, bucketKey);
  const countryLabel = countryCode
    ? FAMELACK_COUNTRY_NAMES[countryCode] || countryCode.toUpperCase()
    : 'Global';

  const info: ResolvedLiveChannelInfo = {
    provider: 'famelack',
    nanoid,
    title: channelName,
    streamUrl: primaryStream,
    alternativeStreamUrls: streams.slice(1),
    ...(youtubes[0] ? { youtubeUrl: youtubes[0] } : {}),
    country: countryCode,
    languages,
    languageLabel,
    industry,
    genre,
    description: `${channelName} (${countryLabel}) — Live ${languageLabel} ${scope.toUpperCase()} channel streaming 24/7 in StreamVault.`,
    kind: streams.length > 0 ? (/\.m3u8(\?|$)/i.test(primaryStream) ? 'hls' : 'hls') : 'embed',
  };

  if (resolvedLiveCache.size > 200) resolvedLiveCache.clear();
  resolvedLiveCache.set(cleanUrl, { info, expiresAt: Date.now() + 5 * 60_000 });
  return info;
}

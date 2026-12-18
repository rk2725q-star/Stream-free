import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Play, Search, Star, X } from 'lucide-react';
import { motion } from 'motion/react';
import { MediaThumbnail } from '../components/MediaThumbnail';
import { useCatalog } from '../context/CatalogContext';
import { usePlayback } from '../context/PlaybackContext';
import { GENRE_OPTIONS, INDUSTRY_OPTIONS, summarizeSeriesDuration } from '../lib/validation';

interface SearchPageProps {
  queryString: string;
  onNavigate: (path: string) => void;
}

export function SearchPage({ queryString, onNavigate }: SearchPageProps) {
  const { items, loading } = useCatalog();
  const { prefetchProbe, requestPlay } = usePlayback();

  const params = useMemo(() => new URLSearchParams(queryString), [queryString]);
  const [term, setTerm] = useState(params.get('q') ?? '');
  const [typeFilter, setTypeFilter] = useState<'all' | 'movie' | 'series' | 'live'>(
    (params.get('type') as 'movie' | 'series' | 'live') || 'all',
  );
  const [genreFilter, setGenreFilter] = useState(params.get('genre') ?? 'all');
  const [industryFilter, setIndustryFilter] = useState(params.get('industry') ?? 'all');
  const [yearFilter, setYearFilter] = useState(params.get('year') ?? 'all');

  useEffect(() => {
    const p = new URLSearchParams(queryString);
    setTerm(p.get('q') ?? '');
    const t = p.get('type');
    setTypeFilter(t === 'movie' || t === 'series' || t === 'live' ? t : 'all');
    setGenreFilter(p.get('genre') ?? 'all');
    setIndustryFilter(p.get('industry') ?? 'all');
    setYearFilter(p.get('year') ?? 'all');
  }, [queryString]);

  const industryOptions = useMemo(() => {
    const set = new Set<string>(INDUSTRY_OPTIONS);
    for (const item of items) {
      if (item.industry) set.add(item.industry);
      for (const col of item.collections ?? []) {
        if (col.trim()) set.add(col.trim());
      }
    }
    return Array.from(set);
  }, [items]);

  const genreOptions = useMemo(() => {
    const set = new Set<string>(GENRE_OPTIONS);
    for (const item of items) {
      for (const g of item.genre) {
        if (g.trim()) set.add(g.trim());
      }
    }
    return Array.from(set);
  }, [items]);

  const yearOptions = useMemo(() => {
    const years = new Set<number>();
    for (const item of items) {
      years.add(item.year);
    }
    return Array.from(years).sort((a, b) => b - a);
  }, [items]);

  const filtered = useMemo(() => {
    const q = term.trim().toLowerCase();
    return items.filter((item) => {
      if (typeFilter !== 'all' && item.type !== typeFilter) return false;
      if (genreFilter !== 'all' && !item.genre.includes(genreFilter)) return false;
      if (
        industryFilter !== 'all' &&
        item.industry !== industryFilter &&
        !(item.collections ?? []).includes(industryFilter)
      ) {
        return false;
      }
      if (yearFilter !== 'all' && String(item.year) !== yearFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.industry.toLowerCase().includes(q) ||
        (item.collections ?? []).some((c) => c.toLowerCase().includes(q)) ||
        item.genre.some((g) => g.toLowerCase().includes(q)) ||
        String(item.year).includes(q) ||
        item.language.toLowerCase().includes(q)
      );
    });
  }, [genreFilter, industryFilter, items, term, typeFilter, yearFilter]);

  return (
    <main className="min-h-screen pt-24 pb-20 max-w-360 mx-auto px-4 sm:px-6 lg:px-10 space-y-8">
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-white">
            {yearFilter !== 'all'
              ? `${yearFilter} Releases`
              : industryFilter !== 'all'
                ? industryFilter
                : typeFilter === 'live'
                  ? 'Live TV Channels'
                  : typeFilter === 'movie'
                    ? 'Movies'
                    : typeFilter === 'series'
                      ? 'Series'
                      : genreFilter !== 'all'
                      ? `${genreFilter} Catalog`
                      : 'Browse & Search'}
          </h1>

          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-xs font-medium text-zinc-200 cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Close
          </button>
        </div>

        <div className="flex flex-col lg:flex-row gap-3 lg:items-center justify-between">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
              placeholder="Search titles, industry, genres, language..."
              aria-label="Search titles"
              className="w-full pl-10 pr-10 py-2.5 rounded-lg bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
            />
            {term.length > 0 && (
              <button
                type="button"
                onClick={() => setTerm('')}
                aria-label="Clear search text"
                className="p-1 rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Type segmented filter */}
            <div className="flex items-center gap-1 p-1 rounded-lg bg-zinc-900 border border-zinc-800">
              {(['all', 'movie', 'series', 'live'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTypeFilter(t)}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    typeFilter === t ? 'bg-[#E50914] text-white' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {t === 'all' ? 'All' : t === 'movie' ? 'Movies' : t === 'series' ? 'Series' : 'Live TV'}
                </button>
              ))}
            </div>

            <select
              value={yearFilter}
              onChange={(e) => setYearFilter(e.target.value)}
              aria-label="Filter by release year"
              className="px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-medium text-zinc-200 focus:outline-none focus:border-zinc-600 cursor-pointer"
            >
              <option value="all">All Years</option>
              {yearOptions.map((yr) => (
                <option key={yr} value={String(yr)}>
                  {yr}
                </option>
              ))}
            </select>

            <select
              value={industryFilter}
              onChange={(e) => setIndustryFilter(e.target.value)}
              aria-label="Filter by industry"
              className="px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-medium text-zinc-200 focus:outline-none focus:border-zinc-600 cursor-pointer"
            >
              <option value="all">All Industries</option>
              {industryOptions.map((ind) => (
                <option key={ind} value={ind}>
                  {ind}
                </option>
              ))}
            </select>

            <select
              value={genreFilter}
              onChange={(e) => setGenreFilter(e.target.value)}
              aria-label="Filter by genre"
              className="px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-medium text-zinc-200 focus:outline-none focus:border-zinc-600 cursor-pointer"
            >
              <option value="all">All Genres</option>
              {genreOptions.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div key={idx} className="aspect-video rounded-xl bg-zinc-900 animate-pulse" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-12 text-center space-y-3">
          <p className="text-base font-medium text-zinc-200">No matching titles found</p>
          <p className="text-sm text-zinc-400">
            Try clearing a filter or searching with another keyword.
          </p>
          <button
            type="button"
            onClick={() => {
              setTerm('');
              setTypeFilter('all');
              setGenreFilter('all');
              setIndustryFilter('all');
              setYearFilter('all');
            }}
            className="mt-2 px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-white cursor-pointer"
          >
            Reset Filters
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4 sm:gap-5">
          {filtered.map((item) => {
            const isSeries = item.type === 'series';
            const isLive = item.type === 'live';
            const runtimeLabel = isSeries ? summarizeSeriesDuration(item.seasons) : item.duration;
            return (
              <motion.article
                key={item.id}
                whileHover={{ scale: 1.02 }}
                transition={{ duration: 0.15 }}
                onMouseEnter={() => void prefetchProbe(item)}
                onTouchStart={() => void prefetchProbe(item)}
                onClick={() =>
                  requestPlay(
                    item,
                    (chosen, chosenEp) =>
                      onNavigate(
                        `/watch/${chosen.id}?play=browser${chosenEp ? `&ep=${encodeURIComponent(chosenEp.id)}` : ''}`,
                      ),
                    {
                      onViewDetails: (chosen, chosenEp) =>
                        onNavigate(
                          `/watch/${chosen.id}${chosenEp ? `?ep=${encodeURIComponent(chosenEp.id)}` : ''}`,
                        ),
                    },
                  )
                }
                className="group cursor-pointer"
              >
                {isSeries ? (
                  <div
                    className="mx-3 h-1 rounded-t-sm bg-amber-500/45 border-x border-t border-amber-400/50"
                    aria-hidden="true"
                  />
                ) : (
                  <div className="h-1" aria-hidden="true" />
                )}
                <div
                  className={`relative aspect-video rounded-xl overflow-hidden border bg-zinc-900 ${
                    isLive ? 'border-red-500/45' : isSeries ? 'border-amber-500/35' : 'border-zinc-800'
                  }`}
                >
                  <MediaThumbnail
                    src={item.thumbnailUrl}
                    alt={item.title}
                    title={item.title}
                    year={item.year}
                    mediaType={item.type}
                    language={item.language}
                  />
                  <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                    <div className="w-10 h-10 rounded-full bg-[#E50914] text-white flex items-center justify-center">
                      <Play className="w-4 h-4 fill-white ml-0.5" />
                    </div>
                  </div>
                </div>
                <div className="mt-2 px-0.5 space-y-0.5">
                  <h2 className="text-sm font-semibold text-zinc-100 truncate">{item.title}</h2>
                  <p className="text-xs text-zinc-400 flex items-center gap-1.5 truncate">
                    <span
                      className={
                        isLive
                          ? 'text-red-400 font-semibold'
                          : isSeries
                            ? 'text-amber-400 font-semibold'
                            : 'text-zinc-300 font-medium'
                      }
                    >
                      {isLive ? 'Live TV' : isSeries ? 'Series' : 'Movie'}
                    </span>
                    <span aria-hidden="true">·</span>
                    {isLive ? (
                      <span className="truncate text-red-300 font-medium">{runtimeLabel || 'LIVE 24/7'}</span>
                    ) : (
                      <>
                        <span className="font-mono-tabular">{item.year}</span>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-0.5 text-amber-400 font-mono-tabular">
                          <Star className="w-3 h-3 fill-amber-400" />
                          {item.imdb.toFixed(1)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{runtimeLabel}</span>
                      </>
                    )}
                  </p>
                </div>
              </motion.article>
            );
          })}
        </div>
      )}
    </main>
  );
}

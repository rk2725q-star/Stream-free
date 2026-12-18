import { useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Cloud, Film } from 'lucide-react';
import { ContentRow } from '../components/ContentRow';
import { HeroBanner } from '../components/HeroBanner';
import { useAuth } from '../context/AuthContext';
import { useCatalog } from '../context/CatalogContext';
import { usePlayback } from '../context/PlaybackContext';
import { organizeCatalog } from '../lib/catalogOrganizer';
import type { PlaybackMode } from '../types/streamvault';

interface HomePageProps {
  onNavigate: (path: string) => void;
}

export function HomePage({ onNavigate }: HomePageProps) {
  const { items, organized, loading } = useCatalog();
  const { watchHistory } = useAuth();
  const { playbackMode, setPlaybackMode, requestPlay } = usePlayback();
  const [selectedType, setSelectedType] = useState<'all' | 'movie' | 'series' | 'live'>('all');
  const [selectedIndustry, setSelectedIndustry] = useState<string>('all');
  const yearRowRef = useRef<HTMLDivElement | null>(null);

  const scrollYears = (direction: 'left' | 'right') => {
    const el = yearRowRef.current;
    if (!el) return;
    const distance = Math.max(240, el.clientWidth * 0.72);
    el.scrollBy({
      left: direction === 'left' ? -distance : distance,
      behavior: 'smooth',
    });
  };

  const activeCatalog = useMemo(() => {
    if (selectedType === 'all' && selectedIndustry === 'all') return organized;
    const filtered = items.filter((item) => {
      if (selectedType !== 'all' && item.type !== selectedType) return false;
      if (
        selectedIndustry !== 'all' &&
        item.industry !== selectedIndustry &&
        !(item.collections ?? []).includes(selectedIndustry)
      ) {
        return false;
      }
      return true;
    });
    return organizeCatalog(filtered);
  }, [items, organized, selectedIndustry, selectedType]);

  const latestMovies = useMemo(
    () => activeCatalog.latestUploads.filter((item) => item.type === 'movie'),
    [activeCatalog.latestUploads],
  );
  const latestSeries = useMemo(
    () => activeCatalog.latestUploads.filter((item) => item.type === 'series'),
    [activeCatalog.latestUploads],
  );
  const latestLive = useMemo(
    () => activeCatalog.latestUploads.filter((item) => item.type === 'live'),
    [activeCatalog.latestUploads],
  );
  const communityUploads = useMemo(
    () => activeCatalog.latestUploads.filter((item) => item.uploadSource === 'community'),
    [activeCatalog.latestUploads],
  );

  const continueWatchingItems = useMemo(() => {
    const historyIds = new Set(watchHistory.map((h) => h.contentId));
    const fromCloudHistory = items.filter((item) => historyIds.has(item.id));
    const source =
      fromCloudHistory.length > 0
        ? fromCloudHistory
        : items.filter((item) => {
            try {
              const raw = localStorage.getItem(`sv_progress_${item.id}`);
              if (!raw) return false;
              const parsed = JSON.parse(raw) as { position?: number };
              return typeof parsed.position === 'number' && parsed.position > 5;
            } catch {
              return false;
            }
          });
    if (selectedType === 'all') return source;
    return source.filter((item) => item.type === selectedType);
  }, [items, selectedType, watchHistory]);

  const handleSelect = (id: string) => {
    const item = items.find((i) => i.id === id);
    if (!item) {
      onNavigate(`/watch/${id}`);
      return;
    }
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
    );
  };

  const handleDetails = (id: string) => {
    onNavigate(`/watch/${id}`);
  };

  const playerModes: Array<{ value: PlaybackMode; label: string }> = [
    { value: 'ask', label: 'Always Ask' },
    { value: 'browser', label: 'Browser' },
    { value: 'vlc', label: 'VLC' },
  ];

  if (!loading && items.length === 0) {
    return (
      <main className="min-h-[82vh] flex items-center justify-center px-4 sm:px-6 pt-24 pb-16">
        <div className="max-w-lg w-full rounded-2xl border border-zinc-800/90 bg-zinc-900/40 p-8 sm:p-10 text-center space-y-4">
          <div className="w-12 h-12 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center mx-auto text-zinc-400">
            <Film className="w-6 h-6" />
          </div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-white [text-wrap:balance]">
            Catalog Is Empty
          </h1>
          <p className="text-sm text-zinc-400 leading-relaxed">
            No movies or series have been published yet. Once an administrator uploads titles, StreamVault will automatically organize them by Movies, Series, Industry, Release Year, Top Rated, and Genre.
          </p>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen pb-20">
      {loading ? (
        <div className="w-full h-[68vh] min-h-[460px] bg-zinc-900 animate-pulse" />
      ) : (
        <HeroBanner
          featured={activeCatalog.featured.length > 0 ? activeCatalog.featured : organized.featured}
          onPlay={handleSelect}
          onDetails={handleDetails}
        />
      )}

      <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-10 -mt-6 relative z-20 space-y-10">
        {/* Content Type Filter (All / Movies / Series) + Industry Filter + Default Player */}
        <div className="space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <div
                className="inline-flex items-center gap-1 p-1 rounded-lg bg-zinc-900/95 border border-zinc-800 shrink-0"
                role="tablist"
                aria-label="Filter catalog by Movies or Series"
              >
                {(
                  [
                    { value: 'all', label: 'All' },
                    { value: 'movie', label: 'Movies' },
                    { value: 'series', label: 'Series' },
                    { value: 'live', label: 'Live TV' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.value}
                    type="button"
                    role="tab"
                    aria-selected={selectedType === tab.value}
                    onClick={() => setSelectedType(tab.value)}
                    className={`min-h-[34px] px-3.5 py-1 rounded-md text-xs sm:text-sm font-medium whitespace-nowrap transition-colors cursor-pointer ${
                      selectedType === tab.value
                        ? 'bg-[#E50914] text-white font-semibold'
                        : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {organized.byIndustry.length > 0 && (
                <div
                  className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar min-w-0"
                  role="tablist"
                  aria-label="Filter catalog by cinema industry"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedIndustry === 'all'}
                    onClick={() => setSelectedIndustry('all')}
                    className={`px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      selectedIndustry === 'all'
                        ? 'bg-zinc-100 border-zinc-100 text-zinc-950 font-semibold'
                        : 'bg-zinc-900/90 border-zinc-800 text-zinc-300 hover:text-white hover:border-zinc-700'
                    }`}
                  >
                    All Industries
                  </button>
                  {organized.byIndustry.map((group) => (
                    <button
                      key={group.industry}
                      type="button"
                      role="tab"
                      aria-selected={selectedIndustry === group.industry}
                      onClick={() => setSelectedIndustry(group.industry)}
                      className={`px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                        selectedIndustry === group.industry
                          ? 'bg-zinc-100 border-zinc-100 text-zinc-950 font-semibold'
                          : 'bg-zinc-900/90 border-zinc-800 text-zinc-300 hover:text-white hover:border-zinc-700'
                      }`}
                    >
                      {group.industry}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 self-start lg:self-auto shrink-0">
              <span className="text-xs font-medium text-zinc-400 whitespace-nowrap">
                Default Player:
              </span>
              <div
                className="inline-flex items-center gap-1 p-1 rounded-lg bg-zinc-900/95 border border-zinc-800"
                role="group"
                aria-label="Default video player preference"
              >
                {playerModes.map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    onClick={() => setPlaybackMode(mode.value, true)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                      playbackMode === mode.value
                        ? 'bg-zinc-100 text-zinc-950 font-semibold'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {activeCatalog.latestUploads.length === 0 && !loading && (
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-10 text-center space-y-2">
            <p className="text-base font-semibold text-white">
              No{' '}
              {selectedType === 'live'
                ? 'Live Channels'
                : selectedType === 'series'
                  ? 'Series'
                  : selectedType === 'movie'
                    ? 'Movies'
                    : 'Titles'}{' '}
              Found
            </p>
            <p className="text-xs sm:text-sm text-zinc-400">
              Try switching back to All or choosing another industry.
            </p>
          </div>
        )}

        {continueWatchingItems.length > 0 && selectedIndustry === 'all' && (
          <ContentRow
            title="Continue Watching"
            items={continueWatchingItems}
            onSelect={handleSelect}
          />
        )}

        {selectedType === 'all' ? (
          <>
            <ContentRow
              title={selectedIndustry === 'all' ? 'Latest Uploads' : `${selectedIndustry} · Latest`}
              items={activeCatalog.latestUploads}
              loading={loading}
              onSelect={handleSelect}
            />

            {latestMovies.length > 0 && (
              <ContentRow
                title={selectedIndustry === 'all' ? 'Latest Movies' : `${selectedIndustry} Movies`}
                items={latestMovies}
                onSelect={handleSelect}
              />
            )}

            {latestSeries.length > 0 && (
              <ContentRow
                title={selectedIndustry === 'all' ? 'Web Series & Shows' : `${selectedIndustry} Series`}
                items={latestSeries}
                onSelect={handleSelect}
              />
            )}

            {latestLive.length > 0 && (
              <ContentRow
                title={selectedIndustry === 'all' ? 'Live TV Channels' : `${selectedIndustry} Live TV`}
                items={latestLive}
                onSelect={handleSelect}
              />
            )}

            {communityUploads.length > 0 ? (
              <ContentRow
                title="Community Uploads"
                items={communityUploads}
                headerAction={
                  <button
                    type="button"
                    onClick={() => onNavigate('/my-storage')}
                    className="px-2.5 py-1 rounded-full bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <Cloud className="w-3.5 h-3.5" />
                    Upload · 15 PB Free
                  </button>
                }
                onSelect={handleSelect}
              />
            ) : (
              <section className="rounded-2xl border border-zinc-800 bg-zinc-900/45 p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-400">
                    <Cloud className="w-4 h-4" />
                    15 PB Free Cloud Storage · 15x Larger Than 1,000 TB
                  </div>
                  <h2 className="font-display text-lg font-bold text-white">
                    Community Uploads Section
                  </h2>
                  <p className="text-xs sm:text-sm text-zinc-400">
                    Add any classic or latest movie &amp; series with just Name + Release Year + Stream URL. Saved in your 15 PB My Storage &amp; shared here with zero duplicates.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('/my-storage')}
                  className="min-h-10 px-4 py-2 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 shrink-0 cursor-pointer self-start sm:self-auto"
                >
                  <Cloud className="w-4 h-4" />
                  Open My 15 PB Storage
                </button>
              </section>
            )}
          </>
        ) : (
          <ContentRow
            title={
              selectedType === 'live'
                ? selectedIndustry === 'all'
                  ? 'Live TV Channels'
                  : `${selectedIndustry} Live TV`
                : selectedType === 'series'
                  ? selectedIndustry === 'all'
                    ? 'All Series'
                    : `${selectedIndustry} Series`
                  : selectedIndustry === 'all'
                    ? 'All Movies'
                    : `${selectedIndustry} Movies`
            }
            items={activeCatalog.latestUploads}
            loading={loading}
            onSelect={handleSelect}
          />
        )}

        {selectedIndustry === 'all' &&
          activeCatalog.byIndustry.map((group) => (
            <ContentRow
              key={group.industry}
              title={group.industry}
              items={group.items}
              onSelect={handleSelect}
            />
          ))}

        {activeCatalog.top10Today.length > 0 && (
          <ContentRow
            title="Top 10 Today"
            items={activeCatalog.top10Today}
            ranked
            onSelect={handleSelect}
          />
        )}

        {activeCatalog.weeklyTop10.length > 0 && (
          <ContentRow
            title="Weekly Top 10"
            items={activeCatalog.weeklyTop10}
            ranked
            onSelect={handleSelect}
          />
        )}

        {activeCatalog.imdbTopRated.length > 0 && (
          <ContentRow
            title="IMDb Top Rated"
            items={activeCatalog.imdbTopRated}
            loading={loading}
            onSelect={handleSelect}
          />
        )}

        {activeCatalog.byYear.length > 0 && (
          <section className="space-y-3" aria-label="Yearly Releases">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-lg sm:text-xl font-semibold text-zinc-100 tracking-tight">
                  Yearly Releases
                </h2>
              </div>
              <div className="hidden md:flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => scrollYears('left')}
                  aria-label="Scroll years left"
                  className="p-1.5 rounded-lg border border-zinc-800 bg-zinc-900/80 text-zinc-300 hover:text-white hover:border-zinc-700 transition-colors cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => scrollYears('right')}
                  aria-label="Scroll years right"
                  className="p-1.5 rounded-lg border border-zinc-800 bg-zinc-900/80 text-zinc-300 hover:text-white hover:border-zinc-700 transition-colors cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div
              ref={yearRowRef}
              className="flex items-stretch gap-3 overflow-x-auto no-scrollbar scroll-smooth pb-1"
            >
              {activeCatalog.byYear.map((group) => {
                const movieCount = group.items.filter((i) => i.type === 'movie').length;
                const seriesCount = group.items.filter((i) => i.type === 'series').length;
                const parts: string[] = [];
                if (movieCount > 0) parts.push(`${movieCount} ${movieCount === 1 ? 'Movie' : 'Movies'}`);
                if (seriesCount > 0) parts.push(`${seriesCount} Series`);
                const summary = parts.join(' · ');
                const queryParts = [`year=${group.year}`];
                if (selectedIndustry !== 'all') {
                  queryParts.push(`industry=${encodeURIComponent(selectedIndustry)}`);
                }
                if (selectedType !== 'all') {
                  queryParts.push(`type=${selectedType}`);
                }
                const targetUrl = `/search?${queryParts.join('&')}`;

                return (
                  <button
                    key={group.year}
                    type="button"
                    onClick={() => onNavigate(targetUrl)}
                    className="group shrink-0 min-w-[148px] sm:min-w-[172px] rounded-xl border border-zinc-800/90 bg-zinc-900/70 hover:bg-zinc-900 hover:border-zinc-700 px-4 py-3.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-display text-2xl sm:text-3xl font-bold font-mono-tabular text-white tracking-tight">
                        {group.year}
                      </span>
                      <ChevronRight className="w-4 h-4 text-zinc-500 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
                    </div>
                    <p className="mt-1.5 text-xs text-zinc-400 whitespace-nowrap">{summary}</p>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {activeCatalog.byGenre.map((group) => (
          <ContentRow
            key={group.genre}
            title={group.genre}
            items={group.items}
            onSelect={handleSelect}
          />
        ))}
      </div>
    </main>
  );
}

import { useMemo } from 'react';
import { Bookmark, Play, Star } from 'lucide-react';
import { MediaThumbnail } from '../components/MediaThumbnail';
import { useAuth } from '../context/AuthContext';
import { useCatalog } from '../context/CatalogContext';
import { usePlayback } from '../context/PlaybackContext';
import { summarizeSeriesDuration } from '../lib/validation';

interface MyListPageProps {
  onNavigate: (path: string) => void;
}

export function MyListPage({ onNavigate }: MyListPageProps) {
  const { user, profile, watchHistory, setAuthModalOpen } = useAuth();
  const { items } = useCatalog();
  const { prefetchProbe, requestPlay } = usePlayback();

  const savedItems = useMemo(() => {
    const ids = new Set(profile?.watchlist ?? []);
    return items.filter((item) => ids.has(item.id));
  }, [items, profile?.watchlist]);

  return (
    <main className="min-h-screen pt-24 pb-20 max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-10 space-y-10">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-zinc-800 pb-6">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-white">My List</h1>
          <p className="text-sm text-zinc-400 mt-1">
            Saved movies, series, and playback progress.
          </p>
        </div>
        {!user && (
          <button
            type="button"
            onClick={() => setAuthModalOpen(true)}
            className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold cursor-pointer self-start"
          >
            Sign In to Sync List
          </button>
        )}
      </div>

      {savedItems.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-12 text-center space-y-3">
          <Bookmark className="w-8 h-8 text-zinc-500 mx-auto" />
          <p className="text-base font-medium text-zinc-200">Your watchlist is empty</p>
          <p className="text-sm text-zinc-400 max-w-md mx-auto">
            Browse the catalog and click &ldquo;Add to List&rdquo; on any title to save it for later.
          </p>
          <button
            type="button"
            onClick={() => onNavigate('/')}
            className="mt-2 px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-white cursor-pointer"
          >
            Explore Catalog
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4 sm:gap-5">
          {savedItems.map((item) => {
            const isSeries = item.type === 'series';
            const runtimeLabel = isSeries ? summarizeSeriesDuration(item.seasons) : item.duration;
            return (
              <article
                key={item.id}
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
                    isSeries ? 'border-amber-500/35' : 'border-zinc-800'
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
                    <span className={isSeries ? 'text-amber-400 font-semibold' : 'text-zinc-300 font-medium'}>
                      {isSeries ? 'Series' : 'Movie'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono-tabular">{item.year}</span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-0.5 text-amber-400 font-mono-tabular">
                      <Star className="w-3 h-3 fill-amber-400" />
                      {item.imdb.toFixed(1)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{runtimeLabel}</span>
                  </p>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {watchHistory.length > 0 && (
        <section className="space-y-4 pt-4">
          <h2 className="font-display text-xl font-semibold text-white">Recent Playback History</h2>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {watchHistory.map((entry) => {
              const pct =
                entry.durationSec > 0
                  ? Math.min(100, Math.round((entry.position / entry.durationSec) * 100))
                  : 0;
              return (
                <button
                  key={entry.contentId}
                  type="button"
                  onClick={() => {
                    const matched = items.find((i) => i.id === entry.contentId);
                    if (!matched) {
                      onNavigate(`/watch/${entry.contentId}`);
                      return;
                    }
                    requestPlay(
                      matched,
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
                  }}
                  className="text-left group space-y-2 cursor-pointer"
                >
                  <div className="relative aspect-video rounded-xl overflow-hidden border border-zinc-800 bg-zinc-900">
                    <MediaThumbnail
                      src={entry.thumbnailUrl}
                      alt={entry.title}
                      title={entry.title}
                    />
                    <div className="absolute inset-x-0 bottom-0 h-1 bg-zinc-800">
                      <div className="h-full bg-[#E50914]" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <p className="text-sm font-medium text-zinc-200 truncate">{entry.title}</p>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </main>
  );
}

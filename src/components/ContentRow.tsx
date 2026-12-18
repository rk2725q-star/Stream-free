import { useRef } from 'react';
import { Check, ChevronLeft, ChevronRight, Play, Plus, Star } from 'lucide-react';
import { motion } from 'motion/react';
import { useAuth } from '../context/AuthContext';
import { usePlayback } from '../context/PlaybackContext';
import { summarizeSeriesDuration } from '../lib/validation';
import type { ContentItem } from '../types/streamvault';
import { MediaThumbnail } from './MediaThumbnail';

interface ContentRowProps {
  title: string;
  items: ContentItem[];
  ranked?: boolean;
  loading?: boolean;
  headerAction?: React.ReactNode;
  onSelect: (id: string) => void;
}

export function ContentRow({
  title,
  items,
  ranked = false,
  loading = false,
  headerAction,
  onSelect,
}: ContentRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const { profile, toggleWatchlist } = useAuth();
  const { prefetchProbe } = usePlayback();

  const scrollRow = (direction: 'left' | 'right') => {
    const el = rowRef.current;
    if (!el) return;
    const distance = Math.max(320, el.clientWidth * 0.78);
    el.scrollBy({
      left: direction === 'left' ? -distance : distance,
      behavior: 'smooth',
    });
  };

  if (loading) {
    return (
      <section className="space-y-3" aria-busy="true">
        <div className="h-6 w-48 rounded bg-zinc-800/80 animate-pulse" />
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div key={idx} className="aspect-video rounded-xl bg-zinc-900 border border-zinc-800/70 animate-pulse" />
          ))}
        </div>
      </section>
    );
  }

  if (items.length === 0) return null;

  return (
    <section className="group/row relative space-y-3" aria-label={title}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <h2 className="font-display text-lg sm:text-xl font-semibold text-zinc-100 tracking-tight">
            {title}
          </h2>
          {headerAction}
        </div>
        <div className="hidden md:flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => scrollRow('left')}
            aria-label={`Scroll ${title} left`}
            className="p-1.5 rounded-lg border border-zinc-800 bg-zinc-900/80 text-zinc-300 hover:text-white hover:border-zinc-700 transition-colors cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => scrollRow('right')}
            aria-label={`Scroll ${title} right`}
            className="p-1.5 rounded-lg border border-zinc-800 bg-zinc-900/80 text-zinc-300 hover:text-white hover:border-zinc-700 transition-colors cursor-pointer"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div
        ref={rowRef}
        className="flex gap-4 overflow-x-auto no-scrollbar scroll-smooth pb-2"
      >
        {items.map((item, idx) => {
          const inList = profile?.watchlist.includes(item.id) ?? false;
          const isSeries = item.type === 'series';
          const isLive = item.type === 'live';
          const runtimeLabel = isSeries ? summarizeSeriesDuration(item.seasons) : item.duration;

          return (
            <motion.article
              key={`${title}-${item.id}`}
              whileHover={{ scale: 1.02 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className={`relative shrink-0 ${
                ranked
                  ? 'w-[270px] sm:w-[310px] pl-10 sm:pl-12'
                  : 'w-[230px] sm:w-[270px] lg:w-[290px]'
              }`}
            >
              {ranked && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none select-none absolute left-0 bottom-11 font-display font-extrabold text-7xl sm:text-8xl leading-none text-zinc-800/90 [text-stroke:2px_rgba(255,255,255,0.22)] font-mono-tabular z-0"
                >
                  {idx + 1}
                </span>
              )}

              <div
                onMouseEnter={() => void prefetchProbe(item)}
                onTouchStart={() => void prefetchProbe(item)}
                onClick={() => onSelect(item.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(item.id);
                  }
                }}
                role="button"
                tabIndex={0}
                aria-label={`${isLive ? 'Live TV' : isSeries ? 'Series' : 'Movie'}: ${item.title}`}
                className="relative z-10 group/card cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914] rounded-xl"
              >
                {/* Structural visual silhouette: Series cards sit on a subtle stacked-episode deck edge; Movies are single cinema frames */}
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
                    isLive ? 'border-red-500/45' : isSeries ? 'border-amber-500/35' : 'border-zinc-800/80'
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

                  {isLive ? (
                    <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-red-600/95 text-white text-[10px] font-bold tracking-wide uppercase inline-flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                      LIVE
                    </span>
                  ) : (
                    item.uploadSource === 'community' && (
                      <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-emerald-500/90 text-zinc-950 text-[10px] font-bold tracking-wide uppercase">
                        Community
                      </span>
                    )
                  )}
                  {item.quality && (
                    <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/75 border border-white/15 text-zinc-100 text-[10px] font-bold tracking-wide uppercase">
                      {item.quality}
                    </span>
                  )}

                  {/* Subtle bottom scrim & quick-action corner buttons */}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent opacity-80 sm:opacity-0 sm:group-hover/card:opacity-100 transition-opacity duration-150 flex items-end justify-end p-2.5 gap-1.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void toggleWatchlist(item.id);
                      }}
                      aria-label={inList ? `Remove ${item.title} from list` : `Add ${item.title} to list`}
                      className="min-w-[36px] min-h-[36px] p-2 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 flex items-center justify-center cursor-pointer"
                    >
                      {inList ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Plus className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelect(item.id);
                      }}
                      aria-label={`Play ${item.title}`}
                      className="min-w-[36px] min-h-[36px] p-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white flex items-center justify-center cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-white" />
                    </button>
                  </div>
                </div>

                {/* Unboxed clear metadata below artwork so Movie vs Series is never hidden or confused */}
                <div className="mt-2 px-0.5 space-y-0.5">
                  <h3 className="text-sm font-semibold text-zinc-100 truncate">{item.title}</h3>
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
              </div>
            </motion.article>
          );
        })}
      </div>
    </section>
  );
}

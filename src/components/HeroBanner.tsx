import { useEffect, useState } from 'react';
import { Check, Info, Play, Plus, Star } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useAuth } from '../context/AuthContext';
import { usePlayback } from '../context/PlaybackContext';
import { summarizeSeriesDuration } from '../lib/validation';
import type { ContentItem } from '../types/streamvault';
import { MediaThumbnail } from './MediaThumbnail';

interface HeroBannerProps {
  featured: ContentItem[];
  onPlay: (id: string) => void;
  onDetails?: (id: string) => void;
}

export function HeroBanner({ featured, onPlay, onDetails }: HeroBannerProps) {
  const { profile, toggleWatchlist } = useAuth();
  const { prefetchProbe } = usePlayback();
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  const safeIndex = featured.length > 0 ? index % featured.length : 0;
  const active = featured[safeIndex];

  useEffect(() => {
    if (featured.length <= 1 || paused) return;
    const timer = window.setInterval(() => {
      setIndex((prev) => (prev + 1) % featured.length);
    }, 8000);
    return () => window.clearInterval(timer);
  }, [featured.length, paused]);

  if (!active) return null;

  const inWatchlist = profile?.watchlist.includes(active.id) ?? false;
  const isSeries = active.type === 'series';
  const durationLabel = isSeries ? summarizeSeriesDuration(active.seasons) : active.duration;

  return (
    <section
      className="relative w-full h-[68vh] min-h-[460px] max-h-[760px] overflow-hidden bg-zinc-950"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      aria-label="Featured releases"
    >
      <AnimatePresence mode="wait">
        <motion.div
          key={active.id}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.45 }}
          className="absolute inset-0"
        >
          <MediaThumbnail
            src={active.thumbnailUrl}
            alt={active.title}
            title={active.title}
            year={active.year}
            mediaType={active.type}
            language={active.language}
            variant="hero"
            className="object-center"
          />
          {/* Measured contrast scrims */}
          <div className="absolute inset-0 bg-gradient-to-r from-[#09090b] via-[#09090b]/65 to-transparent" />
          <div className="absolute inset-0 bg-gradient-to-t from-[#09090b] via-[#09090b]/25 to-black/35" />
        </motion.div>
      </AnimatePresence>

      <div className="relative z-10 max-w-[1440px] mx-auto h-full px-4 sm:px-6 lg:px-10 flex flex-col justify-end pb-12 sm:pb-16">
        <div className="max-w-2xl space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-xs sm:text-sm text-zinc-300 font-medium">
            <span className="text-[#E50914] font-semibold">Featured</span>
            <span aria-hidden="true">·</span>
            <span
              className={
                active.type === 'live'
                  ? 'text-red-400 font-semibold'
                  : isSeries
                    ? 'text-amber-400 font-semibold'
                    : 'text-white font-semibold'
              }
            >
              {active.type === 'live' ? 'Live TV' : isSeries ? 'Series' : 'Movie'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-tabular">{active.year}</span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 font-mono-tabular text-amber-400">
              <Star className="w-3.5 h-3.5 fill-amber-400" />
              {active.imdb.toFixed(1)}
            </span>
            <span aria-hidden="true">·</span>
            <span>{durationLabel}</span>
          </div>

          <h1 className="font-display text-3xl sm:text-5xl lg:text-6xl font-bold tracking-tight text-white [text-wrap:balance]">
            {active.title}
          </h1>

          <p className="text-sm sm:text-base text-zinc-300 leading-relaxed line-clamp-3 max-w-xl">
            {active.description}
          </p>

          <p className="text-xs text-zinc-400">
            {active.industry} · {active.genre.join(' · ')} · {active.language}
          </p>

          <div className="pt-2 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onMouseEnter={() => void prefetchProbe(active)}
              onTouchStart={() => void prefetchProbe(active)}
              onClick={() => onPlay(active.id)}
              className="inline-flex items-center gap-2 px-6 py-3 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Play className="w-4 h-4 fill-white" />
              {active.type === 'live'
                ? 'Watch Live Fullscreen'
                : isSeries
                  ? 'Watch S1 · E1'
                  : 'Play Movie'}
            </button>

            <button
              type="button"
              onClick={() => void toggleWatchlist(active.id)}
              className="inline-flex items-center gap-2 px-5 py-3 rounded-lg bg-zinc-900/85 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              {inWatchlist ? <Check className="w-4 h-4 text-emerald-400" /> : <Plus className="w-4 h-4" />}
              {inWatchlist ? 'In My List' : 'Add to List'}
            </button>

            <button
              type="button"
              onClick={() => (onDetails ? onDetails(active.id) : onPlay(active.id))}
              aria-label={`More details for ${active.title}`}
              className="inline-flex items-center gap-2 px-4 py-3 rounded-lg bg-zinc-900/60 hover:bg-zinc-800/80 text-zinc-200 text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Info className="w-4 h-4" />
              {isSeries ? 'Episodes' : 'Details'}
            </button>
          </div>
        </div>

        {/* Slide Indicators */}
        {featured.length > 1 && (
          <div className="mt-6 flex items-center gap-2" role="tablist" aria-label="Featured slide selector">
            {featured.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={idx === safeIndex}
                aria-label={`Show ${item.title}`}
                onClick={() => setIndex(idx)}
                className={`h-1 rounded-full transition-all cursor-pointer ${
                  idx === safeIndex ? 'w-8 bg-[#E50914]' : 'w-4 bg-zinc-600 hover:bg-zinc-400'
                }`}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

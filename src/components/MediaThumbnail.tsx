import { useEffect, useState } from 'react';
import { Film, Tv } from 'lucide-react';
import type { ContentType } from '../types/streamvault';

interface MediaThumbnailProps {
  src: string;
  alt: string;
  title: string;
  year?: number;
  mediaType?: ContentType;
  language?: string;
  variant?: 'card' | 'hero' | 'compact';
  className?: string;
}

const CINEMA_PALETTES = [
  'from-[#280b0e] via-[#14090b] to-[#09090b]',
  'from-[#261909] via-[#130e07] to-[#09090b]',
  'from-[#09211b] via-[#07120f] to-[#09090b]',
  'from-[#0c1a2b] via-[#09101a] to-[#09090b]',
  'from-[#211311] via-[#120b0a] to-[#09090b]',
] as const;

function pickCinemaPalette(title: string): string {
  let hash = 0;
  for (let i = 0; i < title.length; i += 1) {
    hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
  }
  return CINEMA_PALETTES[hash % CINEMA_PALETTES.length];
}

export function MediaThumbnail({
  src,
  alt,
  title,
  year,
  mediaType,
  language,
  variant = 'card',
  className = '',
}: MediaThumbnailProps) {
  const [failed, setFailed] = useState(false);
  const [aspectMode, setAspectMode] = useState<'unknown' | 'landscape' | 'portrait'>('unknown');

  useEffect(() => {
    setFailed(false);
    setAspectMode('unknown');
  }, [src]);

  const palette = pickCinemaPalette(title || 'StreamVault');
  const isSeries = mediaType === 'series';
  const isLive = mediaType === 'live';

  if (!src || failed) {
    if (variant === 'compact') {
      return (
        <div
          className={`w-full h-full bg-linear-to-br ${palette} flex items-center justify-center p-1.5 text-center ${className}`}
          aria-label={alt}
        >
          {isLive ? (
            <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />
          ) : isSeries ? (
            <Tv className="w-4 h-4 text-amber-400/80" />
          ) : (
            <Film className="w-4 h-4 text-zinc-400" />
          )}
        </div>
      );
    }

    const isHero = variant === 'hero';
    return (
      <div
        className={`relative w-full h-full bg-linear-to-br ${palette} overflow-hidden flex flex-col justify-between ${
          isHero ? 'p-8 sm:p-14 items-end' : 'p-3.5 sm:p-4 text-left'
        } ${className}`}
        aria-label={alt}
      >
        {/* Subtle cinema spotlight & frame vignette */}
        <div
          className="pointer-events-none absolute -top-12 -right-10 w-44 h-44 rounded-full bg-[#E50914]/12 blur-2xl"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute -bottom-12 -left-10 w-40 h-40 rounded-full bg-white/5 blur-2xl"
          aria-hidden="true"
        />

        {!isHero && (
          <>
            <div className="relative z-10 flex items-center justify-between gap-2 w-full">
              <div className="inline-flex items-center gap-1.5">
                {mediaType && (
                  <span
                    className={`px-1.5 py-0.5 rounded text-[9px] font-bold tracking-wider uppercase border ${
                      isLive
                        ? 'bg-red-500/20 border-red-400/45 text-red-300'
                        : isSeries
                          ? 'bg-amber-500/15 border-amber-400/35 text-amber-300'
                          : 'bg-white/10 border-white/15 text-zinc-200'
                    }`}
                  >
                    {isLive ? 'Live TV' : isSeries ? 'Series' : 'Movie'}
                  </span>
                )}
                {year ? (
                  <span className="text-[10px] font-mono-tabular text-zinc-400">{year}</span>
                ) : null}
              </div>
              {isLive ? (
                <Tv className="w-4 h-4 text-red-400/85 shrink-0" />
              ) : isSeries ? (
                <Tv className="w-4 h-4 text-amber-400/70 shrink-0" />
              ) : (
                <Film className="w-4 h-4 text-zinc-400/80 shrink-0" />
              )}
            </div>

            <div className="relative z-10 space-y-1 pr-2">
              <p className="font-display text-sm sm:text-base font-bold leading-snug text-white line-clamp-2 text-balance drop-shadow">
                {title}
              </p>
              {language ? (
                <p className="text-[10px] font-medium text-zinc-400 truncate">{language}</p>
              ) : null}
            </div>
          </>
        )}
      </div>
    );
  }

  // Portrait / square images inside a 16:9 slot render on a blurred cinema stage instead of cropping faces
  if (aspectMode === 'portrait') {
    return (
      <div className="relative w-full h-full overflow-hidden bg-zinc-950">
        <img
          src={src}
          alt=""
          aria-hidden="true"
          referrerPolicy="no-referrer"
          className="absolute inset-0 w-full h-full object-cover scale-115 blur-xl brightness-40 saturate-125 pointer-events-none"
        />
        <div
          className="absolute inset-0 bg-linear-to-t from-black/55 via-transparent to-black/35 pointer-events-none"
          aria-hidden="true"
        />
        <img
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className={`relative z-10 w-full h-full object-contain ${
            variant === 'hero'
              ? 'md:object-[76%_50%] p-4 sm:p-8'
              : variant === 'compact'
                ? 'p-0.5'
                : 'p-1.5 drop-shadow-[0_10px_24px_rgba(0,0,0,0.85)]'
          } ${className}`}
          loading="lazy"
        />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onLoad={(e) => {
        const img = e.currentTarget;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          const ratio = img.naturalWidth / img.naturalHeight;
          setAspectMode(ratio < 1.42 ? 'portrait' : 'landscape');
        }
      }}
      onError={() => setFailed(true)}
      className={`w-full h-full object-cover ${className}`}
      loading="lazy"
    />
  );
}

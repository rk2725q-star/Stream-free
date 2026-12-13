import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  ArrowLeft,
  Check,
  Clock,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Layers,
  Play,
  Plus,
  Star,
} from 'lucide-react';
import { toast } from 'sonner';
import { ContentRow } from '../components/ContentRow';
import { MediaThumbnail } from '../components/MediaThumbnail';
import { VideoPlayer, type VideoPlayerHandle } from '../components/VideoPlayer';
import { useAuth } from '../context/AuthContext';
import { useCatalog } from '../context/CatalogContext';
import { describeContentAudio, usePlayback } from '../context/PlaybackContext';
import { enterBrowserFullscreenLandscape } from '../lib/fullscreen';
import { summarizeSeriesDuration } from '../lib/validation';
import type { PlaybackMode, SeriesEpisode, StreamProbeResult } from '../types/streamvault';

interface WatchPageProps {
  contentId: string;
  queryString?: string;
  onNavigate: (path: string) => void;
}

export function WatchPage({ contentId, queryString = '', onNavigate }: WatchPageProps) {
  const { items, loading, recordPlayView } = useCatalog();
  const { profile, privateStorageItems, toggleWatchlist, toggleStorageItem } = useAuth();
  const { playbackMode, setPlaybackMode, getCachedProbe, prefetchProbe, launchVlc, requestPlay } = usePlayback();

  const playerRef = useRef<VideoPlayerHandle | null>(null);
  const [playerActive, setPlayerActive] = useState(
    () => new URLSearchParams(queryString).get('play') === 'browser',
  );
  const [autoLandscape, setAutoLandscape] = useState(
    () => new URLSearchParams(queryString).get('play') === 'browser',
  );
  const [selectedEpId, setSelectedEpId] = useState<string>(
    () => new URLSearchParams(queryString).get('ep') || '',
  );
  const [browseSeasonIdx, setBrowseSeasonIdx] = useState(0);
  const [streamProbe, setStreamProbe] = useState<StreamProbeResult | null>(null);
  const [probingStream, setProbingStream] = useState(false);

  const content = useMemo(
    () =>
      items.find((item) => item.id === contentId) ??
      privateStorageItems.find((item) => item.id === contentId) ??
      null,
    [items, privateStorageItems, contentId],
  );

  const seasons = useMemo(() => {
    if (!content || content.type !== 'series') return [];
    return content.seasons ?? [];
  }, [content]);

  useEffect(() => {
    const params = new URLSearchParams(queryString);
    const autoBrowser = params.get('play') === 'browser';
    const epParam = params.get('ep') || '';
    setPlayerActive(autoBrowser);
    setAutoLandscape(autoBrowser);
    setSelectedEpId(epParam);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [contentId, queryString]);

  const { activeSeasonIndex, activeSeason, activeEpisode, nextEpisode } = useMemo(() => {
    if (!content || content.type !== 'series' || seasons.length === 0) {
      return {
        activeSeasonIndex: 0,
        activeSeason: null,
        activeEpisode: undefined,
        nextEpisode: undefined,
      };
    }

    let foundSeasonIdx = 0;
    let foundEpIdx = 0;
    let matched = false;

    if (selectedEpId) {
      for (let s = 0; s < seasons.length; s++) {
        const eIdx = seasons[s].episodes.findIndex((ep) => ep.id === selectedEpId);
        if (eIdx >= 0) {
          foundSeasonIdx = s;
          foundEpIdx = eIdx;
          matched = true;
          break;
        }
      }
    }

    if (!matched) {
      foundSeasonIdx = 0;
      foundEpIdx = 0;
    }

    const season = seasons[foundSeasonIdx] ?? seasons[0];
    const episode = season?.episodes[foundEpIdx] ?? season?.episodes[0];

    let next: { seasonNumber: number; episode: SeriesEpisode } | undefined;
    if (season) {
      if (foundEpIdx + 1 < season.episodes.length) {
        next = {
          seasonNumber: season.seasonNumber,
          episode: season.episodes[foundEpIdx + 1],
        };
      } else if (foundSeasonIdx + 1 < seasons.length && seasons[foundSeasonIdx + 1].episodes.length > 0) {
        const nextSeason = seasons[foundSeasonIdx + 1];
        next = {
          seasonNumber: nextSeason.seasonNumber,
          episode: nextSeason.episodes[0],
        };
      }
    }

    return {
      activeSeasonIndex: foundSeasonIdx,
      activeSeason: season,
      activeEpisode: episode,
      nextEpisode: next,
    };
  }, [content, seasons, selectedEpId]);

  useEffect(() => {
    setBrowseSeasonIdx(activeSeasonIndex);
  }, [activeSeasonIndex]);

  const cachedProbe = useMemo(
    () => (content ? getCachedProbe(content, activeEpisode) : null),
    [activeEpisode, content, getCachedProbe],
  );
  const effectiveProbe = streamProbe ?? cachedProbe;
  const effectiveProbing = effectiveProbe ? false : probingStream;

  useEffect(() => {
    if (!content) return;
    if (cachedProbe) {
      setStreamProbe(cachedProbe);
      setProbingStream(false);
      return;
    }
    let cancelled = false;
    setStreamProbe(null);
    setProbingStream(true);

    void prefetchProbe(content, activeEpisode)
      .then((data) => {
        if (!cancelled) {
          setStreamProbe(data);
        }
      })
      .finally(() => {
        if (!cancelled) setProbingStream(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeEpisode, cachedProbe, content, prefetchProbe]);

  const related = useMemo(() => {
    if (!content) return [];
    const genres = new Set(content.genre);
    return items
      .filter(
        (item) =>
          item.id !== content.id &&
          (item.industry === content.industry || item.genre.some((g) => genres.has(g))),
      )
      .slice(0, 8);
  }, [content, items]);

  const startBrowserLandscape = useCallback(
    (target = content, episodeOverride?: SeriesEpisode) => {
      if (!target) return;
      const epToPlay = episodeOverride ?? activeEpisode;
      void enterBrowserFullscreenLandscape();
      flushSync(() => {
        if (epToPlay) {
          setSelectedEpId(epToPlay.id);
        }
        setAutoLandscape(true);
        setPlayerActive(true);
      });
      void playerRef.current?.enterLandscapeFullscreen();
      void recordPlayView(target);
    },
    [activeEpisode, content, recordPlayView],
  );

  if (loading) {
    return (
      <main className="max-w-360 mx-auto px-4 sm:px-6 lg:px-10 pt-24 pb-20 space-y-6">
        <div className="aspect-video max-h-150 w-full rounded-2xl bg-zinc-900 animate-pulse" />
        <div className="h-8 w-72 rounded bg-zinc-900 animate-pulse" />
      </main>
    );
  }

  if (!content) {
    return (
      <main className="min-h-[70vh] flex flex-col items-center justify-center px-6 pt-24 text-center space-y-4">
        <h1 className="font-display text-2xl font-bold text-white">Title Not Found</h1>
        <p className="text-sm text-zinc-400 max-w-md">
          This movie or series may have been removed or the URL is no longer valid.
        </p>
        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="px-5 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold cursor-pointer"
        >
          Return Home
        </button>
      </main>
    );
  }

  const inWatchlist = profile?.watchlist.includes(content.id) ?? false;
  const inMyStorage =
    (profile?.storageItemIds?.includes(content.id) ?? false) ||
    (Boolean(profile?.uid) && content.uploadedByUid === profile?.uid);
  const audioSummary = describeContentAudio(content, activeEpisode, effectiveProbe);
  const isMultiAudio = audioSummary.isMultiAudio;
  const resolvedStreamUrl =
    (effectiveProbe && 'directUrl' in effectiveProbe && effectiveProbe.directUrl) ||
    activeEpisode?.streamUrl ||
    content.streamUrl;

  const handlePosterPlay = () => {
    requestPlay(content, (_chosen, chosenEp) => startBrowserLandscape(content, chosenEp), {
      episode: activeEpisode,
    });
  };

  const handleOpenVlc = (epOverride?: SeriesEpisode) => {
    void launchVlc(content, epOverride ?? activeEpisode);
  };

  const handleCopyStreamUrl = async () => {
    try {
      await navigator.clipboard.writeText(resolvedStreamUrl);
      toast.success('Direct stream URL copied — ready for VLC Network Stream');
    } catch {
      toast.error('Unable to copy stream URL');
    }
  };

  const playerModes: Array<{ value: PlaybackMode; label: string }> = [
    { value: 'ask', label: 'Always Ask' },
    { value: 'browser', label: 'Browser' },
    { value: 'vlc', label: 'VLC' },
  ];

  const displayedSeason = seasons[browseSeasonIdx] ?? seasons[0];
  const isSeries = content.type === 'series';

  return (
    <main className="min-h-screen pt-20 pb-20">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-10 space-y-8">
        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-white transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Catalog
        </button>

        {/* Active Video Player OR Poster Preview */}
        {playerActive ? (
          <div>
            <VideoPlayer
              ref={playerRef}
              content={content}
              episode={activeEpisode}
              seasonNumber={activeSeason?.seasonNumber ?? 1}
              nextEpisode={nextEpisode}
              onSelectEpisode={(nextEp) => startBrowserLandscape(content, nextEp)}
              autoPlay
              autoLandscape={autoLandscape}
              preloadedProbe={effectiveProbe}
              probingExternal={effectiveProbing}
              onOpenVlc={() => handleOpenVlc(activeEpisode)}
              onPlaybackStart={() => {
                // View tracked on play start
              }}
            />
          </div>
        ) : (
          <div className="relative aspect-video max-h-[78dvh] rounded-2xl overflow-hidden border border-zinc-800 bg-zinc-950 shadow-2xl">
            <MediaThumbnail
              src={content.thumbnailUrl}
              alt={content.title}
              title={content.title}
              year={content.year}
              mediaType={content.type}
              language={content.language}
            />
            <div className="absolute inset-0 bg-linear-to-t from-black/90 via-black/40 to-black/25 flex flex-col items-center justify-center gap-3 p-4">
              <button
                type="button"
                onClick={handlePosterPlay}
                aria-label={`Play ${content.title}`}
                className="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-[#E50914] hover:bg-[#c80812] text-white flex items-center justify-center shadow-2xl transition-transform hover:scale-105 cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-white/60"
              >
                <Play className="w-7 h-7 sm:w-8 sm:h-8 fill-white ml-1" />
              </button>
              {isSeries && activeEpisode && activeSeason && (
                <p className="text-xs sm:text-sm font-medium text-zinc-100 bg-black/75 px-3 py-1 rounded-md border border-zinc-800">
                  S{activeSeason.seasonNumber} · E{activeEpisode.episodeNumber} — {activeEpisode.title} ({activeEpisode.duration})
                </p>
              )}
            </div>
          </div>
        )}

        {/* Metadata & Actions */}
        <section className="grid grid-cols-1 lg:grid-cols-3 gap-8 items-start border-b border-zinc-800/80 pb-10">
          <div className="lg:col-span-2 space-y-4">
            <div className="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm text-zinc-300">
              <span className={`font-semibold ${isSeries ? 'text-amber-400' : 'text-white'}`}>
                {isSeries ? 'Series' : 'Movie'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">{content.year}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-amber-400 font-mono-tabular font-semibold">
                <Star className="w-3.5 h-3.5 fill-amber-400" />
                IMDb {content.imdb.toFixed(1)}
              </span>
              <span aria-hidden="true">·</span>
              <span>{isSeries ? summarizeSeriesDuration(seasons) : content.duration}</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => onNavigate(`/search?industry=${encodeURIComponent(content.industry)}`)}
                className="text-zinc-200 hover:text-white underline decoration-zinc-600 underline-offset-4 cursor-pointer"
              >
                {content.industry}
              </button>
              <span aria-hidden="true">·</span>
              <span>{content.language}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 font-mono-tabular text-zinc-400">
                <Eye className="w-3.5 h-3.5" />
                {content.views.toLocaleString()} views
              </span>
              {content.uploadSource === 'community' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs font-medium">
                    Community{content.uploadedByName ? ` · ${content.uploadedByName}` : ''}
                  </span>
                </>
              )}
            </div>

            <h1 className="font-display text-3xl sm:text-4xl font-bold text-white tracking-tight text-balance">
              {content.title}
            </h1>

            {isSeries && activeEpisode && activeSeason && (
              <p className="text-xs sm:text-sm font-medium text-amber-300">
                Selected Episode: Season {activeSeason.seasonNumber} · Episode {activeEpisode.episodeNumber} — {activeEpisode.title} ({activeEpisode.duration})
              </p>
            )}

            <p className="text-sm sm:text-base text-zinc-300 leading-relaxed max-w-2xl">
              {content.description}
            </p>

            {/* Interactive genre links */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {content.genre.map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => onNavigate(`/search?genre=${encodeURIComponent(g)}`)}
                  className="px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium text-zinc-300 hover:text-white transition-colors cursor-pointer"
                >
                  {g}
                </button>
              ))}
            </div>
          </div>

          {/* Primary Actions Panel */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-3">
            <button
              type="button"
              onClick={() => startBrowserLandscape(content, activeEpisode)}
              className="w-full min-h-11.5 py-3 px-4 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Play className="w-4 h-4 fill-white" />
              {activeEpisode
                ? `Play S${activeSeason?.seasonNumber ?? 1} E${activeEpisode.episodeNumber} in Browser`
                : playerActive
                  ? 'Landscape Fullscreen'
                  : 'Play in Browser (Landscape)'}
            </button>

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => handleOpenVlc(activeEpisode)}
                className="col-span-2 min-h-11 py-2.5 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <ExternalLink className="w-4 h-4" />
                {probingStream && !effectiveProbe
                  ? 'Preparing VLC...'
                  : activeEpisode
                    ? `Ep ${activeEpisode.episodeNumber} in VLC`
                    : 'Open in VLC'}
              </button>
              <button
                type="button"
                onClick={() => void handleCopyStreamUrl()}
                aria-label="Copy stream URL"
                className="min-h-11 py-2.5 px-3 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy
              </button>
            </div>

            {effectiveProbe?.kind !== 'embed' &&
              effectiveProbe?.kind !== 'hls' &&
              !/\.m3u8(\?|$)|youtube\.com|youtu\.be|vimeo\.com/i.test(resolvedStreamUrl) && (
                <a
                  href={`/api/download/${encodeURIComponent(content.id)}${
                    activeEpisode ? `?ep=${encodeURIComponent(activeEpisode.id)}` : ''
                  }`}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full min-h-11 py-2.5 px-4 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-sm font-medium flex items-center justify-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <Download className="w-4 h-4 text-emerald-400" />
                  {activeEpisode
                    ? `Download Ep ${activeEpisode.episodeNumber} Direct`
                    : 'Download Movie Direct'}
                </a>
              )}

            {isMultiAudio ? (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 leading-relaxed space-y-0.5">
                <p className="font-semibold text-amber-300">
                  Multi-Language Audio ({audioSummary.languagesSummary})
                </p>
                <p>
                  Please watch in <span className="font-semibold text-white">VLC Player</span> to switch audio languages &amp; subtitles.
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-300 flex items-center justify-between gap-2">
                <span>
                  Single Audio: <span className="font-semibold text-white">{audioSummary.languagesSummary}</span>
                </span>
                <span className="text-[11px] text-emerald-400 font-medium shrink-0">
                  Browser &amp; VLC
                </span>
              </div>
            )}

            <button
              type="button"
              onClick={() => void toggleStorageItem(content.id)}
              className="w-full min-h-11 py-2.5 px-4 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              {inMyStorage ? (
                <>
                  <Cloud className="w-4 h-4 text-emerald-400" />
                  Saved in My 15 PB Storage
                </>
              ) : (
                <>
                  <Cloud className="w-4 h-4 text-zinc-300" />
                  Save to My 15 PB Storage
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => void toggleWatchlist(content.id)}
              className="w-full min-h-11 py-2.5 px-4 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-200 text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              {inWatchlist ? (
                <>
                  <Check className="w-4 h-4 text-emerald-400" />
                  In My List
                </>
              ) : (
                <>
                  <Plus className="w-4 h-4" />
                  Add to My List
                </>
              )}
            </button>

            <div className="pt-2 border-t border-zinc-800/80 space-y-2">
              <p className="text-xs font-medium text-zinc-400">Default Player Mode</p>
              <div
                className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-zinc-950 border border-zinc-800"
                role="group"
                aria-label="Default video player preference"
              >
                {playerModes.map((mode) => (
                  <button
                    key={mode.value}
                    type="button"
                    onClick={() => setPlaybackMode(mode.value, true)}
                    className={`min-h-9 px-2 py-1 rounded-md text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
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

            <p className="text-xs text-zinc-500 pt-1">
              Format:{' '}
              {effectiveProbe?.kind === 'hls' || /\.m3u8(\?.*)?$/i.test(resolvedStreamUrl)
                ? 'Adaptive HLS (.m3u8)'
                : 'Direct MP4 Stream'}
            </p>
          </div>
        </section>

        {/* Seasons & Episodes Section for Series */}
        {isSeries && seasons.length > 0 && (
          <section className="space-y-5 border-b border-zinc-800/80 pb-10" aria-label="Seasons and episodes">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Layers className="w-5 h-5 text-amber-400 shrink-0" />
                <h2 className="font-display text-xl sm:text-2xl font-bold text-white">
                  Episodes
                </h2>
                <span className="text-xs sm:text-sm text-zinc-400 font-mono-tabular">
                  {summarizeSeriesDuration(seasons)}
                </span>
              </div>

              {/* Season Tabs */}
              <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
                {seasons.map((season, sIdx) => (
                  <button
                    key={season.seasonNumber}
                    type="button"
                    onClick={() => setBrowseSeasonIdx(sIdx)}
                    className={`min-h-10 px-3.5 py-2 rounded-lg text-xs sm:text-sm font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      sIdx === browseSeasonIdx
                        ? 'bg-[#E50914] border-[#E50914] text-white font-semibold'
                        : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:text-white hover:border-zinc-700'
                    }`}
                  >
                    {season.title || `Season ${season.seasonNumber}`} ({season.episodes.length})
                  </button>
                ))}
              </div>
            </div>

            {displayedSeason && (
              <div className="space-y-2.5">
                {displayedSeason.episodes.map((ep) => {
                  const isCurrent = activeEpisode?.id === ep.id;
                  return (
                    <div
                      key={ep.id}
                      className={`rounded-xl border p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                        isCurrent
                          ? 'bg-zinc-900 border-[#E50914]/80'
                          : 'bg-zinc-900/40 border-zinc-800/80 hover:bg-zinc-900/75'
                      }`}
                    >
                      <div className="flex items-center gap-3.5 min-w-0">
                        <div
                          className={`w-10 h-10 rounded-lg flex items-center justify-center text-sm font-bold font-mono-tabular shrink-0 ${
                            isCurrent
                              ? 'bg-[#E50914] text-white'
                              : 'bg-zinc-950 border border-zinc-800 text-zinc-300'
                          }`}
                        >
                          {String(ep.episodeNumber).padStart(2, '0')}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm sm:text-base font-semibold text-white truncate">
                              {ep.title}
                            </h3>
                            {isCurrent && (
                              <span className="text-xs font-semibold text-[#E50914]">
                                · Selected
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-zinc-400 flex items-center gap-2 mt-0.5 font-mono-tabular">
                            <span>Season {displayedSeason.seasonNumber}</span>
                            <span aria-hidden="true">·</span>
                            <span className="inline-flex items-center gap-1 text-zinc-300">
                              <Clock className="w-3 h-3 text-amber-400" />
                              {ep.duration}
                            </span>
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => startBrowserLandscape(content, ep)}
                          className="flex-1 sm:flex-none min-h-10.5 px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <Play className="w-3.5 h-3.5 fill-white" />
                          Play Browser
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedEpId(ep.id);
                            handleOpenVlc(ep);
                          }}
                          className="min-h-10.5 px-3.5 py-2 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs sm:text-sm font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <ExternalLink className="w-3.5 h-3.5 text-amber-400" />
                          VLC
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {related.length > 0 && (
          <ContentRow
            title="More Like This"
            items={related}
            onSelect={(id) => {
              const target = items.find((i) => i.id === id);
              if (!target) {
                onNavigate(`/watch/${id}`);
                return;
              }
              requestPlay(
                target,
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
          />
        )}
      </div>
    </main>
  );
}

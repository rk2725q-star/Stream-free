import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Clock,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Star,
  Wrench,
} from 'lucide-react';
import { toast } from 'sonner';
import { ContentRow } from '../components/ContentRow';
import { MediaThumbnail } from '../components/MediaThumbnail';
import { VideoPlayer, type VideoPlayerHandle } from '../components/VideoPlayer';
import { useAuth } from '../context/AuthContext';
import { useCatalog } from '../context/CatalogContext';
import {
  describeContentAudio,
  readStoredUserMirror,
  usePlayback,
  writeStoredUserMirror,
} from '../context/PlaybackContext';
import { enterBrowserFullscreenLandscape } from '../lib/fullscreen';
import { formatBytesCompact, summarizeSeriesDuration } from '../lib/validation';
import type { PlaybackMode, SeriesEpisode, StreamProbeResult } from '../types/streamvault';

interface WatchPageProps {
  contentId: string;
  queryString?: string;
  onNavigate: (path: string) => void;
}

export function WatchPage({ contentId, queryString = '', onNavigate }: WatchPageProps) {
  const { items, loading, recordPlayView } = useCatalog();
  const { user, profile, privateStorageItems, openAuthModal, toggleWatchlist, toggleStorageItem } = useAuth();
  const {
    playbackMode,
    setPlaybackMode,
    getCachedProbe,
    prefetchProbe,
    clearProbeCacheForContent,
    launchVlc,
    requestPlay,
  } = usePlayback();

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
  const [activeMirrorId, setActiveMirrorId] = useState<string | null>(() =>
    readStoredUserMirror(contentId),
  );
  const [reportingDead, setReportingDead] = useState(false);
  const [repairOpen, setRepairOpen] = useState(false);
  const [repairInput, setRepairInput] = useState('');
  const [repairBusy, setRepairBusy] = useState(false);
  const [reportNotice, setReportNotice] = useState<string | null>(null);
  const [downloadingTorrentBusy, setDownloadingTorrentBusy] = useState(false);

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
    setActiveMirrorId(readStoredUserMirror(contentId));
    setReportNotice(null);
    setRepairOpen(false);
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
    (activeMirrorId && content.backupSources?.find((b) => b.id === activeMirrorId)?.streamUrl) ||
    activeEpisode?.streamUrl ||
    content.streamUrl;

  const activeMirrorObj = activeMirrorId
    ? content.backupSources?.find((b) => b.id === activeMirrorId) ?? null
    : null;

  const switchUserMirror = async (mirrorId: string | null) => {
    writeStoredUserMirror(content.id, mirrorId);
    setActiveMirrorId(mirrorId);
    clearProbeCacheForContent(content.id);
    setProbingStream(true);
    try {
      const fresh = await prefetchProbe(content, activeEpisode);
      setStreamProbe(fresh);
    } finally {
      setProbingStream(false);
    }
  };

  const handleReportDeadOrSwitch = async () => {
    setReportingDead(true);
    try {
      const res = await fetch(`/api/catalog/${encodeURIComponent(content.id)}/report-dead`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ episodeId: activeEpisode?.id }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        scope?: 'global_promoted' | 'global_renewed' | 'user_only';
        activeMirrorId?: string | null;
        message?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Could not check stream link.');
      if (data.scope === 'user_only' && data.activeMirrorId) {
        await switchUserMirror(data.activeMirrorId);
        setReportNotice(data.message || 'Switched to backup mirror just for you.');
        toast.info('Switched to Backup Mirror only for your player (Undo anytime).');
      } else if (data.scope === 'global_renewed' || data.scope === 'global_promoted') {
        await switchUserMirror(null);
        setReportNotice(data.message || 'Expired link renewed / upgraded.');
        toast.success(data.message || 'Link repaired automatically!');
      } else {
        setReportNotice(data.message || 'No backup mirror found — paste a replacement URL/magnet below.');
        setRepairOpen(true);
        toast.info(data.message || 'No backup mirror available yet — you can paste a new link below.');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to check link health.');
    } finally {
      setReportingDead(false);
    }
  };

  const handleRepairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      openAuthModal('user');
      return;
    }
    if (!repairInput.trim()) return;
    setRepairBusy(true);
    try {
      const res = await fetch(`/api/catalog/${encodeURIComponent(content.id)}/repair`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ urlOrMagnet: repairInput.trim() }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        scope?: 'global_repaired' | 'user_only';
        mirrorId?: string | null;
        message?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Could not apply replacement link.');
      setRepairInput('');
      setRepairOpen(false);
      await switchUserMirror(data.scope === 'user_only' ? data.mirrorId || null : null);
      setReportNotice(data.message || 'Replacement mirror active.');
      toast.success(data.message || 'Replacement stream active!');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Repair failed.');
    } finally {
      setRepairBusy(false);
    }
  };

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
                  href={`/api/download/${encodeURIComponent(content.id)}${(() => {
                    const p = new URLSearchParams();
                    if (activeEpisode) p.set('ep', activeEpisode.id);
                    if (activeMirrorId) p.set('mirror', activeMirrorId);
                    const q = p.toString();
                    return q ? `?${q}` : '';
                  })()}`}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => {
                    const isTorrentLike =
                      effectiveProbe?.kind === 'torrent_buffering' ||
                      effectiveProbe?.kind === 'torrent_engine_unconfigured' ||
                      /^magnet:/i.test(resolvedStreamUrl) ||
                      /\.torrent(\?|$)|attachment\.php/i.test(resolvedStreamUrl);
                    if (!isTorrentLike) return;
                    e.preventDefault();
                    if (effectiveProbe?.kind === 'torrent_engine_unconfigured') {
                      startBrowserLandscape();
                      toast.info('Connect your Custom Torrent Engine in Admin Console, or upload/import via Telegram Vault.');
                      return;
                    }
                    if (downloadingTorrentBusy) return;
                    const p = new URLSearchParams();
                    if (activeEpisode) p.set('ep', activeEpisode.id);
                    if (activeMirrorId) p.set('mirror', activeMirrorId);
                    const q = p.toString();
                    const downloadHref = `/api/download/${encodeURIComponent(content.id)}${q ? `?${q}` : ''}`;
                    void (async () => {
                      setDownloadingTorrentBusy(true);
                      const toastId = toast.loading('Preparing Torrent Engine download...');
                      try {
                        for (let attempt = 0; attempt < 20; attempt++) {
                          const qs = new URLSearchParams({ contentId: content.id });
                          if (activeEpisode) qs.set('ep', activeEpisode.id);
                          if (effectiveProbe?.kind === 'torrent_buffering') {
                            if (effectiveProbe.infoHash) qs.set('infoHash', effectiveProbe.infoHash);
                            if (typeof effectiveProbe.fileIdx === 'number') {
                              qs.set('fileIdx', String(effectiveProbe.fileIdx));
                            }
                            if (effectiveProbe.targetName) qs.set('targetName', effectiveProbe.targetName);
                          }
                          const res = await fetch(`/api/torrent/status?${qs.toString()}`, {
                            credentials: 'include',
                          });
                          const statusData = (await res.json()) as {
                            status?: string;
                            progress?: number;
                            streamUrl?: string;
                            message?: string;
                          };
                          if (statusData.status === 'ready' && statusData.streamUrl) {
                            clearProbeCacheForContent(content.id);
                            setStreamProbe({
                              kind: /\.m3u8(\?|$)/i.test(statusData.streamUrl) ? 'hls' : 'video',
                              directUrl: statusData.streamUrl,
                              proxyUrl: `/api/stream-proxy/${encodeURIComponent(content.id)}${q ? `?${q}` : ''}`,
                            });
                            toast.success('Download ready — starting now!', { id: toastId });
                            window.open(downloadHref, '_blank', 'noopener,noreferrer');
                            return;
                          }
                          if (statusData.status === 'unconfigured') {
                            toast.error('Custom Torrent Engine is not linked yet.', {
                              id: toastId,
                            });
                            startBrowserLandscape();
                            return;
                          }
                          if (statusData.status === 'error') {
                            toast.error(statusData.message || 'Torrent Engine buffering failed.', {
                              id: toastId,
                            });
                            return;
                          }
                          const pct =
                            typeof statusData.progress === 'number'
                              ? ` (${Math.round(statusData.progress)}%)`
                              : '';
                          toast.loading(`Buffering torrent in Engine${pct}...`, { id: toastId });
                          await new Promise((r) => setTimeout(r, 2500));
                        }
                        toast.info('Still buffering in Torrent Engine — try Download again shortly.', {
                          id: toastId,
                        });
                      } finally {
                        setDownloadingTorrentBusy(false);
                      }
                    })();
                  }}
                  className="w-full min-h-11 py-2.5 px-4 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-sm font-medium flex items-center justify-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  {downloadingTorrentBusy ? (
                    <Loader2 className="w-4 h-4 text-emerald-400 animate-spin" />
                  ) : (
                    <Download className="w-4 h-4 text-emerald-400" />
                  )}
                  {downloadingTorrentBusy
                    ? 'Preparing Torrent Download...'
                    : activeEpisode
                      ? `Download Ep ${activeEpisode.episodeNumber} Direct`
                      : 'Download Movie Direct'}
                </a>
              )}

            {/* User-Scoped Mirror Failover, Undo & Dead-Link Repair */}
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/75 p-3 space-y-2.5">
              {activeMirrorId ? (
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2 text-xs text-amber-200">
                    <span className="font-medium">
                      Using Backup Mirror Only For You
                      {activeMirrorObj?.quality ? ` (${activeMirrorObj.quality}` : ''}
                      {activeMirrorObj?.sizeBytes
                        ? ` · ${formatBytesCompact(activeMirrorObj.sizeBytes)})`
                        : activeMirrorObj?.quality
                          ? ')'
                          : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void switchUserMirror(null);
                        setReportNotice(null);
                        toast.success('Switched back to Original primary stream');
                      }}
                      className="px-2.5 py-1 rounded-md bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-[11px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Undo
                    </button>
                  </div>
                  <p className="text-[11px] text-zinc-400">
                    Other viewers stay on the original link unless it fails health verification.
                  </p>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={reportingDead}
                    onClick={() => void handleReportDeadOrSwitch()}
                    className="min-h-9 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {reportingDead ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-400" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                    )}
                    {reportingDead
                      ? 'Checking Link...'
                      : content.backupSources && content.backupSources.length > 0
                        ? `Not Playing? Switch Mirror (${content.backupSources.length})`
                        : 'Link Expired / Not Playing?'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setRepairOpen((v) => !v)}
                    className="text-[11px] text-zinc-400 hover:text-zinc-200 underline underline-offset-4 cursor-pointer inline-flex items-center gap-1"
                  >
                    <Wrench className="w-3 h-3" />
                    {repairOpen ? 'Hide Repair' : 'Fix / Replace URL'}
                  </button>
                </div>
              )}

              {content.backupSources && content.backupSources.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-zinc-900">
                  <button
                    type="button"
                    onClick={() => void switchUserMirror(null)}
                    className={`px-2 py-0.5 rounded text-[10px] border cursor-pointer ${
                      !activeMirrorId
                        ? 'bg-[#E50914]/20 border-[#E50914] text-white font-semibold'
                        : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-white'
                    }`}
                  >
                    Original ({content.quality || 'HD'})
                  </button>
                  {content.backupSources.map((b, idx) => {
                    const sizeLbl = formatBytesCompact(b.sizeBytes);
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => void switchUserMirror(b.id)}
                        className={`px-2 py-0.5 rounded text-[10px] border cursor-pointer ${
                          activeMirrorId === b.id
                            ? 'bg-emerald-500/20 border-emerald-500 text-emerald-200 font-semibold'
                            : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-white'
                        }`}
                      >
                        Backup {idx + 1} · {b.quality || 'HD'}
                        {sizeLbl ? ` (${sizeLbl})` : ''}
                      </button>
                    );
                  })}
                </div>
              )}

              {reportNotice && (
                <p className="text-[11px] text-zinc-300 leading-relaxed">{reportNotice}</p>
              )}

              {repairOpen && (
                <form onSubmit={handleRepairSubmit} className="space-y-2 pt-1.5 border-t border-zinc-900">
                  <p className="text-[11px] text-zinc-400">
                    Paste a fresh stream URL or magnet:? link. If the main link is still working for others, it activates only for you cleanly.
                  </p>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      required
                      value={repairInput}
                      onChange={(e) => setRepairInput(e.target.value)}
                      placeholder="https://... or magnet:?xt=urn:btih:..."
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                    />
                    <button
                      type="submit"
                      disabled={repairBusy}
                      className="min-h-8 px-3 py-1.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] disabled:opacity-50 text-white text-xs font-semibold cursor-pointer shrink-0"
                    >
                      {repairBusy ? 'Checking...' : 'Apply'}
                    </button>
                  </div>
                </form>
              )}
            </div>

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

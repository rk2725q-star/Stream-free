import { useEffect, useMemo, useState } from 'react';
import {
  Clock,
  Copy,
  Download,
  ExternalLink,
  Info,
  Laptop,
  Loader2,
  MonitorPlay,
  Play,
  QrCode,
  Tv,
  X,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import QRCode from 'qrcode';
import { toast } from 'sonner';
import {
  buildServerPlaylistUrl,
  buildVlcLaunchUri,
  describeContentAudio,
  downloadVlcPlaylistFile,
  resolveDefaultEpisode,
  usePlayback,
} from '../context/PlaybackContext';
import { enterBrowserFullscreenLandscape } from '../lib/fullscreen';
import { summarizeSeriesDuration } from '../lib/validation';
import type { PlaybackMode, SeriesEpisode } from '../types/streamvault';
import { MediaThumbnail } from './MediaThumbnail';

export function PlayerChoiceModal() {
  const {
    playbackMode,
    setPlaybackMode,
    choiceRequest,
    closeChoiceModal,
    pendingVlcPrompt,
    dismissVlcPrompt,
    getCachedProbe,
    prefetchProbe,
    launchVlc,
    downloadContent,
  } = usePlayback();

  const [preparingVlc, setPreparingVlc] = useState(false);
  const [selectedSeasonIdx, setSelectedSeasonIdx] = useState(0);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>('');
  const [showQr, setShowQr] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');

  const seasons = useMemo(() => {
    if (!choiceRequest || choiceRequest.content.type !== 'series') return [];
    return choiceRequest.content.seasons ?? [];
  }, [choiceRequest]);

  // Initialize selected season and episode when modal opens
  useEffect(() => {
    if (!choiceRequest) return;
    if (choiceRequest.content.type === 'series' && seasons.length > 0) {
      const targetEp = resolveDefaultEpisode(choiceRequest.content, choiceRequest.episode);
      if (targetEp) {
        const sIdx = seasons.findIndex((s) => s.episodes.some((e) => e.id === targetEp.id));
        setSelectedSeasonIdx(sIdx >= 0 ? sIdx : 0);
        setSelectedEpisodeId(targetEp.id);
        return;
      }
      setSelectedSeasonIdx(0);
      setSelectedEpisodeId(seasons[0]?.episodes[0]?.id ?? '');
    } else {
      setSelectedSeasonIdx(0);
      setSelectedEpisodeId('');
    }
  }, [choiceRequest, seasons]);

  const activeSeason = seasons[selectedSeasonIdx] ?? seasons[0];

  const selectedEpisode: SeriesEpisode | undefined = useMemo(() => {
    if (!choiceRequest || seasons.length === 0) return choiceRequest?.episode;
    for (const season of seasons) {
      const match = season.episodes.find((ep) => ep.id === selectedEpisodeId);
      if (match) return match;
    }
    return seasons[0]?.episodes[0];
  }, [choiceRequest, seasons, selectedEpisodeId]);

  useEffect(() => {
    if (!choiceRequest) return;
    let active = true;
    const cached = getCachedProbe(choiceRequest.content, selectedEpisode);
    if (cached) {
      setPreparingVlc(false);
      return;
    }
    setPreparingVlc(true);
    void prefetchProbe(choiceRequest.content, selectedEpisode).finally(() => {
      if (active) setPreparingVlc(false);
    });
    return () => {
      active = false;
    };
  }, [choiceRequest, getCachedProbe, prefetchProbe, selectedEpisode]);

  useEffect(() => {
    setShowQr(false);
    setQrDataUrl('');
  }, [pendingVlcPrompt]);

  useEffect(() => {
    if (!showQr || !pendingVlcPrompt) return;
    let active = true;
    const qrTarget =
      buildServerPlaylistUrl(pendingVlcPrompt.contentId, pendingVlcPrompt.episodeId) ||
      pendingVlcPrompt.directUrl;
    void QRCode.toDataURL(qrTarget, { width: 180, margin: 1 })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [showQr, pendingVlcPrompt]);

  useEffect(() => {
    if (!choiceRequest && !pendingVlcPrompt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (choiceRequest) closeChoiceModal();
        if (pendingVlcPrompt) dismissVlcPrompt();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [choiceRequest, closeChoiceModal, dismissVlcPrompt, pendingVlcPrompt]);

  const modeOptions: Array<{ value: PlaybackMode; label: string }> = [
    { value: 'ask', label: 'Always Ask' },
    { value: 'browser', label: 'Always Browser' },
    { value: 'vlc', label: 'Always VLC' },
  ];

  const audioSummary = useMemo(() => {
    if (!choiceRequest) return null;
    const cachedProbe = getCachedProbe(choiceRequest.content, selectedEpisode);
    return describeContentAudio(choiceRequest.content, selectedEpisode, cachedProbe);
  }, [choiceRequest, getCachedProbe, selectedEpisode]);
  const isMultiAudio = audioSummary?.isMultiAudio ?? false;

  const handleChooseBrowser = () => {
    if (!choiceRequest) return;
    const req = choiceRequest;
    const ep = selectedEpisode;
    void enterBrowserFullscreenLandscape();
    closeChoiceModal();
    req.onOpenBrowser(req.content, ep);
  };

  const handleChooseVlc = () => {
    if (!choiceRequest) return;
    const item = choiceRequest.content;
    const ep = selectedEpisode;
    closeChoiceModal();
    void launchVlc(item, ep);
  };

  const handleViewDetails = () => {
    if (!choiceRequest?.onViewDetails) return;
    const req = choiceRequest;
    const ep = selectedEpisode;
    closeChoiceModal();
    req.onViewDetails?.(req.content, ep);
  };

  return (
    <>
      <AnimatePresence>
        {choiceRequest && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
            onClick={closeChoiceModal}
          >
            <motion.div
              initial={{ opacity: 0, y: 24, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 20, scale: 0.98 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              role="dialog"
              aria-modal="true"
              aria-labelledby="player-choice-title"
              className="w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl border border-zinc-800 bg-zinc-950 p-5 sm:p-6 shadow-2xl space-y-5 max-h-[90dvh] overflow-y-auto"
            >
              <div className="w-10 h-1 rounded-full bg-zinc-700 mx-auto sm:hidden" aria-hidden="true" />

              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3.5 min-w-0">
                  <div className="w-20 aspect-video rounded-lg overflow-hidden border border-zinc-800 bg-zinc-900 shrink-0">
                    <MediaThumbnail
                      src={choiceRequest.content.thumbnailUrl}
                      alt={choiceRequest.content.title}
                      title={choiceRequest.content.title}
                      year={choiceRequest.content.year}
                      mediaType={choiceRequest.content.type}
                      language={choiceRequest.content.language}
                      variant="compact"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-zinc-400">
                      {choiceRequest.content.type === 'series' ? (
                        <>
                          <span className="text-amber-400 font-semibold">Series</span>
                          {' · '}
                          {summarizeSeriesDuration(seasons)}
                        </>
                      ) : (
                        <>
                          <span className="text-zinc-200 font-semibold">Movie</span>
                          {' · '}
                          {choiceRequest.content.duration}
                        </>
                      )}
                    </p>
                    <h2
                      id="player-choice-title"
                      className="font-display text-lg sm:text-xl font-bold text-white truncate"
                    >
                      {choiceRequest.content.title}
                    </h2>
                    <p className="text-xs text-zinc-400 truncate mt-0.5">
                      {choiceRequest.content.year} · {choiceRequest.content.industry} ·{' '}
                      <span className={isMultiAudio ? 'text-amber-300 font-medium' : 'text-zinc-200 font-medium'}>
                        {choiceRequest.content.language}
                      </span>
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={closeChoiceModal}
                  aria-label="Close player selector"
                  className="min-w-[40px] min-h-[40px] rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-900 flex items-center justify-center shrink-0 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Season & Episode Picker for Series */}
              {choiceRequest.content.type === 'series' && seasons.length > 0 && activeSeason && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-zinc-200">
                      Select Episode to Watch
                    </span>
                    {selectedEpisode && (
                      <span className="text-xs font-mono-tabular text-amber-400">
                        S{activeSeason.seasonNumber} · E{selectedEpisode.episodeNumber} ({selectedEpisode.duration})
                      </span>
                    )}
                  </div>

                  {seasons.length > 1 && (
                    <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar">
                      {seasons.map((season, sIdx) => (
                        <button
                          key={season.seasonNumber}
                          type="button"
                          onClick={() => {
                            setSelectedSeasonIdx(sIdx);
                            const firstEp = season.episodes[0];
                            if (firstEp) setSelectedEpisodeId(firstEp.id);
                          }}
                          className={`min-h-[34px] px-2.5 py-1 rounded-md text-xs font-medium border whitespace-nowrap shrink-0 cursor-pointer ${
                            sIdx === selectedSeasonIdx
                              ? 'bg-[#E50914] border-[#E50914] text-white'
                              : 'bg-zinc-950 border-zinc-800 text-zinc-300 hover:text-white'
                          }`}
                        >
                          {season.title || `Season ${season.seasonNumber}`}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                    {activeSeason.episodes.map((ep) => {
                      const active = selectedEpisode?.id === ep.id;
                      return (
                        <button
                          key={ep.id}
                          type="button"
                          onClick={() => setSelectedEpisodeId(ep.id)}
                          className={`w-full min-h-[42px] px-3 py-2 rounded-lg border text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            active
                              ? 'bg-zinc-800 border-[#E50914] text-white'
                              : 'bg-zinc-950/70 border-zinc-800/80 text-zinc-300 hover:bg-zinc-900'
                          }`}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <span className="text-xs font-mono-tabular font-semibold text-amber-400 shrink-0">
                              E{ep.episodeNumber}
                            </span>
                            <span className="text-xs font-medium truncate">{ep.title}</span>
                          </div>
                          <span className="inline-flex items-center gap-1 text-[11px] font-mono-tabular text-zinc-400 shrink-0">
                            <Clock className="w-3 h-3" />
                            {ep.duration}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {audioSummary && (
                isMultiAudio ? (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 leading-relaxed space-y-0.5">
                    <p className="font-semibold text-amber-300">
                      Multi-Language Audio · {audioSummary.languagesSummary}
                    </p>
                    <p>
                      Please watch in <span className="font-semibold text-white">VLC Player</span> to switch audio languages &amp; subtitles.
                    </p>
                  </div>
                ) : (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 px-3.5 py-2 text-xs text-zinc-300 flex items-center justify-between gap-2">
                    <span>
                      Audio: <span className="font-semibold text-white">{audioSummary.languagesSummary}</span>{' '}
                      <span className="text-zinc-400">(Single Language)</span>
                    </span>
                    <span className="text-[11px] text-emerald-400 font-medium shrink-0">
                      Browser &amp; VLC
                    </span>
                  </div>
                )
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={handleChooseBrowser}
                  className="min-h-[64px] px-4 py-3.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-left flex items-center gap-3.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <div className="w-10 h-10 rounded-lg bg-black/25 flex items-center justify-center shrink-0">
                    <MonitorPlay className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <span className="block text-sm font-semibold whitespace-nowrap">
                      {selectedEpisode ? `Play Ep ${selectedEpisode.episodeNumber} in Browser` : 'Play in Browser'}
                    </span>
                    <span className="block text-xs text-red-100/90 truncate">
                      Landscape full-screen cover
                    </span>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={handleChooseVlc}
                  className="min-h-[64px] px-4 py-3.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-left flex items-center gap-3.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <div className="w-10 h-10 rounded-lg bg-zinc-800 border border-zinc-700 flex items-center justify-center shrink-0">
                    {preparingVlc ? (
                      <Loader2 className="w-5 h-5 text-amber-400 animate-spin" />
                    ) : (
                      <ExternalLink className="w-5 h-5 text-amber-400" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <span className="block text-sm font-semibold whitespace-nowrap">
                      {selectedEpisode ? `Play Ep ${selectedEpisode.episodeNumber} in VLC` : 'Play in VLC'}
                    </span>
                    <span className="block text-xs text-zinc-400 truncate">
                      {preparingVlc
                        ? 'Resolving direct stream...'
                        : isMultiAudio
                          ? 'Recommended for multi-audio'
                          : 'Direct stream in VLC app'}
                    </span>
                  </div>
                </button>
              </div>

              <div className="pt-2 border-t border-zinc-800/80 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-zinc-400">
                    Default Player Setting
                  </span>
                  <div className="flex items-center gap-3">
                    {!/\.m3u8(\?|$)|youtube\.com|youtu\.be|vimeo\.com/i.test(
                      selectedEpisode?.streamUrl || choiceRequest.content.streamUrl,
                    ) && (
                      <button
                        type="button"
                        onClick={() =>
                          void downloadContent(choiceRequest.content, {
                            episode: selectedEpisode,
                          })
                        }
                        className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 hover:text-emerald-300 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Download
                      </button>
                    )}
                    {choiceRequest.onViewDetails && (
                      <button
                        type="button"
                        onClick={handleViewDetails}
                        className="inline-flex items-center gap-1 text-xs font-medium text-zinc-300 hover:text-white cursor-pointer"
                      >
                        <Info className="w-3.5 h-3.5" />
                        {choiceRequest.content.type === 'series' ? 'All Episodes & Info' : 'Title Info'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-zinc-900 border border-zinc-800">
                  {modeOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setPlaybackMode(opt.value, true)}
                      className={`min-h-[38px] px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                        playbackMode === opt.value
                          ? 'bg-zinc-100 text-zinc-950 font-semibold'
                          : 'text-zinc-400 hover:text-zinc-100'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Reliable Mobile, Laptop & Android TV VLC Launcher Card */}
      <AnimatePresence>
        {pendingVlcPrompt && (() => {
          const vlcInfo = buildVlcLaunchUri(pendingVlcPrompt.directUrl, pendingVlcPrompt.title);
          const isDesktop = vlcInfo.platform === 'desktop';
          const isTv = vlcInfo.platform === 'android_tv';
          const serverPlaylistHref = buildServerPlaylistUrl(
            pendingVlcPrompt.contentId,
            pendingVlcPrompt.episodeId,
          );
          return (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              className="fixed bottom-4 inset-x-4 sm:left-auto sm:right-6 sm:w-md z-50 rounded-2xl border border-zinc-700 bg-zinc-950/95 backdrop-blur-xl p-4 shadow-2xl space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-amber-400 inline-flex items-center gap-1.5">
                    {isTv ? (
                      <Tv className="w-3.5 h-3.5" />
                    ) : isDesktop ? (
                      <Laptop className="w-3.5 h-3.5" />
                    ) : (
                      <ExternalLink className="w-3.5 h-3.5" />
                    )}
                    {vlcInfo.platformLabel} Ready
                  </p>
                  <p className="text-sm font-semibold text-white truncate">
                    {pendingVlcPrompt.title}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={dismissVlcPrompt}
                  aria-label="Dismiss VLC launch prompt"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-900 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!isDesktop ? (
                  <>
                    <a
                      href={vlcInfo.uri}
                      onClick={() => window.setTimeout(dismissVlcPrompt, 350)}
                      className="flex-1 min-h-11 px-4 py-2.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <Play className="w-4 h-4 fill-white" />
                      {isTv ? 'Open VLC (Android TV)' : 'Open VLC'}
                    </a>
                    {vlcInfo.chooserUri && (
                      <a
                        href={vlcInfo.chooserUri}
                        className="min-h-11 px-3 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs font-medium inline-flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        {isTv ? 'TV Player Chooser' : 'Other App'}
                      </a>
                    )}
                    <a
                      href={vlcInfo.altUri}
                      onClick={() => window.setTimeout(dismissVlcPrompt, 350)}
                      className="min-h-11 px-3 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs font-medium inline-flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      vlc://
                    </a>
                    {isTv && (
                      <a
                        href={pendingVlcPrompt.directUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="min-h-11 px-3 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium inline-flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        Direct Link
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        downloadVlcPlaylistFile(
                          pendingVlcPrompt.directUrl,
                          pendingVlcPrompt.title,
                          pendingVlcPrompt.contentId,
                          pendingVlcPrompt.episodeId,
                        );
                        toast.success('.m3u file downloaded — open it with VLC');
                      }}
                      className="min-h-11 px-3 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <Download className="w-3.5 h-3.5" />
                      .m3u
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        downloadVlcPlaylistFile(
                          pendingVlcPrompt.directUrl,
                          pendingVlcPrompt.title,
                          pendingVlcPrompt.contentId,
                          pendingVlcPrompt.episodeId,
                        );
                        toast.success('Playlist .m3u ready — open with VLC!');
                      }}
                      className="flex-1 min-h-11 px-4 py-2.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <Download className="w-4 h-4" />
                      Play .m3u in VLC
                    </button>
                    <a
                      href={vlcInfo.uri}
                      className="min-h-11 px-3.5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs font-medium inline-flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      vlc:// Direct
                    </a>
                  </>
                )}

                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(pendingVlcPrompt.directUrl);
                      toast.success('Stream URL copied — in Laptop VLC press Ctrl+N (Cmd+N on Mac) & paste!');
                    } catch {
                      toast.error('Unable to copy link');
                    }
                  }}
                  className="min-h-11 px-3.5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Copy URL
                </button>

                <button
                  type="button"
                  onClick={() => setShowQr((v) => !v)}
                  aria-label="Show TV and mobile QR code"
                  className={`min-h-11 px-3 py-2.5 rounded-xl border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white ${
                    showQr
                      ? 'bg-zinc-100 border-zinc-100 text-zinc-950 font-semibold'
                      : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200'
                  }`}
                >
                  <QrCode className="w-3.5 h-3.5" />
                  TV QR
                </button>
              </div>

              {isDesktop && (
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  Laptop tip: Click <strong className="text-zinc-200">Play .m3u in VLC</strong> and pick{' '}
                  <span className="text-zinc-200">&ldquo;Always open files of this type&rdquo;</span> in Chrome/Edge for 1-click auto-play, or press <kbd className="px-1 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-200 font-mono">Ctrl+N</kbd> in VLC after Copy URL.
                </p>
              )}

              {isTv && (
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  Android TV tip: Try <strong className="text-zinc-200">Open VLC (Android TV)</strong> first, or{' '}
                  <strong className="text-zinc-200">TV Player Chooser</strong> / <strong className="text-zinc-200">.m3u</strong> if your TV browser blocks deep links.
                </p>
              )}

              {showQr && qrDataUrl && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3 flex items-center gap-3">
                  <img
                    src={qrDataUrl}
                    alt="Scan to open VLC stream on TV or Phone"
                    className="w-24 h-24 rounded-lg bg-white p-1 shrink-0"
                  />
                  <div className="min-w-0 space-y-1 text-xs">
                    <p className="font-semibold text-white">Send to Android TV / Phone VLC</p>
                    <p className="text-[11px] text-zinc-400 leading-relaxed">
                      Scan with your Phone or TV QR app to open the {serverPlaylistHref ? 'VLC .m3u stream' : 'video stream'} directly.
                    </p>
                    {pendingVlcPrompt.proxyUrl && (
                      <button
                        type="button"
                        onClick={() => {
                          downloadVlcPlaylistFile(
                            pendingVlcPrompt.proxyUrl!,
                            pendingVlcPrompt.title,
                            pendingVlcPrompt.contentId,
                            pendingVlcPrompt.episodeId,
                            true,
                          );
                          toast.success('Backup Proxy .m3u downloaded');
                        }}
                        className="text-[11px] text-amber-300 underline cursor-pointer"
                      >
                        Need StreamVault Proxy .m3u? Download Backup
                      </button>
                    )}
                  </div>
                </div>
              )}
            </motion.div>
          );
        })()}
      </AnimatePresence>
    </>
  );
}

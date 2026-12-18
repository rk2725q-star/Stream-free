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
import { useCatalog } from '../context/CatalogContext';
import {
  buildExternalPlayerOptions,
  buildServerPlaylistUrl,
  buildShortTvStreamUrl,
  buildVlcLaunchUri,
  describeContentAudio,
  downloadVlcPlaylistFile,
  downloadWindowsVlcProtocolReg,
  resolveDefaultEpisode,
  usePlayback,
} from '../context/PlaybackContext';
import { enterBrowserFullscreenLandscape } from '../lib/fullscreen';
import { formatTvCodeDisplay } from '../lib/tvCode';
import { summarizeSeriesDuration } from '../lib/validation';
import type { PlaybackMode, SeriesEpisode } from '../types/streamvault';
import { MediaThumbnail } from './MediaThumbnail';

export function PlayerChoiceModal() {
  const { items: catalogItems } = useCatalog();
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
  const [showPhoneQr, setShowPhoneQr] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [hlsTranscodeReady, setHlsTranscodeReady] = useState<boolean | null>(null);

  useEffect(() => {
    if (!choiceRequest) return;
    let cancelled = false;
    fetch('/api/transcode/capabilities', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d: { available?: boolean }) => {
        if (!cancelled) setHlsTranscodeReady(Boolean(d?.available));
      })
      .catch(() => {
        if (!cancelled) setHlsTranscodeReady(false);
      });
    return () => {
      cancelled = true;
    };
  }, [choiceRequest]);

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
    setShowPhoneQr(false);
    setQrDataUrl('');
  }, [pendingVlcPrompt]);

  useEffect(() => {
    if (!showPhoneQr || !pendingVlcPrompt) return;
    let active = true;
    const qrTarget =
      pendingVlcPrompt.shortUrl ||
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
  }, [showPhoneQr, pendingVlcPrompt]);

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
    { value: 'vlc', label: 'Always Player' },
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
                      {choiceRequest.content.type === 'live' ? (
                        <>
                          <span className="text-red-400 font-semibold">Live TV</span>
                          {' · '}
                          {choiceRequest.content.duration || 'LIVE 24/7'}
                        </>
                      ) : choiceRequest.content.type === 'series' ? (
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
                  hlsTranscodeReady ? (
                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200 leading-relaxed space-y-0.5">
                      <p className="font-semibold text-emerald-300">
                        Multi-Language Audio · {audioSummary.languagesSummary}
                      </p>
                      <p>
                        Universal Browser &amp; VLC Ready — Switch audio languages, subtitles &amp; play all formats (MKV / HEVC / AC3 / DTS) directly in Browser or VLC.
                      </p>
                    </div>
                  ) : (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 leading-relaxed space-y-0.5">
                      <p className="font-semibold text-amber-300">
                        Multi-Language Audio · {audioSummary.languagesSummary}
                      </p>
                      <p>
                        Switch compatible MKV/MP4 tracks directly in Browser. For AC3/DTS/10-bit HEVC audio in Browser, run via <span className="font-semibold text-white">Dockerfile / FFmpeg Transcoder</span> or use <span className="font-semibold text-white">VLC</span>.
                      </p>
                    </div>
                  )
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
                      {choiceRequest.content.type === 'live'
                        ? 'Watch Live Fullscreen'
                        : selectedEpisode
                          ? `Play Ep ${selectedEpisode.episodeNumber} in Browser`
                          : 'Play in Browser'}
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
                      {selectedEpisode ? `Play Ep ${selectedEpisode.episodeNumber} in Video Player` : 'Play in Video Player'}
                    </span>
                    <span className="block text-xs text-zinc-400 truncate">
                      {preparingVlc
                        ? 'Resolving direct stream...'
                        : isMultiAudio
                          ? 'Choose VLC, MX, TV or PC Player (5.1/Multi)'
                          : 'Choose VLC, MX, PotPlayer, TV Player'}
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
                    {choiceRequest.content.type !== 'live' &&
                      !/\.m3u8(\?|$)|youtube\.com|youtu\.be|vimeo\.com/i.test(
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
                    {(() => {
                      const tvBadge = buildShortTvStreamUrl(
                        choiceRequest.content.id,
                        choiceRequest.content.title,
                        selectedEpisode?.id,
                        catalogItems,
                      );
                      if (!tvBadge) return null;
                      return (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(tvBadge.shortUrl);
                              toast.success(`Copied ${tvBadge.shortUrl} — ready to paste in VLC or open on TV!`);
                            } catch {
                              toast.info(tvBadge.shortUrl);
                            }
                          }}
                          title={`Copy ${tvBadge.shortUrl}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 font-mono text-[11px] font-semibold text-amber-300 hover:text-white cursor-pointer"
                        >
                          <Tv className="w-3 h-3" />
                          {formatTvCodeDisplay(tvBadge.code)}
                        </button>
                      );
                    })()}
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-zinc-900 border border-zinc-800">
                  {modeOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setPlaybackMode(opt.value, true)}
                      className={`min-h-9.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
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

      {/* Universal Mobile, PC & Smart TV External Video Player Chooser */}
      <AnimatePresence>
        {pendingVlcPrompt && (() => {
          const vlcInfo = buildVlcLaunchUri(pendingVlcPrompt.directUrl, pendingVlcPrompt.title);
          const playerOptions = buildExternalPlayerOptions(pendingVlcPrompt.directUrl, pendingVlcPrompt.title);
          const isDesktop = vlcInfo.platform === 'desktop';
          const isTv = vlcInfo.platform === 'android_tv';
          const computedTv =
            pendingVlcPrompt.tvCode && pendingVlcPrompt.shortUrl
              ? { code: pendingVlcPrompt.tvCode, shortUrl: pendingVlcPrompt.shortUrl }
              : buildShortTvStreamUrl(
                  pendingVlcPrompt.contentId,
                  pendingVlcPrompt.rawTitle || pendingVlcPrompt.title,
                  pendingVlcPrompt.episodeId,
                  catalogItems,
                );
          return (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              className="fixed bottom-4 inset-x-4 sm:left-auto sm:right-6 sm:w-md z-50 rounded-2xl border border-zinc-700 bg-zinc-950/95 backdrop-blur-xl p-4 shadow-2xl space-y-3 max-h-[85dvh] overflow-y-auto"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-xs font-medium text-amber-400 inline-flex items-center gap-1.5">
                      {isTv ? (
                        <Tv className="w-3.5 h-3.5" />
                      ) : isDesktop ? (
                        <Laptop className="w-3.5 h-3.5" />
                      ) : (
                        <ExternalLink className="w-3.5 h-3.5" />
                      )}
                      Detected: {vlcInfo.device.browserName} · {vlcInfo.device.osName}
                    </p>
                    {computedTv && (
                      <span className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 font-mono text-[11px] font-bold text-amber-300">
                        TV: {formatTvCodeDisplay(computedTv.code)}
                      </span>
                    )}
                  </div>
                  <p className="text-sm font-semibold text-white truncate">
                    {pendingVlcPrompt.title}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={dismissVlcPrompt}
                  aria-label="Dismiss video player chooser"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-900 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {!isDesktop ? (
                  <>
                    {vlcInfo.chooserUri && vlcInfo.device.supportsAndroidIntent ? (
                      <a
                        href={vlcInfo.chooserUri}
                        onClick={() => window.setTimeout(dismissVlcPrompt, 450)}
                        className="flex-1 min-h-11 px-4 py-2.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <Play className="w-4 h-4 fill-white" />
                        {isTv ? 'System Video Players (TV Popup)' : 'System Video Players (Popup)'}
                      </a>
                    ) : (
                      <a
                        href={vlcInfo.device.isTizen || vlcInfo.device.isWebOs ? vlcInfo.cleanUrl : vlcInfo.uri}
                        onClick={() => window.setTimeout(dismissVlcPrompt, 450)}
                        className="flex-1 min-h-11 px-4 py-2.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <Play className="w-4 h-4 fill-white" />
                        {vlcInfo.device.isTizen || vlcInfo.device.isWebOs
                          ? 'Launch TV System Player'
                          : 'Open Video Player'}
                      </a>
                    )}
                    {vlcInfo.systemPlayerUri && vlcInfo.device.supportsAndroidIntent && (
                      <a
                        href={vlcInfo.systemPlayerUri}
                        onClick={() => window.setTimeout(dismissVlcPrompt, 450)}
                        className="min-h-11 px-3 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-amber-300 text-xs font-semibold inline-flex items-center gap-1.5"
                      >
                        <Tv className="w-3.5 h-3.5" />
                        {vlcInfo.device.isJioBox ? 'JioPhotos / System' : 'System / Gallery'}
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
                          false,
                          'm3u',
                        );
                        toast.success('.m3u playlist downloaded — open with any player');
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
                          false,
                          'm3u',
                        );
                        toast.success('.m3u ready — opens your PC default or "Open with" video player!');
                      }}
                      className="flex-1 min-h-11 px-4 py-2.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <Play className="w-4 h-4 fill-white" />
                      System / Any PC Player (.m3u)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        downloadVlcPlaylistFile(
                          pendingVlcPrompt.directUrl,
                          pendingVlcPrompt.title,
                          pendingVlcPrompt.contentId,
                          pendingVlcPrompt.episodeId,
                          false,
                          'xspf',
                        );
                        toast.success('VLC (.xspf) playlist ready — open with VLC Player!');
                      }}
                      className="min-h-11 px-3.5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <Download className="w-3.5 h-3.5 text-amber-400" />
                      VLC (.xspf)
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={async () => {
                    const copyTarget = computedTv?.shortUrl || pendingVlcPrompt.directUrl;
                    try {
                      await navigator.clipboard.writeText(copyTarget);
                      toast.success(
                        computedTv
                          ? `Short URL copied (${computedTv.shortUrl}) — paste in any player!`
                          : 'Stream URL copied — paste in any player!',
                      );
                    } catch {
                      toast.error('Unable to copy link');
                    }
                  }}
                  className="min-h-11 px-3.5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <Copy className="w-3.5 h-3.5" />
                  {computedTv ? 'Short Link' : 'Copy URL'}
                </button>

                <button
                  type="button"
                  onClick={() => setShowQr((v) => !v)}
                  aria-label="Show 8-character TV stream code"
                  className={`min-h-11 px-3 py-2.5 rounded-xl border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white ${
                    showQr
                      ? 'bg-zinc-100 border-zinc-100 text-zinc-950 font-semibold'
                      : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200'
                  }`}
                >
                  <Tv className="w-3.5 h-3.5" />
                  TV Code
                </button>
              </div>

              {/* Direct 1-Tap Installed App Launchers Grid */}
              <div className="space-y-1.5 pt-1 border-t border-zinc-800/80">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                  {isTv
                    ? 'TV & System Players (Use "System Popup" above for JioPhotos / native TV apps)'
                    : 'Or Launch Player / System Chooser'}
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                  {playerOptions.map((pl) => (
                    <a
                      key={pl.id}
                      href={pl.href}
                      onClick={() => window.setTimeout(dismissVlcPrompt, 450)}
                      className="rounded-lg border border-zinc-800 bg-zinc-900/90 hover:bg-zinc-800 px-2.5 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                    >
                      <span className="block text-xs font-semibold text-white truncate">{pl.label}</span>
                      <span className="block text-[10px] text-zinc-400 truncate">{pl.subtitle}</span>
                    </a>
                  ))}
                </div>
              </div>

              {isDesktop ? (
                <div className="space-y-1.5 text-[11px] text-zinc-400 leading-relaxed">
                  <p>
                    <strong className="text-zinc-200">PC Fix:</strong> Chrome/Edge won&apos;t open <code className="text-zinc-300">vlc://</code> until enabled once, and Windows maps <code className="text-zinc-300">.m3u</code> to Media Player — use{' '}
                    <strong className="text-zinc-200">Open .xspf in VLC</strong>, press <kbd className="px-1 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-200 font-mono">Ctrl+N</kbd> in VLC with <strong className="text-zinc-200">Short Link</strong>, or install the 1-time helper:
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        downloadWindowsVlcProtocolReg();
                        toast.success('Double-click the .reg file once to enable 1-click vlc:// launches on Windows!');
                      }}
                      className="px-2.5 py-1 rounded-md bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-amber-300 font-medium cursor-pointer"
                    >
                      Enable 1-Click vlc:// (Windows .reg)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        downloadVlcPlaylistFile(
                          pendingVlcPrompt.directUrl,
                          pendingVlcPrompt.title,
                          pendingVlcPrompt.contentId,
                          pendingVlcPrompt.episodeId,
                          false,
                          'm3u',
                        );
                      }}
                      className="text-zinc-400 hover:text-white underline cursor-pointer"
                    >
                      Download .m3u
                    </button>
                  </div>
                </div>
              ) : (
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  <strong className="text-amber-300">No Audio in Mobile VLC?</strong> Tap the Speech-Bubble icon inside VLC → select Audio Track, or in VLC Settings → Audio → change <strong className="text-zinc-200">Audio Output = OpenSL ES</strong> &amp; turn <strong className="text-zinc-200">Passthrough OFF</strong> (for DD+5.1/EAC3).
                </p>
              )}

              {showQr && computedTv && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-3.5 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white inline-flex items-center gap-1.5">
                      <Tv className="w-3.5 h-3.5 text-amber-400" />
                      TV Stream Code (No QR Scan Needed)
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(computedTv.shortUrl);
                          toast.success(`Copied ${computedTv.shortUrl}`);
                        } catch {
                          toast.error('Unable to copy link');
                        }
                      }}
                      className="px-2.5 py-1 rounded-md bg-zinc-950 border border-zinc-700 font-mono text-xs font-bold text-amber-300 hover:text-white cursor-pointer"
                    >
                      Copy URL
                    </button>
                  </div>
                  <p className="font-mono text-xs text-emerald-300 break-all select-all bg-zinc-950/90 border border-zinc-800 rounded-lg px-2.5 py-1.5">
                    {computedTv.shortUrl}
                  </p>
                  <p className="text-[11px] text-zinc-300 leading-relaxed">
                    Paste this full link in <strong className="text-white">VLC / Browser</strong>, or open <code className="text-white font-mono">/tv</code> on TV Browser and type just{' '}
                    <strong className="text-amber-300 font-mono">{computedTv.code}</strong>.
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-zinc-800">
                    <button
                      type="button"
                      onClick={() => setShowPhoneQr((v) => !v)}
                      className="text-[11px] text-zinc-400 hover:text-white inline-flex items-center gap-1 cursor-pointer"
                    >
                      <QrCode className="w-3 h-3" />
                      {showPhoneQr ? 'Hide Phone QR' : 'Show Phone QR'}
                    </button>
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
                            'xspf',
                          );
                          toast.success('Backup Proxy .xspf downloaded');
                        }}
                        className="text-[11px] text-amber-300 underline cursor-pointer"
                      >
                        Backup Proxy .xspf
                      </button>
                    )}
                  </div>
                  {showPhoneQr && qrDataUrl && (
                    <div className="pt-1 flex items-center gap-3">
                      <img
                        src={qrDataUrl}
                        alt="Scan with another phone camera"
                        className="w-20 h-20 rounded-lg bg-white p-1 shrink-0"
                      />
                      <span className="text-[11px] text-zinc-400">
                        Scan with a second phone camera to open this stream directly.
                      </span>
                    </div>
                  )}
                </div>
              )}
            </motion.div>
          );
        })()}
      </AnimatePresence>
    </>
  );
}

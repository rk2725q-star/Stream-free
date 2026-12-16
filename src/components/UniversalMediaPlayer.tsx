import React, { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Captions,
  FastForward,
  Languages,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  RefreshCw,
  Rewind,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { enterBrowserFullscreenLandscape, exitBrowserFullscreen } from '../lib/fullscreen';
import {
  appendTrackQueryParam,
  canBrowserPlayAudioCodec,
  getSafeHlsConfig,
  isConstrainedTvBrowser,
} from '../lib/mediaSupport';
import type { StreamAudioTrack } from '../types/streamvault';

export interface ProbedAudioTrackUi {
  streamIndex: number;
  audioPos: number;
  codec: string;
  channels: number;
  language: string;
  label: string;
  isDefault: boolean;
}

export interface ProbedSubtitleTrackUi {
  streamIndex: number;
  subPos: number;
  codec: string;
  language: string;
  label: string;
  isText: boolean;
}

interface HlsStartResponse {
  ok: boolean;
  available: boolean;
  sessionId?: string;
  masterUrl?: string;
  copyVideo?: boolean;
  useFmp4?: boolean;
  seekSec?: number;
  reason?: string;
  error?: string;
  probe?: {
    durationSec: number;
    videoCodec: string;
    width: number;
    height: number;
    audioTracks: ProbedAudioTrackUi[];
    subtitleTracks: ProbedSubtitleTrackUi[];
  };
}

interface UniversalMediaPlayerProps {
  fileCode: string;
  fileName: string;
  fallbackStreamPath: string;
  isBrowserFriendlyDirect: boolean;
  initialAudioTracks?: StreamAudioTrack[];
  sourceKind?: string;
  torrentStatus?: 'ready' | 'downloading' | 'unconfigured';
  vlcUri?: string;
  playlistUrl?: string;
  tvIntentUri?: string;
  onOpenExternalPlayer?: () => void;
  onHlsAvailabilityChange?: (available: boolean) => void;
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function detectBrowserHevcSupport(): boolean {
  if (typeof MediaSource === 'undefined' || typeof MediaSource.isTypeSupported !== 'function') {
    return false;
  }
  return (
    MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"') ||
    MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"')
  );
}

export function UniversalMediaPlayer({
  fileCode,
  fileName,
  fallbackStreamPath,
  isBrowserFriendlyDirect,
  initialAudioTracks,
  sourceKind,
  torrentStatus,
  vlcUri,
  playlistUrl,
  tvIntentUri,
  onOpenExternalPlayer,
  onHlsAvailabilityChange,
}: UniversalMediaPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const isTvDevice = isConstrainedTvBrowser();
  const pendingResumeRef = useRef<{ time: number; autoPlay: boolean } | null>(null);

  const [mode, setMode] = useState<'loading' | 'hls' | 'direct'>('loading');
  const [hlsAvailable, setHlsAvailable] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [codecBadge, setCodecBadge] = useState('');
  const [tvTapToAttach, setTvTapToAttach] = useState(false);

  // Seek offset when FFmpeg starts at a jumped timestamp (-ss seekSec)
  const [seekOffset, setSeekOffset] = useState(0);
  const [requestedSeek, setRequestedSeek] = useState(0);
  const [totalDuration, setTotalDuration] = useState(0);
  const [localTime, setLocalTime] = useState(0);
  const [bufferedEndLocal, setBufferedEndLocal] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [cinemaFullscreen, setCinemaFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const hideControlsTimerRef = useRef<number | null>(null);

  const [audioTracks, setAudioTracks] = useState<
    Array<{
      id: number;
      label: string;
      lang: string;
      codec?: string;
      browserPlayable?: boolean;
      source: 'hls' | 'native' | 'server';
    }>
  >(() =>
    (initialAudioTracks || []).map((t) => ({
      id: t.trackNumber,
      label: t.label,
      lang: t.language || 'und',
      codec: t.codec,
      browserPlayable: t.browserPlayable ?? canBrowserPlayAudioCodec(t.codec || t.label),
      source: 'server' as const,
    })),
  );
  const [activeAudioId, setActiveAudioId] = useState<number>(() => {
    const def = (initialAudioTracks || []).find((t) => t.isDefault) || initialAudioTracks?.[0];
    return def ? def.trackNumber : 0;
  });
  const [serverTrackNum, setServerTrackNum] = useState<number | null>(null);
  const [subtitleTracks, setSubtitleTracks] = useState<Array<{ id: number; label: string; lang: string }>>([]);
  const [activeSubId, setActiveSubId] = useState<number>(-1);
  const [activeMenu, setActiveMenu] = useState<'none' | 'audio' | 'subs' | 'speed'>('none');

  const cleanupHls = useCallback(() => {
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
  }, []);

  const hevcRetryRef = useRef(false);

  const attachDirectSource = useCallback(
    (trackNum: number | null, resumeTime = 0, shouldPlay = false) => {
      const v = videoRef.current;
      if (!v) return;
      const targetUrl = appendTrackQueryParam(fallbackStreamPath, trackNum);
      pendingResumeRef.current = resumeTime > 0 || shouldPlay ? { time: resumeTime, autoPlay: shouldPlay } : null;
      setTvTapToAttach(false);
      v.src = targetUrl;
      v.muted = false;
      v.load();
    },
    [fallbackStreamPath],
  );

  const switchDirectAudioTrack = useCallback(
    (track: { id: number; label: string; codec?: string; source: 'hls' | 'native' | 'server' }) => {
      const v = videoRef.current;
      if (track.source === 'native' && v) {
        const nativeAud = (
          v as unknown as {
            audioTracks?: { length: number; [k: number]: { enabled: boolean } };
          }
        ).audioTracks;
        if (nativeAud) {
          for (let i = 0; i < nativeAud.length; i += 1) {
            nativeAud[i].enabled = i === track.id;
          }
        }
        setActiveAudioId(track.id);
        setActiveMenu('none');
        return;
      }

      const resumeTime = v?.currentTime || 0;
      const wasPlaying = Boolean(v && !v.paused);
      setActiveAudioId(track.id);
      setServerTrackNum(track.id);
      setActiveMenu('none');
      attachDirectSource(track.id, resumeTime, wasPlaying || resumeTime > 0);
    },
    [attachDirectSource],
  );

  const startSession = useCallback(
    async (seekTargetSec: number, forceDirect = false, allowHevcOverride?: boolean) => {
      cleanupHls();
      setStatusError('');
      setBuffering(true);

      const shouldDeferTvRawAttach =
        isTvDevice && (!isBrowserFriendlyDirect || (sourceKind === 'torrent' && torrentStatus === 'unconfigured'));

      if (forceDirect) {
        setMode('direct');
        setSeekOffset(0);
        setCodecBadge(isBrowserFriendlyDirect ? 'Direct HTML5 Stream' : 'Direct Stream');
        setBuffering(false);
        if (shouldDeferTvRawAttach) {
          setTvTapToAttach(true);
        } else {
          window.requestAnimationFrame(() => attachDirectSource(serverTrackNum));
        }
        return;
      }

      setMode('loading');
      try {
        const allowHevc = allowHevcOverride ?? detectBrowserHevcSupport();
        const hevcSupported = allowHevc ? '1' : '0';
        const qs = new URLSearchParams({
          fileCode,
          hevc: hevcSupported,
          seek: String(Math.max(0, Math.floor(seekTargetSec))),
        });
        const res = await fetch(`/api/hls/start?${qs.toString()}`, { cache: 'no-store' });
        const data = (await res.json()) as HlsStartResponse;

        if (!res.ok || !data.available || !data.ok || !data.masterUrl) {
          setHlsAvailable(Boolean(data.available));
          onHlsAvailabilityChange?.(Boolean(data.available));
          if (data.error && data.available) {
            setStatusError(data.error);
          }
          setMode('direct');
          setSeekOffset(0);
          setCodecBadge(isBrowserFriendlyDirect ? 'Direct HTML5 Stream' : 'Direct Stream');
          setBuffering(false);
          if (shouldDeferTvRawAttach) {
            setTvTapToAttach(true);
          } else {
            window.requestAnimationFrame(() => attachDirectSource(serverTrackNum));
          }
          return;
        }

        setTvTapToAttach(false);
        setHlsAvailable(true);
        onHlsAvailabilityChange?.(true);
        setSeekOffset(data.seekSec || 0);
        if (data.probe?.durationSec && data.probe.durationSec > 0) {
          setTotalDuration(data.probe.durationSec);
        }

        const vCodec = (data.probe?.videoCodec || '').toUpperCase();
        const resTag = data.probe?.height ? `${data.probe.height}p` : '';
        const pipeTag = data.copyVideo ? `${vCodec} Direct Copy` : `${vCodec} -> H.264`;
        setCodecBadge([pipeTag, resTag, 'AAC Multi-Audio'].filter(Boolean).join(' · '));

        if (data.probe?.audioTracks?.length) {
          setAudioTracks(
            data.probe.audioTracks.map((a, idx) => ({
              id: idx,
              label: a.label,
              lang: a.language,
              codec: a.codec,
              browserPlayable: true,
              source: 'hls' as const,
            })),
          );
          setActiveAudioId(0);
        }

        if (data.probe?.subtitleTracks?.length) {
          setSubtitleTracks(
            data.probe.subtitleTracks.map((s, idx) => ({
              id: idx,
              label: s.label,
              lang: s.language,
            })),
          );
          setActiveSubId(-1);
        }

        setMode('hls');

        // Attach after React renders the <video> cleanly in HLS mode
        window.requestAnimationFrame(() => {
          const video = videoRef.current;
          if (!video || !data.masterUrl) return;

          if (Hls.isSupported()) {
            const hls = new Hls(getSafeHlsConfig());
            hlsRef.current = hls;

            const syncTracks = () => {
              if (hls.audioTracks && hls.audioTracks.length > 0) {
                setAudioTracks(
                  hls.audioTracks.map((t, i) => ({
                    id: t.id,
                    label: data.probe?.audioTracks?.[i]?.label || t.name || `Audio ${i + 1}`,
                    lang: t.lang || 'und',
                    browserPlayable: true,
                    source: 'hls' as const,
                  })),
                );
                setActiveAudioId(hls.audioTrack >= 0 ? hls.audioTrack : 0);
              }
              if (hls.subtitleTracks && hls.subtitleTracks.length > 0) {
                setSubtitleTracks(
                  hls.subtitleTracks.map((s, i) => ({
                    id: s.id,
                    label: data.probe?.subtitleTracks?.[i]?.label || s.name || `Subtitle ${i + 1}`,
                    lang: s.lang || 'und',
                  })),
                );
                setActiveSubId(hls.subtitleTrack);
              }
            };

            hls.loadSource(data.masterUrl);
            hls.attachMedia(video);
            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              setBuffering(false);
              video.muted = false;
              if (hls.audioTracks && hls.audioTracks.length > 0 && hls.audioTrack < 0) {
                hls.audioTrack = 0;
              }
              syncTracks();
              void video.play().catch(() => {
                setPlaying(false);
              });
            });
            hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, syncTracks);
            hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, syncTracks);
            hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, syncTracks);
            hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, syncTracks);
            hls.on(Hls.Events.ERROR, (_evt, errData) => {
              if (!errData.fatal) return;
              if (errData.type === Hls.ErrorTypes.MEDIA_ERROR) {
                if (!hevcRetryRef.current && allowHevc) {
                  hevcRetryRef.current = true;
                  const resumeAt = seekOffset + (videoRef.current?.currentTime || 0);
                  void startSession(resumeAt, false, false);
                  return;
                }
                hls.recoverMediaError();
              } else {
                setBuffering(false);
                setStatusError('HLS stream interrupted — try Retry or Direct Stream.');
              }
            });
          } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            // Native HLS (iOS Safari Mobile / macOS Safari)
            video.src = data.masterUrl;
            video.addEventListener(
              'loadedmetadata',
              () => {
                setBuffering(false);
                video.muted = false;
                const nativeAud = (
                  video as unknown as {
                    audioTracks?: { length: number; [k: number]: { enabled: boolean; language?: string; label?: string } };
                  }
                ).audioTracks;
                if (nativeAud && nativeAud.length > 0) {
                  const list: Array<{
                    id: number;
                    label: string;
                    lang: string;
                    codec?: string;
                    browserPlayable?: boolean;
                    source: 'hls' | 'native' | 'server';
                  }> = [];
                  let activeIdx = 0;
                  for (let i = 0; i < nativeAud.length; i += 1) {
                    const t = nativeAud[i];
                    if (t.enabled) activeIdx = i;
                    list.push({
                      id: i,
                      label: data.probe?.audioTracks?.[i]?.label || t.label || `Audio ${i + 1}`,
                      lang: t.language || data.probe?.audioTracks?.[i]?.language || 'und',
                      browserPlayable: true,
                      source: 'native' as const,
                    });
                  }
                  setAudioTracks(list);
                  setActiveAudioId(activeIdx);
                }
                void video.play().catch(() => {
                  setPlaying(false);
                });
              },
              { once: true },
            );
          } else {
            setMode('direct');
            setBuffering(false);
          }
        });
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : 'Unable to start universal HLS stream.');
        setMode('direct');
        setBuffering(false);
      }
    },
    [attachDirectSource, cleanupHls, fileCode, isBrowserFriendlyDirect, isTvDevice, onHlsAvailabilityChange, serverTrackNum, sourceKind, torrentStatus],
  );

  useEffect(() => {
    void startSession(requestedSeek);
    return () => {
      cleanupHls();
    };
  }, [cleanupHls, requestedSeek, startSession]);

  const isExpanded = cinemaFullscreen || isFullscreen;

  const bumpControls = useCallback(() => {
    setControlsVisible(true);
    if (hideControlsTimerRef.current) window.clearTimeout(hideControlsTimerRef.current);
    if (playing && activeMenu === 'none') {
      hideControlsTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
      }, 3500);
    }
  }, [activeMenu, playing]);

  useEffect(() => {
    bumpControls();
    return () => {
      if (hideControlsTimerRef.current) window.clearTimeout(hideControlsTimerRef.current);
    };
  }, [bumpControls]);

  useEffect(() => {
    const onFs = () => {
      const nativeFs = Boolean(document.fullscreenElement);
      setIsFullscreen(nativeFs);
      if (!nativeFs) {
        setCinemaFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    if (!isExpanded) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isExpanded]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      void v.play().catch(() => undefined);
    } else {
      v.pause();
    }
  }, []);

  const handleGlobalSeek = useCallback(
    (targetGlobalSec: number) => {
      const clamped = Math.max(0, totalDuration > 0 ? Math.min(totalDuration - 1, targetGlobalSec) : targetGlobalSec);
      const v = videoRef.current;
      if (!v) return;

      if (mode === 'direct') {
        v.currentTime = clamped;
        return;
      }

      const targetLocal = clamped - seekOffset;
      const horizonLocal = Math.max(bufferedEndLocal, v.duration && Number.isFinite(v.duration) ? v.duration : 0);

      // If target is inside already-transcoded HLS window, seek cleanly in browser;
      // otherwise restart FFmpeg session right at the requested timestamp.
      if (targetLocal >= 0 && targetLocal <= horizonLocal + 2) {
        v.currentTime = targetLocal;
      } else {
        setRequestedSeek(Math.floor(clamped));
      }
    },
    [bufferedEndLocal, mode, seekOffset, totalDuration],
  );

  const enterCinemaFullscreen = useCallback(async () => {
    setCinemaFullscreen(true);
    bumpControls();
    await enterBrowserFullscreenLandscape();
  }, [bumpControls]);

  const exitCinemaFullscreen = useCallback(async () => {
    setCinemaFullscreen(false);
    setControlsVisible(true);
    await exitBrowserFullscreen();
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (isExpanded) {
      await exitCinemaFullscreen();
    } else {
      await enterCinemaFullscreen();
    }
  }, [enterCinemaFullscreen, exitCinemaFullscreen, isExpanded]);

  const handlePlayFullscreenWithSound = useCallback(() => {
    void enterCinemaFullscreen();
    const v = videoRef.current;
    if (v) {
      v.muted = false;
      void v.play().catch(() => undefined);
    }
  }, [enterCinemaFullscreen]);

  // JioSphere / Android TV / Samsung TV Remote & Keyboard D-Pad shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      const globalNow = seekOffset + localTime;
      if (
        e.key === ' ' ||
        e.key === 'MediaPlayPause' ||
        e.key === 'MediaPlay' ||
        e.key === 'MediaPause' ||
        (e.key === 'Enter' && tag !== 'button' && tag !== 'a')
      ) {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowRight' || e.key === 'MediaFastForward') {
        e.preventDefault();
        handleGlobalSeek(globalNow + 10);
      } else if (e.key === 'ArrowLeft' || e.key === 'MediaRewind') {
        e.preventDefault();
        handleGlobalSeek(globalNow - 10);
      } else if (e.key === 'Escape' && isExpanded) {
        e.preventDefault();
        void exitCinemaFullscreen();
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        const v = videoRef.current;
        if (v) {
          v.muted = !v.muted;
          setMuted(v.muted);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exitCinemaFullscreen, handleGlobalSeek, isExpanded, localTime, seekOffset, toggleFullscreen, togglePlay]);

  const effectiveDuration =
    mode === 'direct'
      ? totalDuration || (videoRef.current?.duration && Number.isFinite(videoRef.current.duration) ? videoRef.current.duration : 0)
      : totalDuration || (seekOffset + (videoRef.current?.duration && Number.isFinite(videoRef.current.duration) ? videoRef.current.duration : 0));

  const currentGlobalSec = mode === 'direct' ? localTime : seekOffset + localTime;
  const progressPct = effectiveDuration > 0 ? Math.min(100, (currentGlobalSec / effectiveDuration) * 100) : 0;

  return (
    <div className="space-y-2">
      {hlsAvailable && (
        <div className="px-4 pt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-0.5 font-medium text-emerald-300">
              <Sparkles className="w-3.5 h-3.5" />
              Universal Multi-Audio HLS
            </span>
            {codecBadge && <span className="text-zinc-400 truncate">{codecBadge}</span>}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void startSession(0, false)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                mode === 'hls'
                  ? 'bg-[#E50914] text-white'
                  : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
              }`}
            >
              Universal HLS (Multi-Audio)
            </button>
            <button
              type="button"
              onClick={() => void startSession(0, true)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                mode === 'direct'
                  ? 'bg-[#E50914] text-white'
                  : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
              }`}
            >
              Normal Browser Player
            </button>
          </div>
        </div>
      )}

      {/* Unified Custom StreamVault Player Surface (HLS + Direct) */}
      <div
        ref={containerRef}
        onMouseMove={bumpControls}
        onTouchStart={bumpControls}
        className={
          isExpanded
            ? 'fixed inset-0 z-120 w-screen h-dvh bg-black flex flex-col justify-between overflow-hidden select-none'
            : 'relative bg-black group select-none overflow-hidden'
        }
      >
        {isExpanded && (
          <div
            className={`absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-3 bg-linear-to-b from-black/90 via-black/50 to-transparent px-4 py-3 transition-opacity duration-300 ${
              controlsVisible || !playing ? 'opacity-100' : 'opacity-0 pointer-events-none'
            }`}
          >
            <p className="text-xs sm:text-sm font-medium text-white truncate max-w-[60vw]">{fileName}</p>
            <div className="flex items-center gap-2 shrink-0">
              {onOpenExternalPlayer ? (
                <button
                  type="button"
                  onClick={onOpenExternalPlayer}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                >
                  Video Player
                </button>
              ) : vlcUri ? (
                <a
                  href={vlcUri}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 px-3 py-1.5 text-xs font-medium text-white"
                >
                  Open in VLC
                </a>
              ) : null}
              <button
                type="button"
                onClick={() => void exitCinemaFullscreen()}
                aria-label="Exit fullscreen player"
                className="inline-flex items-center gap-1 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
                Exit
              </button>
            </div>
          </div>
        )}

        <video
          ref={videoRef}
          controls={mode === 'direct' && !tvTapToAttach}
          playsInline
          preload={isTvDevice ? 'none' : 'metadata'}
          onClick={
            mode === 'direct'
              ? undefined
              : () => {
                  bumpControls();
                  togglePlay();
                }
          }
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onWaiting={() => setBuffering(true)}
          onPlaying={() => setBuffering(false)}
          onCanPlay={() => setBuffering(false)}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (Number.isFinite(v.duration) && v.duration > 0) setTotalDuration(v.duration);
            if (pendingResumeRef.current) {
              const pending = pendingResumeRef.current;
              pendingResumeRef.current = null;
              if (pending.time > 0 && (!v.duration || pending.time < v.duration - 2)) {
                v.currentTime = pending.time;
              }
              if (pending.autoPlay) {
                void v.play().catch(() => undefined);
              }
            }
            if (mode === 'direct') {
              const nativeAud = (
                v as unknown as {
                  audioTracks?: { length: number; [k: number]: { enabled: boolean; language?: string; label?: string } };
                }
              ).audioTracks;
              if (nativeAud && nativeAud.length > 0) {
                const list: Array<{
                  id: number;
                  label: string;
                  lang: string;
                  codec?: string;
                  browserPlayable?: boolean;
                  source: 'hls' | 'native' | 'server';
                }> = [];
                let activeIdx = 0;
                for (let i = 0; i < nativeAud.length; i += 1) {
                  const t = nativeAud[i];
                  if (t.enabled) activeIdx = i;
                  list.push({
                    id: i,
                    label: t.label || `Audio ${i + 1}`,
                    lang: t.language || 'und',
                    browserPlayable: true,
                    source: 'native',
                  });
                }
                setAudioTracks(list);
                setActiveAudioId(activeIdx);
              }
            }
          }}
          onError={() => {
            if (mode === 'direct') {
              setBuffering(false);
              setPlaying(false);
              setStatusError(
                hlsAvailable
                  ? 'Browser cannot play this raw format directly. Tap Universal HLS above.'
                  : 'This file codec/container requires FFmpeg Transcoder or VLC Player for mobile/desktop audio.',
              );
            }
          }}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            setLocalTime(v.currentTime);
            if (v.buffered.length > 0) {
              setBufferedEndLocal(v.buffered.end(v.buffered.length - 1));
            }
          }}
          className={
            isExpanded
              ? 'flex-1 w-full h-full min-h-0 object-contain bg-black cursor-pointer'
              : 'w-full aspect-video max-h-[68vh] object-contain bg-black cursor-pointer'
          }
        />

        {/* Loading / Buffering Overlay */}
        {(mode === 'loading' || buffering) && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center bg-black/50 gap-2 z-20">
            <Loader2 className="w-9 h-9 text-[#E50914] animate-spin" />
            <span className="text-xs text-zinc-200 font-medium text-center px-4">
              {mode === 'loading' ? `Probing tracks & starting stream for ${fileName}...` : 'Buffering...'}
            </span>
          </div>
        )}

        {/* TV Safe Click-to-Play Gate (prevents JioSphere / Android TV tab OOM before user presses OK/Play) */}
        {mode === 'direct' && tvTapToAttach && (
          <div className="absolute inset-0 z-25 flex flex-col items-center justify-center gap-3 bg-zinc-950/90 px-5 text-center">
            <p className="text-sm font-semibold text-white">TV Safe Playback Ready</p>
            <p className="max-w-md text-xs text-zinc-400">
              Press Play to start browser streaming (or launch System TV Player / VLC for 4K / Dolby audio).
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => attachDirectSource(serverTrackNum, 0, true)}
                className="inline-flex items-center gap-2 rounded-lg bg-[#E50914] hover:bg-red-700 px-4 py-2 text-xs font-semibold text-white cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
              >
                <Play className="w-4 h-4 fill-current" />
                Play in TV Browser
              </button>
              {onOpenExternalPlayer ? (
                <button
                  type="button"
                  onClick={onOpenExternalPlayer}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-3.5 py-2 text-xs font-semibold text-amber-200 cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                >
                  Open in Video Player
                </button>
              ) : tvIntentUri ? (
                <a
                  href={tvIntentUri}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-zinc-900 hover:bg-zinc-800 px-3.5 py-2 text-xs font-medium text-sky-300 focus-visible:ring-2 focus-visible:ring-white"
                >
                  Open in TV Player
                </a>
              ) : null}
              {vlcUri && (
                <a
                  href={vlcUri}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-zinc-900 hover:bg-zinc-800 px-3.5 py-2 text-xs font-medium text-amber-300 focus-visible:ring-2 focus-visible:ring-white"
                >
                  Open in VLC
                </a>
              )}
            </div>
          </div>
        )}

        {/* Mobile / Desktop Tap-to-Play Unmuted Fullscreen Overlay (HLS mode only) */}
        {mode === 'hls' && !playing && !buffering && (
          <button
            type="button"
            onClick={handlePlayFullscreenWithSound}
            aria-label="Play video fullscreen with audio"
            className="absolute inset-x-0 top-12 bottom-24 flex flex-col items-center justify-center gap-2 bg-black/30 hover:bg-black/40 transition cursor-pointer z-20"
          >
                <span className="w-14 h-14 rounded-full bg-[#E50914] hover:bg-red-700 text-white shadow-xl flex items-center justify-center">
                  <Play className="w-6 h-6 ml-0.5 fill-current" />
                </span>
                <span className="rounded-full bg-black/75 border border-white/15 px-3 py-1 text-[11px] font-medium text-zinc-100">
                  {isExpanded ? 'Tap to Play with Sound' : 'Tap to Play Fullscreen'}
                </span>
              </button>
            )}

            {/* TV & Browser Custom Controls (HLS mode only; Direct mode uses native browser video controls) */}
            {mode === 'hls' && (
            <div
              className={
                isExpanded
                  ? `absolute inset-x-0 bottom-0 z-30 bg-linear-to-t from-black/95 via-black/75 to-transparent px-4 pt-8 pb-4 space-y-2.5 transition-opacity duration-300 ${
                      controlsVisible || !playing ? 'opacity-100' : 'opacity-0 pointer-events-none'
                    }`
                  : 'bg-linear-to-t from-black/95 via-black/75 to-transparent px-4 pt-6 pb-3 space-y-2.5'
              }
            >
              {/* Seek Timeline */}
              <div className="space-y-1">
                <input
                  type="range"
                  min={0}
                  max={Math.max(1, effectiveDuration)}
                  value={Math.min(Math.max(0, currentGlobalSec), Math.max(1, effectiveDuration))}
                  onChange={(e) => handleGlobalSeek(Number(e.target.value))}
                  aria-label="Seek timeline"
                  className="w-full accent-[#E50914] cursor-pointer h-1.5"
                />
                <div className="flex justify-between text-[11px] font-mono text-zinc-300">
                  <span>{formatClock(currentGlobalSec)}</span>
                  <span>{effectiveDuration > 0 ? formatClock(effectiveDuration) : `${progressPct.toFixed(0)}%`}</span>
                </div>
              </div>

              {/* Action Row (D-Pad / Mobile Friendly Targets >= 38px) */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 sm:gap-2">
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="min-h-9.5 min-w-9.5 px-3 rounded-lg bg-[#E50914] hover:bg-red-700 text-white inline-flex items-center justify-center gap-1.5 text-xs font-semibold cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                  >
                    {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                    <span>{playing ? 'Pause' : 'Play'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleGlobalSeek(currentGlobalSec - 10)}
                    title="Rewind 10s (Left Arrow)"
                    className="min-h-9.5 px-2.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 text-zinc-100 inline-flex items-center gap-1 text-xs cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                  >
                    <Rewind className="w-3.5 h-3.5" />
                    10s
                  </button>

                  <button
                    type="button"
                    onClick={() => handleGlobalSeek(currentGlobalSec + 10)}
                    title="Forward 10s (Right Arrow)"
                    className="min-h-9.5 px-2.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 text-zinc-100 inline-flex items-center gap-1 text-xs cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                  >
                    10s
                    <FastForward className="w-3.5 h-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      const v = videoRef.current;
                      if (!v) return;
                      v.muted = !v.muted;
                      setMuted(v.muted);
                    }}
                    className="min-h-9.5 min-w-9.5 p-2 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 text-zinc-100 inline-flex items-center justify-center cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                  >
                    {muted || volume === 0 ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setVolume(val);
                      setMuted(val === 0);
                      if (videoRef.current) {
                        videoRef.current.volume = val;
                        videoRef.current.muted = val === 0;
                      }
                    }}
                    className="hidden sm:block w-16 accent-white cursor-pointer"
                  />
                </div>

                {/* Right Track Pickers: Audio Language, Subtitles, Speed, Fullscreen */}
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 relative">
                  {audioTracks.length > 0 && (
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => setActiveMenu((m) => (m === 'audio' ? 'none' : 'audio'))}
                        className="min-h-9.5 px-3 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <Languages className="w-3.5 h-3.5 text-amber-400" />
                        <span>Audio ({audioTracks[activeAudioId]?.lang.toUpperCase() || audioTracks.length})</span>
                      </button>
                      {activeMenu === 'audio' && (
                        <div className="absolute right-0 bottom-11 z-30 w-56 max-w-[calc(100vw-2rem)] rounded-xl border border-zinc-700 bg-zinc-950/95 p-1.5 shadow-2xl space-y-0.5">
                          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                            Audio Track
                          </div>
                          {audioTracks.map((tr) => (
                            <button
                              key={tr.id}
                              type="button"
                              onClick={() => {
                                if (hlsRef.current) {
                                  hlsRef.current.audioTrack = tr.id;
                                } else if (videoRef.current) {
                                  const nativeAud = (
                                    videoRef.current as unknown as {
                                      audioTracks?: { length: number; [k: number]: { enabled: boolean } };
                                    }
                                  ).audioTracks;
                                  if (nativeAud) {
                                    for (let i = 0; i < nativeAud.length; i += 1) {
                                      nativeAud[i].enabled = i === tr.id;
                                    }
                                  }
                                }
                                setActiveAudioId(tr.id);
                                setActiveMenu('none');
                              }}
                              className={`w-full text-left px-2.5 py-2 rounded-lg text-xs transition ${
                                activeAudioId === tr.id
                                  ? 'bg-[#E50914] text-white font-semibold'
                                  : 'text-zinc-200 hover:bg-zinc-800'
                              }`}
                            >
                              {tr.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {subtitleTracks.length > 0 && (
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => setActiveMenu((m) => (m === 'subs' ? 'none' : 'subs'))}
                        className="min-h-9.5 px-3 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <Captions className="w-3.5 h-3.5 text-sky-400" />
                        <span>Subs</span>
                      </button>
                      {activeMenu === 'subs' && (
                        <div className="absolute right-0 bottom-11 z-30 w-52 max-w-[calc(100vw-2rem)] rounded-xl border border-zinc-700 bg-zinc-950/95 p-1.5 shadow-2xl space-y-0.5">
                          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                            Subtitles
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              if (hlsRef.current) {
                                hlsRef.current.subtitleTrack = -1;
                              } else if (videoRef.current?.textTracks) {
                                for (let i = 0; i < videoRef.current.textTracks.length; i += 1) {
                                  videoRef.current.textTracks[i].mode = 'disabled';
                                }
                              }
                              setActiveSubId(-1);
                              setActiveMenu('none');
                            }}
                            className={`w-full text-left px-2.5 py-2 rounded-lg text-xs transition ${
                              activeSubId === -1 ? 'bg-[#E50914] text-white font-semibold' : 'text-zinc-200 hover:bg-zinc-800'
                            }`}
                          >
                            Off
                          </button>
                          {subtitleTracks.map((sub) => (
                            <button
                              key={sub.id}
                              type="button"
                              onClick={() => {
                                if (hlsRef.current) {
                                  hlsRef.current.subtitleTrack = sub.id;
                                  hlsRef.current.subtitleDisplay = true;
                                } else if (videoRef.current?.textTracks) {
                                  for (let i = 0; i < videoRef.current.textTracks.length; i += 1) {
                                    videoRef.current.textTracks[i].mode = i === sub.id ? 'showing' : 'disabled';
                                  }
                                }
                                setActiveSubId(sub.id);
                                setActiveMenu('none');
                              }}
                              className={`w-full text-left px-2.5 py-2 rounded-lg text-xs transition ${
                                activeSubId === sub.id
                                  ? 'bg-[#E50914] text-white font-semibold'
                                  : 'text-zinc-200 hover:bg-zinc-800'
                              }`}
                            >
                              {sub.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setActiveMenu((m) => (m === 'speed' ? 'none' : 'speed'))}
                      className="min-h-9.5 px-2.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 text-xs font-medium text-white cursor-pointer"
                    >
                      {playbackRate}x
                    </button>
                    {activeMenu === 'speed' && (
                      <div className="absolute right-0 bottom-11 z-30 w-24 rounded-xl border border-zinc-700 bg-zinc-950/95 p-1 shadow-2xl space-y-0.5">
                        {[0.75, 1, 1.25, 1.5, 2].map((spd) => (
                          <button
                            key={spd}
                            type="button"
                            onClick={() => {
                              setPlaybackRate(spd);
                              if (videoRef.current) videoRef.current.playbackRate = spd;
                              setActiveMenu('none');
                            }}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs ${
                              playbackRate === spd ? 'bg-[#E50914] text-white font-semibold' : 'text-zinc-200 hover:bg-zinc-800'
                            }`}
                          >
                            {spd}x
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void toggleFullscreen()}
                    title="Fullscreen (F)"
                    className="min-h-9.5 min-w-9.5 p-2 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-white/15 text-white inline-flex items-center justify-center cursor-pointer focus-visible:ring-2 focus-visible:ring-white"
                  >
                    {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            </div>
            )}
      </div>

      {/* Audio Language Switcher in Direct Mode (works on TV / PC / Mobile whenever container has tracks) */}
      {mode === 'direct' && audioTracks.length > 1 && (
        <div className="mx-3 sm:mx-4 my-2 rounded-xl border border-white/10 bg-zinc-900/75 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
            <Languages className="w-4 h-4 text-amber-400 shrink-0" />
            <span>Audio Track:</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {audioTracks.map((tr) => {
              const active = activeAudioId === tr.id;
              const browserReady = tr.browserPlayable !== false && canBrowserPlayAudioCodec(tr.codec || tr.label);
              return (
                <button
                  key={`${tr.source}-${tr.id}`}
                  type="button"
                  onClick={() => switchDirectAudioTrack(tr)}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition cursor-pointer focus-visible:ring-2 focus-visible:ring-white ${
                    active
                      ? 'bg-[#E50914] text-white'
                      : 'border border-white/10 bg-zinc-950 text-zinc-200 hover:bg-zinc-800'
                  }`}
                  title={
                    browserReady
                      ? 'Browser-compatible audio track'
                      : 'Dolby/DTS track — works with FFmpeg HLS, TV hardware, or VLC'
                  }
                >
                  {tr.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Warning / Fallback Banner when FFmpeg unavailable or direct .mkv playback fails */}
      {statusError && (
        <div className="mx-4 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200 flex flex-wrap items-center justify-between gap-2">
          <span>{statusError}</span>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenExternalPlayer ? (
              <button
                type="button"
                onClick={onOpenExternalPlayer}
                className="inline-flex items-center gap-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/15 px-2.5 py-1 text-xs font-semibold text-white cursor-pointer"
              >
                Open in Video Player
              </button>
            ) : vlcUri ? (
              <a
                href={vlcUri}
                className="inline-flex items-center gap-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/15 px-2.5 py-1 text-xs font-semibold text-white"
              >
                Open in VLC
              </a>
            ) : null}
            <button
              type="button"
              onClick={() => void startSession(requestedSeek)}
              className="inline-flex items-center gap-1 rounded bg-red-600 hover:bg-red-700 px-2.5 py-1 text-xs font-semibold text-white"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry
            </button>
          </div>
        </div>
      )}

    </div>
  );
}

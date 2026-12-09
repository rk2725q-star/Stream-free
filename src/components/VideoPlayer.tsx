import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import Hls from 'hls.js';
import {
  Copy,
  ExternalLink,
  Loader2,
  Maximize,
  Maximize2,
  Minimize,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Smartphone,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../context/AuthContext';
import type { ContentItem, SeriesEpisode, StreamProbeResult } from '../types/streamvault';

export interface VideoPlayerHandle {
  enterLandscapeFullscreen: () => Promise<void>;
  exitLandscapeFullscreen: () => Promise<void>;
}

interface VideoPlayerProps {
  content: ContentItem;
  episode?: SeriesEpisode;
  seasonNumber?: number;
  nextEpisode?: { seasonNumber: number; episode: SeriesEpisode };
  onSelectEpisode?: (episode: SeriesEpisode) => void;
  autoPlay?: boolean;
  autoLandscape?: boolean;
  preloadedProbe?: StreamProbeResult | null;
  probingExternal?: boolean;
  onPlaybackStart?: () => void;
  onOpenVlc?: () => void;
}

function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const VideoPlayer = forwardRef<VideoPlayerHandle, VideoPlayerProps>(function VideoPlayer(
  {
    content,
    episode,
    seasonNumber = 1,
    nextEpisode,
    onSelectEpisode,
    autoPlay = true,
    autoLandscape = false,
    preloadedProbe,
    probingExternal = false,
    onPlaybackStart,
    onOpenVlc,
  },
  ref,
) {
  const { getLocalProgress, saveWatchProgress } = useAuth();

  const effectiveStreamUrl = episode?.streamUrl || content.streamUrl;
  const progressStorageId = episode ? `${content.id}__${episode.id}` : content.id;
  const epQuery = episode ? `?ep=${encodeURIComponent(episode.id)}` : '';

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const startedRef = useRef(false);
  const lastSyncRef = useRef(0);
  const hideControlsTimerRef = useRef<number | null>(null);
  const fsHistoryPushedRef = useRef(false);
  const onPlaybackStartRef = useRef(onPlaybackStart);
  onPlaybackStartRef.current = onPlaybackStart;

  const [probe, setProbe] = useState<StreamProbeResult | null>(preloadedProbe ?? null);
  const [probing, setProbing] = useState(preloadedProbe ? false : true);
  const [useProxySource, setUseProxySource] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.9);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);

  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [cinemaLandscape, setCinemaLandscape] = useState(autoLandscape);
  const [fitMode, setFitMode] = useState<'cover' | 'contain'>(autoLandscape ? 'cover' : 'contain');
  const [controlsVisible, setControlsVisible] = useState(true);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 720,
  }));

  const [streamError, setStreamError] = useState<string | null>(null);
  const [resumedFrom, setResumedFrom] = useState<number | null>(null);

  const isExpanded = cinemaLandscape || isNativeFullscreen;
  const isPortraitViewport = viewport.height > viewport.width;
  const needsCssRotateLandscape = isExpanded && isPortraitViewport;

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    if (playing && !streamError) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
      }, 3200);
    }
  }, [playing, streamError]);

  useEffect(() => {
    if (!playing || streamError) {
      setControlsVisible(true);
      if (hideControlsTimerRef.current) {
        window.clearTimeout(hideControlsTimerRef.current);
        hideControlsTimerRef.current = null;
      }
      return;
    }
    revealControls();
    return () => {
      if (hideControlsTimerRef.current) {
        window.clearTimeout(hideControlsTimerRef.current);
      }
    };
  }, [playing, revealControls, streamError]);

  // Track dynamic screen size & device orientation changes
  useEffect(() => {
    const syncViewport = () => {
      setViewport({
        width: window.innerWidth,
        height: window.innerHeight,
      });
    };
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
    };
  }, []);

  const unlockOrientationSafe = () => {
    try {
      const orientation = screen.orientation as { unlock?: () => void } | undefined;
      orientation?.unlock?.();
    } catch {
      // Ignore browsers without unlock support
    }
  };

  const lockLandscapeSafe = async () => {
    try {
      const orientation = screen.orientation as
        | { lock?: (orientation: string) => Promise<void> }
        | undefined;
      if (orientation?.lock) {
        await orientation.lock('landscape');
      }
    } catch {
      // Fallback CSS landscape rotation handles browsers that block orientation lock
    }
  };

  const enterLandscapeFullscreen = useCallback(async () => {
    setCinemaLandscape(true);
    setFitMode('cover');
    if (!fsHistoryPushedRef.current) {
      try {
        window.history.pushState(
          { ...(window.history.state as Record<string, unknown> | null), svLandscapeFs: true },
          '',
          window.location.pathname + window.location.search,
        );
        fsHistoryPushedRef.current = true;
      } catch {
        // Ignore
      }
    }

    const target = wrapperRef.current as
      | (HTMLDivElement & { webkitRequestFullscreen?: () => Promise<void> })
      | null;
    if (target) {
      try {
        if (!document.fullscreenElement) {
          if (target.requestFullscreen) {
            await target.requestFullscreen();
          } else if (target.webkitRequestFullscreen) {
            await target.webkitRequestFullscreen();
          }
        }
      } catch {
        // Full-viewport CSS landscape cinema overlay stays active as reliable fallback
      }
    }
    await lockLandscapeSafe();
    setViewport({ width: window.innerWidth, height: window.innerHeight });
  }, []);

  const exitLandscapeFullscreen = useCallback(async (viaPopState = false) => {
    setCinemaLandscape(false);
    setFitMode('contain');
    unlockOrientationSafe();

    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        // Ignore
      }
    }

    if (!viaPopState && fsHistoryPushedRef.current) {
      fsHistoryPushedRef.current = false;
      try {
        if ((window.history.state as { svLandscapeFs?: boolean } | null)?.svLandscapeFs) {
          window.history.back();
        }
      } catch {
        // Ignore
      }
    } else {
      fsHistoryPushedRef.current = false;
    }
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      enterLandscapeFullscreen,
      exitLandscapeFullscreen: () => exitLandscapeFullscreen(false),
    }),
    [enterLandscapeFullscreen, exitLandscapeFullscreen],
  );

  // Sync native fullscreen change & mobile Back / Escape button exit
  useEffect(() => {
    const onFullscreenChange = () => {
      const fsActive = Boolean(document.fullscreenElement);
      setIsNativeFullscreen(fsActive);
      if (fsActive) {
        setFitMode('cover');
        void lockLandscapeSafe();
      } else {
        unlockOrientationSafe();
        setCinemaLandscape(false);
        setFitMode('contain');
        if (fsHistoryPushedRef.current) {
          fsHistoryPushedRef.current = false;
        }
      }
    };

    const onPopState = () => {
      if (cinemaLandscape || document.fullscreenElement) {
        void exitLandscapeFullscreen(true);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && cinemaLandscape && !document.fullscreenElement) {
        void exitLandscapeFullscreen(false);
      }
    };

    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('popstate', onPopState);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [cinemaLandscape, exitLandscapeFullscreen]);

  // Prevent background page scroll while expanded cinema overlay is open
  useEffect(() => {
    if (!isExpanded) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isExpanded]);

  useEffect(() => {
    if (preloadedProbe) {
      setProbe(preloadedProbe);
      setProbing(false);
      setUseProxySource(preloadedProbe.kind === 'hls');
    }
  }, [preloadedProbe]);

  useEffect(() => {
    if (preloadedProbe || probingExternal) {
      setProbing(probingExternal);
      return;
    }

    let cancelled = false;
    startedRef.current = false;
    setProbe(null);
    setProbing(true);
    setUseProxySource(false);
    setStreamError(null);
    setResumedFrom(null);
    setCurrentTime(0);
    setDuration(0);

    const runProbe = async () => {
      try {
        const res = await fetch(`/api/stream-probe/${encodeURIComponent(content.id)}${epQuery}`);
        if (!res.ok) throw new Error('Probe unavailable');
        const data = (await res.json()) as StreamProbeResult;
        if (!cancelled) {
          setProbe(data);
          setUseProxySource(data.kind === 'hls');
        }
      } catch {
        if (!cancelled) {
          const isHls = /\.m3u8(\?.*)?$/i.test(effectiveStreamUrl);
          setProbe({
            kind: isHls ? 'hls' : 'video',
            directUrl: effectiveStreamUrl,
            proxyUrl: `/api/stream-proxy/${encodeURIComponent(content.id)}${epQuery}`,
          });
        }
      } finally {
        if (!cancelled) setProbing(false);
      }
    };

    void runProbe();
    return () => {
      cancelled = true;
    };
  }, [content.id, effectiveStreamUrl, epQuery, preloadedProbe, probingExternal, retryNonce]);

  useEffect(() => {
    if (probe?.kind === 'embed' && !startedRef.current) {
      startedRef.current = true;
      onPlaybackStartRef.current?.();
    }
  }, [probe]);

  useEffect(() => {
    if (probing || !probe) return;
    if (probe.kind === 'embed' || probe.kind === 'webpage') return;

    const video = videoRef.current;
    if (!video) return;

    setStreamError(null);
    setAutoplayBlocked(false);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const directSrc = (probe.directUrl || effectiveStreamUrl).trim();
    const proxySrc = probe.proxyUrl || `/api/stream-proxy/${encodeURIComponent(content.id)}${epQuery}`;
    const activeSrc = useProxySource ? proxySrc : directSrc;
    const isHls = probe.kind === 'hls' || /\.m3u8(\?.*)?$/i.test(activeSrc);

    const restoreSavedPosition = () => {
      const saved = getLocalProgress(progressStorageId);
      if (saved > 5 && video.duration && saved < video.duration - 10) {
        video.currentTime = saved;
        setResumedFrom(saved);
      }
      if (autoPlay) {
        void video.play().catch(() => {
          setAutoplayBlocked(true);
        });
      }
    };

    if (isHls && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
      });
      hlsRef.current = hls;
      hls.loadSource(activeSrc);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, restoreSavedPosition);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (!useProxySource) {
          setUseProxySource(true);
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        } else {
          setStreamError('Stream connection interrupted. Retry playback or open the direct stream in VLC.');
        }
      });
    } else {
      video.setAttribute('referrerpolicy', 'no-referrer');
      video.src = activeSrc;
      const onLoaded = () => restoreSavedPosition();
      video.addEventListener('loadedmetadata', onLoaded, { once: true });
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [
    autoPlay,
    content.id,
    effectiveStreamUrl,
    epQuery,
    getLocalProgress,
    probe,
    probing,
    progressStorageId,
    retryNonce,
    useProxySource,
  ]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    setAutoplayBlocked(false);
    if (video.paused) {
      void video.play().catch(() => {
        setAutoplayBlocked(true);
      });
    } else {
      video.pause();
    }
    revealControls();
  };

  const handleTapStartLandscape = () => {
    const video = videoRef.current;
    setAutoplayBlocked(false);
    void enterLandscapeFullscreen();
    if (video && video.paused) {
      void video.play();
    }
  };

  const seekBy = (delta: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = Math.max(0, Math.min(video.duration || 0, video.currentTime + delta));
    revealControls();
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    if (!video) return;
    const next = Number(e.target.value);
    video.currentTime = next;
    setCurrentTime(next);
    revealControls();
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    if (!video) return;
    const next = Number(e.target.value);
    video.volume = next;
    video.muted = next === 0;
    setVolume(next);
    setMuted(next === 0);
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
    revealControls();
  };

  const cycleSpeed = () => {
    const speeds = [0.75, 1, 1.25, 1.5, 2];
    const nextIdx = (speeds.indexOf(playbackRate) + 1) % speeds.length;
    const nextRate = speeds[nextIdx];
    if (videoRef.current) {
      videoRef.current.playbackRate = nextRate;
    }
    setPlaybackRate(nextRate);
    revealControls();
  };

  const toggleFitMode = () => {
    setFitMode((prev) => (prev === 'cover' ? 'contain' : 'cover'));
    revealControls();
  };

  const toggleFullscreen = async () => {
    if (isExpanded) {
      await exitLandscapeFullscreen(false);
    } else {
      await enterLandscapeFullscreen();
    }
  };

  const copyDirectUrl = async () => {
    const target = (probe && 'directUrl' in probe && probe.directUrl) || effectiveStreamUrl;
    try {
      await navigator.clipboard.writeText(target);
      toast.success('Direct stream URL copied');
    } catch {
      toast.error('Unable to copy link');
    }
  };

  const safeEmbedUrl =
    probe?.kind === 'embed' && /^https:\/\//i.test(probe.embedUrl) ? probe.embedUrl : null;

  const containerGeometryClass = isExpanded
    ? needsCssRotateLandscape
      ? 'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rotate-90 w-[100dvh] h-[100dvw] z-[100] bg-black'
      : 'fixed inset-0 w-screen h-[100dvh] z-[100] bg-black'
    : 'relative w-full aspect-video max-h-[78dvh] rounded-2xl overflow-hidden bg-black border border-zinc-800 shadow-2xl';

  const renderExpandedBackdrop = (children: React.ReactNode) =>
    isExpanded ? (
      <div className="fixed inset-0 z-[95] bg-black">{children}</div>
    ) : (
      <>{children}</>
    );

  if (probing) {
    return renderExpandedBackdrop(
      <div
        ref={wrapperRef}
        className={`${containerGeometryClass} flex flex-col items-center justify-center gap-3`}
      >
        <Loader2 className="w-8 h-8 text-[#E50914] animate-spin" />
        <p className="text-xs sm:text-sm text-zinc-300">
          Extracting direct stream for StreamVault player...
        </p>
        {isExpanded && (
          <button
            type="button"
            onClick={() => void exitLandscapeFullscreen(false)}
            className="mt-2 px-4 py-2 rounded-lg bg-zinc-900 border border-zinc-700 text-xs font-medium text-zinc-200 cursor-pointer"
          >
            Exit Fullscreen
          </button>
        )}
      </div>,
    );
  }

  if (safeEmbedUrl) {
    return renderExpandedBackdrop(
      <div ref={wrapperRef} className={containerGeometryClass}>
        {isExpanded && (
          <div className="absolute top-3 right-3 z-20 flex items-center gap-2">
            {onOpenVlc && (
              <button
                type="button"
                onClick={() => {
                  void exitLandscapeFullscreen(false);
                  onOpenVlc();
                }}
                className="min-h-[40px] px-3 py-1.5 rounded-lg bg-black/80 border border-zinc-700 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                VLC
              </button>
            )}
            <button
              type="button"
              onClick={() => void exitLandscapeFullscreen(false)}
              aria-label="Exit landscape fullscreen"
              className="min-h-[40px] min-w-[40px] px-3 py-1.5 rounded-lg bg-black/80 border border-zinc-700 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <X className="w-4 h-4" />
              Exit
            </button>
          </div>
        )}
        <iframe
          src={safeEmbedUrl}
          title={content.title}
          allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
          allowFullScreen
          referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-forms"
          className="w-full h-full border-0 bg-black"
        />
      </div>,
    );
  }

  if (probe?.kind === 'webpage') {
    return (
      <div className="relative w-full aspect-video max-h-[78dvh] rounded-2xl overflow-hidden bg-zinc-950 border border-zinc-800 shadow-2xl flex flex-col items-center justify-center p-6 text-center gap-4">
        <img
          src={content.thumbnailUrl}
          alt=""
          className="absolute inset-0 w-full h-full object-cover opacity-20 blur-sm pointer-events-none"
        />
        <div className="relative z-10 max-w-md space-y-3">
          <p className="text-sm sm:text-base font-medium text-white">
            Could not extract a direct video stream from this protected link.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            {onOpenVlc && (
              <button
                type="button"
                onClick={onOpenVlc}
                className="min-h-[44px] px-4 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ExternalLink className="w-4 h-4" />
                Open in VLC
              </button>
            )}
            <button
              type="button"
              onClick={() => void copyDirectUrl()}
              className="min-h-[44px] px-4 py-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy URL
            </button>
          </div>
        </div>
      </div>
    );
  }

  return renderExpandedBackdrop(
    <div
      ref={wrapperRef}
      onMouseMove={revealControls}
      onTouchStart={revealControls}
      className={`${containerGeometryClass} group select-none`}
    >
      <video
        ref={videoRef}
        poster={content.thumbnailUrl}
        playsInline
        preload="metadata"
        onClick={() => {
          if (autoplayBlocked) {
            handleTapStartLandscape();
          } else if (controlsVisible) {
            togglePlay();
          } else {
            revealControls();
          }
        }}
        onPlay={() => {
          setPlaying(true);
          setAutoplayBlocked(false);
          setStreamError(null);
          if (!startedRef.current) {
            startedRef.current = true;
            onPlaybackStartRef.current?.();
          }
        }}
        onPause={() => {
          setPlaying(false);
          const video = videoRef.current;
          if (video && video.currentTime > 3) {
            if (episode) {
              try {
                localStorage.setItem(
                  `sv_progress_${progressStorageId}`,
                  JSON.stringify({
                    position: Math.floor(video.currentTime),
                    durationSec: Math.floor(video.duration || 0),
                    updatedAt: Date.now(),
                  }),
                );
              } catch {
                // Ignore storage quota
              }
            }
            void saveWatchProgress(content, video.currentTime, video.duration || 0);
          }
        }}
        onTimeUpdate={() => {
          const video = videoRef.current;
          if (!video) return;
          setCurrentTime(video.currentTime);
          setDuration(video.duration || 0);
          const now = Date.now();
          if (now - lastSyncRef.current > 5000 && video.currentTime > 3) {
            lastSyncRef.current = now;
            if (episode) {
              try {
                localStorage.setItem(
                  `sv_progress_${progressStorageId}`,
                  JSON.stringify({
                    position: Math.floor(video.currentTime),
                    durationSec: Math.floor(video.duration || 0),
                    updatedAt: Date.now(),
                  }),
                );
              } catch {
                // Ignore storage quota
              }
            }
            void saveWatchProgress(content, video.currentTime, video.duration || 0);
          }
        }}
        onError={() => {
          if (!useProxySource) {
            setUseProxySource(true);
            return;
          }
          setStreamError(
            'Unable to decode this stream in browser right now. Retry or open the resolved stream in VLC.',
          );
        }}
        className={`w-full h-full bg-black cursor-pointer transition-all duration-150 ${
          fitMode === 'cover' ? 'object-cover' : 'object-contain'
        }`}
      />

      {/* Top Overlay Bar (Expanded / Controls Visible) */}
      <div
        className={`absolute inset-x-0 top-0 bg-gradient-to-b from-black/85 via-black/45 to-transparent px-3 sm:px-5 pt-3 pb-6 flex items-center justify-between gap-2 transition-opacity duration-200 z-20 ${
          controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="min-w-0 flex items-center gap-2.5">
          {isExpanded && (
            <button
              type="button"
              onClick={() => void exitLandscapeFullscreen(false)}
              aria-label="Exit landscape fullscreen"
              className="min-h-[40px] min-w-[40px] p-2 rounded-lg bg-black/50 hover:bg-black/80 border border-zinc-700/80 text-white flex items-center justify-center shrink-0 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          <div className="min-w-0">
            <p className="text-xs sm:text-sm font-semibold text-white truncate">
              {content.title}
              {episode ? (
                <span className="text-amber-300 font-medium">
                  {' '}
                  · S{seasonNumber} E{episode.episodeNumber}: {episode.title}
                </span>
              ) : null}
            </p>
            {resumedFrom !== null && (
              <p className="text-[11px] text-zinc-300 font-mono-tabular">
                Resumed at {formatTimecode(resumedFrom)}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {nextEpisode && onSelectEpisode && (
            <button
              type="button"
              onClick={() => onSelectEpisode(nextEpisode.episode)}
              className="min-h-[36px] px-2.5 py-1 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-xs font-semibold text-white inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3 h-3 fill-white" />
              Next: S{nextEpisode.seasonNumber}E{nextEpisode.episode.episodeNumber}
            </button>
          )}
          {!isExpanded && (
            <button
              type="button"
              onClick={() => void enterLandscapeFullscreen()}
              className="min-h-[36px] px-2.5 py-1 rounded-lg bg-black/70 hover:bg-black/90 border border-zinc-700 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Smartphone className="w-3.5 h-3.5 rotate-90 text-[#E50914]" />
              Landscape
            </button>
          )}
          {onOpenVlc && (
            <button
              type="button"
              onClick={() => {
                if (isExpanded) void exitLandscapeFullscreen(false);
                onOpenVlc();
              }}
              className="min-h-[36px] px-2.5 py-1 rounded-lg bg-black/70 hover:bg-black/90 border border-zinc-700 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <ExternalLink className="w-3.5 h-3.5 text-amber-400" />
              VLC
            </button>
          )}
        </div>
      </div>

      {/* Autoplay gesture overlay when browser paused initial start */}
      {autoplayBlocked && !streamError && (
        <div className="absolute inset-0 bg-black/55 flex flex-col items-center justify-center gap-3 z-15">
          <button
            type="button"
            onClick={handleTapStartLandscape}
            className="min-h-[52px] px-6 py-3 rounded-full bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold inline-flex items-center gap-2.5 shadow-2xl cursor-pointer"
          >
            <Play className="w-5 h-5 fill-white" />
            Tap to Play Landscape
          </button>
        </div>
      )}

      {streamError && (
        <div className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-5 text-center space-y-4 z-30">
          <p className="text-xs sm:text-sm font-medium text-red-300 max-w-md">{streamError}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                setUseProxySource(false);
                setStreamError(null);
                setRetryNonce((n) => n + 1);
              }}
              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold cursor-pointer"
            >
              Retry Stream
            </button>
            {onOpenVlc && (
              <button
                type="button"
                onClick={() => {
                  if (isExpanded) void exitLandscapeFullscreen(false);
                  onOpenVlc();
                }}
                className="min-h-[40px] px-3.5 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open in VLC
              </button>
            )}
            <button
              type="button"
              onClick={() => void copyDirectUrl()}
              className="min-h-[40px] px-3.5 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy Direct URL
            </button>
          </div>
        </div>
      )}

      {/* Player Controls Bar */}
      <div
        className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-3 sm:px-5 pt-6 pb-3 sm:pb-4 space-y-2 transition-opacity duration-200 z-20 ${
          controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <input
          type="range"
          min={0}
          max={duration || 100}
          step={0.5}
          value={Math.min(currentTime, duration || 100)}
          onChange={handleSeek}
          aria-label="Seek timeline"
          className="w-full h-2 accent-[#E50914] cursor-pointer"
        />

        <div className="flex items-center justify-between gap-2 text-zinc-100">
          <div className="flex items-center gap-1 sm:gap-2 min-w-0">
            <button
              type="button"
              onClick={togglePlay}
              aria-label={playing ? 'Pause' : 'Play'}
              className="min-w-[40px] min-h-[40px] p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
            >
              {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 fill-white" />}
            </button>

            <button
              type="button"
              onClick={() => seekBy(-10)}
              aria-label="Rewind 10 seconds"
              className="min-w-[40px] min-h-[40px] p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => seekBy(10)}
              aria-label="Forward 10 seconds"
              className="min-w-[40px] min-h-[40px] p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
            >
              <RotateCw className="w-4 h-4" />
            </button>

            <div className="hidden sm:flex items-center gap-1.5">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={muted ? 'Unmute' : 'Mute'}
                className="min-w-[40px] min-h-[40px] p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={handleVolumeChange}
                aria-label="Volume"
                className="w-20 h-1 accent-white cursor-pointer"
              />
            </div>

            <span className="ml-1 text-xs text-zinc-200 font-mono-tabular whitespace-nowrap">
              {formatTimecode(currentTime)} / {formatTimecode(duration)}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={toggleFitMode}
              aria-label={fitMode === 'cover' ? 'Switch to original fit' : 'Fill full screen'}
              title={fitMode === 'cover' ? 'Screen Cover (Crop to Fill)' : 'Original Aspect Fit'}
              className="min-h-[36px] px-2.5 py-1 rounded-md bg-zinc-900/90 border border-zinc-700 text-xs font-medium text-zinc-200 hover:bg-zinc-800 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              {fitMode === 'cover' ? (
                <>
                  <Maximize2 className="w-3.5 h-3.5 text-[#E50914]" />
                  <span>Cover</span>
                </>
              ) : (
                <>
                  <Minimize2 className="w-3.5 h-3.5" />
                  <span>Fit</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={cycleSpeed}
              aria-label="Playback speed"
              className="min-h-[36px] px-2.5 py-1 rounded-md bg-zinc-900/90 border border-zinc-700 text-xs font-mono-tabular text-zinc-200 hover:bg-zinc-800 cursor-pointer whitespace-nowrap"
            >
              {playbackRate}x
            </button>

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={isExpanded ? 'Exit landscape fullscreen' : 'Landscape fullscreen'}
              className="min-w-[40px] min-h-[40px] p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
            >
              {isExpanded ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>,
  );
});

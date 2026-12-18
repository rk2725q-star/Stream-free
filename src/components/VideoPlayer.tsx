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
  Check,
  Copy,
  ExternalLink,
  FastForward,
  Languages,
  Loader2,
  Lock,
  Maximize,
  Maximize2,
  Minimize,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Settings,
  Sun,
  Unlock,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '../context/AuthContext';
import { describeContentAudio } from '../context/PlaybackContext';
import {
  appendTrackQueryParam,
  canBrowserPlayAudioCodec,
  getSafeHlsConfig,
  isConstrainedTvBrowser,
} from '../lib/mediaSupport';
import {
  enterBrowserFullscreenLandscape,
  exitBrowserFullscreen,
  lockLandscapeOrientationOnce,
  unlockOrientationSafe,
} from '../lib/fullscreen';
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

type FitMode = 'contain' | 'cover' | 'zoom';

interface QualityOption {
  index: number;
  label: string;
  height: number;
}

interface AudioTrackOption {
  id: number;
  source: 'hls' | 'native' | 'server';
  label: string;
  shortLabel: string;
  language: string;
  codec?: string;
  active: boolean;
}

interface SubtitleTrackOption {
  id: number;
  source: 'hls' | 'native';
  label: string;
  active: boolean;
}

function deriveShortLangLabel(language: string, label: string, index: number): string {
  const map: Record<string, string> = {
    tam: 'TA',
    ta: 'TA',
    tamil: 'TA',
    tel: 'TE',
    te: 'TE',
    telugu: 'TE',
    hin: 'HI',
    hi: 'HI',
    hindi: 'HI',
    mal: 'ML',
    ml: 'ML',
    malayalam: 'ML',
    kan: 'KN',
    kn: 'KN',
    kannada: 'KN',
    eng: 'EN',
    en: 'EN',
    english: 'EN',
    kor: 'KO',
    ko: 'KO',
    jpn: 'JA',
    ja: 'JA',
    spa: 'ES',
    es: 'ES',
    fre: 'FR',
    fra: 'FR',
    fr: 'FR',
  };
  const key = language.trim().toLowerCase();
  if (map[key]) return map[key];
  const labelWord = label.trim().split(/[\s(·]/)[0]?.toLowerCase() || '';
  if (map[labelWord]) return map[labelWord];
  const clean = (language && language !== 'und' ? language : label).replace(/[^a-zA-Z]/g, '');
  return clean ? clean.slice(0, 2).toUpperCase() : `A${index + 1}`;
}

interface NativeAudioTrackItem {
  id?: string;
  kind?: string;
  label?: string;
  language?: string;
  enabled: boolean;
}

interface NativeAudioTrackList {
  length: number;
  [index: number]: NativeAudioTrackItem;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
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
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const startedRef = useRef(false);
  const lastSyncRef = useRef(0);
  const hideControlsTimerRef = useRef<number | null>(null);
  const seekHudTimerRef = useRef<number | null>(null);
  const statusHudTimerRef = useRef<number | null>(null);
  const gestureHudTimerRef = useRef<number | null>(null);
  const fsHistoryPushedRef = useRef(false);
  const onPlaybackStartRef = useRef(onPlaybackStart);
  onPlaybackStartRef.current = onPlaybackStart;

  // Tap & gesture tracking
  const tapTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; zone: 'left' | 'center' | 'right' }>({
    time: 0,
    zone: 'center',
  });
  const swipeStartRef = useRef<{
    x: number;
    y: number;
    side: 'left' | 'right';
    startVal: number;
    active: boolean;
  } | null>(null);

  const [probe, setProbe] = useState<StreamProbeResult | null>(preloadedProbe ?? null);
  const [probing, setProbing] = useState(preloadedProbe ? false : true);
  const [useProxySource, setUseProxySource] = useState(false);
  const [serverTrackOverride, setServerTrackOverride] = useState<number | null>(null);
  const [hlsAvailable, setHlsAvailable] = useState<boolean | null>(null);
  const [forceH264Fallback, setForceH264Fallback] = useState(false);
  const [hlsSeekOffset, setHlsSeekOffset] = useState(0);
  const [hlsTotalDuration, setHlsTotalDuration] = useState(0);
  const rawBaseProbeRef = useRef<StreamProbeResult | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.95);
  const [brightness, setBrightness] = useState(1);
  const [currentTime, setCurrentTime] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);

  // Seekbar drag & hover state
  const [draggingSeek, setDraggingSeek] = useState(false);
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);

  // Quality, audio/subtitle tracks & popovers
  const [qualityOptions, setQualityOptions] = useState<QualityOption[]>([]);
  const [selectedQuality, setSelectedQuality] = useState<number>(-1);
  const [audioTracks, setAudioTracks] = useState<AudioTrackOption[]>([]);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrackOption[]>([]);
  const [activePopover, setActivePopover] = useState<'none' | 'quality' | 'speed' | 'audio'>('none');

  // Fullscreen, fit, lock & HUD state
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(() =>
    Boolean(typeof document !== 'undefined' && document.fullscreenElement),
  );
  const [cinemaLandscape, setCinemaLandscape] = useState(autoLandscape);
  const [fitMode, setFitMode] = useState<FitMode>(autoLandscape ? 'cover' : 'contain');
  const [isLocked, setIsLocked] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const controlsVisibleRef = useRef(controlsVisible);
  controlsVisibleRef.current = controlsVisible;
  const justSwipedRef = useRef(false);
  const [seekHud, setSeekHud] = useState<{ side: 'left' | 'right'; seconds: number } | null>(null);
  const [statusHud, setStatusHud] = useState<string | null>(null);
  const [gestureHud, setGestureHud] = useState<{ kind: 'volume' | 'brightness'; value: number } | null>(
    null,
  );
  const [nextEpDismissed, setNextEpDismissed] = useState(false);
  const [nextEpCountdown, setNextEpCountdown] = useState<number | null>(null);

  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 720,
  }));

  const [streamError, setStreamError] = useState<string | null>(null);
  const [resumedFrom, setResumedFrom] = useState<number | null>(null);

  const isExpanded = cinemaLandscape || isNativeFullscreen;
  const isPortraitViewport = viewport.height > viewport.width;
  const needsCssRotateLandscape = isExpanded && isPortraitViewport;

  const showStatusHud = useCallback((label: string) => {
    setStatusHud(label);
    if (statusHudTimerRef.current) window.clearTimeout(statusHudTimerRef.current);
    statusHudTimerRef.current = window.setTimeout(() => setStatusHud(null), 1300);
  }, []);

  const revealControls = useCallback(() => {
    if (tapTimerRef.current) {
      window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }
    setControlsVisible(true);
    controlsVisibleRef.current = true;
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    if (playing && !streamError && activePopover === 'none' && !draggingSeek) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
        controlsVisibleRef.current = false;
      }, 4000);
    }
  }, [activePopover, draggingSeek, playing, streamError]);

  useEffect(() => {
    if (!playing || streamError || activePopover !== 'none' || draggingSeek) {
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
  }, [activePopover, draggingSeek, playing, revealControls, streamError]);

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
    const orientationObj = screen.orientation as EventTarget | undefined;
    orientationObj?.addEventListener?.('change', syncViewport);
    return () => {
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', syncViewport);
      orientationObj?.removeEventListener?.('change', syncViewport);
    };
  }, []);

  const enterLandscapeFullscreen = useCallback(async () => {
    setCinemaLandscape(true);
    setFitMode('cover');
    const fsGranted = await enterBrowserFullscreenLandscape();
    if (!fsGranted && !fsHistoryPushedRef.current) {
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
    setViewport({ width: window.innerWidth, height: window.innerHeight });
  }, []);

  const exitLandscapeFullscreen = useCallback(async (viaPopState = false) => {
    setCinemaLandscape(false);
    setIsLocked(false);
    setFitMode('contain');
    setActivePopover('none');
    await exitBrowserFullscreen();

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

  // Sync if VideoPlayer mounted directly with autoLandscape (?play=browser)
  useEffect(() => {
    if (!autoLandscape) return;
    setCinemaLandscape(true);
    setFitMode('cover');
    if (document.fullscreenElement) {
      setIsNativeFullscreen(true);
      void lockLandscapeOrientationOnce();
    }
  }, [autoLandscape]);

  // Clean up fullscreen and timers when leaving WatchPage
  useEffect(() => {
    return () => {
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
      if (hideControlsTimerRef.current) window.clearTimeout(hideControlsTimerRef.current);
      if (seekHudTimerRef.current) window.clearTimeout(seekHudTimerRef.current);
      if (statusHudTimerRef.current) window.clearTimeout(statusHudTimerRef.current);
      if (gestureHudTimerRef.current) window.clearTimeout(gestureHudTimerRef.current);
      if (document.fullscreenElement) {
        void exitBrowserFullscreen();
      } else {
        unlockOrientationSafe();
      }
    };
  }, []);

  // Sync native fullscreen change & mobile Back / Escape button exit
  useEffect(() => {
    const onFullscreenChange = () => {
      const fsActive = Boolean(document.fullscreenElement);
      setIsNativeFullscreen(fsActive);
      if (fsActive) {
        setFitMode('cover');
        void lockLandscapeOrientationOnce();
      } else {
        unlockOrientationSafe();
        setCinemaLandscape(false);
        setIsLocked(false);
        setFitMode('contain');
        fsHistoryPushedRef.current = false;
      }
    };

    const onPopState = () => {
      if (cinemaLandscape || document.fullscreenElement) {
        void exitLandscapeFullscreen(true);
      }
    };

    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);
    window.addEventListener('popstate', onPopState);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
      window.removeEventListener('popstate', onPopState);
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

  const upgradeProbeIfNeeded = useCallback(
    async (baseProbe: StreamProbeResult, forceH264 = forceH264Fallback, seekSec = 0): Promise<StreamProbeResult> => {
      rawBaseProbeRef.current = baseProbe;
      if (baseProbe.kind !== 'video') return baseProbe;

      try {
        const hevcSupported =
          !forceH264 &&
          typeof MediaSource !== 'undefined' &&
          typeof MediaSource.isTypeSupported === 'function' &&
          (MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L93.B0"') ||
            MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"'))
            ? '1'
            : '0';
        const qs = new URLSearchParams({
          contentId: content.id,
          smart: '1',
          hevc: hevcSupported,
          seek: String(Math.max(0, Math.floor(seekSec))),
        });
        if (episode?.id) qs.set('ep', episode.id);
        const hlsRes = await fetch(`/api/hls/start?${qs.toString()}`, { cache: 'no-store' });
        const hlsData = (await hlsRes.json().catch(() => null)) as {
          ok?: boolean;
          available?: boolean;
          needsTransmux?: boolean;
          masterUrl?: string;
          seekSec?: number;
          probe?: {
            durationSec?: number;
            audioTracks?: Array<{
              audioPos: number;
              language: string;
              label: string;
              codec?: string;
              isDefault?: boolean;
            }>;
          };
        } | null;
        if (typeof hlsData?.available === 'boolean') {
          setHlsAvailable(hlsData.available);
        }
        if (
          hlsRes.ok &&
          hlsData?.ok &&
          hlsData.available &&
          hlsData.needsTransmux !== false &&
          hlsData.masterUrl
        ) {
          setHlsSeekOffset(hlsData.seekSec || 0);
          if (hlsData.probe?.durationSec && hlsData.probe.durationSec > 0) {
            setHlsTotalDuration(hlsData.probe.durationSec);
          }
          const mappedTracks = hlsData.probe?.audioTracks?.map((a, idx) => ({
            trackNumber: typeof a.audioPos === 'number' ? a.audioPos : idx,
            language: a.language || 'und',
            label: a.label || `Audio ${idx + 1}`,
            codec: a.codec,
            isDefault: Boolean(a.isDefault) || idx === 0,
          }));
          return {
            ...baseProbe,
            kind: 'hls',
            directUrl: hlsData.masterUrl,
            proxyUrl: hlsData.masterUrl,
            ...(mappedTracks && mappedTracks.length > 0 ? { audioTracks: mappedTracks } : {}),
          };
        }
      } catch {
        // Ignore and keep original direct/proxy probe
      }
      setHlsSeekOffset(0);
      return baseProbe;
    },
    [content.id, episode?.id, forceH264Fallback],
  );

  useEffect(() => {
    if (preloadedProbe && retryNonce === 0) {
      let cancelled = false;
      setProbe(preloadedProbe);
      setProbing(false);
      setUseProxySource(preloadedProbe.kind === 'hls');
      if (preloadedProbe.kind === 'video') {
        void upgradeProbeIfNeeded(preloadedProbe).then((upgraded) => {
          if (!cancelled && upgraded !== preloadedProbe) {
            setProbe(upgraded);
            setUseProxySource(false);
          }
        });
      }
      return () => {
        cancelled = true;
      };
    }
  }, [preloadedProbe, retryNonce, upgradeProbeIfNeeded]);

  useEffect(() => {
    setNextEpDismissed(false);
    setNextEpCountdown(null);
    setQualityOptions([]);
    setSelectedQuality(-1);
    setAudioTracks([]);
    setSubtitleTracks([]);

    if ((preloadedProbe && retryNonce === 0) || probingExternal) {
      setProbing(probingExternal);
      return;
    }

    let cancelled = false;
    startedRef.current = false;
    setProbe(null);
    setProbing(true);
    setUseProxySource(false);
    setServerTrackOverride(null);
    setStreamError(null);
    setResumedFrom(null);
    setCurrentTime(0);
    setBufferedEnd(0);
    setDuration(0);
    setHlsSeekOffset(0);
    setHlsTotalDuration(0);

    const runProbe = async () => {
      try {
        const res = await fetch(`/api/stream-probe/${encodeURIComponent(content.id)}${epQuery}`);
        if (!res.ok) throw new Error('Probe unavailable');
        const rawProbe = (await res.json()) as StreamProbeResult;
        const data = await upgradeProbeIfNeeded(rawProbe);
        if (!cancelled) {
          setProbe(data);
          setUseProxySource(data.kind === 'hls' && data.directUrl === rawProbe.directUrl);
        }
      } catch {
        if (!cancelled) {
          const isHls = /\.m3u8(\?.*)?$/i.test(effectiveStreamUrl);
          const fallbackProbe = await upgradeProbeIfNeeded({
            kind: isHls ? 'hls' : 'video',
            directUrl: effectiveStreamUrl,
            proxyUrl: `/api/stream-proxy/${encodeURIComponent(content.id)}${epQuery}`,
          });
          if (!cancelled) {
            setProbe(fallbackProbe);
            if (fallbackProbe.kind === 'hls') setUseProxySource(false);
          }
        }
      } finally {
        if (!cancelled) setProbing(false);
      }
    };

    void runProbe();
    return () => {
      cancelled = true;
    };
  }, [content.id, effectiveStreamUrl, epQuery, preloadedProbe, probingExternal, retryNonce, upgradeProbeIfNeeded]);

  const torrentBufferingProbe = probe?.kind === 'torrent_buffering' ? probe : null;

  useEffect(() => {
    if (!torrentBufferingProbe) return;
    let cancelled = false;
    const pollTorrent = async () => {
      try {
        const qs = new URLSearchParams({ contentId: content.id });
        if (episode?.id) qs.set('ep', episode.id);
        if (torrentBufferingProbe.infoHash) qs.set('infoHash', torrentBufferingProbe.infoHash);
        if (typeof torrentBufferingProbe.fileIdx === 'number') {
          qs.set('fileIdx', String(torrentBufferingProbe.fileIdx));
        }
        if (torrentBufferingProbe.targetName) qs.set('targetName', torrentBufferingProbe.targetName);
        const res = await fetch(`/api/torrent/status?${qs.toString()}`, {
          credentials: 'include',
        });
        const data = (await res.json()) as {
          status?: string;
          progress?: number;
          numPeers?: number;
          streamUrl?: string;
          message?: string;
        };
        if (cancelled) return;
        if (data.status === 'ready' && data.streamUrl) {
          toast.success('Torrent stream ready — playing now!');
          setProbe({
            kind: /\.m3u8(\?|$)/i.test(data.streamUrl) ? 'hls' : 'video',
            directUrl: data.streamUrl,
            proxyUrl: `/api/stream-proxy/${encodeURIComponent(content.id)}${epQuery}`,
          });
          setRetryNonce((n) => n + 1);
          return;
        }
        if (data.status === 'unconfigured') {
          setProbe({
            kind: 'torrent_engine_unconfigured',
            magnetUri: effectiveStreamUrl,
            message: data.message,
          });
          return;
        }
        if (data.status === 'error') {
          setStreamError(data.message || 'Torrent Engine buffering failed. Try repair link.');
          return;
        }
        setProbe((prev) =>
          prev?.kind === 'torrent_buffering'
            ? {
                ...prev,
                progress:
                  typeof data.progress === 'number'
                    ? Math.max(prev.progress, data.progress)
                    : prev.progress,
                numPeers: typeof data.numPeers === 'number' ? data.numPeers : prev.numPeers,
                message: data.message || prev.message,
              }
            : prev,
        );
      } catch {
        // Keep polling on transient network errors
      }
    };
    const timer = window.setInterval(() => {
      void pollTorrent();
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    content.id,
    effectiveStreamUrl,
    epQuery,
    episode?.id,
    torrentBufferingProbe?.fileIdx,
    torrentBufferingProbe?.infoHash,
    torrentBufferingProbe?.targetName,
    Boolean(torrentBufferingProbe),
  ]);

  useEffect(() => {
    if (probe?.kind === 'embed' && !startedRef.current) {
      startedRef.current = true;
      onPlaybackStartRef.current?.();
    }
  }, [probe]);

  useEffect(() => {
    if (probing || !probe) return;
    if (
      probe.kind === 'embed' ||
      probe.kind === 'webpage' ||
      probe.kind === 'torrent_buffering' ||
      probe.kind === 'torrent_engine_unconfigured'
    ) {
      return;
    }

    const video = videoRef.current;
    if (!video) return;

    setStreamError(null);
    setAutoplayBlocked(false);
    setBuffering(true);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const directSrc = (probe.directUrl || effectiveStreamUrl).trim();
    const rawProxyBase = probe.proxyUrl || `/api/stream-proxy/${encodeURIComponent(content.id)}${epQuery}`;
    const proxyBase =
      serverTrackOverride !== null && !/\.m3u8(\?|$)/i.test(rawProxyBase) && !/^\/api\/hls\//i.test(rawProxyBase)
        ? appendTrackQueryParam(rawProxyBase, serverTrackOverride)
        : rawProxyBase;
    const activeSrc = useProxySource || serverTrackOverride !== null ? proxyBase : directSrc;
    const isHls = probe.kind === 'hls' || /\.m3u8(\?.*)?$/i.test(activeSrc);

    const syncServerProbeTracks = () => {
      if ('audioTracks' in probe && probe.audioTracks && probe.audioTracks.length > 0) {
        const list = probe.audioTracks.map((t, idx) => ({
          id: t.trackNumber,
          source: 'server' as const,
          label: t.label,
          shortLabel: deriveShortLangLabel(t.language, t.label, idx),
          language: t.language,
          codec: t.codec,
          active:
            serverTrackOverride !== null
              ? t.trackNumber === serverTrackOverride
              : Boolean(t.isDefault) || idx === 0,
        }));
        setAudioTracks(list);
      }
    };

    const syncNativeTracks = () => {
      const nativeAudio = (video as unknown as { audioTracks?: NativeAudioTrackList }).audioTracks;
      if (nativeAudio && nativeAudio.length > 0) {
        const list: AudioTrackOption[] = [];
        for (let i = 0; i < nativeAudio.length; i += 1) {
          const t = nativeAudio[i];
          const lang = (t.language || 'und').trim();
          const rawLabel = (t.label || '').trim();
          const label = rawLabel || (lang !== 'und' ? lang.toUpperCase() : `Track ${i + 1}`);
          list.push({
            id: i,
            source: 'native',
            label,
            shortLabel: deriveShortLangLabel(lang, label, i),
            language: lang,
            active: Boolean(t.enabled),
          });
        }
        setAudioTracks(list);
      } else {
        syncServerProbeTracks();
      }

      if (video.textTracks && video.textTracks.length > 0) {
        const subs: SubtitleTrackOption[] = [];
        for (let i = 0; i < video.textTracks.length; i += 1) {
          const tt = video.textTracks[i];
          if (tt.kind !== 'subtitles' && tt.kind !== 'captions') continue;
          subs.push({
            id: i,
            source: 'native',
            label: tt.label || (tt.language ? tt.language.toUpperCase() : `Subtitle ${i + 1}`),
            active: tt.mode === 'showing',
          });
        }
        setSubtitleTracks(subs);
      }
    };

    const restoreSavedPosition = () => {
      setBuffering(false);
      syncNativeTracks();

      const pendingSeek = pendingSeekRef.current;
      pendingSeekRef.current = null;
      if (typeof pendingSeek === 'number' && pendingSeek > 0 && (!video.duration || pendingSeek < video.duration - 2)) {
        video.currentTime = pendingSeek;
      } else {
        const saved = getLocalProgress(progressStorageId);
        if (saved > 5 && video.duration && saved < video.duration - 10) {
          video.currentTime = saved;
          setResumedFrom(saved);
        }
      }
      if (autoPlay) {
        void video.play().catch(() => {
          setAutoplayBlocked(true);
        });
      }
    };

    if (isHls && Hls.isSupported()) {
      const hls = new Hls(getSafeHlsConfig());
      hlsRef.current = hls;

      const syncHlsTracks = () => {
        if (hls.audioTracks && hls.audioTracks.length > 0) {
          setAudioTracks(
            hls.audioTracks.map((t, idx) => ({
              id: t.id,
              source: 'hls',
              label: t.name || (t.lang ? t.lang.toUpperCase() : `Audio ${idx + 1}`),
              shortLabel: deriveShortLangLabel(t.lang || '', t.name || '', idx),
              language: t.lang || 'und',
              active: t.id === hls.audioTrack,
            })),
          );
        } else {
          syncServerProbeTracks();
        }
        if (hls.subtitleTracks && hls.subtitleTracks.length > 0) {
          setSubtitleTracks(
            hls.subtitleTracks.map((s, idx) => ({
              id: s.id,
              source: 'hls',
              label: s.name || (s.lang ? s.lang.toUpperCase() : `Subtitle ${idx + 1}`),
              active: s.id === hls.subtitleTrack,
            })),
          );
        }
      };

      hls.loadSource(activeSrc);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
        const levels: QualityOption[] = data.levels
          .map((lvl, idx) => ({
            index: idx,
            height: lvl.height || 0,
            label: lvl.height ? `${lvl.height}p` : `Stream ${idx + 1}`,
          }))
          .sort((a, b) => b.height - a.height);
        setQualityOptions(levels);
        setSelectedQuality(-1);
        if (hls.audioTracks && hls.audioTracks.length > 0 && hls.audioTrack < 0) {
          hls.audioTrack = 0;
        }
        syncHlsTracks();
        restoreSavedPosition();
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, syncHlsTracks);
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, syncHlsTracks);
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, syncHlsTracks);
      hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, syncHlsTracks);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          if (!forceH264Fallback) {
            pendingSeekRef.current = video.currentTime || 0;
            setForceH264Fallback(true);
            setRetryNonce((n) => n + 1);
            return;
          }
          hls.recoverMediaError();
          return;
        }
        if (!useProxySource && !activeSrc.startsWith('/api/hls/')) {
          setUseProxySource(true);
          return;
        }
        setBuffering(false);
        setStreamError('Stream connection interrupted. Retry playback or open the direct stream in VLC.');
      });
    } else {
      syncServerProbeTracks();
      video.setAttribute('referrerpolicy', 'no-referrer');
      video.src = activeSrc;
      const onLoaded = () => restoreSavedPosition();
      video.addEventListener('loadedmetadata', onLoaded, { once: true });

      const nativeAudio = (video as unknown as { audioTracks?: NativeAudioTrackList }).audioTracks;
      nativeAudio?.addEventListener?.('addtrack', syncNativeTracks);
      nativeAudio?.addEventListener?.('change', syncNativeTracks);
      return () => {
        nativeAudio?.removeEventListener?.('addtrack', syncNativeTracks);
        nativeAudio?.removeEventListener?.('change', syncNativeTracks);
        if (hlsRef.current) {
          hlsRef.current.destroy();
          hlsRef.current = null;
        }
      };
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
    serverTrackOverride,
    useProxySource,
  ]);

  const togglePlay = useCallback(() => {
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
  }, [revealControls]);

  const handleTapStartLandscape = () => {
    const video = videoRef.current;
    setAutoplayBlocked(false);
    void enterLandscapeFullscreen();
    if (video && video.paused) {
      void video.play();
    }
  };

  const isFfmpegHlsSession = Boolean(
    probe?.kind === 'hls' && 'directUrl' in probe && probe.directUrl && /\/api\/hls\//i.test(probe.directUrl),
  );
  const displayDuration = isFfmpegHlsSession ? hlsTotalDuration || hlsSeekOffset + duration : duration;
  const displayCurrentTime = isFfmpegHlsSession ? hlsSeekOffset + currentTime : currentTime;
  const displayBufferedEnd = isFfmpegHlsSession ? hlsSeekOffset + bufferedEnd : bufferedEnd;

  const jumpToTime = useCallback(
    (targetGlobalSec: number) => {
      const video = videoRef.current;
      if (!video) return;
      const upper = displayDuration > 0 ? Math.max(0, displayDuration - 1) : targetGlobalSec;
      const clamped = Math.max(0, Math.min(upper, targetGlobalSec));

      if (isFfmpegHlsSession && rawBaseProbeRef.current) {
        const targetLocal = clamped - hlsSeekOffset;
        const horizonLocal = Math.max(
          bufferedEnd,
          video.duration && Number.isFinite(video.duration) ? video.duration : 0,
        );
        if (targetLocal >= 0 && targetLocal <= horizonLocal + 2) {
          video.currentTime = targetLocal;
          setCurrentTime(targetLocal);
        } else {
          setBuffering(true);
          void upgradeProbeIfNeeded(rawBaseProbeRef.current, forceH264Fallback, Math.floor(clamped)).then(
            (jumped) => {
              setProbe(jumped);
              setUseProxySource(false);
            },
          );
        }
        return;
      }

      video.currentTime = clamped;
      setCurrentTime(clamped);
    },
    [bufferedEnd, displayDuration, forceH264Fallback, hlsSeekOffset, isFfmpegHlsSession, upgradeProbeIfNeeded],
  );

  const seekBy = useCallback(
    (delta: number, showRipple = false) => {
      const video = videoRef.current;
      if (!video) return;
      const baseNow = isFfmpegHlsSession ? hlsSeekOffset + video.currentTime : video.currentTime;
      jumpToTime(baseNow + delta);
      if (showRipple) {
        const side: 'left' | 'right' = delta < 0 ? 'left' : 'right';
        setSeekHud((prev) => ({
          side,
          seconds:
            prev && prev.side === side
              ? prev.seconds + Math.abs(delta)
              : Math.abs(delta),
        }));
        if (seekHudTimerRef.current) window.clearTimeout(seekHudTimerRef.current);
        seekHudTimerRef.current = window.setTimeout(() => setSeekHud(null), 700);
      }
      revealControls();
    },
    [hlsSeekOffset, isFfmpegHlsSession, jumpToTime, revealControls],
  );

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
    showStatusHud(video.muted ? 'Muted' : `Volume ${Math.round(video.volume * 100)}%`);
    revealControls();
  }, [revealControls, showStatusHud]);

  const cycleFitMode = useCallback(() => {
    setFitMode((prev) => {
      const next: FitMode = prev === 'contain' ? 'cover' : prev === 'cover' ? 'zoom' : 'contain';
      showStatusHud(
        next === 'cover' ? 'Fill Screen (Notch)' : next === 'zoom' ? 'Cinema Zoom' : 'Original Fit',
      );
      return next;
    });
    revealControls();
  }, [revealControls, showStatusHud]);

  const toggleFullscreen = useCallback(async () => {
    if (isExpanded) {
      await exitLandscapeFullscreen(false);
    } else {
      await enterLandscapeFullscreen();
    }
  }, [enterLandscapeFullscreen, exitLandscapeFullscreen, isExpanded]);

  // Desktop keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (
        probe?.kind === 'embed' ||
        probe?.kind === 'webpage' ||
        probe?.kind === 'torrent_buffering' ||
        probe?.kind === 'torrent_engine_unconfigured'
      ) {
        if (e.key === 'Escape' && isExpanded) void exitLandscapeFullscreen(false);
        return;
      }

      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowLeft':
        case 'j':
        case 'J':
          e.preventDefault();
          seekBy(-10, true);
          break;
        case 'ArrowRight':
        case 'l':
        case 'L':
          e.preventDefault();
          seekBy(10, true);
          break;
        case 'ArrowUp':
          if (videoRef.current) {
            e.preventDefault();
            const v = Math.min(1, videoRef.current.volume + 0.1);
            videoRef.current.volume = v;
            videoRef.current.muted = false;
            setVolume(v);
            setMuted(false);
            showStatusHud(`Volume ${Math.round(v * 100)}%`);
          }
          break;
        case 'ArrowDown':
          if (videoRef.current) {
            e.preventDefault();
            const v = Math.max(0, videoRef.current.volume - 0.1);
            videoRef.current.volume = v;
            videoRef.current.muted = v === 0;
            setVolume(v);
            setMuted(v === 0);
            showStatusHud(`Volume ${Math.round(v * 100)}%`);
          }
          break;
        case 'm':
        case 'M':
          e.preventDefault();
          toggleMute();
          break;
        case 'f':
        case 'F':
          e.preventDefault();
          void toggleFullscreen();
          break;
        case 'c':
        case 'C':
          e.preventDefault();
          cycleFitMode();
          break;
        case 'Escape':
          if (activePopover !== 'none') {
            setActivePopover('none');
          } else if (isExpanded && !document.fullscreenElement) {
            void exitLandscapeFullscreen(false);
          }
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activePopover,
    cycleFitMode,
    exitLandscapeFullscreen,
    isExpanded,
    probe?.kind,
    seekBy,
    showStatusHud,
    toggleFullscreen,
    toggleMute,
    togglePlay,
  ]);

  // Next episode countdown timer
  useEffect(() => {
    if (!nextEpisode || !onSelectEpisode || nextEpDismissed) {
      setNextEpCountdown(null);
      return;
    }
    if (duration > 30 && duration - currentTime <= 10 && currentTime > 5) {
      const remaining = Math.max(0, Math.ceil(duration - currentTime));
      setNextEpCountdown(remaining);
    } else {
      setNextEpCountdown(null);
    }
  }, [currentTime, duration, nextEpDismissed, nextEpisode, onSelectEpisode]);

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    if (!video) return;
    const next = Number(e.target.value);
    video.volume = next;
    video.muted = next === 0;
    setVolume(next);
    setMuted(next === 0);
  };

  const applySpeed = (rate: number) => {
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
    setPlaybackRate(rate);
    setActivePopover('none');
    showStatusHud(`${rate}x Speed`);
    revealControls();
  };

  const applyQuality = (levelIndex: number, label: string) => {
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelIndex;
    }
    setSelectedQuality(levelIndex);
    setActivePopover('none');
    showStatusHud(`Quality: ${label}`);
    revealControls();
  };

  const applyAudioTrack = (opt: AudioTrackOption) => {
    const video = videoRef.current;
    if (opt.source === 'hls' && hlsRef.current) {
      hlsRef.current.audioTrack = opt.id;
      setAudioTracks((prev) => prev.map((t) => ({ ...t, active: t.id === opt.id })));
      setActivePopover('none');
      showStatusHud(`Audio: ${opt.label}`);
      revealControls();
    } else if (opt.source === 'native' && video) {
      const nativeAudio = (video as unknown as { audioTracks?: NativeAudioTrackList }).audioTracks;
      if (nativeAudio) {
        for (let i = 0; i < nativeAudio.length; i += 1) {
          nativeAudio[i].enabled = i === opt.id;
        }
      }
      setAudioTracks((prev) => prev.map((t) => ({ ...t, active: t.id === opt.id })));
      setActivePopover('none');
      showStatusHud(`Audio: ${opt.label}`);
      revealControls();
    } else if (opt.source === 'server' && video) {
      pendingSeekRef.current = video.currentTime || 0;
      setAudioTracks((prev) => prev.map((t) => ({ ...t, active: t.id === opt.id })));
      setServerTrackOverride(opt.id);
      setUseProxySource(true);
      setActivePopover('none');
      showStatusHud(`Audio: ${opt.label}`);
      revealControls();
    }
  };

  const applySubtitleTrack = (trackId: number, label: string) => {
    const video = videoRef.current;
    const hls = hlsRef.current;
    if (hls && subtitleTracks.some((s) => s.source === 'hls')) {
      hls.subtitleTrack = trackId;
    } else if (video && video.textTracks) {
      for (let i = 0; i < video.textTracks.length; i += 1) {
        video.textTracks[i].mode = i === trackId ? 'showing' : 'disabled';
      }
    }
    setSubtitleTracks((prev) => prev.map((s) => ({ ...s, active: s.id === trackId })));
    setActivePopover('none');
    showStatusHud(trackId === -1 ? 'Subtitles Off' : `Subtitles: ${label}`);
    revealControls();
  };

  const launchVlcFromPlayer = () => {
    const video = videoRef.current;
    if (video && !video.paused) {
      video.pause();
    }
    onOpenVlc?.();
    if (isExpanded) {
      window.setTimeout(() => {
        void exitLandscapeFullscreen(false);
      }, 150);
    }
  };

  // Pointer / Touch Seekbar scrubbing
  const seekFromClientPoint = (clientX: number, clientY: number) => {
    const bar = progressBarRef.current;
    const video = videoRef.current;
    if (!bar || !video) return;
    const rect = bar.getBoundingClientRect();
    const ratio = needsCssRotateLandscape
      ? Math.max(0, Math.min(1, (clientY - rect.top) / (rect.height || 1)))
      : Math.max(0, Math.min(1, (clientX - rect.left) / (rect.width || 1)));
    const next = ratio * (displayDuration || 0);
    setHoverRatio(ratio);
    jumpToTime(next);
  };

  // Surface tap / double-tap / vertical swipe gesture handling
  const handleSurfaceClick = (clientX: number, clientY: number) => {
    if (justSwipedRef.current) {
      return;
    }
    if (autoplayBlocked) {
      handleTapStartLandscape();
      return;
    }
    if (isLocked) {
      revealControls();
      return;
    }
    if (activePopover !== 'none') {
      setActivePopover('none');
      revealControls();
      return;
    }
    const el = wrapperRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const relX = needsCssRotateLandscape
      ? (clientY - rect.top) / (rect.height || 1)
      : (clientX - rect.left) / (rect.width || 1);
    const zone: 'left' | 'center' | 'right' =
      relX < 0.34 ? 'left' : relX > 0.66 ? 'right' : 'center';

    const now = Date.now();
    const prev = lastTapRef.current;

    if (now - prev.time < 280 && prev.zone === zone) {
      if (tapTimerRef.current) {
        window.clearTimeout(tapTimerRef.current);
        tapTimerRef.current = null;
      }
      lastTapRef.current = { time: 0, zone: 'center' };
      if (zone === 'left') {
        seekBy(-10, true);
      } else if (zone === 'right') {
        seekBy(10, true);
      } else {
        void toggleFullscreen();
      }
      return;
    }

    lastTapRef.current = { time: now, zone };

    // Snapshot before any timer so mobile touch never flips newly shown controls off
    if (!controlsVisibleRef.current) {
      revealControls();
      return;
    }

    if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
    tapTimerRef.current = window.setTimeout(() => {
      tapTimerRef.current = null;
      if (hideControlsTimerRef.current) {
        window.clearTimeout(hideControlsTimerRef.current);
        hideControlsTimerRef.current = null;
      }
      setControlsVisible(false);
      controlsVisibleRef.current = false;
    }, 230);
  };

  const handleTouchStartSurface = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!isExpanded || isLocked || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const el = wrapperRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const relX = needsCssRotateLandscape
      ? (touch.clientY - rect.top) / (rect.height || 1)
      : (touch.clientX - rect.left) / (rect.width || 1);
    const side: 'left' | 'right' = relX < 0.5 ? 'left' : 'right';
    swipeStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      side,
      startVal: side === 'left' ? brightness : volume,
      active: false,
    };
  };

  const handleTouchMoveSurface = (e: React.TouchEvent<HTMLDivElement>) => {
    const st = swipeStartRef.current;
    if (!st || e.touches.length !== 1 || !isExpanded || isLocked) return;
    const touch = e.touches[0];
    const dy = needsCssRotateLandscape ? touch.clientX - st.x : st.y - touch.clientY;
    const dx = needsCssRotateLandscape ? touch.clientY - st.y : touch.clientX - st.x;
    if (!st.active && Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx)) {
      st.active = true;
    }
    if (!st.active) return;

    const delta = dy / 180;
    if (st.side === 'left') {
      const nextB = Math.max(0.35, Math.min(1.35, Number((st.startVal + delta).toFixed(2))));
      setBrightness(nextB);
      setGestureHud({ kind: 'brightness', value: Math.round(((nextB - 0.35) / 1.0) * 100) });
    } else if (videoRef.current) {
      const nextV = Math.max(0, Math.min(1, Number((st.startVal + delta).toFixed(2))));
      videoRef.current.volume = nextV;
      videoRef.current.muted = nextV === 0;
      setVolume(nextV);
      setMuted(nextV === 0);
      setGestureHud({ kind: 'volume', value: Math.round(nextV * 100) });
    }
    if (gestureHudTimerRef.current) window.clearTimeout(gestureHudTimerRef.current);
    gestureHudTimerRef.current = window.setTimeout(() => setGestureHud(null), 900);
  };

  const handleTouchEndSurface = () => {
    if (swipeStartRef.current?.active) {
      justSwipedRef.current = true;
      window.setTimeout(() => {
        justSwipedRef.current = false;
      }, 350);
    }
    swipeStartRef.current = null;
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
    ? 'fixed inset-0 w-full h-full z-100 bg-black overflow-hidden'
    : 'relative w-full aspect-video max-h-[78dvh] rounded-2xl overflow-hidden bg-black border border-zinc-800 shadow-2xl';

  const stageGeometryClass = needsCssRotateLandscape
    ? 'fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rotate-90 w-dvh h-dvw bg-black overflow-hidden'
    : 'relative w-full h-full bg-black overflow-hidden';

  const safeTopClass = needsCssRotateLandscape ? 'sv-rotated-safe-top' : 'sv-safe-top';
  const safeBottomClass = needsCssRotateLandscape ? 'sv-rotated-safe-bottom' : 'sv-safe-bottom';

  const videoFitClass =
    fitMode === 'cover'
      ? 'object-cover'
      : fitMode === 'zoom'
        ? 'object-cover scale-[1.14]'
        : 'object-contain';

  const isLiveStream =
    content.type === 'live' ||
    (!Number.isFinite(duration) && (probe?.kind === 'hls' || /\.m3u8(\?|$)/i.test(effectiveStreamUrl)));
  const finiteDuration = Number.isFinite(displayDuration) && displayDuration > 0 ? displayDuration : 0;
  const playedPct = isLiveStream
    ? 100
    : finiteDuration > 0
      ? Math.min(100, Math.max(0, (displayCurrentTime / finiteDuration) * 100))
      : 0;
  const bufferedPct = isLiveStream
    ? 100
    : finiteDuration > 0
      ? Math.min(100, Math.max(0, (displayBufferedEnd / finiteDuration) * 100))
      : 0;
  const activeQualityLabel =
    selectedQuality === -1
      ? 'Auto'
      : qualityOptions.find((q) => q.index === selectedQuality)?.label || 'Auto';
  const activeAudioTrack = audioTracks.find((t) => t.active) || audioTracks[0] || null;
  const audioSummary = describeContentAudio(content, episode, probe);
  const activeAudioShortLabel = activeAudioTrack
    ? activeAudioTrack.shortLabel
    : audioSummary.isMultiAudio
      ? 'Multi'
      : deriveShortLangLabel(content.language, content.language, 0);

  if (probing) {
    return (
      <div ref={wrapperRef} className={containerGeometryClass}>
        <div className={`${stageGeometryClass} flex flex-col items-center justify-center gap-3`}>
          <Loader2 className="w-8 h-8 text-[#E50914] animate-spin" />
          <p className="text-xs sm:text-sm text-zinc-300">
            Preparing cinema stream...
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
        </div>
      </div>
    );
  }

  if (safeEmbedUrl) {
    return (
      <div ref={wrapperRef} className={containerGeometryClass}>
        <div className={stageGeometryClass}>
          {isExpanded && (
            <div className={`${safeTopClass} absolute inset-x-0 top-0 z-20 flex items-center justify-end gap-2 pointer-events-none`}>
              {onOpenVlc && (
                <button
                  type="button"
                  onClick={launchVlcFromPlayer}
                  className="pointer-events-auto min-h-10 px-3 py-1.5 rounded-lg bg-black/80 border border-zinc-700 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  VLC
                </button>
              )}
              <button
                type="button"
                onClick={() => void exitLandscapeFullscreen(false)}
                aria-label="Exit landscape fullscreen"
                className="pointer-events-auto min-h-10 min-w-10 px-3 py-1.5 rounded-lg bg-black/80 border border-zinc-700 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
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
        </div>
      </div>
    );
  }

  if (probe?.kind === 'torrent_buffering') {
    const pct = Math.max(4, Math.min(99, Math.round(probe.progress || 0)));
    return (
      <div className="relative w-full aspect-video max-h-[78dvh] rounded-2xl overflow-hidden bg-zinc-950 border border-zinc-800 shadow-2xl flex flex-col items-center justify-center p-6 text-center gap-4">
        <img
          src={content.thumbnailUrl}
          alt=""
          className="absolute inset-0 w-full h-full object-cover opacity-20 blur-sm pointer-events-none"
        />
        {isExpanded && (
          <button
            type="button"
            onClick={() => void exitLandscapeFullscreen(false)}
            className="absolute top-3 right-3 z-20 min-h-10 px-3 py-1.5 rounded-lg bg-black/80 border border-zinc-700 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
          >
            <X className="w-4 h-4" />
            Exit
          </button>
        )}
        <div className="relative z-10 w-full max-w-md space-y-3 bg-black/65 backdrop-blur-md border border-zinc-800 rounded-xl p-5">
          <div className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-400">
            <Loader2 className="w-4 h-4 animate-spin" />
            Buffering Torrent Stream · {pct}%
            {typeof probe.numPeers === 'number' ? ` (${probe.numPeers} peers)` : ''}
          </div>
          <p className="text-xs sm:text-sm text-zinc-200">
            {probe.message || 'Connecting to peers — playback starts automatically once metadata is ready.'}
          </p>
          <div className="w-full h-2 rounded-full bg-zinc-800 overflow-hidden">
            <div
              className="h-full bg-[#E50914] transition-all duration-500"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            {onOpenVlc && (
              <button
                type="button"
                onClick={launchVlcFromPlayer}
                className="min-h-10 px-4 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5 text-amber-400" />
                Queue VLC Auto-Launch
              </button>
            )}
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="min-h-10 px-3.5 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-300 text-xs font-medium cursor-pointer"
            >
              Check Now
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (probe?.kind === 'torrent_engine_unconfigured') {
    return (
      <div className="relative w-full aspect-video max-h-[78dvh] rounded-2xl overflow-hidden bg-zinc-950 border border-zinc-800 shadow-2xl flex flex-col items-center justify-center p-6 text-center gap-4">
        <img
          src={content.thumbnailUrl}
          alt=""
          className="absolute inset-0 w-full h-full object-cover opacity-20 blur-sm pointer-events-none"
        />
        {isExpanded && (
          <button
            type="button"
            onClick={() => void exitLandscapeFullscreen(false)}
            className="absolute top-3 right-3 z-20 min-h-10 px-3 py-1.5 rounded-lg bg-black/80 border border-zinc-700 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
          >
            <X className="w-4 h-4" />
            Exit
          </button>
        )}
        <div className="relative z-10 w-full max-w-md space-y-3 bg-black/75 backdrop-blur-md border border-zinc-800 rounded-xl p-5">
          <p className="text-sm sm:text-base font-semibold text-white">
            P2P Torrent Runtime Required on Serverless
          </p>
          <p className="text-xs text-zinc-300 leading-relaxed">
            {probe.message ||
              'Vercel Serverless closes P2P sockets after each request. Deploy StreamVault via the included Dockerfile / Node runtime for Built-in BitTorrent streaming, or forward this video to Telegram Vault.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => void copyDirectUrl()}
              className="min-h-11 px-4 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy Magnet Link
            </button>
            <button
              type="button"
              onClick={() => setRetryNonce((n) => n + 1)}
              className="min-h-11 px-4 py-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs sm:text-sm font-medium cursor-pointer"
            >
              Retry
            </button>
          </div>
        </div>
      </div>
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
                onClick={launchVlcFromPlayer}
                className="min-h-11 px-4 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ExternalLink className="w-4 h-4" />
                Open in Video Player
              </button>
            )}
            <button
              type="button"
              onClick={() => void copyDirectUrl()}
              className="min-h-11 px-4 py-2.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-100 text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy URL
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={wrapperRef}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse') revealControls();
      }}
      onTouchStart={handleTouchStartSurface}
      onTouchMove={handleTouchMoveSurface}
      onTouchEnd={handleTouchEndSurface}
      onClick={(e) => handleSurfaceClick(e.clientX, e.clientY)}
      className={`${containerGeometryClass} group select-none`}
    >
      <div className={stageGeometryClass}>
      <video
        ref={videoRef}
        poster={content.thumbnailUrl}
        playsInline
        preload={isConstrainedTvBrowser() ? 'none' : 'metadata'}
        style={{ filter: brightness !== 1 ? `brightness(${brightness})` : undefined }}
        onWaiting={() => setBuffering(true)}
        onCanPlay={() => setBuffering(false)}
        onPlaying={() => {
          setBuffering(false);
          setPlaying(true);
          setAutoplayBlocked(false);
          setStreamError(null);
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
          if (!isLiveStream && video && video.currentTime > 3) {
            const safeDur = Number.isFinite(video.duration) ? video.duration : 0;
            if (episode) {
              try {
                localStorage.setItem(
                  `sv_progress_${progressStorageId}`,
                  JSON.stringify({
                    position: Math.floor(video.currentTime),
                    durationSec: Math.floor(safeDur),
                    updatedAt: Date.now(),
                  }),
                );
              } catch {
                // Ignore storage quota
              }
            }
            void saveWatchProgress(content, video.currentTime, safeDur);
          }
        }}
        onEnded={() => {
          setPlaying(false);
          if (nextEpisode && onSelectEpisode && !nextEpDismissed) {
            onSelectEpisode(nextEpisode.episode);
          }
        }}
        onProgress={() => {
          const video = videoRef.current;
          if (!video || video.buffered.length === 0) return;
          setBufferedEnd(video.buffered.end(video.buffered.length - 1));
        }}
        onTimeUpdate={() => {
          const video = videoRef.current;
          if (!video) return;
          if (!draggingSeek) setCurrentTime(video.currentTime);
          const safeDur = Number.isFinite(video.duration) ? video.duration : 0;
          setDuration(safeDur);
          if (video.buffered.length > 0) {
            setBufferedEnd(video.buffered.end(video.buffered.length - 1));
          }
          const now = Date.now();
          if (!isLiveStream && now - lastSyncRef.current > 5000 && video.currentTime > 3) {
            lastSyncRef.current = now;
            if (episode) {
              try {
                localStorage.setItem(
                  `sv_progress_${progressStorageId}`,
                  JSON.stringify({
                    position: Math.floor(video.currentTime),
                    durationSec: Math.floor(safeDur),
                    updatedAt: Date.now(),
                  }),
                );
              } catch {
                // Ignore storage quota
              }
            }
            void saveWatchProgress(content, video.currentTime, safeDur);
          }
        }}
        onError={() => {
          if (!useProxySource) {
            setUseProxySource(true);
            return;
          }
          setBuffering(false);
          setStreamError(
            'Unable to decode this stream in browser right now. Retry or open the resolved stream in VLC.',
          );
        }}
        className={`w-full h-full bg-black cursor-pointer transition-transform duration-200 ${videoFitClass}`}
      />

      {/* Buffering Spinner */}
      {buffering && !autoplayBlocked && !streamError && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center z-15">
          <div className="w-12 h-12 rounded-full bg-black/55 backdrop-blur-md border border-white/15 flex items-center justify-center">
            <Loader2 className="w-6 h-6 text-[#E50914] animate-spin" />
          </div>
        </div>
      )}

      {/* Double-Tap Seek Ripple HUD */}
      {seekHud && (
        <div
          className={`pointer-events-none absolute inset-y-0 ${
            seekHud.side === 'left' ? 'left-0 rounded-r-full' : 'right-0 rounded-l-full'
          } w-2/5 bg-white/10 backdrop-blur-[2px] flex flex-col items-center justify-center gap-1 z-25 animate-pulse`}
        >
          {seekHud.side === 'left' ? (
            <RotateCcw className="w-7 h-7 text-white" />
          ) : (
            <FastForward className="w-7 h-7 text-white" />
          )}
          <span className="text-xs font-semibold text-white font-mono-tabular">
            {seekHud.side === 'left' ? `-${seekHud.seconds}s` : `+${seekHud.seconds}s`}
          </span>
        </div>
      )}

      {/* Gesture HUD (Volume / Brightness Swipe) */}
      {gestureHud && (
        <div className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 px-4 py-3 rounded-2xl bg-black/75 backdrop-blur-md border border-white/15 flex items-center gap-3 z-30">
          {gestureHud.kind === 'brightness' ? (
            <Sun className="w-4 h-4 text-amber-300" />
          ) : (
            <Volume2 className="w-4 h-4 text-white" />
          )}
          <div className="w-24 h-1.5 rounded-full bg-white/20 overflow-hidden">
            <div
              className="h-full bg-[#E50914] rounded-full transition-all duration-75"
              style={{ width: `${gestureHud.value}%` }}
            />
          </div>
          <span className="text-xs font-mono-tabular text-white w-8 text-right">
            {gestureHud.value}%
          </span>
        </div>
      )}

      {/* Status Toast Pill (Fit / Speed / Quality / Mute) */}
      {statusHud && !gestureHud && (
        <div className="pointer-events-none absolute top-14 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-full bg-black/75 backdrop-blur-md border border-white/15 text-xs font-medium text-white z-30">
          {statusHud}
        </div>
      )}

      {/* Screen Lock Floating Unlock Button */}
      {isLocked && (
        <div
          className={`${safeBottomClass} absolute inset-x-0 bottom-0 flex justify-center z-30 transition-opacity duration-200 ${
            controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          onTouchStart={(e) => e.stopPropagation()}
          onTouchEnd={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              setIsLocked(false);
              showStatusHud('Controls Unlocked');
              revealControls();
            }}
            className="px-4 py-2 rounded-full bg-black/80 backdrop-blur-md border border-white/20 text-xs font-semibold text-white inline-flex items-center gap-2 shadow-xl cursor-pointer"
          >
            <Unlock className="w-4 h-4 text-[#E50914]" />
            Screen Locked · Tap to Unlock
          </button>
        </div>
      )}

      {/* Top Overlay Bar */}
      {!isLocked && (
        <div
          onTouchStart={(e) => e.stopPropagation()}
          onTouchEnd={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className={`${safeTopClass} absolute inset-x-0 top-0 bg-linear-to-b from-black/85 via-black/45 to-transparent pb-6 flex items-center justify-between gap-2 transition-opacity duration-200 z-20 ${
            controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          <div className="min-w-0 flex items-center gap-2.5">
            {isExpanded && (
              <button
                type="button"
                onClick={() => void exitLandscapeFullscreen(false)}
                aria-label="Exit landscape fullscreen"
                className="min-h-10 min-w-10 p-2 rounded-full bg-black/55 hover:bg-black/80 border border-white/15 text-white flex items-center justify-center shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
            <div className="min-w-0">
              <p className="text-xs sm:text-sm font-semibold text-white truncate drop-shadow">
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
                className="min-h-9 px-2.5 py-1 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-xs font-semibold text-white inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                <Play className="w-3 h-3 fill-white" />
                Next: S{nextEpisode.seasonNumber}E{nextEpisode.episode.episodeNumber}
              </button>
            )}
            {isExpanded && (
              <button
                type="button"
                onClick={() => {
                  setIsLocked(true);
                  setControlsVisible(true);
                  showStatusHud('Screen Locked');
                }}
                aria-label="Lock screen controls"
                className="min-h-9 min-w-9 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-xs font-medium text-zinc-100 inline-flex items-center justify-center cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5" />
              </button>
            )}
            {isExpanded && onOpenVlc && (
              <button
                type="button"
                onClick={launchVlcFromPlayer}
                className="min-h-9 px-3 py-1 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <ExternalLink className="w-3.5 h-3.5 text-amber-400" />
                Players
              </button>
            )}
          </div>
        </div>
      )}

      {/* Center Cinema Playback Controls (Netflix / Hotstar style) */}
      {!isLocked && !autoplayBlocked && !streamError && !buffering && (
        <div
          className={`pointer-events-none absolute inset-0 flex items-center justify-center gap-6 sm:gap-12 pb-6 sm:pb-0 transition-opacity duration-200 z-15 ${
            controlsVisible ? 'opacity-100' : 'opacity-0'
          }`}
        >
          <button
            type="button"
            onTouchStart={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              seekBy(-10, true);
            }}
            aria-label="Rewind 10 seconds"
            className={`${
              controlsVisible ? 'pointer-events-auto' : 'pointer-events-none'
            } w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-black/45 hover:bg-black/75 backdrop-blur-md border border-white/15 text-white flex items-center justify-center transition-transform active:scale-90 cursor-pointer`}
          >
            <RotateCcw className="w-4 h-4 sm:w-5 sm:h-5" />
          </button>

          <button
            type="button"
            onTouchStart={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            aria-label={playing ? 'Pause' : 'Play'}
            className={`${
              controlsVisible ? 'pointer-events-auto' : 'pointer-events-none'
            } w-12 h-12 sm:w-16 sm:h-16 rounded-full bg-[#E50914]/95 hover:bg-[#E50914] text-white flex items-center justify-center shadow-2xl border border-white/20 transition-transform active:scale-95 cursor-pointer`}
          >
            {playing ? (
              <Pause className="w-5 h-5 sm:w-7 sm:h-7 fill-white" />
            ) : (
              <Play className="w-5 h-5 sm:w-7 sm:h-7 fill-white ml-0.5" />
            )}
          </button>

          <button
            type="button"
            onTouchStart={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              seekBy(10, true);
            }}
            aria-label="Forward 10 seconds"
            className={`${
              controlsVisible ? 'pointer-events-auto' : 'pointer-events-none'
            } w-10 h-10 sm:w-12 sm:h-12 rounded-full bg-black/45 hover:bg-black/75 backdrop-blur-md border border-white/15 text-white flex items-center justify-center transition-transform active:scale-90 cursor-pointer`}
          >
            <RotateCw className="w-4 h-4 sm:w-5 sm:h-5" />
          </button>
        </div>
      )}

      {/* Next Episode Auto-Play Overlay */}
      {nextEpisode && onSelectEpisode && nextEpCountdown !== null && !streamError && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute right-4 bottom-20 sm:right-6 sm:bottom-24 z-30 w-64 sm:w-72 rounded-xl bg-zinc-950/95 backdrop-blur-xl border border-zinc-700/80 p-3.5 shadow-2xl space-y-2.5"
        >
          <p className="text-[11px] uppercase tracking-wider text-zinc-400 font-semibold">
            Next Episode in {nextEpCountdown}s
          </p>
          <p className="text-xs sm:text-sm font-semibold text-white truncate">
            S{nextEpisode.seasonNumber} E{nextEpisode.episode.episodeNumber} · {nextEpisode.episode.title}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onSelectEpisode(nextEpisode.episode)}
              className="flex-1 py-2 px-3 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5 fill-white" />
              Play Now
            </button>
            <button
              type="button"
              onClick={() => setNextEpDismissed(true)}
              className="py-2 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Autoplay gesture overlay when browser paused initial start */}
      {autoplayBlocked && !streamError && (
        <div className="absolute inset-0 bg-black/55 flex flex-col items-center justify-center gap-3 z-25">
          <button
            type="button"
            onTouchStart={(e) => e.stopPropagation()}
            onTouchEnd={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              handleTapStartLandscape();
            }}
            className="min-h-13 px-6 py-3 rounded-full bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold inline-flex items-center gap-2.5 shadow-2xl cursor-pointer"
          >
            <Play className="w-5 h-5 fill-white" />
            {isExpanded ? 'Tap to Play' : 'Tap to Play Fullscreen'}
          </button>
        </div>
      )}

      {streamError && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute inset-0 bg-black/90 flex flex-col items-center justify-center p-5 text-center space-y-4 z-30"
        >
          <p className="text-xs sm:text-sm font-medium text-red-300 max-w-md">{streamError}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                setUseProxySource(false);
                setServerTrackOverride(null);
                pendingSeekRef.current = videoRef.current?.currentTime || null;
                setStreamError(null);
                setRetryNonce((n) => n + 1);
              }}
              className="min-h-10 px-3.5 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold cursor-pointer"
            >
              Retry Stream
            </button>
            {onOpenVlc && (
              <button
                type="button"
                onClick={launchVlcFromPlayer}
                className="min-h-10 px-3.5 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Open in Video Player
              </button>
            )}
            <button
              type="button"
              onClick={() => void copyDirectUrl()}
              className="min-h-10 px-3.5 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy Direct URL
            </button>
          </div>
        </div>
      )}

      {/* Bottom Controls Bar */}
      {!isLocked && (
        <div
          onClick={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onTouchMove={(e) => e.stopPropagation()}
          onTouchEnd={(e) => e.stopPropagation()}
          className={`${safeBottomClass} absolute inset-x-0 bottom-0 bg-linear-to-t from-black/90 via-black/55 to-transparent pt-6 space-y-1.5 transition-opacity duration-200 z-20 ${
            controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          {/* Custom Interactive Cinema Progress Bar (Buffered + Scrubbing + Preview) */}
          {!isLiveStream && (
          <div
            ref={progressBarRef}
            onPointerDown={(e) => {
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              setDraggingSeek(true);
              seekFromClientPoint(e.clientX, e.clientY);
            }}
            onPointerMove={(e) => {
              const bar = progressBarRef.current;
              if (!bar) return;
              const rect = bar.getBoundingClientRect();
              const ratio = needsCssRotateLandscape
                ? Math.max(0, Math.min(1, (e.clientY - rect.top) / (rect.height || 1)))
                : Math.max(0, Math.min(1, (e.clientX - rect.left) / (rect.width || 1)));
              setHoverRatio(ratio);
              if (draggingSeek) {
                seekFromClientPoint(e.clientX, e.clientY);
              }
            }}
            onPointerUp={(e) => {
              if (draggingSeek) {
                seekFromClientPoint(e.clientX, e.clientY);
                setDraggingSeek(false);
              }
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                // Ignore
              }
            }}
            onPointerLeave={() => {
              if (!draggingSeek) setHoverRatio(null);
            }}
            role="slider"
            aria-label="Seek timeline"
            aria-valuemin={0}
            aria-valuemax={Math.floor(displayDuration || 100)}
            aria-valuenow={Math.floor(displayCurrentTime)}
            tabIndex={0}
            className="relative h-6 flex items-center cursor-pointer touch-none group/bar"
          >
            {hoverRatio !== null && displayDuration > 0 && (
              <div
                className="pointer-events-none absolute -top-7 -translate-x-1/2 px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-[11px] font-mono-tabular text-white shadow-lg"
                style={{ left: `${hoverRatio * 100}%` }}
              >
                {formatTimecode(hoverRatio * displayDuration)}
              </div>
            )}
            <div className="relative w-full h-1 group-hover/bar:h-1.5 transition-all rounded-full bg-white/25 overflow-hidden">
              <div
                className="absolute inset-y-0 left-0 bg-white/40 rounded-full"
                style={{ width: `${bufferedPct}%` }}
              />
              <div
                className="absolute inset-y-0 left-0 bg-[#E50914] rounded-full"
                style={{ width: `${playedPct}%` }}
              />
            </div>
            <div
              className="pointer-events-none absolute w-3 h-3 -ml-1.5 rounded-full bg-[#E50914] ring-2 ring-white shadow-md transition-transform group-hover/bar:scale-125"
              style={{ left: `${playedPct}%` }}
            />
          </div>
          )}

          <div className="flex items-center justify-between gap-2 text-zinc-100">
            <div className="flex items-center gap-1 sm:gap-2 min-w-0">
              <button
                type="button"
                onClick={togglePlay}
                aria-label={playing ? 'Pause' : 'Play'}
                className="min-w-10 min-h-10 p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
              >
                {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 fill-white" />}
              </button>

              <div className="hidden sm:flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? 'Unmute' : 'Mute'}
                  className="min-w-10 min-h-10 p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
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

              {isLiveStream ? (
                <span className="ml-1 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-red-600/25 border border-red-500/45 text-red-300 text-[11px] font-bold tracking-wide uppercase whitespace-nowrap">
                  <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                  LIVE
                </span>
              ) : (
                <span className="ml-1 text-xs text-zinc-200 font-mono-tabular whitespace-nowrap">
                  {formatTimecode(displayCurrentTime)} <span className="text-zinc-500">/</span> {formatTimecode(finiteDuration)}
                </span>
              )}
            </div>

            <div className="relative flex items-center gap-1.5 shrink-0">
              {/* Audio Language & Multi-Audio VLC Notice */}
              {(audioTracks.length > 0 ||
                subtitleTracks.length > 0 ||
                Boolean(content.language.trim())) && (() => {
                const isBrowserSwitchable = audioTracks.some(
                  (t) =>
                    t.source === 'hls' ||
                    t.source === 'native' ||
                    (t.source === 'server' && audioTracks.length > 1),
                );
                return (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setActivePopover((p) => (p === 'audio' ? 'none' : 'audio'))}
                      aria-label="Audio language and subtitles"
                      className="min-h-8 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-xs font-medium text-zinc-100 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      <Languages className="w-3.5 h-3.5 text-zinc-200" />
                      <span>{activeAudioShortLabel}</span>
                    </button>
                    {activePopover === 'audio' && (
                      <div className="absolute bottom-11 right-0 w-64 max-h-72 overflow-y-auto rounded-xl bg-zinc-950/95 backdrop-blur-xl border border-zinc-800 p-2 shadow-2xl z-30 space-y-2">
                        {isBrowserSwitchable && audioTracks.length > 0 && (
                          <div className="space-y-0.5">
                            <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                              Audio Language
                            </p>
                            {audioTracks.map((track) => (
                              <button
                                key={`${track.source}-${track.id}`}
                                type="button"
                                onClick={() => applyAudioTrack(track)}
                                className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer text-left"
                              >
                                <span className="truncate">{track.label}</span>
                                {track.active && (
                                  <Check className="w-3.5 h-3.5 text-[#E50914] shrink-0" />
                                )}
                              </button>
                            ))}
                            {hlsAvailable === false &&
                              audioTracks.some((t) => t.source === 'server' && !canBrowserPlayAudioCodec(t.codec || t.label)) && (
                                <p className="mt-1 px-2 py-1.5 text-[10px] leading-snug text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-lg">
                                  AC3/DTS tracks require FFmpeg/Docker or TV hardware; use VLC if audio stays silent.
                                </p>
                              )}
                          </div>
                        )}

                        {!isBrowserSwitchable && (
                          <div className="space-y-2 p-1">
                            {audioSummary.isMultiAudio ? (
                              <>
                                {audioTracks.length > 0 && (
                                  <div className="space-y-1">
                                    <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                      Detected Languages
                                    </p>
                                    <div className="flex flex-wrap gap-1">
                                      {audioTracks.map((track) => (
                                        <span
                                          key={`${track.source}-${track.id}`}
                                          className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-[11px] text-zinc-200"
                                        >
                                          {track.label}
                                        </span>
                                      ))}
                                    </div>
                                  </div>
                                )}
                                <p className="text-[11px] leading-relaxed text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg p-2">
                                  {hlsAvailable === false
                                    ? `Running on FFmpeg-free serverless host — switch tracks in VLC or host via Dockerfile / FFmpeg Transcoder for full AC3/DTS/HEVC browser decoding.`
                                    : `Multi-audio tracks (${audioSummary.languagesSummary}) detected. Switch above or open in VLC Player.`}
                                </p>
                                {onOpenVlc && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setActivePopover('none');
                                      launchVlcFromPlayer();
                                    }}
                                    className="w-full min-h-9 px-3 py-1.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                                  >
                                    <ExternalLink className="w-3.5 h-3.5" />
                                    Open in Video Player
                                  </button>
                                )}
                              </>
                            ) : (
                              <p className="text-xs text-zinc-300 px-1 py-0.5">
                                Single Language Audio:{' '}
                                <span className="font-semibold text-white">{audioSummary.languagesSummary}</span>
                              </p>
                            )}
                          </div>
                        )}

                        {subtitleTracks.length > 0 && (
                          <div
                            className={`space-y-0.5 ${
                              audioTracks.length > 0 ? 'pt-1.5 border-t border-zinc-800' : ''
                            }`}
                          >
                            <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                              Subtitles
                            </p>
                            <button
                              type="button"
                              onClick={() => applySubtitleTrack(-1, 'Off')}
                              className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer text-left"
                            >
                              <span>Off</span>
                              {!subtitleTracks.some((s) => s.active) && (
                                <Check className="w-3.5 h-3.5 text-[#E50914] shrink-0" />
                              )}
                            </button>
                            {subtitleTracks.map((sub) => (
                              <button
                                key={`${sub.source}-sub-${sub.id}`}
                                type="button"
                                onClick={() => applySubtitleTrack(sub.id, sub.label)}
                                className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer text-left"
                              >
                                <span className="truncate">{sub.label}</span>
                                {sub.active && (
                                  <Check className="w-3.5 h-3.5 text-[#E50914] shrink-0" />
                                )}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Quality Picker (HLS) */}
              {qualityOptions.length > 0 && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setActivePopover((p) => (p === 'quality' ? 'none' : 'quality'))}
                    aria-label="Stream quality"
                    className="min-h-8 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-xs font-medium text-zinc-100 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  >
                    <Settings className="w-3.5 h-3.5 text-zinc-200" />
                    <span>{activeQualityLabel}</span>
                  </button>
                  {activePopover === 'quality' && (
                    <div className="absolute bottom-11 right-0 w-36 rounded-xl bg-zinc-950/95 backdrop-blur-xl border border-zinc-800 p-1.5 shadow-2xl z-30 space-y-0.5">
                      <button
                        type="button"
                        onClick={() => applyQuality(-1, 'Auto')}
                        className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                      >
                        <span>Auto</span>
                        {selectedQuality === -1 && <Check className="w-3.5 h-3.5 text-[#E50914]" />}
                      </button>
                      {qualityOptions.map((q) => (
                        <button
                          key={q.index}
                          type="button"
                          onClick={() => applyQuality(q.index, q.label)}
                          className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                        >
                          <span>{q.label}</span>
                          {selectedQuality === q.index && <Check className="w-3.5 h-3.5 text-[#E50914]" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Fit / Fill Notch / Cinema Zoom (Shown cleanly in fullscreen) */}
              {isExpanded && (
                <button
                  type="button"
                  onClick={cycleFitMode}
                  aria-label="Cycle screen fit mode"
                  title="Cycle Fit / Fill Notch / Zoom"
                  className="min-h-8 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-xs font-medium text-zinc-100 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  {fitMode === 'contain' ? (
                    <>
                      <Minimize2 className="w-3.5 h-3.5" />
                      <span>Fit</span>
                    </>
                  ) : (
                    <>
                      <Maximize2 className="w-3.5 h-3.5 text-[#E50914]" />
                      <span>{fitMode === 'cover' ? 'Fill' : 'Zoom'}</span>
                    </>
                  )}
                </button>
              )}

              {/* Speed Picker */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setActivePopover((p) => (p === 'speed' ? 'none' : 'speed'))}
                  aria-label="Playback speed"
                  className="min-h-8 px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-xs font-mono-tabular text-zinc-100 cursor-pointer whitespace-nowrap"
                >
                  {playbackRate}x
                </button>
                {activePopover === 'speed' && (
                  <div className="absolute bottom-11 right-0 w-28 rounded-xl bg-zinc-950/95 backdrop-blur-xl border border-zinc-800 p-1.5 shadow-2xl z-30 space-y-0.5">
                    {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        onClick={() => applySpeed(rate)}
                        className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs font-mono-tabular text-zinc-200 hover:bg-zinc-800 cursor-pointer"
                      >
                        <span>{rate}x</span>
                        {playbackRate === rate && <Check className="w-3.5 h-3.5 text-[#E50914]" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                aria-label={isExpanded ? 'Exit landscape fullscreen' : 'Landscape fullscreen'}
                className="min-w-10 min-h-10 p-2 rounded-lg hover:bg-white/10 transition-colors flex items-center justify-center cursor-pointer"
              >
                {isExpanded ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
});

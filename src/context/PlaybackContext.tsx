import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import { toast } from 'sonner';
import { enterBrowserFullscreenLandscape } from '../lib/fullscreen';
import { useCatalog } from './CatalogContext';
import type {
  ContentItem,
  PlaybackMode,
  SeriesEpisode,
  StreamProbeResult,
} from '../types/streamvault';

const PLAYBACK_MODE_KEY = 'streamvault_playback_mode';

function readStoredPlaybackMode(): PlaybackMode {
  try {
    const raw = localStorage.getItem(PLAYBACK_MODE_KEY);
    if (raw === 'ask' || raw === 'browser' || raw === 'vlc') return raw;
  } catch {
    // Ignore storage errors
  }
  return 'ask';
}

export function normalizeAbsoluteStreamUrl(targetUrl: string): string {
  const trimmed = targetUrl.split('#')[0].trim();
  if (trimmed.startsWith('/') && typeof window !== 'undefined') {
    return `${window.location.origin}${trimmed}`;
  }
  return trimmed;
}

export function buildVlcLaunchUri(targetUrl: string): {
  uri: string;
  platformLabel: string;
  cleanUrl: string;
} {
  const cleanUrl = normalizeAbsoluteStreamUrl(targetUrl);
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const isAndroid = /Android/i.test(ua);
  const isIos = /iPhone|iPad|iPod/i.test(ua);

  if (isAndroid) {
    const parsed = new URL(cleanUrl);
    const scheme = parsed.protocol.replace(':', '');
    const withoutScheme = cleanUrl.replace(/^https?:\/\//i, '');
    const fallbackUrl = encodeURIComponent(
      'https://play.google.com/store/apps/details?id=org.videolan.vlc',
    );
    return {
      uri: `intent://${withoutScheme}#Intent;scheme=${scheme};package=org.videolan.vlc;type=video/*;S.browser_fallback_url=${fallbackUrl};end`,
      platformLabel: 'VLC for Android',
      cleanUrl,
    };
  }

  if (isIos) {
    return {
      uri: `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(cleanUrl)}`,
      platformLabel: 'VLC for iOS',
      cleanUrl,
    };
  }

  return {
    uri: `vlc://${cleanUrl}`,
    platformLabel: 'VLC Media Player',
    cleanUrl,
  };
}

export function resolveDefaultEpisode(
  content: ContentItem,
  explicitEpisode?: SeriesEpisode,
): SeriesEpisode | undefined {
  if (explicitEpisode) return explicitEpisode;
  if (content.type !== 'series' || !content.seasons || content.seasons.length === 0) {
    return undefined;
  }
  for (const season of content.seasons) {
    if (season.episodes.length > 0) return season.episodes[0];
  }
  return undefined;
}

interface ChoiceRequest {
  content: ContentItem;
  episode?: SeriesEpisode;
  onOpenBrowser: (content: ContentItem, episode?: SeriesEpisode) => void;
  onViewDetails?: (content: ContentItem, episode?: SeriesEpisode) => void;
}

interface PendingVlcPrompt {
  title: string;
  directUrl: string;
}

interface PlaybackContextValue {
  playbackMode: PlaybackMode;
  setPlaybackMode: (mode: PlaybackMode, notify?: boolean) => void;
  choiceRequest: ChoiceRequest | null;
  closeChoiceModal: () => void;
  pendingVlcPrompt: PendingVlcPrompt | null;
  dismissVlcPrompt: () => void;
  getCachedProbe: (content: ContentItem, episode?: SeriesEpisode) => StreamProbeResult | null;
  prefetchProbe: (content: ContentItem, episode?: SeriesEpisode) => Promise<StreamProbeResult>;
  launchVlc: (content: ContentItem, episode?: SeriesEpisode) => Promise<void>;
  triggerVlcUri: (targetUrl: string, title?: string) => void;
  requestPlay: (
    content: ContentItem,
    onOpenBrowser: (content: ContentItem, episode?: SeriesEpisode) => void,
    options?: {
      episode?: SeriesEpisode;
      forceAsk?: boolean;
      onViewDetails?: (content: ContentItem, episode?: SeriesEpisode) => void;
    },
  ) => void;
}

const PlaybackContext = createContext<PlaybackContextValue | null>(null);

export function PlaybackProvider({ children }: { children: React.ReactNode }) {
  const { recordPlayView } = useCatalog();

  const [playbackMode, setPlaybackModeState] = useState<PlaybackMode>(() =>
    readStoredPlaybackMode(),
  );
  const [choiceRequest, setChoiceRequest] = useState<ChoiceRequest | null>(null);
  const [pendingVlcPrompt, setPendingVlcPrompt] = useState<PendingVlcPrompt | null>(null);

  const probeCacheRef = useRef<Map<string, StreamProbeResult>>(new Map());
  const inflightRef = useRef<Map<string, Promise<StreamProbeResult>>>(new Map());

  const setPlaybackMode = useCallback((mode: PlaybackMode, notify = false) => {
    setPlaybackModeState(mode);
    try {
      localStorage.setItem(PLAYBACK_MODE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
    if (notify) {
      const label =
        mode === 'vlc'
          ? 'Default player set to Always VLC'
          : mode === 'browser'
            ? 'Default player set to Always Browser'
            : 'Default player set to Always Ask';
      toast.success(label);
    }
  }, []);

  const cacheKeyFor = (content: ContentItem, episode?: SeriesEpisode) => {
    const ep = resolveDefaultEpisode(content, episode);
    const streamUrl = ep?.streamUrl || content.streamUrl;
    return `${content.id}:${ep?.id || 'main'}:${streamUrl}`;
  };

  const getCachedProbe = useCallback(
    (content: ContentItem, episode?: SeriesEpisode): StreamProbeResult | null => {
      return probeCacheRef.current.get(cacheKeyFor(content, episode)) ?? null;
    },
    [],
  );

  const prefetchProbe = useCallback(
    (content: ContentItem, episode?: SeriesEpisode): Promise<StreamProbeResult> => {
      const ep = resolveDefaultEpisode(content, episode);
      const key = cacheKeyFor(content, ep);
      const cached = probeCacheRef.current.get(key);
      if (cached) return Promise.resolve(cached);

      const existing = inflightRef.current.get(key);
      if (existing) return existing;

      const epQuery = ep ? `?ep=${encodeURIComponent(ep.id)}` : '';
      const targetStreamUrl = ep?.streamUrl || content.streamUrl;

      const promise = (async (): Promise<StreamProbeResult> => {
        try {
          const res = await fetch(`/api/stream-probe/${encodeURIComponent(content.id)}${epQuery}`);
          if (!res.ok) throw new Error('Probe failed');
          const data = (await res.json()) as StreamProbeResult;
          probeCacheRef.current.set(key, data);
          return data;
        } catch {
          const isHls = /\.m3u8(\?.*)?$/i.test(targetStreamUrl);
          const fallback: StreamProbeResult = {
            kind: isHls ? 'hls' : 'video',
            directUrl: targetStreamUrl,
            proxyUrl: `/api/stream-proxy/${encodeURIComponent(content.id)}${epQuery}`,
          };
          return fallback;
        } finally {
          inflightRef.current.delete(key);
        }
      })();

      inflightRef.current.set(key, promise);
      return promise;
    },
    [],
  );

  const triggerVlcUri = useCallback((targetUrl: string, title?: string) => {
    const resolved = normalizeAbsoluteStreamUrl(targetUrl);
    if (!/^https?:\/\//i.test(resolved)) {
      toast.error('Invalid stream URL.');
      return;
    }
    const { uri, platformLabel, cleanUrl } = buildVlcLaunchUri(resolved);
    toast.info(`Opening${title ? ` ${title}` : ''} in ${platformLabel}...`);
    window.location.href = uri;
    return cleanUrl;
  }, []);

  const launchVlc = useCallback(
    async (content: ContentItem, episode?: SeriesEpisode) => {
      const ep = resolveDefaultEpisode(content, episode);
      const fallbackUrl = ep?.streamUrl || content.streamUrl;
      const displayTitle = ep ? `${content.title} · Ep ${ep.episodeNumber}` : content.title;

      void recordPlayView(content);
      const cached = probeCacheRef.current.get(cacheKeyFor(content, ep));
      if (cached) {
        const direct = normalizeAbsoluteStreamUrl(('directUrl' in cached && cached.directUrl) || fallbackUrl);
        triggerVlcUri(direct, displayTitle);
        return;
      }

      const data = await prefetchProbe(content, ep);
      const direct = normalizeAbsoluteStreamUrl(('directUrl' in data && data.directUrl) || fallbackUrl);
      if (!/^https?:\/\//i.test(direct)) {
        toast.error('Invalid stream URL.');
        return;
      }

      const { uri, platformLabel, cleanUrl } = buildVlcLaunchUri(direct);
      toast.info(`Launching ${displayTitle} in ${platformLabel}...`);
      window.location.href = uri;

      window.setTimeout(() => {
        if (document.visibilityState === 'visible') {
          setPendingVlcPrompt({ title: displayTitle, directUrl: cleanUrl });
        }
      }, 850);
    },
    [prefetchProbe, recordPlayView, triggerVlcUri],
  );

  const requestPlay = useCallback(
    (
      content: ContentItem,
      onOpenBrowser: (item: ContentItem, episode?: SeriesEpisode) => void,
      options?: {
        episode?: SeriesEpisode;
        forceAsk?: boolean;
        onViewDetails?: (item: ContentItem, episode?: SeriesEpisode) => void;
      },
    ) => {
      const ep = resolveDefaultEpisode(content, options?.episode);
      void prefetchProbe(content, ep);

      if (!options?.forceAsk) {
        if (playbackMode === 'vlc') {
          void launchVlc(content, ep);
          return;
        }
        if (playbackMode === 'browser') {
          void enterBrowserFullscreenLandscape();
          onOpenBrowser(content, ep);
          return;
        }
      }

      setChoiceRequest({
        content,
        episode: ep,
        onOpenBrowser,
        onViewDetails: options?.onViewDetails,
      });
    },
    [launchVlc, playbackMode, prefetchProbe],
  );

  const closeChoiceModal = useCallback(() => setChoiceRequest(null), []);
  const dismissVlcPrompt = useCallback(() => setPendingVlcPrompt(null), []);

  return (
    <PlaybackContext.Provider
      value={{
        playbackMode,
        setPlaybackMode,
        choiceRequest,
        closeChoiceModal,
        pendingVlcPrompt,
        dismissVlcPrompt,
        getCachedProbe,
        prefetchProbe,
        launchVlc,
        triggerVlcUri,
        requestPlay,
      }}
    >
      {children}
    </PlaybackContext.Provider>
  );
}

export function usePlayback() {
  const ctx = useContext(PlaybackContext);
  if (!ctx) throw new Error('usePlayback must be used inside PlaybackProvider');
  return ctx;
}

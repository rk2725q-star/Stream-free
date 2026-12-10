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

function isLikelyDirectMediaUrl(url: string): boolean {
  return (
    /\.(mp4|mkv|m4v|webm|mov|avi|ts|m2ts|flv|m3u8|aac|mp3)(\?|$)/i.test(url) ||
    /\/(ff_get|get_file|stream|dl|download)\//i.test(url)
  );
}

export function buildVlcLaunchUri(
  targetUrl: string,
  title = 'StreamVault',
): {
  uri: string;
  altUri: string;
  platform: 'android' | 'ios' | 'desktop';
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
    const isHls = /\.m3u8(\?|$)/i.test(cleanUrl);
    const mimeType = isHls ? 'application/x-mpegURL' : 'video/*';
    const safeTitle = encodeURIComponent(title.replace(/[\r\n]+/g, ' ').trim() || 'StreamVault');
    const fallbackUrl = encodeURIComponent(
      'https://play.google.com/store/apps/details?id=org.videolan.vlc',
    );
    return {
      uri: `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=${mimeType};package=org.videolan.vlc;S.title=${safeTitle};S.browser_fallback_url=${fallbackUrl};end`,
      altUri: `vlc://${cleanUrl}`,
      platform: 'android',
      platformLabel: 'VLC for Android',
      cleanUrl,
    };
  }

  if (isIos) {
    return {
      uri: `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(cleanUrl)}`,
      altUri: `vlc://${cleanUrl}`,
      platform: 'ios',
      platformLabel: 'VLC for iOS',
      cleanUrl,
    };
  }

  return {
    uri: `vlc://${cleanUrl}`,
    altUri: cleanUrl,
    platform: 'desktop',
    platformLabel: 'VLC Media Player',
    cleanUrl,
  };
}

export function downloadVlcPlaylistFile(streamUrl: string, title = 'StreamVault'): void {
  const cleanUrl = normalizeAbsoluteStreamUrl(streamUrl);
  const safeTitle = title.replace(/[\r\n]+/g, ' ').trim() || 'StreamVault';
  const safeSlug =
    safeTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'stream';
  const m3u = `#EXTM3U\n#EXTINF:-1,${safeTitle}\n${cleanUrl}\n`;
  const blob = new Blob([m3u], { type: 'audio/x-mpegurl;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = `${safeSlug}.m3u`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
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

export function isMultiLanguageContent(
  content: ContentItem,
  episode?: SeriesEpisode,
  probe?: StreamProbeResult | null,
): boolean {
  if (probe && 'audioTracks' in probe && (probe.audioTracks?.length ?? 0) > 1) {
    return true;
  }
  const stream = episode?.streamUrl || content.streamUrl || '';
  const meta = `${content.language} ${content.title} ${stream}`;
  return /multi|dual|\+|,|\.mkv(\?|$)|%2B/i.test(meta);
}

export interface ContentAudioSummary {
  isMultiAudio: boolean;
  languagesSummary: string;
}

export function describeContentAudio(
  content: ContentItem,
  episode?: SeriesEpisode,
  probe?: StreamProbeResult | null,
): ContentAudioSummary {
  const probeTracks =
    probe && 'audioTracks' in probe && probe.audioTracks ? probe.audioTracks : [];
  const isMultiAudio = isMultiLanguageContent(content, episode, probe);
  const languagesSummary =
    probeTracks.length > 1
      ? probeTracks.map((t) => t.label).join(' · ')
      : content.language.trim() || 'Default Audio';
  return { isMultiAudio, languagesSummary };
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
    const { uri, platformLabel, cleanUrl } = buildVlcLaunchUri(resolved, title);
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

      const triggerImmediateVlc = (rawUrl: string) => {
        const direct = normalizeAbsoluteStreamUrl(rawUrl);
        if (!/^https?:\/\//i.test(direct)) {
          toast.error('Invalid stream URL.');
          return;
        }
        const { uri, platform, platformLabel, cleanUrl } = buildVlcLaunchUri(direct, displayTitle);
        if (platform === 'desktop') {
          downloadVlcPlaylistFile(cleanUrl, displayTitle);
          setPendingVlcPrompt({ title: displayTitle, directUrl: cleanUrl });
          toast.success('Downloaded .m3u file — open it with VLC, or copy URL into VLC (Ctrl+N).');
          return;
        }
        toast.info(`Opening ${displayTitle} in ${platformLabel}...`);
        // Navigate synchronously while user click activation is still active
        window.location.href = uri;
        window.setTimeout(() => {
          if (document.visibilityState === 'visible') {
            setPendingVlcPrompt({ title: displayTitle, directUrl: cleanUrl });
          }
        }, 700);
      };

      const cached = probeCacheRef.current.get(cacheKeyFor(content, ep));
      if (cached) {
        triggerImmediateVlc(('directUrl' in cached && cached.directUrl) || fallbackUrl);
        return;
      }

      if (isLikelyDirectMediaUrl(fallbackUrl)) {
        triggerImmediateVlc(fallbackUrl);
        return;
      }

      const data = await prefetchProbe(content, ep);
      const direct = normalizeAbsoluteStreamUrl(('directUrl' in data && data.directUrl) || fallbackUrl);
      if (!/^https?:\/\//i.test(direct)) {
        toast.error('Invalid stream URL.');
        return;
      }

      const { uri, platform, platformLabel, cleanUrl } = buildVlcLaunchUri(direct, displayTitle);
      if (platform === 'desktop') {
        downloadVlcPlaylistFile(cleanUrl, displayTitle);
        setPendingVlcPrompt({ title: displayTitle, directUrl: cleanUrl });
        toast.success('Downloaded .m3u file — open it with VLC, or copy URL into VLC (Ctrl+N).');
        return;
      }

      toast.info(`Opening ${displayTitle} in ${platformLabel}...`);
      setPendingVlcPrompt({ title: displayTitle, directUrl: cleanUrl });
      window.location.href = uri;
    },
    [prefetchProbe, recordPlayView],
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

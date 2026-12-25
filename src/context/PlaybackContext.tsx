import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import { toast } from 'sonner';
import { enterBrowserFullscreenLandscape } from '../lib/fullscreen';
import { getUniqueTvCodeForContent } from '../lib/tvCode';
import { useCatalog } from './CatalogContext';
import type {
  ContentItem,
  PlaybackMode,
  SeriesEpisode,
  StreamProbeResult,
} from '../types/streamvault';

const PLAYBACK_MODE_KEY = 'streamvault_playback_mode';
const MIRROR_PREF_PREFIX = 'sv_mirror_';

export function readStoredUserMirror(contentId?: string): string | null {
  if (!contentId || typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${MIRROR_PREF_PREFIX}${contentId}`);
    return raw && /^[a-zA-Z0-9_-]{1,64}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writeStoredUserMirror(contentId: string, mirrorId: string | null): void {
  if (!contentId || typeof window === 'undefined') return;
  try {
    if (mirrorId) {
      localStorage.setItem(`${MIRROR_PREF_PREFIX}${contentId}`, mirrorId);
    } else {
      localStorage.removeItem(`${MIRROR_PREF_PREFIX}${contentId}`);
    }
  } catch {
    // Ignore storage errors
  }
}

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
  const trimmed = targetUrl.replace(/[\r\n\t]+/g, '').trim();
  const tgMatch = trimmed.match(/^tg:\/\/msg\/(\d{1,20})(.*)$/i);
  if (tgMatch && typeof window !== 'undefined') {
    return `${window.location.origin}/api/tg/stream/${tgMatch[1]}${tgMatch[2] || ''}`;
  }
  const tMeMatch = trimmed.match(/^https?:\/\/(?:t\.me|telegram\.me)\/(?:c\/(\d+)|([A-Za-z0-9_]{3,64}))\/(\d{1,20})/i);
  if (tMeMatch && typeof window !== 'undefined') {
    const chat = tMeMatch[1] ? `-100${tMeMatch[1]}` : tMeMatch[2];
    return `${window.location.origin}/api/tg/stream/${tMeMatch[3]}?chat=${encodeURIComponent(chat)}`;
  }
  const safeSpaces = /\s/.test(trimmed) ? trimmed.replace(/ /g, '%20') : trimmed;
  if (safeSpaces.startsWith('/') && typeof window !== 'undefined') {
    return `${window.location.origin}${safeSpaces}`;
  }
  return safeSpaces;
}

function triggerFileDownload(href: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.rel = 'noopener noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function isLikelyDirectMediaUrl(url: string): boolean {
  return (
    /\.(mp4|mkv|m4v|webm|mov|avi|ts|m2ts|flv|m3u8|aac|mp3)(\?|$)/i.test(url) ||
    /\/(ff_get|get_file|stream|stream-proxy|dl|download)\//i.test(url)
  );
}

export type VlcTargetPlatform = 'android_tv' | 'android' | 'ios' | 'desktop';

export interface DeviceEnvironment {
  platform: VlcTargetPlatform;
  osName: string;
  browserName: string;
  platformLabel: string;
  isSmartTv: boolean;
  isJioBox: boolean;
  isTizen: boolean;
  isWebOs: boolean;
  supportsAndroidIntent: boolean;
}

export function detectDeviceEnvironment(): DeviceEnvironment {
  if (typeof navigator === 'undefined') {
    return {
      platform: 'desktop',
      osName: 'Desktop',
      browserName: 'Browser',
      platformLabel: 'PC Video Players',
      isSmartTv: false,
      isJioBox: false,
      isTizen: false,
      isWebOs: false,
      supportsAndroidIntent: false,
    };
  }
  const ua = navigator.userAgent || '';
  const isJioBox = /JioSphere|JioBrowser|JioSTB|JioTV|JioPages/i.test(ua);
  const isTizen = /Tizen/i.test(ua);
  const isWebOs = /Web0S|WebOS|NetCast/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isTvUa =
    isJioBox ||
    isTizen ||
    isWebOs ||
    /(Android TV|GoogleTV|BRAVIA|AFT[A-Z0-9]|MIBOX|SHIELD|TV Bro|BrowseHere|Odin|SMART-TV|SmartTV|VIDAA|Hisense|TCL|MiTV|CrKey|Chromecast|FireTV)/i.test(
      ua,
    );
  const hasCoarseTouch =
    typeof window !== 'undefined' && navigator.maxTouchPoints > 0;

  let browserName = 'Browser';
  if (/JioSphere|JioBrowser|JioPages/i.test(ua)) browserName = 'JioSphere';
  else if (/TV Bro/i.test(ua)) browserName = 'TV Bro';
  else if (/BrowseHere/i.test(ua)) browserName = 'BrowseHere';
  else if (/SamsungBrowser/i.test(ua)) browserName = 'Samsung Internet';
  else if (/EdgA?|Edge/i.test(ua)) browserName = 'Edge';
  else if (/Brave/i.test(ua)) browserName = 'Brave';
  else if (/Chrome|CriOS/i.test(ua)) browserName = 'Chrome';
  else if (/Firefox|FxiOS/i.test(ua)) browserName = 'Firefox';
  else if (/Safari/i.test(ua)) browserName = 'Safari';

  if (isIos) {
    return {
      platform: 'ios',
      osName: /iPad/i.test(ua) ? 'iPadOS' : 'iOS',
      browserName,
      platformLabel: 'iOS Video Players',
      isSmartTv: false,
      isJioBox: false,
      isTizen: false,
      isWebOs: false,
      supportsAndroidIntent: false,
    };
  }

  const isSmartTv =
    isTvUa || (isAndroid && !/Mobile/i.test(ua) && !hasCoarseTouch);
  if (isSmartTv) {
    const osName = isTizen
      ? 'Samsung Tizen TV'
      : isWebOs
        ? 'LG webOS TV'
        : isJioBox
          ? 'JioTV / Android TV'
          : 'Smart TV / Android TV';
    return {
      platform: 'android_tv',
      osName,
      browserName,
      platformLabel: `${osName} Players`,
      isSmartTv: true,
      isJioBox,
      isTizen,
      isWebOs,
      supportsAndroidIntent: isAndroid || isJioBox || (!isTizen && !isWebOs),
    };
  }

  if (isAndroid) {
    return {
      platform: 'android',
      osName: 'Android Mobile',
      browserName,
      platformLabel: 'Mobile Video Players',
      isSmartTv: false,
      isJioBox: false,
      isTizen: false,
      isWebOs: false,
      supportsAndroidIntent: true,
    };
  }

  const osName = /Windows/i.test(ua)
    ? 'Windows'
    : /Macintosh|Mac OS/i.test(ua)
      ? 'macOS'
      : /Linux|X11|CrOS/i.test(ua)
        ? /CrOS/i.test(ua)
          ? 'ChromeOS'
          : 'Linux'
        : 'Desktop';

  return {
    platform: 'desktop',
    osName,
    browserName,
    platformLabel: `${osName} Video Players`,
    isSmartTv: false,
    isJioBox: false,
    isTizen: false,
    isWebOs: false,
    supportsAndroidIntent: false,
  };
}

export function detectVlcPlatform(): VlcTargetPlatform {
  return detectDeviceEnvironment().platform;
}

export function buildServerPlaylistUrl(
  contentId?: string,
  episodeId?: string,
  useProxy = false,
  explicitMirrorId?: string | null,
  format: 'm3u' | 'xspf' = 'm3u',
): string | null {
  if (!contentId) return null;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const mirrorId = explicitMirrorId !== undefined ? explicitMirrorId : readStoredUserMirror(contentId);
  const qs = new URLSearchParams();
  if (episodeId) qs.set('ep', episodeId);
  if (mirrorId) qs.set('mirror', mirrorId);
  if (useProxy) qs.set('proxy', '1');
  const query = qs.toString();
  const ext = format === 'xspf' ? 'xspf' : 'm3u';
  return `${origin}/api/vlc/playlist/${encodeURIComponent(contentId)}.${ext}${query ? `?${query}` : ''}`;
}

export function buildShortTvStreamUrl(
  contentId?: string,
  title?: string,
  episodeId?: string,
  catalogItems: ReadonlyArray<ContentItem> = [],
): { code: string; shortUrl: string } | null {
  if (!contentId || !title) return null;
  const code = getUniqueTvCodeForContent(catalogItems, contentId, title, episodeId);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return {
    code,
    shortUrl: `${origin}/${code}`,
  };
}

export function downloadWindowsVlcProtocolReg(): void {
  const regLines = [
    'Windows Registry Editor Version 5.00',
    '',
    '[HKEY_CURRENT_USER\\Software\\Classes\\vlc]',
    '@="URL:VLC Protocol"',
    '"URL Protocol"=""',
    '',
    '[HKEY_CURRENT_USER\\Software\\Classes\\vlc\\shell]',
    '',
    '[HKEY_CURRENT_USER\\Software\\Classes\\vlc\\shell\\open]',
    '',
    '[HKEY_CURRENT_USER\\Software\\Classes\\vlc\\shell\\open\\command]',
    '@="powershell.exe -NoProfile -WindowStyle Hidden -Command \\"$u=(\'%1\' -replace \'^vlc://\',\'\'); $p=\'C:\\\\Program Files\\\\VideoLAN\\\\VLC\\\\vlc.exe\'; if(!(Test-Path $p)){$p=\'C:\\\\Program Files (x86)\\\\VideoLAN\\\\VLC\\\\vlc.exe\'}; Start-Process $p -ArgumentList $u\\""',
    '',
  ].join('\r\n');
  const blob = new Blob([regLines], { type: 'application/octet-stream' });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = 'streamvault-enable-vlc-1click.reg';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
}

function resolveVlcMimeType(cleanUrl: string): string {
  if (/\.m3u8(\?|$)/i.test(cleanUrl)) return 'application/x-mpegURL';
  if (/\.mkv(\?|$)/i.test(cleanUrl)) return 'video/x-matroska';
  if (/\.(mp4|m4v)(\?|$)/i.test(cleanUrl)) return 'video/mp4';
  if (/\.webm(\?|$)/i.test(cleanUrl)) return 'video/webm';
  return 'video/*';
}

export interface ExternalPlayerOption {
  id: string;
  label: string;
  subtitle: string;
  href: string;
}

export function buildVlcLaunchUri(
  targetUrl: string,
  title = 'StreamVault',
): {
  uri: string;
  altUri: string;
  chooserUri?: string;
  systemPlayerUri?: string;
  hlsIntentUri?: string;
  platform: VlcTargetPlatform;
  platformLabel: string;
  device: DeviceEnvironment;
  cleanUrl: string;
} {
  const cleanUrl = normalizeAbsoluteStreamUrl(targetUrl);
  const device = detectDeviceEnvironment();
  const { platform, platformLabel } = device;

  if (platform === 'android' || platform === 'android_tv') {
    const parsed = new URL(cleanUrl);
    const scheme = parsed.protocol.replace(':', '');
    const withoutScheme = cleanUrl.replace(/^https?:\/\//i, '');
    const mimeType = resolveVlcMimeType(cleanUrl);
    const safeTitle = encodeURIComponent(title.replace(/[\r\n]+/g, ' ').trim() || 'StreamVault');
    // Omit S.browser_fallback_url so Android/TV browsers never hijack to Play Store.
    // chooserUri omits S.title & package= so OS shows ALL installed video/system gallery apps (e.g. JioPhotos, Samsung Video, VLC, MX).
    return {
      uri: `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=${mimeType};package=org.videolan.vlc;S.title=${safeTitle};end`,
      chooserUri: `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=video/*;end`,
      systemPlayerUri: `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=video/mp4;end`,
      hlsIntentUri: `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=application/x-mpegURL;end`,
      altUri: `vlc://${cleanUrl}`,
      platform,
      platformLabel,
      device,
      cleanUrl,
    };
  }

  if (platform === 'ios') {
    return {
      uri: `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(cleanUrl)}`,
      altUri: `vlc://${cleanUrl}`,
      platform: 'ios',
      platformLabel,
      device,
      cleanUrl,
    };
  }

  return {
    uri: `vlc://${cleanUrl}`,
    altUri: cleanUrl,
    platform: 'desktop',
    platformLabel,
    device,
    cleanUrl,
  };
}

export function buildExternalPlayerOptions(
  targetUrl: string,
  title = 'StreamVault',
): ExternalPlayerOption[] {
  const cleanUrl = normalizeAbsoluteStreamUrl(targetUrl);
  const device = detectDeviceEnvironment();
  const { platform } = device;
  const safeTitle = encodeURIComponent(title.replace(/[\r\n]+/g, ' ').trim() || 'StreamVault');
  const encodedUrl = encodeURIComponent(cleanUrl);

  if (platform === 'android' || platform === 'android_tv') {
    const parsed = new URL(cleanUrl);
    const scheme = parsed.protocol.replace(':', '');
    const withoutScheme = cleanUrl.replace(/^https?:\/\//i, '');
    const mimeType = resolveVlcMimeType(cleanUrl);
    const makePkgIntent = (pkg: string, mime = mimeType) =>
      `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=${mime};package=${pkg};S.title=${safeTitle};end`;

    return [
      {
        id: 'system_chooser',
        label: device.isSmartTv ? 'OS TV App Popup' : 'System App Chooser',
        subtitle: 'All installed video apps',
        href: `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=video/*;end`,
      },
      {
        id: 'system_gallery',
        label: device.isJioBox ? 'JioPhotos / System' : 'System Video / Gallery',
        subtitle: 'Default TV / phone player',
        href: `intent://${withoutScheme}#Intent;scheme=${scheme};action=android.intent.action.VIEW;type=video/mp4;end`,
      },
      { id: 'vlc', label: 'VLC', subtitle: 'Hardware & multi-audio', href: makePkgIntent('org.videolan.vlc') },
      { id: 'mx', label: 'MX Player', subtitle: 'HW+ / SW decoder', href: makePkgIntent('com.mxtech.videoplayer.ad', 'video/*') },
      { id: 'mx_pro', label: 'MX Pro', subtitle: 'MX Player Pro', href: makePkgIntent('com.mxtech.videoplayer.pro', 'video/*') },
      { id: 'nova', label: 'Nova Player', subtitle: 'TV & Android player', href: makePkgIntent('org.courville.nova', 'video/*') },
      { id: 'just', label: 'Just Player', subtitle: 'ExoPlayer HDR/4K', href: makePkgIntent('com.brouken.player', 'video/*') },
      { id: 'mpv', label: 'mpv', subtitle: 'Lightweight FFmpeg', href: makePkgIntent('is.xyz.mpv', 'video/*') },
      { id: 'kodi', label: 'Kodi', subtitle: 'Home theater player', href: makePkgIntent('org.xbmc.kodi', 'video/*') },
      {
        id: 'direct_http',
        label: 'Browser Native',
        subtitle: 'Direct media handoff',
        href: cleanUrl,
      },
    ];
  }

  if (platform === 'ios') {
    return [
      { id: 'vlc', label: 'VLC', subtitle: 'Open in VLC for iOS', href: `vlc-x-callback://x-callback-url/stream?url=${encodedUrl}` },
      { id: 'infuse', label: 'Infuse', subtitle: 'Dolby & HDR player', href: `infuse://x-callback-url/play?url=${encodedUrl}` },
      { id: 'outplayer', label: 'Outplayer', subtitle: 'Hardware video player', href: `outplayer://${cleanUrl}` },
      { id: 'nplayer', label: 'nPlayer', subtitle: 'Direct network play', href: `nplayer-${cleanUrl}` },
    ];
  }

  if (device.osName === 'macOS') {
    return [
      { id: 'iina', label: 'IINA', subtitle: 'macOS native player', href: `iina://weblink?url=${encodedUrl}` },
      { id: 'vlc', label: 'VLC Direct', subtitle: 'vlc:// protocol', href: `vlc://${cleanUrl}` },
      { id: 'mpv', label: 'MPV', subtitle: 'mpv:// protocol', href: `mpv://${cleanUrl}` },
      { id: 'infuse', label: 'Infuse', subtitle: 'macOS Dolby player', href: `infuse://x-callback-url/play?url=${encodedUrl}` },
    ];
  }

  if (device.osName === 'Linux' || device.osName === 'ChromeOS') {
    return [
      { id: 'vlc', label: 'VLC Direct', subtitle: 'vlc:// protocol', href: `vlc://${cleanUrl}` },
      { id: 'mpv', label: 'MPV', subtitle: 'mpv:// protocol', href: `mpv://${cleanUrl}` },
    ];
  }

  return [
    { id: 'potplayer', label: 'PotPlayer', subtitle: 'Windows GPU player', href: `potplayer://${cleanUrl}` },
    { id: 'vlc', label: 'VLC Direct', subtitle: 'vlc:// protocol', href: `vlc://${cleanUrl}` },
    { id: 'mpv', label: 'MPV', subtitle: 'mpv:// protocol', href: `mpv://${cleanUrl}` },
  ];
}

export function downloadVlcPlaylistFile(
  streamUrl: string,
  title = 'StreamVault',
  contentId?: string,
  episodeId?: string,
  useProxy = false,
  format: 'm3u' | 'xspf' = 'm3u',
): void {
  const serverPlaylistUrl = buildServerPlaylistUrl(
    contentId,
    episodeId,
    useProxy,
    undefined,
    format,
  );
  if (serverPlaylistUrl) {
    const a = document.createElement('a');
    a.href = serverPlaylistUrl;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return;
  }

  const cleanUrl = normalizeAbsoluteStreamUrl(streamUrl);
  const safeTitle = title.replace(/[\r\n]+/g, ' ').trim() || 'StreamVault';
  const safeSlug =
    safeTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'stream';
  const escapeXml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const content =
    format === 'xspf'
      ? `<?xml version="1.0" encoding="UTF-8"?>\n<playlist version="1" xmlns="http://xspf.org/ns/0/">\n  <title>${escapeXml(safeTitle)}</title>\n  <trackList>\n    <track>\n      <location>${escapeXml(cleanUrl)}</location>\n      <title>${escapeXml(safeTitle)}</title>\n    </track>\n  </trackList>\n</playlist>\n`
      : `#EXTM3U\n#EXTINF:-1,${safeTitle}\n${cleanUrl}\n`;
  const blob = new Blob([content], {
    type: format === 'xspf' ? 'application/xspf+xml;charset=utf-8' : 'audio/x-mpegurl;charset=utf-8',
  });
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = `${safeSlug}.${format}`;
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
  contentId?: string;
  episodeId?: string;
  title: string;
  rawTitle?: string;
  tvCode?: string;
  shortUrl?: string;
  directUrl: string;
  proxyUrl?: string;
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
  clearProbeCacheForContent: (contentId: string) => void;
  launchVlc: (content: ContentItem, episode?: SeriesEpisode) => Promise<void>;
  openExternalPlayerUrl: (
    targetUrl: string,
    title?: string,
    options?: {
      contentId?: string;
      episodeId?: string;
      rawTitle?: string;
      tvCode?: string;
      shortUrl?: string;
      proxyUrl?: string;
      preferDirectChooser?: boolean;
    },
  ) => void;
  downloadContent: (
    content: ContentItem,
    options?: { episode?: SeriesEpisode; mirrorId?: string | null },
  ) => Promise<void>;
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
  const { items: catalogItems, recordPlayView } = useCatalog();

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
          ? 'Default player set to Always Video Player'
          : mode === 'browser'
            ? 'Default player set to Always Browser'
            : 'Default player set to Always Ask';
      toast.success(label);
    }
  }, []);

  const cacheKeyFor = (content: ContentItem, episode?: SeriesEpisode) => {
    const ep = resolveDefaultEpisode(content, episode);
    const mirrorId = readStoredUserMirror(content.id) || 'primary';
    const streamUrl = ep?.streamUrl || content.streamUrl;
    return `${content.id}:${ep?.id || 'main'}:${mirrorId}:${streamUrl}`;
  };

  const clearProbeCacheForContent = useCallback((contentId: string) => {
    const prefix = `${contentId}:`;
    for (const k of Array.from(probeCacheRef.current.keys())) {
      if (k.startsWith(prefix)) probeCacheRef.current.delete(k);
    }
    for (const k of Array.from(inflightRef.current.keys())) {
      if (k.startsWith(prefix)) inflightRef.current.delete(k);
    }
  }, []);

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

      const mirrorId = readStoredUserMirror(content.id);
      const qsParts: string[] = [];
      if (ep) qsParts.push(`ep=${encodeURIComponent(ep.id)}`);
      if (mirrorId) qsParts.push(`mirror=${encodeURIComponent(mirrorId)}`);
      const epQuery = qsParts.length > 0 ? `?${qsParts.join('&')}` : '';
      const targetStreamUrl =
        (mirrorId && content.backupSources?.find((b) => b.id === mirrorId)?.streamUrl) ||
        ep?.streamUrl ||
        content.streamUrl;

      const promise = (async (): Promise<StreamProbeResult> => {
        try {
          const res = await fetch(`/api/stream-probe/${encodeURIComponent(content.id)}${epQuery}`);
          if (!res.ok) throw new Error('Probe failed');
          const data = (await res.json()) as StreamProbeResult;
          if (data.kind !== 'torrent_buffering' && data.kind !== 'torrent_engine_unconfigured') {
            probeCacheRef.current.set(key, data);
          }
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

  const openExternalPlayerUrl = useCallback(
    (
      targetUrl: string,
      title = 'StreamVault',
      options?: {
        contentId?: string;
        episodeId?: string;
        rawTitle?: string;
        tvCode?: string;
        shortUrl?: string;
        proxyUrl?: string;
        preferDirectChooser?: boolean;
      },
    ) => {
      const resolved = normalizeAbsoluteStreamUrl(targetUrl);
      if (!/^https?:\/\//i.test(resolved)) {
        toast.error('This link format cannot open in an external video player yet.');
        return;
      }
      const { chooserUri, platform, device, cleanUrl } = buildVlcLaunchUri(resolved, title);
      const promptPayload: PendingVlcPrompt = {
        contentId: options?.contentId,
        episodeId: options?.episodeId,
        title,
        rawTitle: options?.rawTitle || title,
        tvCode: options?.tvCode,
        shortUrl: options?.shortUrl,
        directUrl: cleanUrl,
        proxyUrl: options?.proxyUrl ? normalizeAbsoluteStreamUrl(options.proxyUrl) : undefined,
      };

      // On Android mobile, trigger OS app chooser immediately with fallback to our chooser card;
      // on Smart TVs (e.g. JioSphere), open our chooser card first so the user can pick
      // "JioPhotos / System (video/mp4)", "TV Popup (video/*)", VLC, MX, or Browser Native without redirect failures.
      if (
        platform === 'android' &&
        chooserUri &&
        device.supportsAndroidIntent &&
        options?.preferDirectChooser !== false
      ) {
        toast.info(`Opening system video player popup for ${title}...`);
        window.setTimeout(() => {
          if (document.visibilityState === 'visible') {
            setPendingVlcPrompt(promptPayload);
          }
        }, 650);
        window.location.href = chooserUri;
        return;
      }

      setPendingVlcPrompt(promptPayload);
    },
    [],
  );

  const triggerVlcUri = useCallback(
    (targetUrl: string, title?: string) => {
      openExternalPlayerUrl(targetUrl, title);
    },
    [openExternalPlayerUrl],
  );

  const launchVlc = useCallback(
    async (content: ContentItem, episode?: SeriesEpisode) => {
      const ep = resolveDefaultEpisode(content, episode);
      const fallbackUrl = ep?.streamUrl || content.streamUrl;
      const displayTitle = ep ? `${content.title} · Ep ${ep.episodeNumber}` : content.title;

      void recordPlayView(content);

      const triggerImmediateExternal = (rawUrl: string, resolvedProxyUrl?: string) => {
        if (/^magnet:/i.test(rawUrl.trim())) {
          void navigator.clipboard?.writeText(rawUrl.trim()).catch(() => undefined);
          toast.info(
            '24/7 Torrent Engine not linked in Admin Console yet — Magnet copied! Connect your 24/7 Torrent Engine or pick this title via Telegram Vault.',
          );
          return;
        }
        const tvInfo = buildShortTvStreamUrl(content.id, content.title, ep?.id, catalogItems);
        openExternalPlayerUrl(rawUrl, displayTitle, {
          contentId: content.id,
          episodeId: ep?.id,
          rawTitle: content.title,
          tvCode: tvInfo?.code,
          shortUrl: tvInfo?.shortUrl,
          proxyUrl: resolvedProxyUrl,
        });
      };

      const mirrorId = readStoredUserMirror(content.id);
      const qsParts: string[] = [];
      if (ep) qsParts.push(`ep=${encodeURIComponent(ep.id)}`);
      if (mirrorId) qsParts.push(`mirror=${encodeURIComponent(mirrorId)}`);
      const epQuery = qsParts.length > 0 ? `?${qsParts.join('&')}` : '';
      const defaultProxy = `/api/stream-proxy/${encodeURIComponent(content.id)}${epQuery}`;
      const cached = probeCacheRef.current.get(cacheKeyFor(content, ep));
      if (cached) {
        triggerImmediateExternal(
          ('directUrl' in cached && cached.directUrl) || fallbackUrl,
          ('proxyUrl' in cached && cached.proxyUrl) || defaultProxy,
        );
        return;
      }

      if (!mirrorId && isLikelyDirectMediaUrl(fallbackUrl)) {
        triggerImmediateExternal(fallbackUrl, defaultProxy);
        return;
      }

      const data = await prefetchProbe(content, ep);
      if (data.kind === 'torrent_engine_unconfigured') {
        try {
          await navigator.clipboard.writeText(data.magnetUri || fallbackUrl);
          toast.info(
            '24/7 Torrent Engine not connected in Admin yet — Magnet link copied! Connect a 24/7 Torrent Engine or pick this movie via Telegram Vault.',
          );
        } catch {
          toast.error(
            data.message ||
              'Torrent Engine is not linked yet. Connect your 24/7 Torrent Engine in Admin Console or upload via Telegram Vault.',
          );
        }
        return;
      }
      if (data.kind === 'torrent_buffering') {
        const toastId = toast.loading(
          `Buffering torrent (${data.progress}%) — opening player when ready...`,
        );
        for (let attempt = 0; attempt < 20; attempt += 1) {
          await new Promise((r) => setTimeout(r, 2500));
          const qs = new URLSearchParams({ contentId: content.id });
          if (data.infoHash) qs.set('infoHash', data.infoHash);
          if (typeof data.fileIdx === 'number') qs.set('fileIdx', String(data.fileIdx));
          if (data.targetName) qs.set('targetName', data.targetName);
          try {
            const stRes = await fetch(`/api/torrent/status?${qs.toString()}`, {
              credentials: 'include',
            });
            if (!stRes.ok) continue;
            const st = (await stRes.json()) as {
              status?: 'ready' | 'downloading' | 'error';
              streamUrl?: string;
              progress?: number;
            };
            if (st.status === 'ready' && st.streamUrl) {
              toast.dismiss(toastId);
              clearProbeCacheForContent(content.id);
              triggerImmediateExternal(st.streamUrl, defaultProxy);
              return;
            }
            if (typeof st.progress === 'number') {
              toast.loading(
                `Buffering torrent (${st.progress}%) — opening player when ready...`,
                { id: toastId },
              );
            }
          } catch {
            // Continue polling
          }
        }
        toast.dismiss(toastId);
        toast.info('Torrent is still connecting to peers — retry Play in Video Player in a few seconds.');
        return;
      }

      const rawCandidate = ('directUrl' in data && data.directUrl) || fallbackUrl;
      if (/^magnet:/i.test(rawCandidate.trim())) {
        void navigator.clipboard?.writeText(rawCandidate.trim()).catch(() => undefined);
        toast.info(
          '24/7 Torrent Engine not linked yet — Magnet copied! Connect a 24/7 Torrent Engine or use Telegram Vault.',
        );
        return;
      }
      const resolvedProxy = ('proxyUrl' in data && data.proxyUrl) || defaultProxy;
      triggerImmediateExternal(rawCandidate, resolvedProxy);
    },
    [catalogItems, clearProbeCacheForContent, openExternalPlayerUrl, prefetchProbe, recordPlayView],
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

  const downloadContent = useCallback(
    async (
      content: ContentItem,
      options?: { episode?: SeriesEpisode; mirrorId?: string | null },
    ) => {
      const ep = resolveDefaultEpisode(content, options?.episode);
      const mirrorId =
        options?.mirrorId !== undefined ? options.mirrorId : readStoredUserMirror(content.id);
      const p = new URLSearchParams();
      if (ep) p.set('ep', ep.id);
      if (mirrorId) p.set('mirror', mirrorId);
      const q = p.toString();
      const downloadHref = `/api/download/${encodeURIComponent(content.id)}${q ? `?${q}` : ''}`;

      const rawUrl =
        (mirrorId && content.backupSources?.find((b) => b.id === mirrorId)?.streamUrl) ||
        ep?.streamUrl ||
        content.streamUrl;

      const looksTorrent =
        /^magnet:/i.test(rawUrl) || /\.torrent(\?|$)|attachment\.php/i.test(rawUrl);

      // Direct HTTP/HTTPS/Telegram Vault non-torrent URLs: start browser download cleanly on user click
      if (!looksTorrent && !mirrorId && isLikelyDirectMediaUrl(rawUrl)) {
        toast.info('Starting download...');
        triggerFileDownload(downloadHref);
        return;
      }

      let probe: StreamProbeResult | null = null;
      try {
        probe = await prefetchProbe(content, ep);
      } catch {
        probe = null;
      }

      if (probe?.kind === 'torrent_engine_unconfigured') {
        try {
          await navigator.clipboard.writeText(probe.magnetUri || rawUrl);
          toast.info(
            '24/7 Torrent Engine not linked in Admin yet — Magnet copied! Connect a 24/7 Torrent Engine URL or import via Telegram Vault for direct download.',
          );
        } catch {
          toast.error(
            probe.message ||
              'Torrent Engine not connected yet — connect TORRENT_ENGINE_URL in Admin Console or use Telegram Vault.',
          );
        }
        return;
      }

      if (probe?.kind === 'torrent_buffering' || looksTorrent) {
        if (probe && (probe.kind === 'video' || probe.kind === 'hls')) {
          toast.info('Starting download...');
          triggerFileDownload(downloadHref);
          return;
        }
        const toastId = toast.loading('Preparing torrent for download...');
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const qs = new URLSearchParams({ contentId: content.id });
          if (ep) qs.set('ep', ep.id);
          if (probe?.kind === 'torrent_buffering') {
            if (probe.infoHash) qs.set('infoHash', probe.infoHash);
            if (typeof probe.fileIdx === 'number') qs.set('fileIdx', String(probe.fileIdx));
            if (probe.targetName) qs.set('targetName', probe.targetName);
          }
          try {
            const stRes = await fetch(`/api/torrent/status?${qs.toString()}`, {
              credentials: 'include',
            });
            const st = (await stRes.json()) as {
              status?: string;
              progress?: number;
              streamUrl?: string;
              message?: string;
            };
            if (st.status === 'ready' && st.streamUrl) {
              clearProbeCacheForContent(content.id);
              toast.success('Download ready — starting now!', { id: toastId });
              triggerFileDownload(downloadHref);
              return;
            }
            if (st.status === 'unconfigured') {
              try {
                await navigator.clipboard.writeText(rawUrl);
                toast.info(
                  'Torrent Engine not linked in Admin Console yet — Magnet copied! Connect a 24/7 Torrent Engine or use Telegram Vault.',
                  { id: toastId },
                );
              } catch {
                toast.error('Connect a 24/7 Torrent Engine in Admin Console or use Telegram Vault.', {
                  id: toastId,
                });
              }
              return;
            }
            if (st.status === 'error') {
              toast.error(st.message || 'Torrent download failed.', { id: toastId });
              return;
            }
            const pct = typeof st.progress === 'number' ? ` (${Math.round(st.progress)}%)` : '';
            toast.loading(`Buffering torrent in Engine${pct}...`, { id: toastId });
          } catch {
            // Transient network error while polling; keep trying
          }
          await new Promise((r) => setTimeout(r, 2500));
        }
        toast.info('Torrent still connecting to peers — retry Download shortly.', { id: toastId });
        return;
      }

      toast.info('Starting download...');
      triggerFileDownload(downloadHref);
    },
    [clearProbeCacheForContent, prefetchProbe],
  );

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
        clearProbeCacheForContent,
        launchVlc,
        openExternalPlayerUrl,
        downloadContent,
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

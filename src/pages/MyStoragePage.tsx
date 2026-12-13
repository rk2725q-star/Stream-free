import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Cloud,
  Database,
  Download,
  ExternalLink,
  FileUp,
  Film,
  HardDrive,
  Info,
  Loader2,
  Magnet,
  Play,
  Plus,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  Tv,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { MediaThumbnail } from '../components/MediaThumbnail';
import { YourFilesManager } from '../components/YourFilesManager';
import { useAuth } from '../context/AuthContext';
import { useCatalog } from '../context/CatalogContext';
import { usePlayback } from '../context/PlaybackContext';
import { convertImageFileTo16x9DataUrl } from '../lib/thumbnail16x9';
import {
  GENRE_OPTIONS,
  INDUSTRY_OPTIONS,
  LANGUAGE_OPTIONS,
  STREAM_QUALITY_OPTIONS,
  USER_BASELINE_STORAGE_TB,
  USER_FREE_STORAGE_PB,
  USER_STORAGE_MULTIPLIER,
  computeVaultUsageStats,
  formatBytesCompact,
  inferClientPrintType,
  normalizeDuplicateKey,
  summarizeSeriesDuration,
} from '../lib/validation';
import type {
  AutoMetadataCandidate,
  AutoMetadataSuggestion,
  ContentItem,
  ContentType,
  PrintType,
  SeriesEpisode,
  StreamQuality,
  TelegramVaultVideoItem,
} from '../types/streamvault';

interface EnrichedVaultVideo extends TelegramVaultVideoItem {
  suggestedTitle?: string;
  suggestedYear?: number | null;
  quality?: StreamQuality | null;
  printType?: 'HD' | 'HQ' | 'unknown';
}

interface TorrentResolveNotice {
  status: 'resolving' | 'ready' | 'downloading' | 'unconfigured' | 'blocked' | 'error';
  message: string;
  progress?: number;
  infoHash?: string;
  fileIdx?: number;
  numPeers?: number;
  fileName?: string;
  streamUrl?: string;
  magnetUri?: string;
  sizeBytes?: number;
}

function extractUrlLangSignature(url: string): string {
  const lower = url.toLowerCase();
  const tokens = ['tam', 'tamil', 'tel', 'telugu', 'hin', 'hindi', 'mal', 'malayalam', 'kan', 'kannada', 'eng', 'english', 'tamilmv', 'moviesda'];
  return tokens.filter((t) => lower.includes(t)).join(',');
}

interface MyStoragePageProps {
  onNavigate: (path: string) => void;
}

export function MyStoragePage({ onNavigate }: MyStoragePageProps) {
  const {
    user,
    profile,
    privateStorageItems,
    openAuthModal,
    toggleStorageItem,
    applyStorageItemIds,
    removePrivateStorageItem,
  } = useAuth();
  const { items, fetchAutoMetadata, publishUserContent, deleteUserUpload } = useCatalog();
  const { prefetchProbe, requestPlay, triggerVlcUri } = usePlayback();

  const [type, setType] = useState<ContentType>('movie');
  const [title, setTitle] = useState('');
  const [year, setYear] = useState<number>(new Date().getFullYear());
  const [streamUrl, setStreamUrl] = useState('');
  const [seriesEpisodes, setSeriesEpisodes] = useState<Array<{ title: string; streamUrl: string }>>([
    { title: 'Episode 1', streamUrl: '' },
  ]);

  const [showCustomize, setShowCustomize] = useState(false);
  const [customLanguage, setCustomLanguage] = useState('');
  const [customIndustry, setCustomIndustry] = useState('');
  const [customGenres, setCustomGenres] = useState<string[]>([]);
  const [qualityChoice, setQualityChoice] = useState<'auto' | StreamQuality>('auto');
  const [printChoice, setPrintChoice] = useState<'auto' | PrintType>('auto');
  const [urlDetectedPrint, setUrlDetectedPrint] = useState<'HD' | 'HQ' | 'unknown'>('unknown');
  const [printVerifyHighlight, setPrintVerifyHighlight] = useState(false);
  const [detectedSizeBytes, setDetectedSizeBytes] = useState<number | undefined>(undefined);
  const [sourceMagnet, setSourceMagnet] = useState<string | undefined>(undefined);
  const [torrentNotice, setTorrentNotice] = useState<TorrentResolveNotice | null>(null);
  const [tgVaultOpen, setTgVaultOpen] = useState(false);
  const [tgVaultLoading, setTgVaultLoading] = useState(false);
  const [tgVaultVideos, setTgVaultVideos] = useState<EnrichedVaultVideo[]>([]);
  const [customThumbnailUrl, setCustomThumbnailUrl] = useState('');
  const [thumbnailChoiceMode, setThumbnailChoiceMode] = useState<'auto' | 'custom' | 'none'>('auto');
  const [autoPreview, setAutoPreview] = useState<AutoMetadataSuggestion | null>(null);
  const [autoPreviewKey, setAutoPreviewKey] = useState('');
  const [fetchingMeta, setFetchingMeta] = useState(false);
  const [uploadingThumb, setUploadingThumb] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [libraryTab, setLibraryTab] = useState<'files' | 'all' | 'uploads' | 'saved'>('files');

  const currentQueryKey = `${type}::${title.trim().toLowerCase()}::${year}`;
  const isAutoPreviewFresh = Boolean(autoPreview && autoPreviewKey === currentQueryKey);
  const effectiveStreamUrl =
    type === 'series' ? seriesEpisodes[0]?.streamUrl?.trim() || streamUrl.trim() : streamUrl.trim();
  const urlLangSignature = useMemo(
    () => extractUrlLangSignature(effectiveStreamUrl),
    [effectiveStreamUrl],
  );

  // Identify existing canonical title matching Title + Release Year (or exact URL)
  const duplicateMatch = useMemo(() => {
    const cleanTitle = title.trim();
    if (!cleanTitle || !Number.isInteger(year)) return null;
    const key = normalizeDuplicateKey(cleanTitle, year);
    const cleanUrl = streamUrl.trim();
    return (
      items.find(
        (item) =>
          normalizeDuplicateKey(item.title, item.year) === key ||
          (cleanUrl.length > 10 && item.streamUrl.trim() === cleanUrl),
      ) ?? null
    );
  }, [items, streamUrl, title, year]);

  const combinedUserItems = useMemo(() => {
    const map = new Map<string, ContentItem>();
    for (const item of privateStorageItems) map.set(item.id, item);
    for (const item of items) map.set(item.id, item);
    return Array.from(map.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
  }, [items, privateStorageItems]);

  const { allStorageItems, myUploadedItems, savedOnlyItems } = useMemo(() => {
    if (!user) {
      return { allStorageItems: [], myUploadedItems: [], savedOnlyItems: [] };
    }
    const storageSet = new Set(profile?.storageItemIds ?? []);
    const uploaded = combinedUserItems.filter((item) => item.uploadedByUid === user.uid);
    const allSaved = combinedUserItems.filter(
      (item) => storageSet.has(item.id) || item.uploadedByUid === user.uid,
    );
    const savedOnly = allSaved.filter((item) => item.uploadedByUid !== user.uid);
    return {
      allStorageItems: allSaved,
      myUploadedItems: uploaded,
      savedOnlyItems: savedOnly,
    };
  }, [combinedUserItems, profile?.storageItemIds, user]);

  const displayedItems =
    libraryTab === 'uploads'
      ? myUploadedItems
      : libraryTab === 'saved'
        ? savedOnlyItems
        : allStorageItems;

  const vaultStats = useMemo(() => computeVaultUsageStats(allStorageItems), [allStorageItems]);

  const applyResolvedTorrentResponse = (data: {
    kind?: string;
    parsed?: {
      magnetUri: string;
      name: string;
      videoFileName?: string;
      sizeBytes?: number;
      title?: string;
      year?: number;
      language?: string | null;
      quality?: StreamQuality | null;
    };
    engine?: {
      status?: 'ready' | 'downloading' | 'unconfigured' | 'error';
      streamUrl?: string;
      progress?: number;
      infoHash?: string;
      fileIdx?: number;
      numPeers?: number;
      fileName?: string;
      sizeBytes?: number;
      message?: string;
    };
    streamUrl?: string;
    quality?: StreamQuality | null;
    sizeBytes?: number;
    error?: string;
    needsTorrentFileOrMagnet?: boolean;
    fallbackTitle?: string;
  }) => {
    if (data.kind === 'blocked_torrent_url') {
      if (data.fallbackTitle && !title.trim()) setTitle(data.fallbackTitle);
      setTorrentNotice({
        status: 'blocked',
        message:
          data.error ||
          'Torrent site blocked server fetch. Upload the .torrent file or paste its magnet:? link.',
      });
      return;
    }

    if (data.kind === 'torrent' && data.parsed) {
      const p = data.parsed as typeof data.parsed & {
        printType?: 'HD' | 'HQ' | 'unknown';
      };
      if (p.title) setTitle(p.title);
      if (p.year) setYear(p.year);
      if (p.language && !customLanguage.trim()) setCustomLanguage(p.language);
      if (p.quality) setQualityChoice(p.quality);
      if (p.printType === 'HD' || p.printType === 'HQ') {
        setUrlDetectedPrint(p.printType);
        setPrintChoice('auto');
      }
      if (p.sizeBytes) setDetectedSizeBytes(p.sizeBytes);
      setSourceMagnet(p.magnetUri);

      const eng = data.engine;
      if (eng?.status === 'ready' && eng.streamUrl) {
        setStreamUrl(eng.streamUrl);
        if (eng.sizeBytes) setDetectedSizeBytes(eng.sizeBytes);
        setTorrentNotice({
          status: 'ready',
          message: `Custom Torrent Engine ready (${eng.fileName || p.videoFileName || p.name}) — unlimited HTTP Range streaming active for Browser, VLC & Download!`,
          fileName: eng.fileName || p.videoFileName || p.name,
          streamUrl: eng.streamUrl,
          magnetUri: p.magnetUri,
        });
        toast.success('Torrent ready in Custom Engine — direct stream active!');
      } else if (eng?.status === 'downloading') {
        setStreamUrl(p.magnetUri);
        setTorrentNotice({
          status: 'downloading',
          message: eng.message || `Buffering torrent in Custom Engine (${eng.progress ?? 0}%)...`,
          progress: eng.progress ?? 0,
          infoHash: eng.infoHash,
          fileIdx: eng.fileIdx,
          numPeers: eng.numPeers,
          fileName: eng.fileName || p.name,
          magnetUri: p.magnetUri,
        });
      } else if (eng?.status === 'unconfigured') {
        setStreamUrl(p.magnetUri);
        setTorrentNotice({
          status: 'unconfigured',
          message:
            eng.message ||
            'Torrent metadata parsed! For $0 Telegram streaming without any server: leech/forward the video to your Telegram Vault channel & pick it below — or connect your own Custom Torrent Engine in Admin.',
          magnetUri: p.magnetUri,
        });
      } else {
        setStreamUrl(p.magnetUri);
        setTorrentNotice({
          status: 'error',
          message: eng?.message || 'Custom Torrent Engine could not resolve this torrent yet.',
          magnetUri: p.magnetUri,
        });
      }
      return;
    }

    if (data.kind === 'direct_url') {
      setTorrentNotice(null);
      const d = data as { printType?: 'HD' | 'HQ' | 'unknown'; sizeBytes?: number };
      if (d.sizeBytes) setDetectedSizeBytes(d.sizeBytes);
      if (d.printType === 'HD' || d.printType === 'HQ') {
        setUrlDetectedPrint(d.printType);
      }
    }
  };

  const localUrlPrint = useMemo(
    () => inferClientPrintType(effectiveStreamUrl),
    [effectiveStreamUrl],
  );
  const autoDetectedPrint: 'HD' | 'HQ' | 'unknown' =
    localUrlPrint !== 'unknown'
      ? localUrlPrint
      : urlDetectedPrint !== 'unknown'
        ? urlDetectedPrint
        : isAutoPreviewFresh && autoPreview?.printType && autoPreview.printType !== 'unknown'
          ? autoPreview.printType
          : 'unknown';
  const effectivePrintType: 'HD' | 'HQ' | 'unknown' =
    printChoice !== 'auto' ? printChoice : autoDetectedPrint;
  const displaySizeLabel = formatBytesCompact(
    detectedSizeBytes ?? (isAutoPreviewFresh ? autoPreview?.sizeBytes : undefined),
  );

  useEffect(() => {
    setPrintChoice('auto');
    setUrlDetectedPrint('unknown');
    setPrintVerifyHighlight(false);
    // Preserve torrent/Telegram file size when converting magnet:? or picking Telegram Vault stream
    if (!/\/stream\/[a-f0-9]{40}\/\d+|\/api\/tg\/stream\//i.test(effectiveStreamUrl)) {
      setDetectedSizeBytes(undefined);
    }
  }, [effectiveStreamUrl]);

  const inspectOrResolveInput = async (rawValue: string) => {
    const val = rawValue.trim();
    if (!user || !val) return;
    const isTorrentOrMagnet =
      /^magnet:\?xt=urn:btih:/i.test(val) || /\.torrent(\?|$)|attachment\.php/i.test(val);
    if (!isTorrentOrMagnet) {
      setTorrentNotice(null);
      return;
    }

    setTorrentNotice({
      status: 'resolving',
      message: 'Parsing torrent metadata & checking Custom Torrent Engine...',
    });
    try {
      const res = await fetch('/api/torrent/resolve', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ urlOrMagnet: val }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTorrentNotice({
          status: 'error',
          message: data.error || 'Could not parse torrent/magnet link.',
        });
        return;
      }
      applyResolvedTorrentResponse(data);
    } catch {
      setTorrentNotice({
        status: 'error',
        message: 'Network error while inspecting torrent link.',
      });
    }
  };

  const handleTorrentFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!user) {
      openAuthModal('user');
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      toast.error('.torrent file must be under 3 MB.');
      return;
    }
    setTorrentNotice({
      status: 'resolving',
      message: `Reading "${file.name}" & sending to Custom Torrent Engine...`,
    });
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read .torrent file'));
        reader.readAsDataURL(file);
      });
      const res = await fetch('/api/torrent/resolve', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ torrentBase64: dataUrl, fileName: file.name }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Unable to process .torrent file.');
      }
      applyResolvedTorrentResponse(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to parse .torrent file';
      setTorrentNotice({ status: 'error', message: msg });
      toast.error(msg);
    }
  };

  const loadTelegramVaultVideos = async () => {
    if (!user) {
      openAuthModal('user');
      return;
    }
    setTgVaultOpen((v) => !v);
    if (tgVaultOpen && tgVaultVideos.length > 0) return;
    setTgVaultLoading(true);
    try {
      const res = await fetch('/api/tg/videos', { credentials: 'include' });
      const data = (await res.json()) as {
        connected?: boolean;
        videos?: EnrichedVaultVideo[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Unable to load Telegram Vault videos');
      if (!data.connected) {
        toast.info('Telegram Vault is not connected yet — link Telegram in Admin Console first.');
        return;
      }
      setTgVaultVideos(Array.isArray(data.videos) ? data.videos : []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load Telegram Vault');
    } finally {
      setTgVaultLoading(false);
    }
  };

  // Poll Custom Torrent Engine progress when buffering metadata/pieces
  useEffect(() => {
    if (torrentNotice?.status !== 'downloading') return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const qs = new URLSearchParams();
        if (torrentNotice.infoHash) qs.set('infoHash', torrentNotice.infoHash);
        if (typeof torrentNotice.fileIdx === 'number') qs.set('fileIdx', String(torrentNotice.fileIdx));
        if (torrentNotice.fileName) qs.set('targetName', torrentNotice.fileName);
        const res = await fetch(`/api/torrent/status?${qs.toString()}`, {
          credentials: 'include',
        });
        if (!res.ok || cancelled) return;
        const statusData = (await res.json()) as {
          status?: 'ready' | 'downloading' | 'error';
          streamUrl?: string;
          progress?: number;
          numPeers?: number;
          fileName?: string;
          sizeBytes?: number;
          message?: string;
        };
        if (cancelled) return;
        if (statusData.status === 'ready' && statusData.streamUrl) {
          setStreamUrl(statusData.streamUrl);
          if (statusData.sizeBytes) setDetectedSizeBytes(statusData.sizeBytes);
          setTorrentNotice({
            status: 'ready',
            message: `Custom Torrent Engine ready (${statusData.fileName || torrentNotice.fileName || 'video'}) — stream online in Browser/VLC or download!`,
            fileName: statusData.fileName || torrentNotice.fileName,
            streamUrl: statusData.streamUrl,
            magnetUri: torrentNotice.magnetUri,
          });
          toast.success('Torrent ready in Custom Engine — publish & stream now!');
        } else if (statusData.status === 'downloading') {
          setTorrentNotice((prev) =>
            prev && prev.status === 'downloading'
              ? {
                  ...prev,
                  progress: statusData.progress ?? prev.progress,
                  numPeers: statusData.numPeers ?? prev.numPeers,
                  message: statusData.message || `Buffering torrent (${statusData.progress ?? 0}%)...`,
                }
              : prev,
          );
        }
      } catch {
        // Keep polling softly
      }
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [torrentNotice]);

  // Automatically pre-fetch verified 16:9 poster & cast preview after Title + Year stop changing
  useEffect(() => {
    const cleanTitle = title.trim();
    if (!user || cleanTitle.length < 2 || !Number.isInteger(year) || year < 1900 || year > 2100) {
      return;
    }
    const queryKey = `${type}::${cleanTitle.toLowerCase()}::${year}`;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setFetchingMeta(true);
      try {
        const meta = await fetchAutoMetadata(
          cleanTitle,
          year,
          type,
          effectiveStreamUrl || undefined,
          customLanguage.trim() || undefined,
        );
        if (cancelled) return;
        setAutoPreview(meta);
        setAutoPreviewKey(queryKey);
        if (thumbnailChoiceMode === 'auto') {
          setCustomThumbnailUrl('');
        }
      } catch {
        // Silent background preview fallback; explicit button reports errors
      } finally {
        if (!cancelled) setFetchingMeta(false);
      }
    }, 650);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // Trigger re-lookup only when identity or language hint changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, title, year, type, urlLangSignature, customLanguage, fetchAutoMetadata]);

  const applyCandidateChoice = (candidate: AutoMetadataCandidate) => {
    setThumbnailChoiceMode('auto');
    setCustomThumbnailUrl('');
    setAutoPreview((prev) => ({
      ...(prev ?? {
        title: title.trim() || candidate.title,
        year,
        type,
      }),
      title: candidate.title,
      year: candidate.year,
      type: candidate.type,
      imdb: candidate.imdb,
      duration: candidate.duration,
      genre: candidate.genre,
      language: candidate.language,
      industry: candidate.industry,
      collections: candidate.collections,
      description: candidate.description,
      thumbnailUrl: candidate.thumbnailUrl,
      thumbnailAspect: candidate.thumbnailAspect,
      matchConfidence: 'verified',
      matchedSource: candidate.source,
      country: candidate.country,
      cast: candidate.cast,
      director: candidate.director,
      candidates: prev?.candidates,
    }));
  };

  const handleAutoFill = async () => {
    if (!user) {
      openAuthModal('user');
      return;
    }
    if (!title.trim()) {
      toast.error('Enter the movie or series name first.');
      return;
    }
    const cleanTitle = title.trim();
    const queryKey = `${type}::${cleanTitle.toLowerCase()}::${year}`;
    setFetchingMeta(true);
    try {
      const meta = await fetchAutoMetadata(
        cleanTitle,
        year,
        type,
        effectiveStreamUrl || undefined,
        customLanguage.trim() || undefined,
      );
      setAutoPreview(meta);
      setAutoPreviewKey(queryKey);
      setThumbnailChoiceMode('auto');
      setCustomThumbnailUrl('');
      if (!customLanguage.trim() && meta.language) {
        setCustomLanguage(meta.language);
      }
      if (meta.matchConfidence === 'verified') {
        toast.success('Matched verified movie details & 16:9 poster!');
      } else {
        toast.info('No exact poster match found — clean 16:9 Cinema Card ready!');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not auto-fetch metadata.');
    } finally {
      setFetchingMeta(false);
    }
  };

  const handleThumbUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadingThumb(true);
    try {
      const normalized = await convertImageFileTo16x9DataUrl(file);
      const res = await fetch('/api/user/upload-thumbnail', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ dataUrl: normalized.dataUrl }),
      });
      const data = (await res.json()) as { thumbnailUrl?: string; error?: string };
      if (!res.ok || !data.thumbnailUrl) {
        throw new Error(data.error || 'Thumbnail upload failed.');
      }
      setThumbnailChoiceMode('custom');
      setCustomThumbnailUrl(data.thumbnailUrl);
      toast.success(
        normalized.adaptedTo16x9
          ? `Converted to exact 16:9 (${normalized.outputWidth}x${normalized.outputHeight}) & saved`
          : '16:9 custom thumbnail uploaded to Telegram Vault',
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to upload thumbnail');
    } finally {
      setUploadingThumb(false);
    }
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      openAuthModal('user');
      return;
    }

    const primaryUrl = effectiveStreamUrl;

    if (!title.trim()) {
      toast.error('Enter the movie or series name.');
      return;
    }
    if (!primaryUrl) {
      toast.error('Paste a valid stream URL (.mp4, .m3u8, .mkv, magnet:?, or pick from Telegram Vault).');
      return;
    }
    if (effectivePrintType === 'unknown') {
      setPrintVerifyHighlight(true);
      toast.error('Verify whether this link is a Real HD Print or Theatre / HQ Print before publishing.');
      return;
    }

    const activePreview = isAutoPreviewFresh ? autoPreview : null;

    const builtEpisodes: SeriesEpisode[] | undefined =
      type === 'series'
        ? seriesEpisodes
            .filter((ep) => ep.streamUrl.trim().length > 0)
            .map((ep, idx) => ({
              id: `s1-e${idx + 1}`,
              episodeNumber: idx + 1,
              title: ep.title.trim() || `Episode ${idx + 1}`,
              duration: activePreview?.duration || '45m',
              streamUrl: ep.streamUrl.trim(),
            }))
        : undefined;

    const resolvedThumbToSend =
      thumbnailChoiceMode === 'none'
        ? ''
        : customThumbnailUrl.trim()
          ? customThumbnailUrl.trim()
          : activePreview
            ? activePreview.thumbnailUrl
            : undefined;

    setPublishing(true);
    try {
      const effectiveQuality =
        qualityChoice === 'auto'
          ? activePreview?.quality || undefined
          : qualityChoice;
      const effectiveIndustry = customIndustry.trim() || activePreview?.industry;
      const effectiveGenres =
        customGenres.length > 0 ? customGenres : activePreview?.genre;
      const effectiveCollections = activePreview?.collections;
      const res = await publishUserContent({
        title: title.trim(),
        type,
        year,
        streamUrl: primaryUrl,
        ...(activeFolderId ? { folderId: activeFolderId } : {}),
        ...(customLanguage.trim() ? { language: customLanguage.trim() } : {}),
        ...(effectiveQuality ? { quality: effectiveQuality } : {}),
        printType: effectivePrintType,
        ...(detectedSizeBytes || activePreview?.sizeBytes
          ? { sizeBytes: detectedSizeBytes || activePreview?.sizeBytes }
          : {}),
        ...(sourceMagnet ? { sourceMagnet } : {}),
        ...(resolvedThumbToSend !== undefined ? { thumbnailUrl: resolvedThumbToSend } : {}),
        ...(activePreview?.description ? { description: activePreview.description } : {}),
        ...(effectiveGenres && effectiveGenres.length > 0 ? { genre: effectiveGenres } : {}),
        ...(activePreview?.imdb ? { imdb: activePreview.imdb } : {}),
        ...(activePreview?.duration ? { duration: activePreview.duration } : {}),
        ...(effectiveIndustry ? { industry: effectiveIndustry } : {}),
        ...(effectiveCollections && effectiveCollections.length > 0
          ? { collections: effectiveCollections }
          : {}),
        ...(builtEpisodes && builtEpisodes.length > 0
          ? {
              seasons: [
                {
                  seasonNumber: 1,
                  title: 'Season 1',
                  episodes: builtEpisodes,
                },
              ],
            }
          : {}),
      });

      applyStorageItemIds(res.storageItemIds, res.fileSystem, res.item);
      toast.success(res.message);

      setTitle('');
      setStreamUrl('');
      setSeriesEpisodes([{ title: 'Episode 1', streamUrl: '' }]);
      setCustomLanguage('');
      setCustomIndustry('');
      setCustomGenres([]);
      setQualityChoice('auto');
      setPrintChoice('auto');
      setUrlDetectedPrint('unknown');
      setPrintVerifyHighlight(false);
      setDetectedSizeBytes(undefined);
      setSourceMagnet(undefined);
      setTorrentNotice(null);
      setCustomThumbnailUrl('');
      setThumbnailChoiceMode('auto');
      setAutoPreview(null);
      setAutoPreviewKey('');
      setShowCustomize(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to publish to My Storage.');
    } finally {
      setPublishing(false);
    }
  };

  const playCatalogItem = (item: ContentItem) => {
    requestPlay(
      item,
      (chosen, chosenEp) =>
        onNavigate(
          `/watch/${chosen.id}?play=browser${chosenEp ? `&ep=${encodeURIComponent(chosenEp.id)}` : ''}`,
        ),
      {
        onViewDetails: (chosen, chosenEp) =>
          onNavigate(`/watch/${chosen.id}${chosenEp ? `?ep=${encodeURIComponent(chosenEp.id)}` : ''}`),
      },
    );
  };

  return (
    <main className="min-h-screen pt-24 pb-20 max-w-360 mx-auto px-4 sm:px-6 lg:px-10 space-y-10">
      {/* 15 PB Free Cloud Storage Hero Bento (60 / 40 Split) */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        <div className="lg:col-span-7 rounded-2xl border border-zinc-800/90 bg-zinc-950 p-6 sm:p-8 flex flex-col justify-between gap-6 shadow-2xl">
          <div className="space-y-4">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-medium">
              <Cloud className="w-3.5 h-3.5" />
              Personal Free Cloud Vault · Backed by Telegram Storage
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-baseline gap-3">
                <h1 className="font-display text-4xl sm:text-5xl font-bold tracking-tight text-white font-mono-tabular">
                  {USER_FREE_STORAGE_PB} PB
                </h1>
                <span className="px-3 py-1 rounded-lg bg-[#E50914] text-white text-xs sm:text-sm font-bold tracking-wide">
                  {USER_STORAGE_MULTIPLIER}x BIGGER THAN {USER_BASELINE_STORAGE_TB.toLocaleString()} TB
                </span>
              </div>
              <p className="text-sm sm:text-base font-medium text-amber-300">
                {(USER_FREE_STORAGE_PB * 1000).toLocaleString()} TB Free Cloud Storage per User (vs standard {USER_BASELINE_STORAGE_TB.toLocaleString()} TB)
              </p>
            </div>

            <p className="text-sm text-zinc-400 leading-relaxed max-w-2xl">
              Just enter any <span className="text-zinc-200 font-medium">Movie or Series Name</span>,{' '}
              <span className="text-zinc-200 font-medium">Release Year</span>, and{' '}
              <span className="text-zinc-200 font-medium">Stream URL</span>. Everything else (poster, IMDb, synopsis, genres) auto-fills, saves to your 15 PB My Storage, and shares one clean best-quality copy to Community Uploads without duplicates.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-zinc-900">
            <div className="inline-flex items-center gap-1.5 text-xs text-zinc-300">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              Auto Best-Copy Duplicate Filter
            </div>
            <span className="text-zinc-700" aria-hidden="true">·</span>
            <div className="inline-flex items-center gap-1.5 text-xs text-zinc-300">
              <Play className="w-4 h-4 text-[#E50914]" />
              Browser &amp; VLC Ready
            </div>
          </div>
        </div>

        {/* Right Telemetry Allocation Card */}
        <div className="lg:col-span-5 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 sm:p-7 flex flex-col justify-between gap-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-medium uppercase tracking-wider text-zinc-400">
                Your Cloud Allocation
              </p>
              <h2 className="font-display text-xl font-bold text-white mt-0.5 truncate">
                {user ? profile?.name || user.displayName || user.email : 'Guest Preview Vault'}
              </h2>
            </div>
            <div className="w-10 h-10 rounded-xl bg-zinc-950 border border-zinc-800 flex items-center justify-center shrink-0">
              <HardDrive className="w-5 h-5 text-emerald-400" />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-zinc-400">15 PB Cloud Allocation</span>
              <span className="font-mono-tabular font-semibold text-emerald-400">
                {vaultStats.freePercentLabel} Free of {USER_FREE_STORAGE_PB}.00 PB
              </span>
            </div>
            <div className="w-full h-2.5 rounded-full bg-zinc-950 border border-zinc-800 overflow-hidden">
              <div
                className="h-full bg-emerald-500 rounded-full transition-all duration-300"
                style={{
                  width: `${
                    vaultStats.usedBytes === 0 ? 0 : Math.min(100, Math.max(0.4, vaultStats.usedPercent))
                  }%`,
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-zinc-400 font-mono-tabular">
              <span>
                Used: <strong className="text-zinc-200">{vaultStats.usedPercentLabel}</strong> / 100% (
                {vaultStats.usedLabel} of {(USER_FREE_STORAGE_PB * 1000).toLocaleString()} TB)
              </span>
              <span className="text-zinc-500">{allStorageItems.length} files</span>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2.5">
            <div className="rounded-xl bg-zinc-950/90 border border-zinc-800 p-3">
              <p className="text-[11px] text-zinc-400">My Vault</p>
              <p className="font-display text-xl font-bold text-white font-mono-tabular mt-0.5">
                {allStorageItems.length}
              </p>
            </div>
            <div className="rounded-xl bg-zinc-950/90 border border-zinc-800 p-3">
              <p className="text-[11px] text-zinc-400">Published</p>
              <p className="font-display text-xl font-bold text-amber-400 font-mono-tabular mt-0.5">
                {myUploadedItems.length}
              </p>
            </div>
            <div className="rounded-xl bg-zinc-950/90 border border-zinc-800 p-3">
              <p className="text-[11px] text-zinc-400">vs 1,000 TB</p>
              <p className="font-display text-xl font-bold text-emerald-400 font-mono-tabular mt-0.5">
                {USER_STORAGE_MULTIPLIER}x
              </p>
            </div>
          </div>

          {!user && (
            <button
              type="button"
              onClick={() => openAuthModal('user')}
              className="w-full min-h-11 px-4 py-2.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold cursor-pointer transition-colors"
            >
              Sign In Free to Claim {USER_FREE_STORAGE_PB} PB Storage
            </button>
          )}
        </div>
      </section>

      {/* Quick Publish Form (Title + Release Year + Stream URL only!) */}
      <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-5 sm:p-7 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-xl font-bold text-white flex items-center gap-2">
              <Database className="w-5 h-5 text-[#E50914]" />
              Quick Upload to 15 PB My Storage &amp; Community
            </h2>
            <p className="text-xs sm:text-sm text-zinc-400 mt-0.5">
              Fill only the <span className="text-zinc-200 font-medium">Title</span>,{' '}
              <span className="text-zinc-200 font-medium">Release Year</span>, and{' '}
              <span className="text-zinc-200 font-medium">Stream URL</span> — poster &amp; metadata fill automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleAutoFill()}
            disabled={fetchingMeta || !title.trim()}
            className="min-h-10 px-3.5 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer self-start sm:self-auto"
          >
            {fetchingMeta ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-amber-400" />
            )}
            Preview Auto-Fill Details
          </button>
        </div>

        <form onSubmit={handlePublish} className="space-y-4">
          <div className="flex items-center gap-2">
            {(
              [
                { value: 'movie', label: 'Movie', icon: Film },
                { value: 'series', label: 'Series', icon: Tv },
              ] as const
            ).map((opt) => {
              const Icon = opt.icon;
              const active = type === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setType(opt.value)}
                  className={`min-h-10 px-4 py-2 rounded-lg text-xs sm:text-sm font-medium border inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    active
                      ? 'bg-[#E50914] border-[#E50914] text-white'
                      : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5">
            <div className="md:col-span-5">
              <label htmlFor="user-title-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                1. Movie / Series Name
              </label>
              <input
                id="user-title-input"
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Vikram, Interstellar, Breaking Bad"
                className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
              />
            </div>

            <div className="md:col-span-2">
              <label htmlFor="user-year-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                2. Release Year
              </label>
              <input
                id="user-year-input"
                type="number"
                required
                min={1900}
                max={2100}
                value={year}
                onChange={(e) => setYear(Number(e.target.value))}
                className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white font-mono-tabular focus:outline-none focus:border-zinc-600"
              />
            </div>

            {type === 'movie' && (
              <div className="md:col-span-5">
                <label htmlFor="user-stream-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                  3. Stream URL, Magnet Link, or .torrent
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="user-stream-input"
                    type="text"
                    required
                    value={streamUrl}
                    onChange={(e) => setStreamUrl(e.target.value)}
                    onPaste={(e) => {
                      const pasted = e.clipboardData.getData('text');
                      if (pasted) void inspectOrResolveInput(pasted);
                    }}
                    onBlur={() => {
                      if (streamUrl.trim() && !torrentNotice) {
                        void inspectOrResolveInput(streamUrl);
                      }
                    }}
                    placeholder="https://..., magnet:?xt=..., .torrent link, or tg://msg/..."
                    className="w-full min-w-0 flex-1 px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                  />
                  <button
                    type="button"
                    title="Pick video stored in Telegram Vault ($0 free)"
                    onClick={() => void loadTelegramVaultVideos()}
                    className="min-h-10.5 px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-sky-300 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <Cloud className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Telegram Vault</span>
                  </button>
                  <label
                    title="Upload .torrent file"
                    className="min-h-10.5 px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <FileUp className="w-3.5 h-3.5 text-amber-400" />
                    <span className="hidden sm:inline">.torrent</span>
                    <input
                      type="file"
                      accept=".torrent,application/x-bittorrent"
                      onChange={handleTorrentFilePick}
                      className="hidden"
                    />
                  </label>
                </div>
                {tgVaultOpen && (
                  <div className="mt-2 rounded-xl border border-sky-500/30 bg-sky-950/20 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-sky-200 inline-flex items-center gap-1.5">
                        <Cloud className="w-3.5 h-3.5 text-sky-400" />
                        Telegram Vault Channel Videos ($0 Serverless Streaming)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setTgVaultOpen(false);
                        }}
                        className="text-[11px] text-zinc-400 hover:text-white cursor-pointer"
                      >
                        Close
                      </button>
                    </div>
                    {tgVaultLoading ? (
                      <div className="py-4 flex items-center justify-center gap-2 text-xs text-zinc-300">
                        <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                        Loading videos from your Telegram Vault channel...
                      </div>
                    ) : tgVaultVideos.length === 0 ? (
                      <p className="text-xs text-zinc-400 leading-relaxed">
                        No video files found in your Telegram Vault channel yet. Forward any movie/episode (up to 2 GB) or torrent-leeched file to your connected Telegram Vault channel, then reopen this picker.
                      </p>
                    ) : (
                      <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
                        {tgVaultVideos.map((v) => (
                          <button
                            key={v.messageId}
                            type="button"
                            onClick={() => {
                              setStreamUrl(v.streamUrl);
                              if (v.suggestedTitle && !title.trim()) setTitle(v.suggestedTitle);
                              if (v.suggestedYear) setYear(v.suggestedYear);
                              if (v.quality) setQualityChoice(v.quality);
                              if (v.printType === 'HD' || v.printType === 'HQ') {
                                setUrlDetectedPrint(v.printType);
                                setPrintChoice('auto');
                              }
                              setDetectedSizeBytes(v.sizeBytes);
                              setTorrentNotice({
                                status: 'ready',
                                message: `Telegram Vault video selected (${v.fileName}) — streams with HTTP 206 seeking across Browser, VLC & Download!`,
                                fileName: v.fileName,
                                streamUrl: v.streamUrl,
                              });
                              setTgVaultOpen(false);
                              toast.success(`Selected "${v.fileName}" from Telegram Vault!`);
                            }}
                            className="w-full text-left px-3 py-2 rounded-lg bg-zinc-950/90 hover:bg-zinc-900 border border-zinc-800 hover:border-sky-500/40 flex items-center justify-between gap-2 cursor-pointer transition-colors"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-white truncate">{v.fileName}</p>
                              <p className="text-[11px] text-zinc-400">
                                {formatBytesCompact(v.sizeBytes)}
                                {v.quality ? ` · ${v.quality}` : ''}
                                {v.printType && v.printType !== 'unknown' ? ` · ${v.printType}` : ''}
                              </p>
                            </div>
                            <span className="shrink-0 px-2 py-1 rounded-md bg-sky-500/15 border border-sky-500/35 text-sky-300 text-[11px] font-semibold">
                              Select
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Quality Selector (Auto-detected from URL/Torrent or manual SD / HD / FHD) */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-zinc-300">Video Quality:</span>
              <button
                type="button"
                onClick={() => setQualityChoice('auto')}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium border cursor-pointer transition-colors ${
                  qualityChoice === 'auto'
                    ? 'bg-emerald-500/15 border-emerald-500/45 text-emerald-300'
                    : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-white'
                }`}
              >
                Auto
                {isAutoPreviewFresh && autoPreview?.quality ? ` (${autoPreview.quality})` : ''}
              </button>
              {STREAM_QUALITY_OPTIONS.slice(0, 3).map((q) => (
                <button
                  key={q.value}
                  type="button"
                  onClick={() => setQualityChoice(q.value)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium border cursor-pointer transition-colors ${
                    qualityChoice === q.value
                      ? 'bg-[#E50914] border-[#E50914] text-white font-semibold'
                      : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:text-white'
                  }`}
                >
                  {q.label}
                </button>
              ))}
              {isAutoPreviewFresh && autoPreview?.quality === '4K' && (
                <button
                  type="button"
                  onClick={() => setQualityChoice('4K')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium border cursor-pointer transition-colors ${
                    qualityChoice === '4K'
                      ? 'bg-amber-500 border-amber-400 text-zinc-950 font-bold'
                      : 'bg-zinc-900 border-zinc-800 text-amber-300'
                  }`}
                >
                  4K (UHD)
                </button>
              )}
            </div>
            <span className="text-[11px] text-zinc-500">
              {displaySizeLabel ? `Detected Size: ${displaySizeLabel} · ` : ''}
              Higher bitrate/GB copies win within the same quality tier; HQ theatre prints stay private.
            </span>
          </div>

          {/* Print Type Verification Prompt (True HD vs Theatre / HQ Print) */}
          {effectiveStreamUrl.length > 0 && (
            <div
              className={`rounded-xl border p-3.5 text-xs space-y-2.5 transition-colors ${
                effectivePrintType === 'HD'
                  ? 'border-emerald-500/35 bg-emerald-950/15 text-emerald-200'
                  : effectivePrintType === 'HQ'
                    ? 'border-amber-500/40 bg-amber-950/20 text-amber-200'
                    : printVerifyHighlight
                      ? 'border-[#E50914] bg-[#E50914]/10 text-zinc-100 ring-2 ring-[#E50914]/30'
                      : 'border-amber-500/45 bg-amber-950/15 text-zinc-100'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold flex items-center gap-2">
                  <ShieldCheck
                    className={`w-4 h-4 shrink-0 ${
                      effectivePrintType === 'HD'
                        ? 'text-emerald-400'
                        : effectivePrintType === 'HQ'
                          ? 'text-amber-400'
                          : 'text-amber-300'
                    }`}
                  />
                  <span>
                    {effectivePrintType === 'HD'
                      ? autoDetectedPrint === 'HD'
                        ? 'Auto-Verified: Real HD Print (WEB-DL / HDRip / BluRay) — Publishes to Public + My Storage'
                        : 'Verified by You: Real HD Print — Publishes to Public Community + My Storage'
                      : effectivePrintType === 'HQ'
                        ? autoDetectedPrint === 'HQ'
                          ? 'Detected Theatre / HQ Print (PreDVD / CAM / HQ) — Private to Your 15 PB My Storage Only'
                          : 'Marked as Theatre / HQ Print — Private to Your 15 PB My Storage Only (Hidden from Public)'
                        : 'Verify Print Quality Required (Could not auto-detect from URL)'}
                  </span>
                </div>
                {effectivePrintType !== 'unknown' && (
                  <button
                    type="button"
                    onClick={() => setPrintChoice(effectivePrintType === 'HD' ? 'HQ' : 'HD')}
                    className="text-[11px] underline underline-offset-4 text-zinc-300 hover:text-white cursor-pointer"
                  >
                    Switch to {effectivePrintType === 'HD' ? 'Theatre / HQ Print' : 'Real HD Print'}
                  </button>
                )}
              </div>

              {effectivePrintType === 'unknown' && (
                <div className="space-y-2">
                  <p className="text-[11px] text-zinc-300">
                    Public Community only lists verified HD prints (no Theatre / HQ prints). Confirm what type of print this link contains:
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setPrintChoice('HD');
                        setPrintVerifyHighlight(false);
                      }}
                      className="min-h-10 px-3 py-2 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/50 text-emerald-200 font-semibold text-xs text-left cursor-pointer transition-colors"
                    >
                      Real HD Print (WEB-DL / HDRip / BluRay)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPrintChoice('HQ');
                        setPrintVerifyHighlight(false);
                      }}
                      className="min-h-10 px-3 py-2 rounded-lg bg-amber-600/20 hover:bg-amber-600/35 border border-amber-500/50 text-amber-200 font-semibold text-xs text-left cursor-pointer transition-colors"
                    >
                      Theatre / HQ Print (CAM / PreDVD — Private Only)
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Torrent / Custom Engine Resolution Banner */}
          {torrentNotice && (
            <div
              className={`rounded-xl border p-3.5 text-xs space-y-2 ${
                torrentNotice.status === 'ready'
                  ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                  : torrentNotice.status === 'downloading' || torrentNotice.status === 'resolving'
                    ? 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                    : 'border-zinc-700 bg-zinc-900/80 text-zinc-200'
              }`}
            >
              <div className="flex items-start gap-2.5">
                {torrentNotice.status === 'resolving' || torrentNotice.status === 'downloading' ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0 mt-0.5" />
                ) : (
                  <Magnet className="w-4 h-4 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 flex-1 space-y-2">
                  <p className="font-medium wrap-break-word">{torrentNotice.message}</p>
                  {torrentNotice.status === 'downloading' && (
                    <div className="w-full h-1.5 rounded-full bg-zinc-950 overflow-hidden">
                      <div
                        className="h-full bg-amber-400 transition-all duration-300"
                        style={{ width: `${Math.max(6, torrentNotice.progress ?? 0)}%` }}
                      />
                    </div>
                  )}
                  {torrentNotice.status === 'unconfigured' && (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => void loadTelegramVaultVideos()}
                        className="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/45 text-sky-200 font-semibold text-xs inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Cloud className="w-3.5 h-3.5" />
                        Pick from Telegram Vault ($0)
                      </button>
                      <span className="text-[11px] text-zinc-400">
                        Or connect your unlimited <code className="text-zinc-200">TORRENT_ENGINE_URL</code> in Admin Console.
                      </span>
                    </div>
                  )}
                  {torrentNotice.status === 'ready' && torrentNotice.streamUrl && (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => triggerVlcUri(torrentNotice.streamUrl!, title.trim() || torrentNotice.fileName)}
                        className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Play in VLC
                      </button>
                      <a
                        href={torrentNotice.streamUrl}
                        download={torrentNotice.fileName || 'video'}
                        target="_blank"
                        rel="noreferrer"
                        className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs inline-flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Download Directly
                      </a>
                      <span className="text-[11px] text-emerald-300/90">
                        Or click &ldquo;Publish to My Storage &amp; Site&rdquo; below to watch in Browser!
                      </span>
                    </div>
                  )}
                </div>
                {tgVaultOpen && (
                  <div className="mt-2 rounded-xl border border-sky-500/30 bg-sky-950/20 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-sky-200 inline-flex items-center gap-1.5">
                        <Cloud className="w-3.5 h-3.5 text-sky-400" />
                        Telegram Vault Channel Videos ($0 Serverless Streaming)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setTgVaultOpen(false);
                        }}
                        className="text-[11px] text-zinc-400 hover:text-white cursor-pointer"
                      >
                        Close
                      </button>
                    </div>
                    {tgVaultLoading ? (
                      <div className="py-4 flex items-center justify-center gap-2 text-xs text-zinc-300">
                        <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                        Loading videos from your Telegram Vault channel...
                      </div>
                    ) : tgVaultVideos.length === 0 ? (
                      <p className="text-xs text-zinc-400 leading-relaxed">
                        No video files found in your Telegram Vault channel yet. Forward any movie/episode (up to 2 GB) or torrent-leeched file to your connected Telegram Vault channel, then reopen this picker.
                      </p>
                    ) : (
                      <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
                        {tgVaultVideos.map((v) => (
                          <button
                            key={v.messageId}
                            type="button"
                            onClick={() => {
                              setStreamUrl(v.streamUrl);
                              if (v.suggestedTitle && !title.trim()) setTitle(v.suggestedTitle);
                              if (v.suggestedYear) setYear(v.suggestedYear);
                              if (v.quality) setQualityChoice(v.quality);
                              if (v.printType === 'HD' || v.printType === 'HQ') {
                                setUrlDetectedPrint(v.printType);
                                setPrintChoice('auto');
                              }
                              setDetectedSizeBytes(v.sizeBytes);
                              setTorrentNotice({
                                status: 'ready',
                                message: `Telegram Vault video selected (${v.fileName}) — streams with HTTP 206 seeking across Browser, VLC & Download!`,
                                fileName: v.fileName,
                                streamUrl: v.streamUrl,
                              });
                              setTgVaultOpen(false);
                              toast.success(`Selected "${v.fileName}" from Telegram Vault!`);
                            }}
                            className="w-full text-left px-3 py-2 rounded-lg bg-zinc-950/90 hover:bg-zinc-900 border border-zinc-800 hover:border-sky-500/40 flex items-center justify-between gap-2 cursor-pointer transition-colors"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-white truncate">{v.fileName}</p>
                              <p className="text-[11px] text-zinc-400">
                                {formatBytesCompact(v.sizeBytes)}
                                {v.quality ? ` · ${v.quality}` : ''}
                                {v.printType && v.printType !== 'unknown' ? ` · ${v.printType}` : ''}
                              </p>
                            </div>
                            <span className="shrink-0 px-2 py-1 rounded-md bg-sky-500/15 border border-sky-500/35 text-sky-300 text-[11px] font-semibold">
                              Select
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {type === 'series' && (
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-zinc-200">
                  3. Series Episodes (Season 1)
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setSeriesEpisodes((prev) => [
                      ...prev,
                      { title: `Episode ${prev.length + 1}`, streamUrl: '' },
                    ])
                  }
                  className="px-2.5 py-1 rounded-md bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-200 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Episode
                </button>
              </div>
              <div className="space-y-2">
                {seriesEpisodes.map((ep, idx) => (
                  <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                    <input
                      type="text"
                      value={ep.title}
                      onChange={(e) =>
                        setSeriesEpisodes((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, title: e.target.value } : row)),
                        )
                      }
                      placeholder={`Episode ${idx + 1}`}
                      className="sm:col-span-4 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white"
                    />
                    <input
                      type="text"
                      required
                      value={ep.streamUrl}
                      onChange={(e) =>
                        setSeriesEpisodes((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, streamUrl: e.target.value } : row)),
                        )
                      }
                      placeholder="https://... or magnet:?xt=... (Episode URL)"
                      className="sm:col-span-8 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white"
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Live Duplicate Filter Detection Notice */}
          {duplicateMatch && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-0.5 text-xs text-amber-200">
                <p className="font-semibold text-amber-300 flex items-center gap-1.5">
                  <Info className="w-4 h-4 shrink-0" />
                  Duplicate Filter Match: &ldquo;{duplicateMatch.title} ({duplicateMatch.year})&rdquo; Already Exists
                </p>
                <p>
                  To keep zero duplicates, publishing keeps only the single best copy on StreamVault (upgrading if your link is higher quality) and saves it into your 15 PB My Storage.
                </p>
              </div>
              <button
                type="button"
                onClick={() => playCatalogItem(duplicateMatch)}
                className="min-h-9 px-3.5 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 fill-zinc-950" />
                Watch Existing
              </button>
            </div>
          )}

          {/* Live Auto-Filled 16:9 Match Verification Card */}
          {isAutoPreviewFresh && autoPreview && (
            <div className="w-full max-w-full overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/90 p-3.5 sm:p-4 space-y-3">
              <div className="flex flex-col sm:flex-row items-stretch sm:items-start gap-3.5 w-full min-w-0">
                <div className="w-full sm:w-44 aspect-video rounded-lg overflow-hidden border border-zinc-800 shrink-0 bg-zinc-900">
                  <MediaThumbnail
                    src={
                      thumbnailChoiceMode === 'none'
                        ? ''
                        : customThumbnailUrl || autoPreview.thumbnailUrl
                    }
                    alt={autoPreview.title}
                    title={title.trim() || autoPreview.title}
                    year={year}
                    mediaType={type}
                    language={customLanguage.trim() || autoPreview.language}
                  />
                </div>
                <div className="w-full min-w-0 flex-1 space-y-1.5 overflow-hidden">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide border ${
                        thumbnailChoiceMode === 'none' || autoPreview.matchConfidence !== 'verified'
                          ? 'bg-zinc-900 border-zinc-700 text-zinc-300'
                          : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                      }`}
                    >
                      {thumbnailChoiceMode === 'none'
                        ? 'Clean 16:9 Cinema Card'
                        : autoPreview.matchConfidence === 'verified'
                          ? autoPreview.thumbnailAspect === '16:9'
                            ? 'Verified 16:9 Match'
                            : 'Verified Smart 16:9 Frame'
                          : 'Safe 16:9 Cinema Card'}
                    </span>
                    {(qualityChoice !== 'auto' || autoPreview.quality) && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-zinc-900 border border-zinc-700 text-amber-300">
                        {qualityChoice !== 'auto' ? qualityChoice : autoPreview.quality}
                        {displaySizeLabel ? ` · ${displaySizeLabel}` : ''}
                      </span>
                    )}
                    {autoPreview.country && (
                      <span className="text-[11px] text-zinc-400 wrap-break-word">{autoPreview.country}</span>
                    )}
                    {fetchingMeta && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />
                    )}
                  </div>

                  <p className="text-sm font-semibold text-white wrap-break-word line-clamp-2">
                    {autoPreview.title} · {autoPreview.year} · IMDb {autoPreview.imdb.toFixed(1)} ·{' '}
                    {autoPreview.duration}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="px-2 py-0.5 rounded bg-[#E50914]/15 border border-[#E50914]/35 text-[#ff858b] text-[10px] font-semibold">
                      {customIndustry.trim() || autoPreview.industry}
                    </span>
                    {(autoPreview.collections ?? []).map((col) => (
                      <span
                        key={col}
                        className="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[10px] font-bold"
                      >
                        + {col}
                      </span>
                    ))}
                    {(customGenres.length > 0 ? customGenres : autoPreview.genre).map((g) => (
                      <span
                        key={g}
                        className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px] font-medium"
                      >
                        {g}
                      </span>
                    ))}
                  </div>
                  {(autoPreview.cast?.length || autoPreview.director) && (
                    <p className="text-[11px] text-zinc-300 wrap-break-word line-clamp-2">
                      {autoPreview.cast && autoPreview.cast.length > 0
                        ? `Cast: ${autoPreview.cast.join(', ')}`
                        : ''}
                      {autoPreview.cast?.length && autoPreview.director ? ' · ' : ''}
                      {autoPreview.director ? `Director: ${autoPreview.director}` : ''}
                    </p>
                  )}
                  <p className="text-xs text-zinc-400 wrap-break-word line-clamp-2">{autoPreview.description}</p>
                </div>
                {tgVaultOpen && (
                  <div className="mt-2 rounded-xl border border-sky-500/30 bg-sky-950/20 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-sky-200 inline-flex items-center gap-1.5">
                        <Cloud className="w-3.5 h-3.5 text-sky-400" />
                        Telegram Vault Channel Videos ($0 Serverless Streaming)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setTgVaultOpen(false);
                        }}
                        className="text-[11px] text-zinc-400 hover:text-white cursor-pointer"
                      >
                        Close
                      </button>
                    </div>
                    {tgVaultLoading ? (
                      <div className="py-4 flex items-center justify-center gap-2 text-xs text-zinc-300">
                        <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                        Loading videos from your Telegram Vault channel...
                      </div>
                    ) : tgVaultVideos.length === 0 ? (
                      <p className="text-xs text-zinc-400 leading-relaxed">
                        No video files found in your Telegram Vault channel yet. Forward any movie/episode (up to 2 GB) or torrent-leeched file to your connected Telegram Vault channel, then reopen this picker.
                      </p>
                    ) : (
                      <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
                        {tgVaultVideos.map((v) => (
                          <button
                            key={v.messageId}
                            type="button"
                            onClick={() => {
                              setStreamUrl(v.streamUrl);
                              if (v.suggestedTitle && !title.trim()) setTitle(v.suggestedTitle);
                              if (v.suggestedYear) setYear(v.suggestedYear);
                              if (v.quality) setQualityChoice(v.quality);
                              if (v.printType === 'HD' || v.printType === 'HQ') {
                                setUrlDetectedPrint(v.printType);
                                setPrintChoice('auto');
                              }
                              setDetectedSizeBytes(v.sizeBytes);
                              setTorrentNotice({
                                status: 'ready',
                                message: `Telegram Vault video selected (${v.fileName}) — streams with HTTP 206 seeking across Browser, VLC & Download!`,
                                fileName: v.fileName,
                                streamUrl: v.streamUrl,
                              });
                              setTgVaultOpen(false);
                              toast.success(`Selected "${v.fileName}" from Telegram Vault!`);
                            }}
                            className="w-full text-left px-3 py-2 rounded-lg bg-zinc-950/90 hover:bg-zinc-900 border border-zinc-800 hover:border-sky-500/40 flex items-center justify-between gap-2 cursor-pointer transition-colors"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-white truncate">{v.fileName}</p>
                              <p className="text-[11px] text-zinc-400">
                                {formatBytesCompact(v.sizeBytes)}
                                {v.quality ? ` · ${v.quality}` : ''}
                                {v.printType && v.printType !== 'unknown' ? ` · ${v.printType}` : ''}
                              </p>
                            </div>
                            <span className="shrink-0 px-2 py-1 rounded-md bg-sky-500/15 border border-sky-500/35 text-sky-300 text-[11px] font-semibold">
                              Select
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Exact Same-Year Match Switcher & Safe No-Poster Option */}
              <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-zinc-900 w-full min-w-0">
                {autoPreview.candidates && autoPreview.candidates.length > 1 && (
                  <>
                    <span className="text-[11px] text-zinc-400 mr-1">Switch match:</span>
                    {autoPreview.candidates.map((cand) => {
                      const isSelected =
                        thumbnailChoiceMode === 'auto' &&
                        cand.thumbnailUrl === autoPreview.thumbnailUrl &&
                        cand.description === autoPreview.description;
                      return (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => applyCandidateChoice(cand)}
                          className={`px-2.5 py-1 rounded-md text-[11px] border cursor-pointer transition-colors ${
                            isSelected
                              ? 'bg-[#E50914]/15 border-[#E50914] text-white font-semibold'
                              : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:border-zinc-700'
                          }`}
                        >
                          {cand.title}
                          {cand.country ? ` · ${cand.country.split(',')[0]}` : ''}
                          {cand.cast?.[0] ? ` (${cand.cast[0]})` : ''}
                        </button>
                      );
                    })}
                  </>
                )}

                {thumbnailChoiceMode !== 'none' &&
                  (customThumbnailUrl || autoPreview.thumbnailUrl) && (
                    <button
                      type="button"
                      onClick={() => {
                        setThumbnailChoiceMode('none');
                        setCustomThumbnailUrl('');
                      }}
                      className="px-2.5 py-1 rounded-md text-[11px] bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-zinc-200 cursor-pointer ml-auto"
                    >
                      Wrong image? Use 16:9 Cinema Card instead
                    </button>
                  )}
                {thumbnailChoiceMode === 'none' && (
                  <button
                    type="button"
                    onClick={() => setThumbnailChoiceMode('auto')}
                    className="px-2.5 py-1 rounded-md text-[11px] bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 cursor-pointer ml-auto"
                  >
                    Restore Auto Poster
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Optional Customization Accordion (hidden by default to keep 3-field UX) */}
          <div>
            <button
              type="button"
              onClick={() => setShowCustomize((v) => !v)}
              className="text-xs font-medium text-zinc-400 hover:text-zinc-200 underline underline-offset-4 cursor-pointer"
            >
              {showCustomize
                ? 'Hide optional industry, genres, language & poster'
                : 'Optional: Customize industry, genres, language or upload poster'}
            </button>

            {showCustomize && (
              <div className="mt-3 space-y-4 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label htmlFor="user-lang-input" className="block text-xs font-medium text-zinc-300">
                      Audio Language (Optional — auto-detected from URL)
                    </label>
                    <input
                      id="user-lang-input"
                      type="text"
                      value={customLanguage}
                      onChange={(e) => setCustomLanguage(e.target.value)}
                      placeholder="Tamil, Multi Audio (Tam + Tel)..."
                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white"
                    />
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => setCustomLanguage('Multi Audio')}
                        className="px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-500/40 text-amber-200 text-[11px] font-medium cursor-pointer"
                      >
                        Multi Audio
                      </button>
                      {LANGUAGE_OPTIONS.map((lang) => (
                        <button
                          key={lang}
                          type="button"
                          onClick={() => setCustomLanguage(lang)}
                          className="px-2.5 py-1 rounded-md bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-white text-[11px] cursor-pointer"
                        >
                          {lang}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label htmlFor="user-thumb-input" className="block text-xs font-medium text-zinc-300">
                      Poster / Thumbnail URL (Optional)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        id="user-thumb-input"
                        type="text"
                        value={customThumbnailUrl}
                        onChange={(e) => {
                          setCustomThumbnailUrl(e.target.value);
                          setThumbnailChoiceMode(e.target.value.trim() ? 'custom' : 'auto');
                        }}
                        placeholder="https://... (auto-fetched 16:9 if blank)"
                        className="flex-1 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white"
                      />
                      <label className="min-h-9 px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer shrink-0">
                        {uploadingThumb ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Upload className="w-3.5 h-3.5" />
                        )}
                        Upload
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          onChange={handleThumbUpload}
                          className="hidden"
                        />
                      </label>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-zinc-900">
                  <div className="space-y-2">
                    <span className="block text-xs font-medium text-zinc-300">
                      Film Industry (Auto-detected if blank)
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => setCustomIndustry('')}
                        className={`px-2.5 py-1 rounded-md text-[11px] border cursor-pointer ${
                          !customIndustry
                            ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-200 font-semibold'
                            : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        Auto
                      </button>
                      {INDUSTRY_OPTIONS.map((ind) => (
                        <button
                          key={ind}
                          type="button"
                          onClick={() => setCustomIndustry(ind)}
                          className={`px-2.5 py-1 rounded-md text-[11px] border cursor-pointer ${
                            customIndustry === ind
                              ? 'bg-[#E50914] border-[#E50914] text-white font-semibold'
                              : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:text-white'
                          }`}
                        >
                          {ind}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <span className="block text-xs font-medium text-zinc-300">
                      Genres (Auto-detected if none picked)
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => setCustomGenres([])}
                        className={`px-2.5 py-1 rounded-md text-[11px] border cursor-pointer ${
                          customGenres.length === 0
                            ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-200 font-semibold'
                            : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        Auto
                      </button>
                      {GENRE_OPTIONS.map((g) => {
                        const picked = customGenres.includes(g);
                        return (
                          <button
                            key={g}
                            type="button"
                            onClick={() =>
                              setCustomGenres((prev) =>
                                prev.includes(g)
                                  ? prev.filter((item) => item !== g)
                                  : prev.length >= 6
                                    ? prev
                                    : [...prev, g],
                              )
                            }
                            className={`px-2.5 py-1 rounded-md text-[11px] border cursor-pointer ${
                              picked
                                ? 'bg-[#E50914] border-[#E50914] text-white font-semibold'
                                : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:text-white'
                            }`}
                          >
                            {g}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
                {tgVaultOpen && (
                  <div className="mt-2 rounded-xl border border-sky-500/30 bg-sky-950/20 p-3 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-sky-200 inline-flex items-center gap-1.5">
                        <Cloud className="w-3.5 h-3.5 text-sky-400" />
                        Telegram Vault Channel Videos ($0 Serverless Streaming)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setTgVaultOpen(false);
                        }}
                        className="text-[11px] text-zinc-400 hover:text-white cursor-pointer"
                      >
                        Close
                      </button>
                    </div>
                    {tgVaultLoading ? (
                      <div className="py-4 flex items-center justify-center gap-2 text-xs text-zinc-300">
                        <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
                        Loading videos from your Telegram Vault channel...
                      </div>
                    ) : tgVaultVideos.length === 0 ? (
                      <p className="text-xs text-zinc-400 leading-relaxed">
                        No video files found in your Telegram Vault channel yet. Forward any movie/episode (up to 2 GB) or torrent-leeched file to your connected Telegram Vault channel, then reopen this picker.
                      </p>
                    ) : (
                      <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
                        {tgVaultVideos.map((v) => (
                          <button
                            key={v.messageId}
                            type="button"
                            onClick={() => {
                              setStreamUrl(v.streamUrl);
                              if (v.suggestedTitle && !title.trim()) setTitle(v.suggestedTitle);
                              if (v.suggestedYear) setYear(v.suggestedYear);
                              if (v.quality) setQualityChoice(v.quality);
                              if (v.printType === 'HD' || v.printType === 'HQ') {
                                setUrlDetectedPrint(v.printType);
                                setPrintChoice('auto');
                              }
                              setDetectedSizeBytes(v.sizeBytes);
                              setTorrentNotice({
                                status: 'ready',
                                message: `Telegram Vault video selected (${v.fileName}) — streams with HTTP 206 seeking across Browser, VLC & Download!`,
                                fileName: v.fileName,
                                streamUrl: v.streamUrl,
                              });
                              setTgVaultOpen(false);
                              toast.success(`Selected "${v.fileName}" from Telegram Vault!`);
                            }}
                            className="w-full text-left px-3 py-2 rounded-lg bg-zinc-950/90 hover:bg-zinc-900 border border-zinc-800 hover:border-sky-500/40 flex items-center justify-between gap-2 cursor-pointer transition-colors"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-medium text-white truncate">{v.fileName}</p>
                              <p className="text-[11px] text-zinc-400">
                                {formatBytesCompact(v.sizeBytes)}
                                {v.quality ? ` · ${v.quality}` : ''}
                                {v.printType && v.printType !== 'unknown' ? ` · ${v.printType}` : ''}
                              </p>
                            </div>
                            <span className="shrink-0 px-2 py-1 rounded-md bg-sky-500/15 border border-sky-500/35 text-sky-300 text-[11px] font-semibold">
                              Select
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <p className="text-xs text-zinc-500">
              All community uploads appear in the <span className="text-zinc-300">Community Uploads</span> row for every viewer &amp; stay saved in your <span className="text-zinc-300">15 PB My Storage</span>.
            </p>
            <button
              type="submit"
              disabled={publishing}
              className="min-h-11 px-6 py-2.5 rounded-xl bg-[#E50914] hover:bg-[#c80812] disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer transition-colors"
            >
              {publishing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Cloud className="w-4 h-4" />
              )}
              {publishing
                ? 'Auto-filling & Saving...'
                : user
                  ? 'Publish to My Storage & Site'
                  : 'Sign In & Publish Free'}
            </button>
          </div>
        </form>
      </section>

      {/* Personal 15 PB My Cloud Storage & Private "Your Files" Organizer */}
      <section className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-zinc-900 border border-zinc-800">
            {(
              [
                { id: 'files', label: 'Your Files (MX Organizer)' },
                { id: 'all', label: `All (${allStorageItems.length})` },
                { id: 'uploads', label: `Public Uploads (${myUploadedItems.length})` },
                { id: 'saved', label: `Saved (${savedOnlyItems.length})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setLibraryTab(tab.id)}
                className={`min-h-9 px-3.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
                  libraryTab === tab.id
                    ? 'bg-zinc-100 text-zinc-950 font-semibold'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {!user ? (
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-10 text-center space-y-3">
            <Cloud className="w-8 h-8 text-zinc-500 mx-auto" />
            <p className="text-base font-semibold text-white">Sign in to access your 15 PB Cloud Vault</p>
            <p className="text-xs sm:text-sm text-zinc-400 max-w-md mx-auto">
              Every registered StreamVault account gets {USER_FREE_STORAGE_PB} PB ({(USER_FREE_STORAGE_PB * 1000).toLocaleString()} TB) free storage to upload &amp; organize movies and series privately in Your Files.
            </p>
          </div>
        ) : libraryTab === 'files' ? (
          <YourFilesManager
            items={combinedUserItems}
            currentFolderId={activeFolderId}
            onFolderChange={setActiveFolderId}
            onPlayItem={playCatalogItem}
            onOpenWatchPage={(itemId) => onNavigate(`/watch/${itemId}`)}
          />
        ) : displayedItems.length === 0 ? (
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-10 text-center space-y-2">
            <Film className="w-8 h-8 text-zinc-500 mx-auto" />
            <p className="text-base font-medium text-zinc-200">No titles in this view yet</p>
            <p className="text-xs sm:text-sm text-zinc-400">
              Publish any movie or series above with just Title + Year + URL to save it to your 15 PB My Storage.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
            {displayedItems.map((item) => {
              const isSeries = item.type === 'series';
              const isOwner = item.uploadedByUid === user.uid;
              const runtimeLabel = isSeries ? summarizeSeriesDuration(item.seasons) : item.duration;
              return (
                <article
                  key={item.id}
                  onMouseEnter={() => void prefetchProbe(item)}
                  className="rounded-2xl border border-zinc-800 bg-zinc-900/50 overflow-hidden flex flex-col group"
                >
                  <div
                    onClick={() => playCatalogItem(item)}
                    className="relative aspect-video bg-zinc-950 cursor-pointer overflow-hidden"
                  >
                    <MediaThumbnail
                      src={item.thumbnailUrl}
                      alt={item.title}
                      title={item.title}
                      year={item.year}
                      mediaType={item.type}
                      language={item.language}
                    />
                    <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide ${
                          item.privateOnly || item.printType === 'HQ'
                            ? 'bg-amber-500/90 text-zinc-950'
                            : item.uploadSource === 'community'
                              ? 'bg-emerald-500/90 text-zinc-950'
                              : 'bg-zinc-950/85 text-zinc-200 border border-zinc-700'
                        }`}
                      >
                        {item.privateOnly || item.printType === 'HQ'
                          ? 'Private HQ'
                          : item.uploadSource === 'community'
                            ? 'Community'
                            : 'Vault'}
                      </span>
                    </div>
                    <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                      <div className="w-11 h-11 rounded-full bg-[#E50914] text-white flex items-center justify-center shadow-xl">
                        <Play className="w-5 h-5 fill-white ml-0.5" />
                      </div>
                    </div>
                  </div>

                  <div className="p-3.5 flex-1 flex flex-col justify-between gap-3">
                    <div className="space-y-1">
                      <h3 className="text-sm font-semibold text-white truncate">{item.title}</h3>
                      <p className="text-xs text-zinc-400 flex items-center gap-1.5 truncate">
                        <span className={isSeries ? 'text-amber-400 font-semibold' : 'text-zinc-300'}>
                          {isSeries ? 'Series' : 'Movie'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">{item.year}</span>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-0.5 text-amber-400 font-mono-tabular">
                          <Star className="w-3 h-3 fill-amber-400" />
                          {item.imdb.toFixed(1)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{runtimeLabel}</span>
                      </p>
                      <p className="text-[11px] text-zinc-500 truncate">{item.language}</p>
                    </div>

                    <div className="flex items-center gap-2 pt-1 border-t border-zinc-800/80">
                      <button
                        type="button"
                        onClick={() => playCatalogItem(item)}
                        className="flex-1 min-h-9 px-3 py-1.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5 fill-white" />
                        Watch
                      </button>
                      {!/\.m3u8(\?|$)|youtube\.com|youtu\.be|vimeo\.com/i.test(item.streamUrl) && (
                        <a
                          href={`/api/download/${encodeURIComponent(item.id)}`}
                          target="_blank"
                          rel="noreferrer"
                          title={`Download ${item.title}`}
                          aria-label={`Download ${item.title}`}
                          className="min-h-9 px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-emerald-400 text-xs inline-flex items-center"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => onNavigate(`/watch/${item.id}`)}
                        aria-label={`Details for ${item.title}`}
                        className="min-h-9 px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 text-xs inline-flex items-center gap-1 cursor-pointer"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleStorageItem(item.id)}
                        title="Remove from My Storage"
                        aria-label={`Remove ${item.title} from My Storage`}
                        className="min-h-9 px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-emerald-400 text-xs inline-flex items-center cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                      {isOwner && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await deleteUserUpload(item.id);
                              removePrivateStorageItem(item.id);
                              toast.success(`Deleted "${item.title}"`);
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : 'Unable to delete');
                            }
                          }}
                          title="Delete community upload"
                          aria-label={`Delete upload ${item.title}`}
                          className="min-h-9 px-2.5 py-1.5 rounded-lg bg-zinc-950 hover:bg-red-950/60 border border-zinc-800 hover:border-red-800 text-zinc-400 hover:text-red-300 text-xs inline-flex items-center cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </main>
  );
}

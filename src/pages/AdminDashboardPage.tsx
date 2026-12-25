import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Edit3,
  ExternalLink,
  FileUp,
  Film,
  ImagePlus,
  Layers,
  Loader2,
  LogOut,
  Magnet,
  Plus,
  Search,
  Sparkles,
  Star,
  Trash2,
  Upload,
} from 'lucide-react';
import { toast } from 'sonner';
import { MediaThumbnail } from '../components/MediaThumbnail';
import { useCatalog } from '../context/CatalogContext';
import { getAdminBearerToken, getAdminRequestHeaders, setAdminBearerToken } from '../lib/adminSession';
import { convertImageFileTo16x9DataUrl } from '../lib/thumbnail16x9';
import {
  COLLECTION_OPTIONS,
  GENRE_OPTIONS,
  INDUSTRY_OPTIONS,
  LANGUAGE_OPTIONS,
  formatBytesCompact,
  inferIndustryFromLanguage,
  summarizeSeriesDuration,
  validateContentInput,
} from '../lib/validation';
import type {
  AutoMetadataCandidate,
  AutoMetadataSuggestion,
  ContentFormInput,
  ContentItem,
  SeriesEpisode,
  SeriesSeason,
  StreamQuality,
  TelegramVaultVideoItem,
} from '../types/streamvault';

interface EnrichedAdminVaultVideo extends TelegramVaultVideoItem {
  suggestedTitle?: string;
  suggestedYear?: number | null;
  quality?: StreamQuality | null;
  printType?: 'HD' | 'HQ' | 'unknown';
}

interface AdminDashboardPageProps {
  onNavigate: (path: string) => void;
}

const createEpisodeId = (seasonNumber: number, episodeNumber: number) =>
  `s${seasonNumber}-e${episodeNumber}-${Math.random().toString(36).slice(2, 6)}`;

const createDefaultSeasons = (seedStreamUrl = '', seedDuration = '45m'): SeriesSeason[] => [
  {
    seasonNumber: 1,
    title: 'Season 1',
    episodes: [
      {
        id: 's1-e1',
        episodeNumber: 1,
        title: 'Episode 1',
        duration: seedDuration.trim() && !/season/i.test(seedDuration) ? seedDuration.trim() : '45m',
        streamUrl: seedStreamUrl.trim(),
      },
    ],
  },
];

const EMPTY_FORM: ContentFormInput = {
  title: '',
  type: 'movie',
  year: 2025,
  imdb: 8.2,
  duration: '',
  genre: ['Thriller'],
  language: 'Tamil',
  industry: 'Tamil (Kollywood)',
  collections: [],
  description: '',
  thumbnailUrl: '',
  streamUrl: '',
  seasons: undefined,
  featured: false,
};

export function AdminDashboardPage({ onNavigate }: AdminDashboardPageProps) {
  const {
    items,
    totalUsersCount,
    telegramStatus,
    refreshAdminStats,
    refreshTelegramStatus,
    syncCatalogToTelegram,
    fetchAutoMetadata,
    createContent,
    updateContent,
    deleteContent,
    bulkDeleteContent,
    toggleFeatured,
  } = useCatalog();

  const [sessionChecked, setSessionChecked] = useState(false);
  const [authorized, setAuthorized] = useState(false);

  // Telegram setup state
  const [tgSetupOpen, setTgSetupOpen] = useState(false);
  const [tgAuthStep, setTgAuthStep] = useState<'phone' | 'code' | '2fa' | 'qr' | 'session' | 'bot'>('phone');
  const [tgBotToken, setTgBotToken] = useState('');
  const [tgBotChannel, setTgBotChannel] = useState('');
  const [tgPhone, setTgPhone] = useState('');
  const [tgPhoneCodeHash, setTgPhoneCodeHash] = useState('');
  const [tgSessionTmp, setTgSessionTmp] = useState('');
  const [tgDeliveryHint, setTgDeliveryHint] = useState('');
  const [tgQrLoginUrl, setTgQrLoginUrl] = useState('');
  const [tgQrImageUrl, setTgQrImageUrl] = useState('');
  const [tgCode, setTgCode] = useState('');
  const [tgPassword2fa, setTgPassword2fa] = useState('');
  const [tgPasteSession, setTgPasteSession] = useState('');
  const [tgGeneratedSession, setTgGeneratedSession] = useState('');
  const [tgAuthBusy, setTgAuthBusy] = useState(false);
  const [tgDialogs, setTgDialogs] = useState<Array<{ id: string; title: string; type: string }>>([]);
  const [tgSyncing, setTgSyncing] = useState(false);

  // Custom Unlimited Torrent Streaming Engine state (Replaces Seedr — Zero 2 GB Limit)
  const [engineStatus, setEngineStatus] = useState<{
    configured: boolean;
    healthy: boolean;
    url: string;
    source: 'built-in' | 'env' | 'kv' | 'none';
    activeTorrents?: number;
    diskUsedBytes?: number;
    maxCacheBytes?: number;
    telegramBridgeReady?: boolean;
    archivedCount?: number;
    error?: string;
  } | null>(null);
  const [engineSetupOpen, setEngineSetupOpen] = useState(false);
  const [engineUrlInput, setEngineUrlInput] = useState('');
  const [engineSecretInput, setEngineSecretInput] = useState('');
  const [engineBusy, setEngineBusy] = useState(false);

  const [transcoderStatus, setTranscoderStatus] = useState<{
    localAvailable: boolean;
    remoteConfigured: boolean;
    remoteHealthy: boolean;
    remoteUrl: string;
    source: 'built-in' | 'env' | 'kv' | 'none';
    error?: string;
  } | null>(null);
  const [transcoderSetupOpen, setTranscoderSetupOpen] = useState(false);
  const [transcoderUrlInput, setTranscoderUrlInput] = useState('');
  const [transcoderBusy, setTranscoderBusy] = useState(false);
  const [adminTorrentBusy, setAdminTorrentBusy] = useState(false);
  const [adminVaultOpen, setAdminVaultOpen] = useState(false);
  const [adminVaultTarget, setAdminVaultTarget] = useState<'movie' | { seasonIdx: number; epIdx: number }>('movie');
  const [adminVaultFilter, setAdminVaultFilter] = useState('');
  const [adminVaultLoading, setAdminVaultLoading] = useState(false);
  const [adminVaultVideos, setAdminVaultVideos] = useState<EnrichedAdminVaultVideo[]>([]);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ContentFormInput>(EMPTY_FORM);
  const [adminTouchedFields, setAdminTouchedFields] = useState<Set<string>>(() => new Set());
  const [adminAutoMeta, setAdminAutoMeta] = useState<AutoMetadataSuggestion | null>(null);
  const [adminFetchingMeta, setAdminFetchingMeta] = useState(false);
  const [customGenreInput, setCustomGenreInput] = useState('');
  const [activeSeasonIdx, setActiveSeasonIdx] = useState(0);
  const [uploadingThumb, setUploadingThumb] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Table filters
  const [tableSearch, setTableSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'movie' | 'series'>('all');
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [genreFilter, setGenreFilter] = useState<string>('all');
  const [industryFilter, setIndustryFilter] = useState<string>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmBulkAction, setConfirmBulkAction] = useState<'selected' | 'all' | null>(null);
  const [bulkDeleteBusy, setBulkDeleteBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const verifySession = async () => {
      try {
        const res = await fetch('/api/admin/status', {
          credentials: 'include',
          headers: getAdminRequestHeaders(),
        });
        const data = (await res.json()) as { authenticated?: boolean };
        if (!active) return;
        if (!data.authenticated) {
          setAdminBearerToken(null);
          onNavigate('/admin-secret');
          return;
        }
        setAuthorized(true);
      } catch {
        if (active) {
          if (getAdminBearerToken()) {
            setAuthorized(true);
          } else {
            onNavigate('/admin-secret');
          }
        }
      } finally {
        if (active) setSessionChecked(true);
      }
    };
    void verifySession();
    return () => {
      active = false;
    };
  }, [onNavigate]);

  useEffect(() => {
    if (authorized) {
      void refreshAdminStats();
      void fetch('/api/torrent-engine/status', { credentials: 'include' })
        .then((r) => r.json())
        .then((d) => {
          setEngineStatus(d);
          if (d?.url) setEngineUrlInput(d.url);
        })
        .catch(() => undefined);
      void fetch('/api/admin/transcoder/config', {
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      })
        .then((r) => r.json())
        .then((d) => {
          if (d?.ok) {
            setTranscoderStatus(d);
            if (d?.remoteUrl) setTranscoderUrlInput(d.remoteUrl);
          }
        })
        .catch(() => undefined);
    }
  }, [authorized, refreshAdminStats]);

  const handleSaveTorrentEngine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!engineUrlInput.trim()) return;
    setEngineBusy(true);
    try {
      const res = await fetch('/api/admin/torrent-engine/config', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({
          url: engineUrlInput.trim(),
          secret: engineSecretInput.trim(),
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        status?: {
          configured: boolean;
          healthy: boolean;
          url: string;
          source: 'built-in' | 'env' | 'kv' | 'none';
          activeTorrents?: number;
          diskUsedBytes?: number;
          maxCacheBytes?: number;
          telegramBridgeReady?: boolean;
          archivedCount?: number;
          error?: string;
        };
        error?: string;
      };
      if (!res.ok || !data.status) {
        throw new Error(data.error || 'Could not save Torrent Engine URL');
      }
      setEngineStatus(data.status);
      setEngineSetupOpen(false);
      setEngineSecretInput('');
      if (data.status.healthy) {
        toast.success(
          data.status.telegramBridgeReady
            ? 'Torrent Engine + Telegram Auto-Archive Bridge connected!'
            : 'Custom Unlimited Torrent Engine connected & verified!',
        );
      } else {
        toast.info(`Saved Torrent Engine URL (${data.status.error || 'health check pending'}).`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to save Torrent Engine config');
    } finally {
      setEngineBusy(false);
    }
  };

  const handleSyncTelegramBridge = async () => {
    setEngineBusy(true);
    try {
      const res = await fetch('/api/admin/torrent-engine/sync-telegram', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      const data = (await res.json()) as { telegramBridgeReady?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to sync Telegram bridge');
      setEngineStatus((prev) =>
        prev ? { ...prev, telegramBridgeReady: Boolean(data.telegramBridgeReady) } : prev,
      );
      toast.success('Telegram Vault Bridge synced — torrents <=2GB will auto-save to Telegram!');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bridge sync failed');
    } finally {
      setEngineBusy(false);
    }
  };

  const handleDisconnectTorrentEngine = async () => {
    setEngineBusy(true);
    try {
      await fetch('/api/admin/torrent-engine/disconnect', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      setEngineStatus({ configured: false, healthy: false, url: '', source: 'none' });
      setEngineUrlInput('');
      toast.success('Custom Torrent Engine disconnected');
    } finally {
      setEngineBusy(false);
    }
  };

  const handleSaveTranscoder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transcoderUrlInput.trim()) return;
    setTranscoderBusy(true);
    try {
      const res = await fetch('/api/admin/transcoder/config', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({ url: transcoderUrlInput.trim() }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        remoteConfigured?: boolean;
        remoteHealthy?: boolean;
        remoteUrl?: string;
        source?: 'env' | 'kv' | 'none';
        error?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Could not save FFmpeg Transcoder URL');
      }
      setTranscoderStatus((prev) => ({
        localAvailable: prev?.localAvailable ?? false,
        remoteConfigured: Boolean(data.remoteConfigured),
        remoteHealthy: Boolean(data.remoteHealthy),
        remoteUrl: data.remoteUrl || transcoderUrlInput.trim(),
        source: data.source || 'kv',
        error: data.error,
      }));
      setTranscoderSetupOpen(false);
      if (data.remoteHealthy) {
        toast.success('Universal FFmpeg Transcoder connected & verified for Mobile 5G + TV!');
      } else {
        toast.info(`Saved Transcoder URL (${data.error || 'FFmpeg check pending'}).`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to save Transcoder URL');
    } finally {
      setTranscoderBusy(false);
    }
  };

  const handleDisconnectTranscoder = async () => {
    setTranscoderBusy(true);
    try {
      await fetch('/api/admin/transcoder/disconnect', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      setTranscoderStatus((prev) => ({
        localAvailable: prev?.localAvailable ?? false,
        remoteConfigured: false,
        remoteHealthy: false,
        remoteUrl: '',
        source: 'none',
      }));
      setTranscoderUrlInput('');
      toast.success('Remote FFmpeg Transcoder disconnected');
    } finally {
      setTranscoderBusy(false);
    }
  };

  const handleAdminTorrentResolve = async (rawValue: string, torrentBase64?: string, fileName?: string) => {
    setAdminTorrentBusy(true);
    try {
      const res = await fetch('/api/torrent/resolve', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify(
          torrentBase64 ? { torrentBase64, fileName } : { urlOrMagnet: rawValue.trim() },
        ),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Torrent inspect failed');
      if (data.kind === 'blocked_torrent_url') {
        toast.error(data.error || 'Host blocked direct download. Upload the .torrent file or paste magnet:? link.');
        return;
      }
      if (data.kind === 'permanent_file' && data.found && data.streamUrl) {
        const displayUrl =
          data.streamUrl.startsWith('/') && typeof window !== 'undefined'
            ? `${window.location.origin}${data.streamUrl}`
            : data.streamUrl;
        setForm((prev) => ({
          ...prev,
          title: prev.title.trim() ? prev.title : data.title || prev.title,
          year: data.year || prev.year,
          streamUrl: displayUrl,
        }));
        toast.success(`Permanent File Link linked (${data.fileName || data.code})!`);
        return;
      }
      if (data.kind === 'live_channel') {
        setForm((prev) => ({
          ...prev,
          type: 'live',
          title: prev.title.trim() ? prev.title : data.title || prev.title,
          year: data.year || prev.year,
          language: data.language || prev.language,
          industry: data.industry || prev.industry,
          genre: Array.isArray(data.genre) && data.genre.length > 0 ? data.genre : prev.genre,
          duration: data.duration || 'LIVE 24/7',
          description: prev.description.trim() ? prev.description : data.description || prev.description,
        }));
        toast.success(`Live channel detected: ${data.title || 'Live TV'} (.m3u8 extracted for Browser & VLC)`);
        return;
      }
      if (data.kind === 'torrent' && data.parsed) {
        const p = data.parsed as {
          magnetUri: string;
          title?: string;
          year?: number;
          language?: string | null;
        };
        setForm((prev) => ({
          ...prev,
          title: prev.title.trim() ? prev.title : p.title || prev.title,
          year: p.year || prev.year,
          language: p.language || prev.language,
          industry:
            !adminTouchedFields.has('industry') && p.language
              ? inferIndustryFromLanguage(p.language)
              : prev.industry,
          streamUrl: data.engine?.streamUrl || p.magnetUri,
        }));
        if (data.engine?.status === 'ready' && data.engine?.streamUrl) {
          toast.success('Custom Torrent Engine converted torrent into direct playable stream URL!');
        } else {
          toast.info(data.engine?.message || 'Parsed torrent — saved magnet URI (auto-streams when Torrent Engine connects).');
        }
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to resolve torrent');
    } finally {
      setAdminTorrentBusy(false);
    }
  };

  const fetchAdminTelegramVaultVideos = async (force = false) => {
    if (!force && adminVaultVideos.length > 0) return;
    setAdminVaultLoading(true);
    try {
      const res = await fetch('/api/tg/videos?limit=60', {
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      const data = (await res.json()) as {
        connected?: boolean;
        videos?: EnrichedAdminVaultVideo[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Unable to load Telegram Vault videos');
      if (!data.connected) {
        toast.info('Connect Telegram Storage above first to list videos from your channel.');
        return;
      }
      setAdminVaultVideos(Array.isArray(data.videos) ? data.videos : []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load Telegram Vault');
    } finally {
      setAdminVaultLoading(false);
    }
  };

  const openAdminTelegramVaultPicker = async (
    target: 'movie' | { seasonIdx: number; epIdx: number } = 'movie',
  ) => {
    const isSame =
      adminVaultOpen &&
      (target === 'movie'
        ? adminVaultTarget === 'movie'
        : typeof adminVaultTarget === 'object' &&
          adminVaultTarget.seasonIdx === target.seasonIdx &&
          adminVaultTarget.epIdx === target.epIdx);
    if (isSame) {
      setAdminVaultOpen(false);
      return;
    }
    setAdminVaultTarget(target);
    setAdminVaultOpen(true);
    await fetchAdminTelegramVaultVideos(false);
  };

  const handleSelectAdminTelegramVideo = (v: EnrichedAdminVaultVideo) => {
    if (typeof adminVaultTarget === 'object') {
      handleEpisodeChange(adminVaultTarget.seasonIdx, adminVaultTarget.epIdx, {
        streamUrl: v.streamUrl,
      });
    } else {
      setForm((prev) => ({
        ...prev,
        streamUrl: v.streamUrl,
        title: prev.title.trim() ? prev.title : v.suggestedTitle || prev.title,
        year: v.suggestedYear || prev.year,
      }));
    }
    setAdminVaultOpen(false);
    toast.success(`Selected "${v.fileName}" from Telegram Vault!`);
  };

  const filteredAdminVaultVideos = useMemo(() => {
    const q = adminVaultFilter.trim().toLowerCase();
    if (!q) return adminVaultVideos;
    return adminVaultVideos.filter(
      (v) =>
        v.fileName.toLowerCase().includes(q) ||
        (v.suggestedTitle && v.suggestedTitle.toLowerCase().includes(q)),
    );
  }, [adminVaultFilter, adminVaultVideos]);

  const renderAdminTelegramVaultDrawer = () => (
    <div className="mt-2 rounded-xl border border-sky-500/30 bg-sky-950/20 p-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-sky-200 inline-flex items-center gap-1.5">
          <Cloud className="w-3.5 h-3.5 text-sky-400" />
          Telegram Vault Channel Videos ($0 Serverless Streaming)
          {typeof adminVaultTarget === 'object'
            ? ` · S${adminVaultTarget.seasonIdx + 1} E${adminVaultTarget.epIdx + 1}`
            : ''}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={adminVaultLoading}
            onClick={() => void fetchAdminTelegramVaultVideos(true)}
            className="text-[11px] text-sky-300 hover:text-white cursor-pointer disabled:opacity-50"
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setAdminVaultOpen(false)}
            className="text-[11px] text-zinc-400 hover:text-white cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>

      {adminVaultVideos.length > 4 && (
        <input
          type="search"
          value={adminVaultFilter}
          onChange={(e) => setAdminVaultFilter(e.target.value)}
          placeholder="Filter Telegram Vault videos by movie or episode name..."
          className="w-full px-3 py-1.5 rounded-lg bg-zinc-950/90 border border-zinc-800 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-sky-500/50"
        />
      )}

      {adminVaultLoading ? (
        <div className="py-4 flex items-center justify-center gap-2 text-xs text-zinc-300">
          <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
          Loading videos from your Telegram Vault channel...
        </div>
      ) : adminVaultVideos.length === 0 ? (
        <p className="text-xs text-zinc-400 leading-relaxed">
          No video files found in your Telegram Vault channel yet. Forward or leech any movie/episode (up to 2 GB) to your StreamVault Private Storage channel on Telegram, then click Refresh.
        </p>
      ) : filteredAdminVaultVideos.length === 0 ? (
        <p className="text-xs text-zinc-400">No Telegram Vault videos match &ldquo;{adminVaultFilter}&rdquo;.</p>
      ) : (
        <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
          {filteredAdminVaultVideos.map((v) => (
            <button
              key={v.messageId}
              type="button"
              onClick={() => handleSelectAdminTelegramVideo(v)}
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
  );

  useEffect(() => {
    if (!authorized || !telegramStatus?.connected) return;
    let active = true;
    const loadDialogs = async () => {
      try {
        const res = await fetch('/api/admin/tg/dialogs', {
          credentials: 'include',
          headers: getAdminRequestHeaders(),
        });
        if (res.ok && active) {
          const data = (await res.json()) as {
            dialogs?: Array<{ id: string; title: string; type: string }>;
          };
          if (Array.isArray(data.dialogs)) {
            setTgDialogs(data.dialogs);
          }
        }
      } catch {
        // Non-fatal
      }
    };
    void loadDialogs();
    return () => {
      active = false;
    };
  }, [authorized, telegramStatus?.connected]);

  const availableYears = useMemo(() => {
    return Array.from(new Set(items.map((i) => i.year))).sort((a, b) => b - a);
  }, [items]);

  const availableIndustries = useMemo(() => {
    const set = new Set<string>(INDUSTRY_OPTIONS);
    for (const item of items) {
      if (item.industry) set.add(item.industry);
    }
    return Array.from(set);
  }, [items]);

  const availableFilterGenres = useMemo(() => {
    const set = new Set<string>(GENRE_OPTIONS);
    for (const item of items) {
      for (const g of item.genre) {
        if (g.trim()) set.add(g.trim());
      }
    }
    return Array.from(set);
  }, [items]);

  const availableFormGenres = useMemo(() => {
    const set = new Set<string>(availableFilterGenres);
    for (const g of form.genre) {
      if (g.trim()) set.add(g.trim());
    }
    return Array.from(set);
  }, [availableFilterGenres, form.genre]);

  const filteredRows = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    return items.filter((item) => {
      if (typeFilter !== 'all' && item.type !== typeFilter) return false;
      if (yearFilter !== 'all' && String(item.year) !== yearFilter) return false;
      if (genreFilter !== 'all' && !item.genre.includes(genreFilter)) return false;
      if (industryFilter !== 'all' && item.industry !== industryFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.language.toLowerCase().includes(q) ||
        item.industry.toLowerCase().includes(q) ||
        item.genre.some((g) => g.toLowerCase().includes(q))
      );
    });
  }, [genreFilter, industryFilter, items, tableSearch, typeFilter, yearFilter]);

  const totalViewsToday = useMemo(
    () => items.reduce((acc, item) => acc + item.dailyViews, 0),
    [items],
  );
  const featuredCount = useMemo(() => items.filter((i) => i.featured).length, [items]);

  const handleFileUpload = async (file: File) => {
    setUploadingThumb(true);
    try {
      const normalized = await convertImageFileTo16x9DataUrl(file);
      const compressedDataUrl = normalized.dataUrl;
      try {
        const res = await fetch('/api/admin/upload-thumbnail', {
          method: 'POST',
          credentials: 'include',
          headers: getAdminRequestHeaders(),
          body: JSON.stringify({ dataUrl: compressedDataUrl }),
        });
        if (res.ok) {
          const data = (await res.json()) as { thumbnailUrl?: string; storedIn?: string };
          if (data.thumbnailUrl) {
            markAdminFieldTouched('thumbnailUrl');
            setForm((prev) => ({ ...prev, thumbnailUrl: data.thumbnailUrl! }));
            toast.success(
              normalized.adaptedTo16x9
                ? `Auto-fitted to 16:9 (${normalized.outputWidth}x${normalized.outputHeight}) & saved`
                : data.storedIn === 'telegram'
                  ? '16:9 thumbnail uploaded to Telegram Storage'
                  : '16:9 thumbnail uploaded',
            );
            return;
          }
        }
      } catch {
        // Fall back to compressed inline dataUrl
      }
      markAdminFieldTouched('thumbnailUrl');
      setForm((prev) => ({ ...prev, thumbnailUrl: compressedDataUrl }));
      toast.success(
        normalized.adaptedTo16x9
          ? `Converted to 16:9 (${normalized.outputWidth}x${normalized.outputHeight})`
          : '16:9 thumbnail prepared',
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to process thumbnail');
    } finally {
      setUploadingThumb(false);
    }
  };

  const handleTgSendCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgAuthBusy(true);
    setTgDeliveryHint('');
    try {
      const res = await fetch('/api/admin/tg/auth/send-code', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({ phone: tgPhone.trim() }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        phone?: string;
        phone_code_hash?: string;
        session_string?: string;
        delivery_method?: string;
        delivery_hint?: string;
        detail?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || data.detail || 'Failed to send Telegram code');
      }
      if (data.phone) setTgPhone(data.phone);
      if (data.delivery_method === 'direct' && data.session_string) {
        setTgGeneratedSession(data.session_string);
        setTgSetupOpen(false);
        await refreshTelegramStatus();
        toast.success('Telegram Storage linked & synced!');
        return;
      }
      if (!data.phone_code_hash) {
        throw new Error(data.error || data.detail || 'Failed to retrieve Telegram verification hash');
      }
      setTgPhoneCodeHash(data.phone_code_hash);
      setTgSessionTmp(data.session_string || '');
      const hint = data.delivery_hint || 'OTP requested. Check your Telegram app chat or SMS.';
      setTgDeliveryHint(hint);
      setTgAuthStep('code');
      toast.success(hint);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send OTP');
    } finally {
      setTgAuthBusy(false);
    }
  };

  const handleTgResendCode = async () => {
    if (!tgPhone.trim() || !tgPhoneCodeHash) return;
    setTgAuthBusy(true);
    try {
      const res = await fetch('/api/admin/tg/auth/resend-code', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({
          phone: tgPhone.trim(),
          phone_code_hash: tgPhoneCodeHash,
          session_string: tgSessionTmp,
        }),
      });
      const data = (await res.json()) as {
        phone_code_hash?: string;
        session_string?: string;
        delivery_hint?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Could not resend Telegram OTP');
      }
      if (data.phone_code_hash) setTgPhoneCodeHash(data.phone_code_hash);
      if (data.session_string) setTgSessionTmp(data.session_string);
      const hint = data.delivery_hint || 'Code resent! Check SMS / Telegram app.';
      setTgDeliveryHint(hint);
      toast.success(hint);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Resend failed');
    } finally {
      setTgAuthBusy(false);
    }
  };

  const handleTgQrStart = async () => {
    setTgAuthStep('qr');
    setTgAuthBusy(true);
    try {
      const res = await fetch('/api/admin/tg/auth/qr-start', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      const data = (await res.json()) as {
        login_url?: string;
        qr_data_url?: string;
        session_string?: string;
        error?: string;
      };
      if (!res.ok || !data.login_url || !data.session_string) {
        throw new Error(data.error || 'Failed to start QR login');
      }
      setTgQrLoginUrl(data.login_url);
      setTgQrImageUrl(data.qr_data_url || '');
      setTgSessionTmp(data.session_string);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to generate Telegram QR');
    } finally {
      setTgAuthBusy(false);
    }
  };

  useEffect(() => {
    if (!tgSetupOpen || tgAuthStep !== 'qr' || !tgSessionTmp) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch('/api/admin/tg/auth/qr-poll', {
          method: 'POST',
          credentials: 'include',
          headers: getAdminRequestHeaders(),
          body: JSON.stringify({ session_string: tgSessionTmp }),
        });
        const data = (await res.json()) as {
          status?: 'pending' | 'authorized' | 'needs_password';
          login_url?: string;
          qr_data_url?: string;
          session_string?: string;
        };
        if (!active || !res.ok) return;
        if (data.status === 'authorized') {
          if (data.session_string) setTgGeneratedSession(data.session_string);
          setTgSetupOpen(false);
          setTgQrLoginUrl('');
          setTgQrImageUrl('');
          await refreshTelegramStatus();
          toast.success('Telegram logged in via QR & synced!');
        } else if (data.status === 'needs_password') {
          if (data.session_string) setTgSessionTmp(data.session_string);
          setTgAuthStep('2fa');
          toast.info('QR approved! Enter your Telegram 2FA password.');
        } else if (data.login_url && data.qr_data_url) {
          setTgQrLoginUrl(data.login_url);
          setTgQrImageUrl(data.qr_data_url);
          if (data.session_string) setTgSessionTmp(data.session_string);
        }
      } catch {
        // Ignore transient poll error
      }
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [refreshTelegramStatus, tgAuthStep, tgSessionTmp, tgSetupOpen]);

  const handleTgVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgAuthBusy(true);
    try {
      const res = await fetch('/api/admin/tg/auth/verify-code', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({
          phone: tgPhone.trim(),
          phone_code_hash: tgPhoneCodeHash,
          code: tgCode.trim(),
          session_string: tgSessionTmp,
        }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        needs_password?: boolean;
        session_string?: string;
        detail?: string;
        error?: string;
      };
      if (!res.ok || !data.success) {
        throw new Error(data.error || data.detail || 'Code verification failed');
      }
      if (data.needs_password) {
        setTgSessionTmp(data.session_string || tgSessionTmp);
        setTgAuthStep('2fa');
        toast.info('Enter your Telegram 2FA password');
        return;
      }
      if (data.session_string) {
        setTgGeneratedSession(data.session_string);
      }
      setTgSetupOpen(false);
      await refreshTelegramStatus();
      toast.success('Telegram Storage linked & synced!');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Verification failed');
    } finally {
      setTgAuthBusy(false);
    }
  };

  const handleTgVerify2fa = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgAuthBusy(true);
    try {
      const res = await fetch('/api/admin/tg/auth/verify-2fa', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({
          session_string: tgSessionTmp,
          password: tgPassword2fa,
        }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        session_string?: string;
        detail?: string;
        error?: string;
      };
      if (!res.ok || !data.success) {
        throw new Error(data.error || data.detail || 'Wrong 2FA password');
      }
      if (data.session_string) {
        setTgGeneratedSession(data.session_string);
      }
      setTgSetupOpen(false);
      await refreshTelegramStatus();
      toast.success('Telegram Storage linked & synced!');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '2FA verification failed');
    } finally {
      setTgAuthBusy(false);
    }
  };

  const handleTgSetSession = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgAuthBusy(true);
    try {
      const res = await fetch('/api/admin/tg/auth/set-session', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({ session_string: tgPasteSession.trim() }),
      });
      const data = (await res.json()) as { ok?: boolean; detail?: string; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || data.detail || 'Invalid session string');
      }
      setTgSetupOpen(false);
      await refreshTelegramStatus();
      toast.success('Telegram session linked!');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to link session');
    } finally {
      setTgAuthBusy(false);
    }
  };

  const handleTgSetBot = async (e: React.FormEvent) => {
    e.preventDefault();
    setTgAuthBusy(true);
    try {
      const res = await fetch('/api/admin/tg/set-bot', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({
          bot_token: tgBotToken.trim(),
          target_chat: tgBotChannel.trim(),
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Failed to verify bot in channel');
      }
      setTgSetupOpen(false);
      await refreshTelegramStatus();
      toast.success('Bot Storage linked! Add TELEGRAM_BOT_TOKEN & STORAGE_CHANNEL_ID in Vercel Env for permanent 24/7 sync.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to connect Telegram Bot');
    } finally {
      setTgAuthBusy(false);
    }
  };

  const handleTargetChatChange = async (nextTarget: string) => {
    try {
      const res = await fetch('/api/admin/tg/target', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify({ target_chat: nextTarget }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
        throw new Error(data.error || data.detail || 'Could not switch storage channel');
      }
      await refreshTelegramStatus();
      toast.success('Updated Telegram storage channel');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update target chat');
    }
  };

  const markAdminFieldTouched = (field: string) => {
    setAdminTouchedFields((prev) => {
      if (prev.has(field)) return prev;
      const next = new Set(prev);
      next.add(field);
      return next;
    });
  };

  const applyAutoMetadataToAdminForm = (
    meta: AutoMetadataSuggestion,
    forceAll = false,
  ) => {
    setForm((prev) => {
      const nextLang =
        forceAll || !adminTouchedFields.has('language')
          ? meta.language || prev.language
          : prev.language;
      const nextIndustry =
        forceAll || !adminTouchedFields.has('industry')
          ? meta.industry || inferIndustryFromLanguage(nextLang)
          : prev.industry;
      const nextCollections =
        forceAll || !adminTouchedFields.has('collections')
          ? meta.collections ?? []
          : prev.collections ?? [];
      const nextGenres =
        (forceAll || !adminTouchedFields.has('genre')) && Array.isArray(meta.genre) && meta.genre.length > 0
          ? meta.genre.slice(0, 8)
          : prev.genre;
      const nextImdb =
        forceAll || !adminTouchedFields.has('imdb') ? meta.imdb || prev.imdb : prev.imdb;
      const nextDuration =
        prev.type === 'series'
          ? summarizeSeriesDuration(prev.seasons)
          : forceAll || !adminTouchedFields.has('duration')
            ? meta.duration || prev.duration
            : prev.duration;
      const nextDescription =
        forceAll || !adminTouchedFields.has('description')
          ? meta.description || prev.description
          : prev.description;
      const nextThumb =
        (forceAll || !adminTouchedFields.has('thumbnailUrl')) && meta.thumbnailUrl
          ? meta.thumbnailUrl
          : prev.thumbnailUrl;
      return {
        ...prev,
        language: nextLang,
        industry: nextIndustry,
        collections: nextCollections,
        genre: nextGenres,
        imdb: nextImdb,
        duration: nextDuration,
        description: nextDescription,
        thumbnailUrl: nextThumb,
      };
    });
  };

  const applyAdminCandidateChoice = (cand: AutoMetadataCandidate) => {
    setAdminAutoMeta((prev) =>
      prev
        ? {
            ...prev,
            title: cand.title,
            year: cand.year,
            imdb: cand.imdb,
            duration: cand.duration,
            genre: cand.genre,
            language: cand.language,
            industry: cand.industry,
            collections: cand.collections,
            description: cand.description,
            thumbnailUrl: cand.thumbnailUrl,
            thumbnailAspect: cand.thumbnailAspect,
            country: cand.country,
            cast: cand.cast,
            director: cand.director,
          }
        : null,
    );
    setForm((prev) => ({
      ...prev,
      language: cand.language || prev.language,
      industry: cand.industry || prev.industry,
      collections: cand.collections ?? [],
      genre: cand.genre && cand.genre.length > 0 ? cand.genre.slice(0, 8) : prev.genre,
      imdb: cand.imdb || prev.imdb,
      duration:
        prev.type === 'series'
          ? summarizeSeriesDuration(prev.seasons)
          : cand.duration || prev.duration,
      description: cand.description || prev.description,
      thumbnailUrl: cand.thumbnailUrl || prev.thumbnailUrl,
    }));
  };

  const handleManualAdminAutoFill = async () => {
    const cleanTitle = form.title.trim();
    if (cleanTitle.length < 2) {
      toast.error('Enter the movie or series title first.');
      return;
    }
    setAdminFetchingMeta(true);
    try {
      const meta = await fetchAutoMetadata(
        cleanTitle,
        Number.isInteger(form.year) ? form.year : new Date().getFullYear(),
        form.type,
        form.streamUrl.trim() || undefined,
        adminTouchedFields.has('language') ? form.language : undefined,
      );
      setAdminAutoMeta(meta);
      applyAutoMetadataToAdminForm(meta, true);
      if (meta.matchConfidence === 'verified') {
        toast.success(`Auto-filled ${meta.industry} · ${meta.genre.join(', ')}!`);
      } else {
        toast.info(`Auto-filled ${meta.industry} · ${meta.genre.join(', ')} (add/verify thumbnail if needed).`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Auto-fill lookup failed.');
    } finally {
      setAdminFetchingMeta(false);
    }
  };

  useEffect(() => {
    if (!authorized || editingId) return;
    const cleanTitle = form.title.trim();
    if (cleanTitle.length < 2 || !Number.isInteger(form.year) || form.year < 1900 || form.year > 2100) {
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setAdminFetchingMeta(true);
      try {
        const meta = await fetchAutoMetadata(
          cleanTitle,
          form.year,
          form.type,
          form.streamUrl.trim() || undefined,
          adminTouchedFields.has('language') ? form.language : undefined,
        );
        if (cancelled) return;
        setAdminAutoMeta(meta);
        applyAutoMetadataToAdminForm(meta, false);
      } catch {
        // Non-fatal background auto-fill
      } finally {
        if (!cancelled) setAdminFetchingMeta(false);
      }
    }, 650);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authorized, editingId, form.title, form.year, form.type, form.streamUrl]);

  const toggleGenreChip = (genre: string) => {
    markAdminFieldTouched('genre');
    setForm((prev) => {
      const exists = prev.genre.includes(genre);
      if (exists) {
        if (prev.genre.length === 1) return prev;
        return { ...prev, genre: prev.genre.filter((g) => g !== genre) };
      }
      if (prev.genre.length >= 8) {
        toast.info('Maximum 8 genres per title');
        return prev;
      }
      return { ...prev, genre: [...prev.genre, genre] };
    });
  };

  const handleAddCustomGenre = () => {
    const clean = customGenreInput.trim().slice(0, 40);
    if (!clean) return;
    const matchExisting = availableFormGenres.find(
      (g) => g.toLowerCase() === clean.toLowerCase(),
    );
    const targetGenre = matchExisting ?? clean;
    if (form.genre.some((g) => g.toLowerCase() === targetGenre.toLowerCase())) {
      setCustomGenreInput('');
      return;
    }
    if (form.genre.length >= 8) {
      toast.info('Maximum 8 genres per title');
      return;
    }
    markAdminFieldTouched('genre');
    setForm((prev) => ({ ...prev, genre: [...prev.genre, targetGenre] }));
    setCustomGenreInput('');
  };

  const syncSeasonsIntoForm = (nextSeasons: SeriesSeason[]) => {
    const firstStreamUrl =
      nextSeasons.find((s) => s.episodes.some((ep) => ep.streamUrl.trim()))
        ?.episodes.find((ep) => ep.streamUrl.trim())
        ?.streamUrl.trim() ?? '';
    setForm((prev) => ({
      ...prev,
      seasons: nextSeasons,
      duration: summarizeSeriesDuration(nextSeasons),
      streamUrl: firstStreamUrl,
    }));
  };

  const handleContentTypeChange = (nextType: 'movie' | 'series' | 'live') => {
    if (nextType === form.type) return;
    if (nextType === 'series') {
      const nextSeasons =
        form.seasons && form.seasons.length > 0
          ? form.seasons
          : createDefaultSeasons(form.streamUrl, form.duration);
      setActiveSeasonIdx(0);
      setForm((prev) => ({
        ...prev,
        type: 'series',
        seasons: nextSeasons,
        duration: summarizeSeriesDuration(nextSeasons),
        streamUrl: nextSeasons[0]?.episodes[0]?.streamUrl ?? prev.streamUrl,
      }));
      return;
    }

    const firstEpUrl = form.seasons?.[0]?.episodes?.[0]?.streamUrl || form.streamUrl;
    setForm((prev) => ({
      ...prev,
      type: nextType,
      seasons: undefined,
      duration:
        nextType === 'live'
          ? 'LIVE 24/7'
          : /season|ep|live/i.test(prev.duration)
            ? ''
            : prev.duration,
      streamUrl: firstEpUrl,
    }));
  };

  const handleAddSeason = () => {
    const current = form.seasons && form.seasons.length > 0 ? form.seasons : createDefaultSeasons();
    if (current.length >= 30) {
      toast.info('Maximum 30 seasons per series');
      return;
    }
    const nextNum = current.length + 1;
    const nextSeasons: SeriesSeason[] = [
      ...current,
      {
        seasonNumber: nextNum,
        title: `Season ${nextNum}`,
        episodes: [
          {
            id: createEpisodeId(nextNum, 1),
            episodeNumber: 1,
            title: 'Episode 1',
            duration: '45m',
            streamUrl: '',
          },
        ],
      },
    ];
    syncSeasonsIntoForm(nextSeasons);
    setActiveSeasonIdx(nextSeasons.length - 1);
  };

  const handleRemoveSeason = (seasonIdx: number) => {
    const current = form.seasons ?? [];
    if (current.length <= 1) return;
    const nextSeasons = current
      .filter((_, idx) => idx !== seasonIdx)
      .map((s, idx) => ({
        ...s,
        seasonNumber: idx + 1,
        title: s.title === `Season ${s.seasonNumber}` ? `Season ${idx + 1}` : s.title,
      }));
    syncSeasonsIntoForm(nextSeasons);
    setActiveSeasonIdx((prev) => Math.max(0, Math.min(prev, nextSeasons.length - 1)));
  };

  const handleSeasonTitleChange = (seasonIdx: number, title: string) => {
    const current = form.seasons ?? [];
    const nextSeasons = current.map((s, idx) => (idx === seasonIdx ? { ...s, title } : s));
    syncSeasonsIntoForm(nextSeasons);
  };

  const handleAddEpisode = (seasonIdx: number) => {
    const current = form.seasons ?? [];
    const target = current[seasonIdx];
    if (!target) return;
    if (target.episodes.length >= 100) {
      toast.info('Maximum 100 episodes per season');
      return;
    }
    const nextEpNum = target.episodes.length + 1;
    const prevDuration = target.episodes[target.episodes.length - 1]?.duration || '45m';
    const nextSeasons = current.map((s, idx) =>
      idx === seasonIdx
        ? {
            ...s,
            episodes: [
              ...s.episodes,
              {
                id: createEpisodeId(s.seasonNumber, nextEpNum),
                episodeNumber: nextEpNum,
                title: `Episode ${nextEpNum}`,
                duration: prevDuration,
                streamUrl: '',
              },
            ],
          }
        : s,
    );
    syncSeasonsIntoForm(nextSeasons);
  };

  const handleRemoveEpisode = (seasonIdx: number, epIdx: number) => {
    const current = form.seasons ?? [];
    const target = current[seasonIdx];
    if (!target || target.episodes.length <= 1) return;
    const nextSeasons = current.map((s, idx) => {
      if (idx !== seasonIdx) return s;
      const renumbered = s.episodes
        .filter((_, i) => i !== epIdx)
        .map((ep, i) => ({
          ...ep,
          episodeNumber: i + 1,
        }));
      return { ...s, episodes: renumbered };
    });
    syncSeasonsIntoForm(nextSeasons);
  };

  const handleEpisodeChange = (
    seasonIdx: number,
    epIdx: number,
    patch: Partial<SeriesEpisode>,
  ) => {
    const current = form.seasons ?? [];
    const nextSeasons = current.map((s, idx) => {
      if (idx !== seasonIdx) return s;
      return {
        ...s,
        episodes: s.episodes.map((ep, i) => (i === epIdx ? { ...ep, ...patch } : ep)),
      };
    });
    syncSeasonsIntoForm(nextSeasons);
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const payload: ContentFormInput =
      form.type === 'series'
        ? (() => {
            const seasons =
              form.seasons && form.seasons.length > 0
                ? form.seasons
                : createDefaultSeasons(form.streamUrl, form.duration);
            return {
              ...form,
              seasons,
              duration: summarizeSeriesDuration(seasons),
              streamUrl:
                seasons
                  .find((s) => s.episodes.some((ep) => ep.streamUrl.trim()))
                  ?.episodes.find((ep) => ep.streamUrl.trim())
                  ?.streamUrl.trim() || form.streamUrl,
            };
          })()
        : { ...form, seasons: undefined };

    const localErr = validateContentInput(payload);
    if (localErr) {
      toast.error(localErr);
      return;
    }

    setSubmitting(true);
    try {
      if (editingId) {
        const result = await updateContent(editingId, payload);
        toast.success(
          result.persistedToCloud
            ? `Updated "${payload.title}" in Telegram Storage & live catalog`
            : `Updated "${payload.title}" in local server cache`,
        );
        setEditingId(null);
      } else {
        const result = await createContent(payload);
        toast.success(
          result.persistedToCloud
            ? `Published "${payload.title}" to Telegram Storage & all StreamVault users`
            : `Published "${payload.title}" locally (link Telegram Storage above for cloud persistence)`,
        );
      }
      setForm(EMPTY_FORM);
      setAdminTouchedFields(new Set());
      setAdminAutoMeta(null);
      setActiveSeasonIdx(0);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save title');
    } finally {
      setSubmitting(false);
    }
  };

  const startEdit = (item: ContentItem) => {
    setEditingId(item.id);
    const editSeasons =
      item.type === 'series'
        ? item.seasons && item.seasons.length > 0
          ? item.seasons.map((s) => ({
              ...s,
              episodes: s.episodes.map((ep) => ({ ...ep })),
            }))
          : createDefaultSeasons(item.streamUrl, item.duration)
        : undefined;
    setActiveSeasonIdx(0);
    setAdminAutoMeta(null);
    setAdminTouchedFields(
      new Set([
        'language',
        'industry',
        'collections',
        'genre',
        'imdb',
        'duration',
        'description',
        'thumbnailUrl',
      ]),
    );
    setForm({
      title: item.title,
      type: item.type,
      year: item.year,
      imdb: item.imdb,
      duration:
        item.type === 'series' && editSeasons ? summarizeSeriesDuration(editSeasons) : item.duration,
      genre: item.genre,
      language: item.language,
      industry: item.industry || inferIndustryFromLanguage(item.language),
      collections: item.collections ?? [],
      description: item.description,
      thumbnailUrl: item.thumbnailUrl,
      streamUrl: item.streamUrl,
      seasons: editSeasons,
      featured: item.featured,
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDelete = async (item: ContentItem) => {
    try {
      await deleteContent(item.id);
      setSelectedIds((prev) => prev.filter((id) => id !== item.id));
      toast.success(`Deleted "${item.title}"`);
      setConfirmDeleteId(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const validSelectedIds = useMemo(() => {
    const existingSet = new Set(items.map((i) => i.id));
    return selectedIds.filter((id) => existingSet.has(id));
  }, [items, selectedIds]);

  const selectedSet = useMemo(() => new Set(validSelectedIds), [validSelectedIds]);

  const allFilteredSelected =
    filteredRows.length > 0 && filteredRows.every((row) => selectedSet.has(row.id));

  const toggleSelectOne = (id: string) => {
    setConfirmBulkAction(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleSelectAllFiltered = () => {
    setConfirmBulkAction(null);
    if (allFilteredSelected) {
      const visibleSet = new Set(filteredRows.map((r) => r.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
      return;
    }
    const merged = new Set(validSelectedIds);
    for (const row of filteredRows) merged.add(row.id);
    setSelectedIds(Array.from(merged));
  };

  const handleBulkDeleteSelected = async () => {
    if (validSelectedIds.length === 0) return;
    setBulkDeleteBusy(true);
    try {
      const res = await bulkDeleteContent({ ids: validSelectedIds });
      setSelectedIds([]);
      setConfirmBulkAction(null);
      toast.success(
        `Deleted ${res.deletedCount} selected ${res.deletedCount === 1 ? 'title' : 'titles'}${
          res.persistedToCloud ? ' & synced to Telegram Storage' : ''
        }`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bulk delete failed');
    } finally {
      setBulkDeleteBusy(false);
    }
  };

  const handleDeleteAllCatalog = async () => {
    if (items.length === 0) return;
    setBulkDeleteBusy(true);
    try {
      const res = await bulkDeleteContent({ deleteAll: true });
      setSelectedIds([]);
      setConfirmBulkAction(null);
      toast.success(
        `Deleted all ${res.deletedCount} movies & series${
          res.persistedToCloud ? ' & synced to Telegram Storage' : ''
        }`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete all failed');
    } finally {
      setBulkDeleteBusy(false);
    }
  };

  const handleAdminLogout = async () => {
    setAdminBearerToken(null);
    await fetch('/api/admin/logout', {
      method: 'POST',
      credentials: 'include',
      headers: getAdminRequestHeaders(),
    });
    toast.success('Admin session locked');
    onNavigate('/');
  };

  if (!sessionChecked || !authorized) {
    return (
      <main className="min-h-screen bg-[#09090b] flex items-center justify-center">
        <div className="w-8 h-8 rounded-full border-2 border-[#E50914] border-t-transparent animate-spin" />
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#09090b] text-zinc-100 pb-20 overflow-x-hidden">
      <header className="sticky top-0 z-30 border-b border-zinc-800 bg-[#09090b]/95 backdrop-blur-md">
        <div className="max-w-360 mx-auto px-4 sm:px-6 lg:px-10 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="inline-block w-2 h-5 rounded-sm bg-[#E50914] shrink-0" aria-hidden="true" />
            <h1 className="font-display text-base sm:text-xl font-bold text-white whitespace-nowrap">
              StreamVault <span className="hidden sm:inline text-zinc-400 font-medium">Admin</span>
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate('/')}
              className="px-3 py-2 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-xs font-medium text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">View Catalog</span>
              <span className="sm:hidden">Catalog</span>
            </button>
            <button
              type="button"
              onClick={() => void handleAdminLogout()}
              className="px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium text-zinc-300 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Lock Session</span>
              <span className="sm:hidden">Lock</span>
            </button>
          </div>
        </div>
      </header>

      <div className="max-w-360 mx-auto px-4 sm:px-6 lg:px-10 pt-8 space-y-8">
        {/* Telegram Storage Backend Status Banner */}
        {telegramStatus?.connected ? (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 px-4 py-3.5 space-y-3 overflow-hidden">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 min-w-0">
              <div className="flex items-start sm:items-center gap-2.5 text-xs sm:text-sm text-emerald-200 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5 sm:mt-0" />
                <span className="wrap-break-word">
                  {telegramStatus.mode === 'bot-api' ? 'Telegram Bot Storage active' : 'Telegram Storage connected'}
                  {telegramStatus.user?.first_name ? ` (${telegramStatus.user.first_name})` : ''} — catalog, users, and thumbnails sync directly to Telegram 24/7 without admin login.
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto min-w-0">
                {tgDialogs.length > 0 && (
                  <select
                    value={telegramStatus.target_chat || 'auto'}
                    onChange={(e) => void handleTargetChatChange(e.target.value)}
                    aria-label="Telegram storage channel"
                    className="w-full sm:w-auto max-w-full lg:max-w-xs min-w-0 min-h-9 px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-emerald-500/30 text-xs text-emerald-100 truncate"
                  >
                    {tgDialogs.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.title} ({d.id})
                      </option>
                    ))}
                  </select>
                )}
                {telegramStatus.target_chat === 'me' && (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const res = await fetch('/api/admin/tg/create-vault', {
                          method: 'POST',
                          credentials: 'include',
                          headers: getAdminRequestHeaders(),
                        });
                        if (!res.ok) throw new Error('Failed');
                        await refreshTelegramStatus();
                        toast.success('Switched to auto Private Telegram Channel!');
                      } catch {
                        toast.error('Could not create private Telegram channel');
                      }
                    }}
                    className="min-h-9 px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-emerald-500/30 text-xs text-emerald-200 cursor-pointer whitespace-nowrap"
                  >
                    Use Auto Private Channel
                  </button>
                )}
                {telegramStatus.target_chat && telegramStatus.target_chat !== 'auto' && (
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(telegramStatus.target_chat || 'auto');
                      toast.success(`Copied STORAGE_CHANNEL_ID: ${telegramStatus.target_chat}`);
                    }}
                    className="min-h-9 max-w-full truncate px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-200 font-mono cursor-pointer whitespace-nowrap"
                    title="Copy Channel ID for Vercel STORAGE_CHANNEL_ID"
                  >
                    ID: {telegramStatus.target_chat}
                  </button>
                )}
                <button
                  type="button"
                  disabled={tgSyncing}
                  onClick={async () => {
                    setTgSyncing(true);
                    const ok = await syncCatalogToTelegram();
                    setTgSyncing(false);
                    toast[ok ? 'success' : 'error'](
                      ok ? 'Synced catalog to Telegram Storage' : 'Telegram sync failed',
                    );
                  }}
                  className="min-h-9 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  {tgSyncing ? 'Syncing...' : 'Sync Now'}
                </button>
                <button
                  type="button"
                  disabled={tgSyncing}
                  onClick={async () => {
                    setTgSyncing(true);
                    try {
                      const res = await fetch('/api/admin/tg/recover', {
                        method: 'POST',
                        credentials: 'include',
                        headers: getAdminRequestHeaders(),
                      });
                      const data = (await res.json()) as {
                        ok?: boolean;
                        recoveredCount?: number;
                        scannedVideos?: number;
                        totalCatalog?: number;
                        error?: string;
                      };
                      if (!res.ok || !data.ok) {
                        throw new Error(data.error || 'Recovery failed');
                      }
                      await refreshAdminStats();
                      toast.success(
                        `Recovered ${data.recoveredCount ?? 0} video(s) from ${data.scannedVideos ?? 0} Telegram channel post(s) (Catalog: ${data.totalCatalog ?? 0})!`,
                      );
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : 'Unable to recover channel videos');
                    } finally {
                      setTgSyncing(false);
                    }
                  }}
                  className="min-h-9 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  Recover Channel Videos
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-amber-500/30 bg-amber-950/20 px-4 py-3 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <p className="text-xs sm:text-sm text-amber-200 leading-relaxed">
                <strong>
                  {telegramStatus?.sessionRevoked
                    ? 'Telegram Session Re-Login Needed:'
                    : telegramStatus && telegramStatus.apiConfigured === false
                      ? 'Telegram API Keys Missing:'
                      : 'Link Telegram Storage:'}
                </strong>{' '}
                {telegramStatus?.sessionRevoked
                  ? 'Your previous Telegram session was disconnected (AUTH_KEY_DUPLICATED). Sign in again with Phone OTP or 1-Tap QR below, then update TELEGRAM_SESSION_STRING in Vercel Env so it stays permanent.'
                  : telegramStatus?.lastTelegramError ||
                    'Connect your admin Telegram account via Phone OTP or 1-Tap QR so all movies, series, thumbnails, and users stay synced.'}
              </p>
              <button
                type="button"
                onClick={() => setTgSetupOpen((v) => !v)}
                className="px-3.5 py-2 rounded-lg bg-white hover:bg-zinc-200 text-zinc-950 text-xs font-semibold shrink-0 cursor-pointer"
              >
                {tgSetupOpen ? 'Close Setup' : 'Link Telegram Account'}
              </button>
            </div>

            {tgSetupOpen && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-4 space-y-4">
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setTgAuthStep('phone')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                      tgAuthStep === 'phone' || tgAuthStep === 'code' || tgAuthStep === '2fa'
                        ? 'bg-[#E50914] text-white'
                        : 'bg-zinc-900 text-zinc-400 hover:text-white'
                    }`}
                  >
                    Phone OTP Login
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTgQrStart()}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                      tgAuthStep === 'qr'
                        ? 'bg-[#E50914] text-white'
                        : 'bg-zinc-900 text-zinc-400 hover:text-white'
                    }`}
                  >
                    QR / 1-Tap Login (No OTP)
                  </button>
                  <button
                    type="button"
                    onClick={() => setTgAuthStep('session')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                      tgAuthStep === 'session'
                        ? 'bg-[#E50914] text-white'
                        : 'bg-zinc-900 text-zinc-400 hover:text-white'
                    }`}
                  >
                    Paste StringSession
                  </button>
                  <button
                    type="button"
                    onClick={() => setTgAuthStep('bot')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                      tgAuthStep === 'bot'
                        ? 'bg-emerald-600 text-white'
                        : 'bg-zinc-900 text-zinc-400 hover:text-white'
                    }`}
                  >
                    Bot Token (Optional)
                  </button>
                </div>

                {tgAuthStep === 'bot' && (
                  <form onSubmit={handleTgSetBot} className="space-y-3">
                    <p className="text-xs text-zinc-400 leading-relaxed">
                      Optional: Create a bot via <strong className="text-zinc-200">@BotFather</strong>, make it Admin of your private channel, and paste Token + Channel ID.
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <input
                        type="text"
                        required
                        value={tgBotToken}
                        onChange={(e) => setTgBotToken(e.target.value)}
                        placeholder="Bot Token (e.g. 123456789:ABCdef...)"
                        className="w-full px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500"
                      />
                      <input
                        type="text"
                        required
                        value={tgBotChannel}
                        onChange={(e) => setTgBotChannel(e.target.value)}
                        placeholder="Channel ID (e.g. -100xxxxxxxxxx)"
                        className="w-full px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500 font-mono"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={tgAuthBusy}
                      className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
                    >
                      {tgAuthBusy ? 'Verifying Bot...' : 'Test & Connect Bot Storage'}
                    </button>
                  </form>
                )}

                {tgAuthStep === 'qr' && (
                  <div className="space-y-3">
                    <p className="text-xs text-zinc-300 leading-relaxed">
                      If OTP is delayed, open Telegram on your phone (<strong className="text-white">Settings → Devices → Link Desktop Device</strong>) and scan below, or tap <strong className="text-white">Open Telegram to Approve</strong> on the same phone:
                    </p>
                    <div className="flex flex-col sm:flex-row items-center gap-4">
                      {tgQrImageUrl ? (
                        <img
                          src={tgQrImageUrl}
                          alt="Telegram Login QR Code"
                          className="w-40 h-40 rounded-xl bg-white p-2 border border-zinc-700"
                        />
                      ) : (
                        <div className="w-40 h-40 rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-xs text-zinc-400">
                          Generating QR...
                        </div>
                      )}
                      <div className="flex flex-col gap-2 w-full sm:w-auto">
                        {tgQrLoginUrl && (
                          <a
                            href={tgQrLoginUrl}
                            className="px-4 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold text-center"
                          >
                            Open Telegram to Approve
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleTgQrStart()}
                          disabled={tgAuthBusy}
                          className="px-4 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-medium cursor-pointer"
                        >
                          Refresh QR Token
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {tgAuthStep === 'phone' && (
                  <form onSubmit={handleTgSendCode} className="space-y-2">
                    <div className="flex flex-col sm:flex-row gap-2.5">
                      <input
                        type="tel"
                        required
                        value={tgPhone}
                        onChange={(e) => setTgPhone(e.target.value)}
                        placeholder="+919876543210"
                        className="flex-1 px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500"
                      />
                      <button
                        type="submit"
                        disabled={tgAuthBusy}
                        className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
                      >
                        {tgAuthBusy ? 'Sending...' : 'Send Telegram Code'}
                      </button>
                    </div>
                    <p className="text-[11px] text-zinc-400">
                      Include country code (10-digit Indian numbers automatically add +91). Telegram sends the code inside your Telegram app chat &quot;Telegram&quot; or via SMS.
                    </p>
                  </form>
                )}

                {tgAuthStep === 'code' && (
                  <div className="space-y-2.5">
                    {tgDeliveryHint && (
                      <p className="text-xs text-emerald-300 bg-emerald-950/30 border border-emerald-500/30 rounded-lg px-3 py-2">
                        {tgDeliveryHint}
                      </p>
                    )}
                    <form onSubmit={handleTgVerifyCode} className="flex flex-col sm:flex-row gap-2.5">
                      <input
                        type="text"
                        required
                        value={tgCode}
                        onChange={(e) => setTgCode(e.target.value)}
                        placeholder="Enter 5-digit OTP code"
                        className="flex-1 px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500"
                      />
                      <button
                        type="submit"
                        disabled={tgAuthBusy}
                        className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
                      >
                        {tgAuthBusy ? 'Verifying...' : 'Verify Code'}
                      </button>
                    </form>
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <button
                        type="button"
                        onClick={() => void handleTgResendCode()}
                        disabled={tgAuthBusy}
                        className="text-amber-300 hover:text-amber-200 underline underline-offset-4 cursor-pointer"
                      >
                        Resend OTP (Try SMS)
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleTgQrStart()}
                        className="text-zinc-300 hover:text-white underline underline-offset-4 cursor-pointer"
                      >
                        Not receiving? Use 1-Tap QR Login
                      </button>
                      <button
                        type="button"
                        onClick={() => setTgAuthStep('phone')}
                        className="text-zinc-400 hover:text-zinc-200 cursor-pointer"
                      >
                        Change Phone
                      </button>
                    </div>
                  </div>
                )}

                {tgAuthStep === '2fa' && (
                  <form onSubmit={handleTgVerify2fa} className="flex flex-col sm:flex-row gap-2.5">
                    <input
                      type="password"
                      required
                      value={tgPassword2fa}
                      onChange={(e) => setTgPassword2fa(e.target.value)}
                      placeholder="Telegram 2FA Password"
                      className="flex-1 px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500"
                    />
                    <button
                      type="submit"
                      disabled={tgAuthBusy}
                      className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
                    >
                      {tgAuthBusy ? 'Verifying...' : 'Unlock 2FA'}
                    </button>
                  </form>
                )}

                {tgAuthStep === 'session' && (
                  <form onSubmit={handleTgSetSession} className="flex flex-col sm:flex-row gap-2.5">
                    <input
                      type="text"
                      required
                      value={tgPasteSession}
                      onChange={(e) => setTgPasteSession(e.target.value)}
                      placeholder="Paste Telethon StringSession"
                      className="flex-1 px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500"
                    />
                    <button
                      type="submit"
                      disabled={tgAuthBusy}
                      className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
                    >
                      {tgAuthBusy ? 'Linking...' : 'Save Session'}
                    </button>
                  </form>
                )}
              </div>
            )}
          </div>
        )}

        {tgGeneratedSession && (
          <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/25 p-4 space-y-2 text-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="text-emerald-200 font-medium">
                New Telegram Session Ready! Save/update this as <code className="text-white font-mono">TELEGRAM_SESSION_STRING</code> in Vercel → Settings → Environment Variables, then Redeploy:
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(tgGeneratedSession);
                    toast.success('Copied TELEGRAM_SESSION_STRING to clipboard');
                  }}
                  className="px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white font-semibold cursor-pointer"
                >
                  Copy Session String
                </button>
                <button
                  type="button"
                  onClick={() => setTgGeneratedSession('')}
                  className="px-2.5 py-1.5 rounded-md bg-zinc-900 border border-zinc-700 text-zinc-300 hover:text-white cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </div>
            <input
              type="text"
              readOnly
              value={tgGeneratedSession}
              onClick={(e) => e.currentTarget.select()}
              aria-label="Generated Telegram session string"
              className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-emerald-500/30 text-[11px] font-mono text-emerald-200"
            />
          </div>
        )}

        {/* Custom Unlimited Torrent-to-Stream Engine Card (Zero 2 GB Cap) */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <Magnet
                className={`w-4 h-4 mt-0.5 shrink-0 ${
                  engineStatus?.healthy
                    ? 'text-emerald-400'
                    : engineStatus?.configured
                      ? 'text-amber-400'
                      : 'text-zinc-400'
                }`}
              />
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-semibold text-white">
                  Custom Unlimited Torrent Engine{' '}
                  <span
                    className={
                      engineStatus?.healthy
                        ? 'text-emerald-400'
                        : engineStatus?.configured
                          ? 'text-amber-400'
                          : 'text-zinc-400'
                    }
                  >
                    ({engineStatus?.source === 'built-in'
                      ? 'Built-In Active · Zero Setup'
                      : engineStatus?.healthy
                        ? 'Online · Unlimited'
                        : engineStatus?.configured
                          ? 'Saved (Offline)'
                          : 'Optional · Not Needed on Docker/Node'})
                  </span>
                </p>
                <p className="text-xs text-zinc-400">
                  {engineStatus?.source === 'built-in'
                    ? `Built-in BitTorrent Engine running natively inside StreamVault (${engineStatus.activeTorrents ?? 0} active torrent(s)) — no Admin setup needed.`
                    : engineStatus?.configured
                      ? `Endpoint: ${engineStatus.url}${
                          typeof engineStatus.activeTorrents === 'number'
                            ? ` · ${engineStatus.activeTorrents} active torrent(s)`
                            : ''
                        }${
                          engineStatus.telegramBridgeReady
                            ? ` · Telegram Bridge Active (${engineStatus.archivedCount ?? 0} archived)`
                            : ''
                        }`
                      : 'Built-in automatically on Docker/Node hosts. On Vercel Serverless, either set TORRENT_ENGINE_URL or use Telegram Vault.'}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {engineStatus?.healthy && !engineStatus.telegramBridgeReady && telegramStatus?.connected && engineStatus.source !== 'built-in' && (
                <button
                  type="button"
                  disabled={engineBusy}
                  onClick={() => void handleSyncTelegramBridge()}
                  className="px-3 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-xs font-medium text-sky-200 cursor-pointer"
                >
                  Sync Telegram Bridge
                </button>
              )}
              {engineStatus?.configured && engineStatus.source !== 'env' && engineStatus.source !== 'built-in' && (
                <button
                  type="button"
                  disabled={engineBusy}
                  onClick={() => void handleDisconnectTorrentEngine()}
                  className="px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-300 cursor-pointer"
                >
                  Disconnect
                </button>
              )}
              <button
                type="button"
                onClick={() => setEngineSetupOpen((v) => !v)}
                className="px-3.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-white cursor-pointer"
              >
                {engineSetupOpen ? 'Hide Setup' : engineStatus?.configured ? 'Update URL' : 'Connect Torrent Engine'}
              </button>
            </div>
          </div>

          {engineSetupOpen && (
            <form onSubmit={handleSaveTorrentEngine} className="border-t border-zinc-800 pt-3 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="url"
                  required
                  value={engineUrlInput}
                  onChange={(e) => setEngineUrlInput(e.target.value)}
                  placeholder="https://your-engine.trycloudflare.com or http://..."
                  className="sm:col-span-2 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder-zinc-500"
                />
                <input
                  type="password"
                  value={engineSecretInput}
                  onChange={(e) => setEngineSecretInput(e.target.value)}
                  placeholder="Optional TORRENT_ENGINE_SECRET"
                  className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder-zinc-500"
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] text-zinc-400">
                  Start <code className="text-zinc-200">torrent-engine/server.mjs</code> (Node.js) on Oracle Always-Free VM or your PC +{' '}
                  <code className="text-zinc-200">cloudflared tunnel --url http://localhost:8787</code>, then paste its HTTPS URL here.
                </p>
                <button
                  type="submit"
                  disabled={engineBusy}
                  className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {engineBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Save &amp; Verify Engine
                </button>
              </div>
            </form>
          )}
        </section>

        {/* Universal FFmpeg Transcoder Server (Enables MKV/AC3/DTS/Multi-Audio HLS on Mobile 5G Vercel) */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 sm:p-5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5 min-w-0">
              <p className="text-xs sm:text-sm font-semibold text-white">
                Universal FFmpeg Transcoder{' '}
                <span
                  className={
                    transcoderStatus?.localAvailable || transcoderStatus?.remoteHealthy
                      ? 'text-emerald-400'
                      : transcoderStatus?.remoteConfigured
                        ? 'text-amber-400'
                        : 'text-zinc-400'
                  }
                >
                  (
                  {transcoderStatus?.localAvailable
                    ? 'Active Locally · FFmpeg Ready'
                    : transcoderStatus?.remoteHealthy
                      ? 'Remote Connected · Mobile 5G & TV Ready'
                      : transcoderStatus?.remoteConfigured
                        ? 'Saved (Offline)'
                        : 'Required only for Vercel Mobile 5G MKV/Dolby'}
                  )
                </span>
              </p>
              <p className="text-xs text-zinc-400">
                {transcoderStatus?.localAvailable
                  ? 'FFmpeg binary is active directly on this server host for all Browser, Mobile, and Samsung TV streams.'
                  : transcoderStatus?.remoteConfigured
                    ? `Endpoint: ${transcoderStatus.remoteUrl}`
                    : 'Vercel serverless has no FFmpeg binary. Deploy the included Dockerfile on Render/Railway/VPS (or run cloudflared tunnel --url http://localhost:3000) and paste URL here.'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {transcoderStatus?.remoteConfigured && transcoderStatus.source !== 'env' && (
                <button
                  type="button"
                  disabled={transcoderBusy}
                  onClick={() => void handleDisconnectTranscoder()}
                  className="px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs text-zinc-300 cursor-pointer"
                >
                  Disconnect
                </button>
              )}
              <button
                type="button"
                onClick={() => setTranscoderSetupOpen((v) => !v)}
                className="px-3.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-white cursor-pointer"
              >
                {transcoderSetupOpen
                  ? 'Hide Setup'
                  : transcoderStatus?.remoteConfigured
                    ? 'Update Transcoder URL'
                    : 'Connect Transcoder URL'}
              </button>
            </div>
          </div>

          {transcoderSetupOpen && (
            <form onSubmit={handleSaveTranscoder} className="border-t border-zinc-800 pt-3 space-y-3">
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="url"
                  required
                  value={transcoderUrlInput}
                  onChange={(e) => setTranscoderUrlInput(e.target.value)}
                  placeholder="https://your-ffmpeg-docker.onrender.com or https://xxx.trycloudflare.com"
                  className="flex-1 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder-zinc-500"
                />
                <button
                  type="submit"
                  disabled={transcoderBusy}
                  className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                >
                  {transcoderBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Save &amp; Verify FFmpeg
                </button>
              </div>
            </form>
          )}
        </section>

        {/* KPI Stats Row */}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-4" aria-label="Platform metrics">
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 space-y-1">
            <p className="text-xs text-zinc-400">Total Titles</p>
            <p className="font-display text-2xl sm:text-3xl font-bold text-white font-mono-tabular">
              {items.length}
            </p>
          </div>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 space-y-1">
            <p className="text-xs text-zinc-400">Registered Users</p>
            <p className="font-display text-2xl sm:text-3xl font-bold text-white font-mono-tabular">
              {totalUsersCount}
            </p>
          </div>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 space-y-1">
            <p className="text-xs text-zinc-400">Total Views Today</p>
            <p className="font-display text-2xl sm:text-3xl font-bold text-white font-mono-tabular">
              {totalViewsToday.toLocaleString()}
            </p>
          </div>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 space-y-1">
            <p className="text-xs text-zinc-400">Featured in Hero</p>
            <p className="font-display text-2xl sm:text-3xl font-bold text-white font-mono-tabular">
              {featuredCount}
            </p>
          </div>
        </section>

        {/* Add / Edit Content Form */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-5 sm:p-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-xl font-bold text-white">
                {editingId ? 'Edit Catalog Title' : 'Publish New Content'}
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Auto-fills Industry, Genres, IMDb, Duration, Synopsis &amp; 16:9 Thumbnail from Title + Year — or customize anytime.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={adminFetchingMeta || form.title.trim().length < 2}
                onClick={() => void handleManualAdminAutoFill()}
                className="min-h-9 px-3 py-1.5 rounded-lg border border-zinc-700 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer"
              >
                {adminFetchingMeta ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                )}
                {adminFetchingMeta ? 'Auto-Filling...' : 'Auto-Fill Details'}
              </button>
              {editingId && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingId(null);
                    setForm(EMPTY_FORM);
                    setAdminTouchedFields(new Set());
                    setAdminAutoMeta(null);
                  }}
                  className="px-3 py-1.5 rounded-lg border border-zinc-700 text-xs text-zinc-300 hover:text-white cursor-pointer shrink-0"
                >
                  Cancel Edit
                </button>
              )}
            </div>
          </div>

          {adminAutoMeta && adminAutoMeta.matchConfidence === 'verified' && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/15 px-3.5 py-2.5 flex flex-wrap items-center gap-2 text-xs">
              <span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-semibold text-[11px]">
                Auto-Matched: {adminAutoMeta.industry} · {adminAutoMeta.genre.join(', ')}
              </span>
              {adminAutoMeta.country && (
                <span className="text-zinc-400">{adminAutoMeta.country}</span>
              )}
              {adminAutoMeta.candidates && adminAutoMeta.candidates.length > 1 && (
                <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                  <span className="text-[11px] text-zinc-400">Switch match:</span>
                  {adminAutoMeta.candidates.map((cand) => {
                    const active =
                      cand.industry === form.industry &&
                      cand.description === form.description;
                    return (
                      <button
                        key={cand.id}
                        type="button"
                        onClick={() => applyAdminCandidateChoice(cand)}
                        className={`px-2 py-1 rounded-md text-[11px] border cursor-pointer transition-colors ${
                          active
                            ? 'bg-[#E50914]/20 border-[#E50914] text-white font-semibold'
                            : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:border-zinc-700'
                        }`}
                      >
                        {cand.title} · {cand.industry}
                        {cand.cast?.[0] ? ` (${cand.cast[0]})` : ''}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <form onSubmit={handleSubmitForm} className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="title-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Title
                  </label>
                  <input
                    id="title-input"
                    type="text"
                    required
                    value={form.title}
                    onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))}
                    placeholder="Enter movie or series title"
                    className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                  />
                </div>

                <div>
                  <span className="block text-xs font-medium text-zinc-300 mb-1.5">Content Type</span>
                  <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-zinc-950 border border-zinc-800">
                    {(['movie', 'series', 'live'] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => handleContentTypeChange(t)}
                        className={`py-2 rounded-md text-xs font-semibold capitalize transition-colors cursor-pointer ${
                          form.type === t ? 'bg-[#E50914] text-white' : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {t === 'live' ? 'Live TV' : t}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <div>
                  <label htmlFor="year-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Year
                  </label>
                  <input
                    id="year-input"
                    type="number"
                    min={1900}
                    max={2100}
                    required
                    value={form.year}
                    onChange={(e) => setForm((p) => ({ ...p, year: Number(e.target.value) }))}
                    className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white font-mono-tabular focus:outline-none focus:border-zinc-600"
                  />
                </div>

                <div>
                  <label htmlFor="imdb-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                    IMDb Rating
                  </label>
                  <input
                    id="imdb-input"
                    type="number"
                    min={0}
                    max={10}
                    step={0.1}
                    required
                    value={form.imdb}
                    onChange={(e) => {
                      markAdminFieldTouched('imdb');
                      setForm((p) => ({ ...p, imdb: Number(e.target.value) }));
                    }}
                    className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white font-mono-tabular focus:outline-none focus:border-zinc-600"
                  />
                </div>

                <div>
                  <label htmlFor="duration-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                    {form.type === 'series' ? 'Series Summary' : 'Duration'}
                  </label>
                  <input
                    id="duration-input"
                    type="text"
                    required
                    readOnly={form.type === 'series'}
                    value={form.duration}
                    onChange={(e) => {
                      markAdminFieldTouched('duration');
                      setForm((p) => ({ ...p, duration: e.target.value }));
                    }}
                    placeholder={form.type === 'movie' ? '2h 15m' : '1 Season · 1 Ep'}
                    className={`w-full px-3.5 py-2.5 rounded-lg border border-zinc-800 text-sm focus:outline-none ${
                      form.type === 'series'
                        ? 'bg-zinc-900/70 text-amber-300 font-medium cursor-default'
                        : 'bg-zinc-950 text-white placeholder-zinc-500 focus:border-zinc-600'
                    }`}
                  />
                </div>

                <div>
                  <label htmlFor="language-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                    Audio Language
                  </label>
                  <input
                    id="language-input"
                    type="text"
                    required
                    value={form.language}
                    onChange={(e) => {
                      const nextLang = e.target.value;
                      markAdminFieldTouched('language');
                      setForm((p) => ({
                        ...p,
                        language: nextLang,
                        ...(!adminTouchedFields.has('industry') && !/\b(multi|dual)\b|\+|,/i.test(nextLang)
                          ? { industry: inferIndustryFromLanguage(nextLang) }
                          : {}),
                      }));
                    }}
                    placeholder="Tamil, Multi Audio (Tam + Tel)..."
                    className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-zinc-300">
                    Audio Track Type (Shown to users before playing)
                  </span>
                  <div className="inline-flex rounded-lg bg-zinc-950 border border-zinc-800 p-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        markAdminFieldTouched('language');
                        const firstMatched =
                          LANGUAGE_OPTIONS.find((l) =>
                            form.language.toLowerCase().includes(l.toLowerCase()),
                          ) || 'Tamil';
                        setForm((p) => ({
                          ...p,
                          language: firstMatched,
                          ...(!adminTouchedFields.has('industry')
                            ? { industry: inferIndustryFromLanguage(firstMatched) }
                            : {}),
                        }));
                      }}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                        !/\b(multi|dual)\b|\+|,/i.test(form.language)
                          ? 'bg-[#E50914] text-white'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      Single Language
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        markAdminFieldTouched('language');
                        if (/\b(multi|dual)\b|\+|,/i.test(form.language)) return;
                        const matched = LANGUAGE_OPTIONS.find(
                          (l) => l.toLowerCase() === form.language.trim().toLowerCase(),
                        );
                        setForm((p) => ({
                          ...p,
                          language: matched ? `Multi Audio (${matched})` : 'Multi Audio',
                        }));
                      }}
                      className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                        /\b(multi|dual)\b|\+|,/i.test(form.language)
                          ? 'bg-amber-500 text-zinc-950 font-semibold'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      Multi Audio
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  {LANGUAGE_OPTIONS.map((lang) => {
                    const isMultiMode = /\b(multi|dual)\b|\+|,/i.test(form.language);
                    const isSelected = isMultiMode
                      ? form.language.toLowerCase().includes(lang.toLowerCase())
                      : form.language.trim().toLowerCase() === lang.toLowerCase();
                    return (
                      <button
                        key={lang}
                        type="button"
                        onClick={() => {
                          markAdminFieldTouched('language');
                          if (!isMultiMode) {
                            setForm((p) => ({
                              ...p,
                              language: lang,
                              ...(!adminTouchedFields.has('industry')
                                ? { industry: inferIndustryFromLanguage(lang) }
                                : {}),
                            }));
                            return;
                          }
                          const picked = LANGUAGE_OPTIONS.filter((opt) =>
                            opt === lang
                              ? !isSelected
                              : form.language.toLowerCase().includes(opt.toLowerCase()),
                          );
                          setForm((p) => ({
                            ...p,
                            language:
                              picked.length > 0 ? `Multi Audio (${picked.join(', ')})` : 'Multi Audio',
                          }));
                        }}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                          isSelected
                            ? isMultiMode
                              ? 'bg-amber-500/20 border-amber-500/60 text-amber-200'
                              : 'bg-[#E50914] border-[#E50914] text-white'
                            : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {lang}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="block text-xs font-medium text-zinc-300">
                    Film Industry (Auto-organized on Home)
                  </span>
                  <input
                    type="text"
                    value={form.industry}
                    onChange={(e) => {
                      markAdminFieldTouched('industry');
                      setForm((p) => ({ ...p, industry: e.target.value }));
                    }}
                    placeholder="Or enter custom industry"
                    aria-label="Custom industry"
                    className="w-44 px-2.5 py-1 rounded-md bg-zinc-950 border border-zinc-800 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {INDUSTRY_OPTIONS.map((ind) => {
                    const selected = form.industry === ind;
                    return (
                      <button
                        key={ind}
                        type="button"
                        onClick={() => {
                          markAdminFieldTouched('industry');
                          setForm((p) => ({ ...p, industry: ind }));
                        }}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                          selected
                            ? 'bg-[#E50914] border-[#E50914] text-white'
                            : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {ind}
                      </button>
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-2 mt-2.5 pt-2.5 border-t border-zinc-900">
                  <span className="text-[11px] font-medium text-zinc-400">
                    Universe Collections (Listed alongside Industry):
                  </span>
                  {COLLECTION_OPTIONS.map((col) => {
                    const picked = (form.collections ?? []).includes(col);
                    return (
                      <button
                        key={col}
                        type="button"
                        onClick={() => {
                          markAdminFieldTouched('collections');
                          setForm((p) => {
                            const curr = p.collections ?? [];
                            return {
                              ...p,
                              collections: curr.includes(col)
                                ? curr.filter((c) => c !== col)
                                : [...curr, col],
                            };
                          });
                        }}
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                          picked
                            ? 'bg-sky-500 border-sky-400 text-zinc-950'
                            : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {col}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2.5">
                <span className="block text-xs font-medium text-zinc-300">
                  Genres (Select 1–8)
                </span>
                <div className="flex flex-wrap gap-2">
                  {availableFormGenres.map((g) => {
                    const selected = form.genre.includes(g);
                    return (
                      <button
                        key={g}
                        type="button"
                        onClick={() => toggleGenreChip(g)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                          selected
                            ? 'bg-[#E50914] border-[#E50914] text-white'
                            : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {g}
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="text"
                    value={customGenreInput}
                    maxLength={40}
                    onChange={(e) => setCustomGenreInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddCustomGenre();
                      }
                    }}
                    placeholder="Add custom genre (e.g. Zombie, Survival, Anime)"
                    aria-label="Add custom genre"
                    className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomGenre}
                    className="min-h-9 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-xs font-semibold text-zinc-100 inline-flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add
                  </button>
                </div>
              </div>

              {form.type !== 'series' ? (
                <div>
                  <label htmlFor="stream-url-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                    {form.type === 'live'
                      ? 'Live Channel URL (.m3u8, famelack.com/tv/...)'
                      : 'Stream URL (.m3u8, .mp4, .mkv, magnet:?, or .torrent)'}
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="stream-url-input"
                      type="text"
                      required
                      value={form.streamUrl}
                      onChange={(e) => setForm((p) => ({ ...p, streamUrl: e.target.value }))}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData('text').trim();
                        if (
                          /^magnet:\?xt=urn:btih:/i.test(pasted) ||
                          /\.torrent(\?|$)|attachment\.php/i.test(pasted) ||
                          /https?:\/\/(?:www\.)?famelack\.com\/tv\//i.test(pasted) ||
                          /(?:^|\/)(?:f|api\/files\/(?:stream|playlist|meta))\/[a-zA-Z0-9_-]{4,24}/i.test(pasted)
                        ) {
                          void handleAdminTorrentResolve(pasted);
                        }
                      }}
                      placeholder="https://..., t.me/..., tg://msg/..., or magnet:?xt=..."
                      className="flex-1 min-w-0 px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                    />
                    <button
                      type="button"
                      title="Pick video stored in Telegram Vault ($0 serverless)"
                      onClick={() => void openAdminTelegramVaultPicker('movie')}
                      className="min-h-10.5 px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-sky-300 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                      <Cloud className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Telegram Vault</span>
                    </button>
                    <label className="min-h-10.5 px-3 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer shrink-0">
                      {adminTorrentBusy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                      ) : (
                        <FileUp className="w-3.5 h-3.5 text-amber-400" />
                      )}
                      <span>.torrent</span>
                      <input
                        type="file"
                        accept=".torrent,application/x-bittorrent"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          const reader = new FileReader();
                          reader.onload = () => {
                            void handleAdminTorrentResolve('', String(reader.result || ''), file.name);
                          };
                          reader.readAsDataURL(file);
                        }}
                      />
                    </label>
                  </div>
                  {adminVaultOpen && adminVaultTarget === 'movie' && renderAdminTelegramVaultDrawer()}
                  <p className="mt-1.5 text-[11px] text-zinc-400">
                    Pick any ≤ 2 GB video directly via <span className="text-sky-300 font-medium">Telegram Vault</span> ($0 serverless), or paste direct <code className="text-zinc-300">.mp4/.m3u8</code> or <code className="text-zinc-300">t.me/...</code> links.
                  </p>
                </div>
              ) : (
                (() => {
                  const seasons =
                    form.seasons && form.seasons.length > 0 ? form.seasons : createDefaultSeasons();
                  const safeSeasonIdx = Math.min(activeSeasonIdx, seasons.length - 1);
                  const activeSeason = seasons[safeSeasonIdx];
                  return (
                    <div className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Layers className="w-4 h-4 text-amber-400 shrink-0" />
                          <span className="text-xs sm:text-sm font-semibold text-white">
                            Seasons &amp; Episodes
                          </span>
                          <span className="text-xs text-zinc-400 font-mono-tabular">
                            ({summarizeSeriesDuration(seasons)})
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={handleAddSeason}
                          className="min-h-9 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <Plus className="w-3.5 h-3.5 text-[#E50914]" />
                          Add Season
                        </button>
                      </div>

                      {/* Season Tabs */}
                      <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
                        {seasons.map((season, sIdx) => (
                          <button
                            key={season.seasonNumber}
                            type="button"
                            onClick={() => setActiveSeasonIdx(sIdx)}
                            className={`min-h-9.5 px-3 py-1.5 rounded-lg text-xs font-medium border whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                              sIdx === safeSeasonIdx
                                ? 'bg-[#E50914] border-[#E50914] text-white font-semibold'
                                : 'bg-zinc-900 border-zinc-800 text-zinc-300 hover:text-white'
                            }`}
                          >
                            {season.title.trim() || `Season ${season.seasonNumber}`} ({season.episodes.length})
                          </button>
                        ))}
                      </div>

                      {activeSeason && (
                        <div className="space-y-3 pt-1">
                          <div className="flex items-center gap-2">
                            <div className="flex-1">
                              <label
                                htmlFor={`season-title-${safeSeasonIdx}`}
                                className="block text-[11px] font-medium text-zinc-400 mb-1"
                              >
                                Season {activeSeason.seasonNumber} Name
                              </label>
                              <input
                                id={`season-title-${safeSeasonIdx}`}
                                type="text"
                                required
                                value={activeSeason.title}
                                onChange={(e) => handleSeasonTitleChange(safeSeasonIdx, e.target.value)}
                                placeholder={`Season ${activeSeason.seasonNumber}`}
                                className="w-full px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                              />
                            </div>
                            {seasons.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleRemoveSeason(safeSeasonIdx)}
                                aria-label={`Delete ${activeSeason.title}`}
                                className="mt-5 min-h-9.5 px-3 py-2 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-red-950/50 hover:border-red-800/70 text-xs text-zinc-300 hover:text-red-300 inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span className="hidden sm:inline">Remove Season</span>
                              </button>
                            )}
                          </div>

                          <div className="space-y-2.5">
                            {activeSeason.episodes.map((ep, epIdx) => (
                              <div
                                key={ep.id}
                                className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-3 space-y-2.5"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-amber-400 font-mono-tabular">
                                    Season {activeSeason.seasonNumber} · Episode {ep.episodeNumber}
                                  </span>
                                  {activeSeason.episodes.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={() => handleRemoveEpisode(safeSeasonIdx, epIdx)}
                                      aria-label={`Delete Episode ${ep.episodeNumber}`}
                                      className="p-1.5 rounded-md text-zinc-400 hover:text-red-400 hover:bg-zinc-800 cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                  <div className="sm:col-span-2">
                                    <label className="block text-[11px] text-zinc-400 mb-1">
                                      Episode Title
                                    </label>
                                    <input
                                      type="text"
                                      required
                                      value={ep.title}
                                      onChange={(e) =>
                                        handleEpisodeChange(safeSeasonIdx, epIdx, { title: e.target.value })
                                      }
                                      placeholder={`Episode ${ep.episodeNumber}`}
                                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                                    />
                                  </div>
                                  <div>
                                    <label className="block text-[11px] text-zinc-400 mb-1">
                                      Episode Duration
                                    </label>
                                    <input
                                      type="text"
                                      required
                                      value={ep.duration}
                                      onChange={(e) =>
                                        handleEpisodeChange(safeSeasonIdx, epIdx, { duration: e.target.value })
                                      }
                                      placeholder="42m"
                                      className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                                    />
                                  </div>
                                </div>

                                <div>
                                  <label className="block text-[11px] text-zinc-400 mb-1">
                                    Episode Stream URL (.m3u8, .mp4, Telegram Vault, or t.me link)
                                  </label>
                                  <div className="flex items-center gap-2">
                                    <input
                                      type="text"
                                      required
                                      value={ep.streamUrl}
                                      onChange={(e) =>
                                        handleEpisodeChange(safeSeasonIdx, epIdx, { streamUrl: e.target.value })
                                      }
                                      placeholder="https://..., t.me/..., /api/tg/stream/..., or pick Vault"
                                      className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs sm:text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                                    />
                                    <button
                                      type="button"
                                      title={`Pick Episode ${ep.episodeNumber} from Telegram Vault`}
                                      onClick={() =>
                                        void openAdminTelegramVaultPicker({
                                          seasonIdx: safeSeasonIdx,
                                          epIdx,
                                        })
                                      }
                                      className="min-h-9 px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-sky-300 inline-flex items-center gap-1 cursor-pointer shrink-0"
                                    >
                                      <Cloud className="w-3.5 h-3.5" />
                                      <span className="hidden sm:inline">Vault</span>
                                    </button>
                                  </div>
                                  {adminVaultOpen &&
                                    typeof adminVaultTarget === 'object' &&
                                    adminVaultTarget.seasonIdx === safeSeasonIdx &&
                                    adminVaultTarget.epIdx === epIdx &&
                                    renderAdminTelegramVaultDrawer()}
                                </div>
                              </div>
                            ))}
                          </div>

                          <button
                            type="button"
                            onClick={() => handleAddEpisode(safeSeasonIdx)}
                            className="w-full min-h-10.5 py-2 px-3 rounded-lg border border-dashed border-zinc-700 hover:border-zinc-500 bg-zinc-900/40 hover:bg-zinc-900 text-xs font-medium text-zinc-200 inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5 text-[#E50914]" />
                            Add Episode to {activeSeason.title.trim() || `Season ${activeSeason.seasonNumber}`}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })()
              )}

              <div>
                <label htmlFor="description-input" className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Synopsis
                </label>
                <textarea
                  id="description-input"
                  required
                  rows={3}
                  value={form.description}
                  onChange={(e) => {
                    markAdminFieldTouched('description');
                    setForm((p) => ({ ...p, description: e.target.value }));
                  }}
                  placeholder="Write a concise editorial synopsis..."
                  className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-950 border border-zinc-800 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                />
              </div>
            </div>

            <div className="space-y-4">
              <div>
                <span className="block text-xs font-medium text-zinc-300 mb-1.5">
                  Thumbnail (16:9)
                </span>
                <label
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file) void handleFileUpload(file);
                  }}
                  className={`block aspect-video rounded-xl border-2 border-dashed overflow-hidden cursor-pointer transition-colors relative ${
                    dragActive
                      ? 'border-[#E50914] bg-[#E50914]/10'
                      : 'border-zinc-700 bg-zinc-950 hover:border-zinc-500'
                  }`}
                >
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="sr-only"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void handleFileUpload(file);
                    }}
                  />
                  {form.thumbnailUrl ? (
                    <MediaThumbnail
                      src={form.thumbnailUrl}
                      alt="Thumbnail preview"
                      title={form.title || 'Preview'}
                      year={form.year}
                      mediaType={form.type}
                      language={form.language}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center p-4 text-center space-y-2">
                      <ImagePlus className="w-7 h-7 text-zinc-500" />
                      <p className="text-xs font-medium text-zinc-300">
                        {uploadingThumb ? 'Uploading image...' : 'Drag & drop PNG/JPG/WebP or tap to upload'}
                      </p>
                    </div>
                  )}
                </label>
              </div>

              <div>
                <label htmlFor="thumb-url-input" className="block text-xs font-medium text-zinc-400 mb-1">
                  Or paste Thumbnail URL
                </label>
                <input
                  id="thumb-url-input"
                  type="text"
                  value={form.thumbnailUrl}
                  onChange={(e) => {
                    markAdminFieldTouched('thumbnailUrl');
                    setForm((p) => ({ ...p, thumbnailUrl: e.target.value }));
                  }}
                  placeholder="/uploads/... or https://..."
                  className="w-full px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                />
              </div>

              <label className="flex items-center gap-2.5 p-3 rounded-lg border border-zinc-800 bg-zinc-950 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.featured}
                  onChange={(e) => setForm((p) => ({ ...p, featured: e.target.checked }))}
                  className="w-4 h-4 accent-[#E50914]"
                />
                <span className="text-xs font-medium text-zinc-200">
                  Feature in rotating Hero Banner
                </span>
              </label>

              <button
                type="submit"
                disabled={submitting || uploadingThumb}
                className="w-full py-3 px-4 rounded-lg bg-[#E50914] hover:bg-[#c80812] disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <Upload className="w-4 h-4" />
                {submitting ? 'Publishing...' : editingId ? 'Save Changes' : 'Upload to Catalog'}
              </button>
            </div>
          </form>
        </section>

        {/* Content Catalog Management Table */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 overflow-hidden">
          <div className="p-5 sm:p-6 border-b border-zinc-800 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="font-display text-lg font-bold text-white">
                  Catalog Library ({items.length})
                </h2>
                {items.length > 0 && (
                  <button
                    type="button"
                    disabled={bulkDeleteBusy}
                    onClick={() =>
                      setConfirmBulkAction((prev) => (prev === 'all' ? null : 'all'))
                    }
                    className="min-h-8.5 px-3 py-1.5 rounded-lg bg-red-950/60 hover:bg-red-900/70 disabled:opacity-50 border border-red-800/70 text-xs font-semibold text-red-200 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete All Movies &amp; Series ({items.length})
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2.5 w-full lg:w-auto min-w-0">
              <div className="relative w-full sm:w-auto min-w-0">
                <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={tableSearch}
                  onChange={(e) => setTableSearch(e.target.value)}
                  placeholder="Search catalog..."
                  className="w-full sm:w-48 pl-9 pr-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
                />
              </div>

              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as 'all' | 'movie' | 'series')}
                aria-label="Filter by type"
                className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-200"
              >
                <option value="all">All Types</option>
                <option value="movie">Movies</option>
                <option value="series">Series</option>
              </select>

              <select
                value={yearFilter}
                onChange={(e) => setYearFilter(e.target.value)}
                aria-label="Filter by year"
                className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-200"
              >
                <option value="all">All Years</option>
                {availableYears.map((y) => (
                  <option key={y} value={String(y)}>
                    {y}
                  </option>
                ))}
              </select>

              <select
                value={genreFilter}
                onChange={(e) => setGenreFilter(e.target.value)}
                aria-label="Filter by genre"
                className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-200"
              >
                <option value="all">All Genres</option>
                {availableFilterGenres.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>

              <select
                value={industryFilter}
                onChange={(e) => setIndustryFilter(e.target.value)}
                aria-label="Filter by industry"
                className="px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-zinc-200"
              >
                <option value="all">All Industries</option>
                {availableIndustries.map((ind) => (
                  <option key={ind} value={ind}>
                    {ind}
                  </option>
                ))}
              </select>
            </div>
            </div>

            {/* Multi-Select Action Bar */}
            {(filteredRows.length > 0 || validSelectedIds.length > 0) && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/70 px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={filteredRows.length === 0 || bulkDeleteBusy}
                    onClick={toggleSelectAllFiltered}
                    className="min-h-8 px-3 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-xs font-medium text-zinc-200 cursor-pointer"
                  >
                    {allFilteredSelected
                      ? `Unselect Filtered (${filteredRows.length})`
                      : `Select Filtered (${filteredRows.length})`}
                  </button>
                  {validSelectedIds.length > 0 && (
                    <>
                      <span className="text-xs font-semibold text-amber-300 font-mono-tabular">
                        {validSelectedIds.length} selected
                      </span>
                      <button
                        type="button"
                        disabled={bulkDeleteBusy}
                        onClick={() => {
                          setSelectedIds([]);
                          setConfirmBulkAction(null);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs text-zinc-400 hover:text-white cursor-pointer"
                      >
                        Clear
                      </button>
                    </>
                  )}
                </div>

                {validSelectedIds.length > 0 && confirmBulkAction !== 'selected' && (
                  <button
                    type="button"
                    disabled={bulkDeleteBusy}
                    onClick={() => setConfirmBulkAction('selected')}
                    className="min-h-8.5 px-3.5 py-1.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete Selected ({validSelectedIds.length})
                  </button>
                )}
              </div>
            )}

            {/* 2-Step Confirmation Banner for Bulk Delete / Delete All */}
            {confirmBulkAction && (
              <div className="rounded-xl border border-red-500/45 bg-red-950/35 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <p className="text-red-100 font-medium">
                  {confirmBulkAction === 'all'
                    ? `Permanently delete ALL ${items.length} movies & series from Telegram Storage & all users?`
                    : `Permanently delete ${validSelectedIds.length} selected ${
                        validSelectedIds.length === 1 ? 'title' : 'titles'
                      } from Telegram Storage & all users?`}
                </p>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={bulkDeleteBusy}
                    onClick={() => setConfirmBulkAction(null)}
                    className="px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 font-medium cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={bulkDeleteBusy}
                    onClick={() =>
                      void (confirmBulkAction === 'all'
                        ? handleDeleteAllCatalog()
                        : handleBulkDeleteSelected())
                    }
                    className="px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {bulkDeleteBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    {confirmBulkAction === 'all'
                      ? `Yes, Delete All (${items.length})`
                      : `Confirm Delete (${validSelectedIds.length})`}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-800 text-xs font-medium text-zinc-400">
                  <th className="py-3.5 pl-5 pr-2 w-10">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      disabled={filteredRows.length === 0 || bulkDeleteBusy}
                      onChange={toggleSelectAllFiltered}
                      aria-label="Select all filtered titles"
                      className="w-4 h-4 accent-[#E50914] cursor-pointer rounded"
                    />
                  </th>
                  <th className="py-3.5 px-4">Title</th>
                  <th className="py-3.5 px-3">Type</th>
                  <th className="py-3.5 px-3 text-right">Year</th>
                  <th className="py-3.5 px-3 text-right">IMDb</th>
                  <th className="py-3.5 px-3 text-right">Views</th>
                  <th className="py-3.5 px-3 text-right">Today</th>
                  <th className="py-3.5 px-3 text-center">Hero</th>
                  <th className="py-3.5 px-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70 text-sm">
                {filteredRows.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-12 text-center text-sm text-zinc-400">
                      <Film className="w-6 h-6 text-zinc-600 mx-auto mb-2" />
                      {items.length === 0
                        ? 'No titles published yet. Upload your first movie or series above.'
                        : 'No titles match the current filters.'}
                    </td>
                  </tr>
                ) : (
                  filteredRows.map((item) => {
                    const isChecked = selectedSet.has(item.id);
                    return (
                      <tr
                        key={item.id}
                        className={`transition-colors ${
                          isChecked ? 'bg-[#E50914]/10 hover:bg-[#E50914]/15' : 'hover:bg-zinc-900/70'
                        }`}
                      >
                        <td className="py-3 pl-5 pr-2 w-10">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            disabled={bulkDeleteBusy}
                            onChange={() => toggleSelectOne(item.id)}
                            aria-label={`Select ${item.title}`}
                            className="w-4 h-4 accent-[#E50914] cursor-pointer rounded"
                          />
                        </td>
                        <td className="py-3 px-4">
                        <div className="flex items-center gap-3 min-w-50">
                          <div className="w-16 aspect-video rounded overflow-hidden bg-zinc-950 border border-zinc-800 shrink-0">
                            <MediaThumbnail
                              src={item.thumbnailUrl}
                              alt={item.title}
                              title={item.title}
                              year={item.year}
                              mediaType={item.type}
                              language={item.language}
                              variant="compact"
                            />
                          </div>
                          <div className="min-w-0">
                            <p className="font-medium text-zinc-100 truncate">{item.title}</p>
                            <p className="text-xs text-zinc-400 truncate">
                              {item.industry} · {item.genre.slice(0, 2).join(' · ')}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-3 text-xs">
                        <span
                          className={`font-semibold ${
                            item.type === 'series' ? 'text-amber-400' : 'text-zinc-200'
                          }`}
                        >
                          {item.type === 'series' ? 'Series' : 'Movie'}
                        </span>
                        <span className="block text-[11px] text-zinc-400 whitespace-nowrap">
                          {item.type === 'series'
                            ? summarizeSeriesDuration(item.seasons)
                            : item.duration}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-xs text-right font-mono-tabular text-zinc-300">
                        {item.year}
                      </td>
                      <td className="py-3 px-3 text-xs text-right font-mono-tabular text-amber-400">
                        <span className="inline-flex items-center gap-1">
                          <Star className="w-3 h-3 fill-amber-400" />
                          {item.imdb.toFixed(1)}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-xs text-right font-mono-tabular text-zinc-300">
                        {item.views.toLocaleString()}
                      </td>
                      <td className="py-3 px-3 text-xs text-right font-mono-tabular text-zinc-300">
                        {item.dailyViews.toLocaleString()}
                      </td>
                      <td className="py-3 px-3 text-center">
                        <button
                          type="button"
                          onClick={() => void toggleFeatured(item)}
                          title={item.featured ? 'Remove from Hero Banner' : 'Feature in Hero Banner'}
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors cursor-pointer ${
                            item.featured
                              ? 'bg-[#E50914]/15 border-[#E50914]/40 text-[#E50914]'
                              : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {item.featured ? (
                            <>
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Featured
                            </>
                          ) : (
                            <>
                              <Sparkles className="w-3.5 h-3.5" />
                              Feature
                            </>
                          )}
                        </button>
                      </td>
                      <td className="py-3 px-5 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onNavigate(`/watch/${item.id}`)}
                            aria-label={`Preview ${item.title}`}
                            className="p-2 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
                          >
                            <ExternalLink className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => startEdit(item)}
                            aria-label={`Edit ${item.title}`}
                            className="p-2 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          {confirmDeleteId === item.id ? (
                            <button
                              type="button"
                              onClick={() => void handleDelete(item)}
                              className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold cursor-pointer"
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(item.id)}
                              aria-label={`Delete ${item.title}`}
                              className="p-2 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-red-400 cursor-pointer"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </main>
  );
}

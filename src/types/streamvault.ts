export type ContentType = 'movie' | 'series' | 'live';

export type StreamQuality = 'SD' | 'HD' | 'FHD' | '4K';

export type PrintType = 'HD' | 'HQ';

export type PlaybackMode = 'ask' | 'browser' | 'vlc';

export interface SeriesEpisode {
  id: string;
  episodeNumber: number;
  title: string;
  duration: string;
  streamUrl: string;
}

export interface SeriesSeason {
  seasonNumber: number;
  title: string;
  episodes: SeriesEpisode[];
}

export interface StreamAudioTrack {
  trackNumber: number;
  language: string;
  label: string;
  codec?: string;
  isDefault?: boolean;
  browserPlayable?: boolean;
}

export type StreamProbeResult =
  | {
      kind: 'hls';
      directUrl?: string;
      proxyUrl: string;
      extractedFromHtml?: boolean;
      audioTracks?: StreamAudioTrack[];
    }
  | {
      kind: 'video';
      directUrl?: string;
      proxyUrl: string;
      extractedFromHtml?: boolean;
      audioTracks?: StreamAudioTrack[];
    }
  | { kind: 'embed'; embedUrl: string; directUrl?: string }
  | { kind: 'webpage'; pageUrl: string; directUrl?: string }
  | {
      kind: 'torrent_buffering';
      progress: number;
      infoHash?: string;
      fileIdx?: number;
      targetName?: string;
      numPeers?: number;
      downloadSpeed?: number;
      message?: string;
      directUrl?: string;
    }
  | {
      kind: 'torrent_engine_unconfigured';
      magnetUri: string;
      infoHash?: string;
      message?: string;
      directUrl?: string;
    };

export interface TelegramVaultVideoItem {
  messageId: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  dateMs: number;
  tgUrl: string;
  streamUrl: string;
  caption?: string;
}

export interface TorrentEngineStatus {
  configured: boolean;
  healthy: boolean;
  url: string;
  source: 'env' | 'kv' | 'none';
  activeTorrents?: number;
  diskUsedBytes?: number;
  maxCacheBytes?: number;
  error?: string;
}

export interface BackupStreamSource {
  id: string;
  streamUrl: string;
  sourceMagnet?: string;
  quality?: StreamQuality;
  sizeBytes?: number;
  addedByName?: string;
  addedAtMs: number;
}

export interface ContentItem {
  id: string;
  title: string;
  type: ContentType;
  year: number;
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  collections?: string[];
  description: string;
  thumbnailUrl: string;
  streamUrl: string;
  seasons?: SeriesSeason[];
  featured: boolean;
  quality?: StreamQuality;
  printType?: PrintType;
  privateOnly?: boolean;
  sizeBytes?: number;
  sourceMagnet?: string;
  backupSources?: BackupStreamSource[];
  views: number;
  weeklyViews: number;
  dailyViews: number;
  lastViewedAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  createdBy: string;
  uploadSource?: 'admin' | 'community';
  uploadedByUid?: string;
  uploadedByName?: string;
}

export interface AutoMetadataCandidate {
  id: string;
  title: string;
  year: number;
  type: ContentType;
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  collections?: string[];
  description: string;
  thumbnailUrl: string;
  thumbnailAspect: '16:9' | 'portrait' | 'generated';
  country?: string;
  cast?: string[];
  director?: string;
  source: 'cinemeta' | 'tvmaze' | 'wikipedia';
}

export interface AutoMetadataSuggestion {
  title: string;
  year: number;
  type: ContentType;
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  collections?: string[];
  description: string;
  thumbnailUrl: string;
  thumbnailAspect?: '16:9' | 'portrait' | 'generated';
  quality?: StreamQuality | null;
  qualitySource?: 'url' | 'hls' | 'header' | 'torrent' | null;
  printType?: PrintType | 'unknown';
  printLabel?: string | null;
  sizeBytes?: number;
  matchConfidence?: 'verified' | 'partial' | 'none';
  matchedSource?: 'cinemeta' | 'tvmaze' | 'wikipedia' | 'fallback';
  country?: string;
  cast?: string[];
  director?: string;
  candidates?: AutoMetadataCandidate[];
}

export interface UserPublishInput {
  title: string;
  type: ContentType;
  year: number;
  streamUrl: string;
  folderId?: string | null;
  language?: string;
  quality?: StreamQuality;
  sizeBytes?: number;
  sourceMagnet?: string;
  thumbnailUrl?: string;
  description?: string;
  imdb?: number;
  duration?: string;
  genre?: string[];
  industry?: string;
  collections?: string[];
  printType?: PrintType;
  seasons?: SeriesSeason[];
}

export interface UserPublishResponse {
  status: 'created' | 'upgraded' | 'deduplicated' | 'skipped_lower_quality' | 'saved_private_hq';
  item: ContentItem;
  storageItemIds: string[];
  fileSystem?: UserPrivateFileSystem;
  persistedToCloud: boolean;
  message: string;
}

export interface ContentFormInput {
  title: string;
  type: ContentType;
  year: number;
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  collections?: string[];
  description: string;
  thumbnailUrl: string;
  streamUrl: string;
  seasons?: SeriesSeason[];
  featured: boolean;
}

export interface UserPrivateFolder {
  id: string;
  name: string;
  parentId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface UserPrivateFileEntry {
  id: string;
  contentId: string;
  folderId: string | null;
  customName?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface UserPrivateFileSystem {
  folders: UserPrivateFolder[];
  files: UserPrivateFileEntry[];
}

export interface UserProfile {
  uid: string;
  name: string;
  email: string;
  photoUrl: string;
  role: 'user' | 'admin';
  watchlist: string[];
  storageItemIds?: string[];
  storageQuotaPb?: number;
  fileSystem?: UserPrivateFileSystem;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WatchProgress {
  contentId: string;
  title: string;
  thumbnailUrl: string;
  position: number;
  durationSec: number;
  watchedAtMs: number;
}

export interface OrganizedCatalog {
  featured: ContentItem[];
  latestUploads: ContentItem[];
  top10Today: ContentItem[];
  weeklyTop10: ContentItem[];
  imdbTopRated: ContentItem[];
  byIndustry: Array<{ industry: string; items: ContentItem[] }>;
  byYear: Array<{ year: number; label: string; items: ContentItem[] }>;
  byGenre: Array<{ genre: string; items: ContentItem[] }>;
}

export interface AuthUser {
  uid: string;
  email: string;
  displayName: string;
  photoURL: string;
  emailVerified: boolean;
}

export interface TelegramStorageStatus {
  apiConfigured?: boolean;
  backendReachable: boolean;
  configured: boolean;
  connected: boolean;
  mode?: 'bot-api' | 'mtproto' | 'unconfigured';
  sessionRevoked?: boolean;
  botConfigured?: boolean;
  sessionPersistedInEnv?: boolean;
  target_chat?: string;
  catalogSynced?: boolean;
  lastTelegramError?: string | null;
  totalUsersCount?: number;
  user?: {
    id: number;
    first_name: string;
    last_name?: string;
    phone?: string;
    username?: string;
  } | null;
}

import { nativeTorrentEngine } from './nativeTorrentEngine.js';

export interface TorrentEngineConfig {
  url: string;
  secret?: string;
}

export interface TorrentEngineStatusSummary {
  configured: boolean;
  healthy: boolean;
  isBuiltIn?: boolean;
  url: string;
  source: 'built-in' | 'env' | 'kv' | 'none';
  activeTorrents?: number;
  diskUsedBytes?: number;
  maxCacheBytes?: number;
  telegramBridgeReady?: boolean;
  archivedCount?: number;
  error?: string;
}

export interface TorrentResolveResult {
  status: 'ready' | 'downloading' | 'unconfigured' | 'error';
  streamUrl?: string;
  downloadUrl?: string;
  fileName?: string;
  sizeBytes?: number;
  infoHash?: string;
  fileIdx?: number;
  progress?: number;
  downloadSpeed?: number;
  numPeers?: number;
  message?: string;
}

export interface TorrentEngineKvAdapter {
  isReady: () => boolean;
  kvGet: <T>(key: string) => Promise<{ data: T | null; error?: string }>;
  kvPut: (key: string, data: unknown) => Promise<unknown>;
}

const ENGINE_KV_KEY = 'streamvault_torrent_engine';

export function normalizeEngineBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Torrent Engine URL must use http:// or https://');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function extractInfoHashFromMagnet(magnetUri: string): string | null {
  const m = magnetUri.match(/xt=urn:btih:([a-fA-F0-9]{40}|[A-Z2-7]{32})/i);
  if (!m) return null;
  const raw = m[1];
  if (/^[a-fA-F0-9]{40}$/.test(raw)) return raw.toLowerCase();
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of raw.toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes).toString('hex').toLowerCase();
}

class CustomTorrentEngineClient {
  private kv: TorrentEngineKvAdapter;
  private cachedConfig: TorrentEngineConfig | null = null;
  private lastKvTryAt = 0;

  constructor(kv: TorrentEngineKvAdapter) {
    this.kv = kv;
  }

  private async resolveConfig(): Promise<{
    url: string;
    secret: string;
    source: 'env' | 'kv' | 'none';
  }> {
    if (this.cachedConfig?.url) {
      return {
        url: this.cachedConfig.url,
        secret: this.cachedConfig.secret || '',
        source: 'kv',
      };
    }

    if (this.kv.isReady() && Date.now() - this.lastKvTryAt > 2000) {
      this.lastKvTryAt = Date.now();
      try {
        const res = await this.kv.kvGet<TorrentEngineConfig>(ENGINE_KV_KEY);
        if (res.error) {
          this.lastKvTryAt = 0;
        } else if (res.data?.url) {
          this.cachedConfig = {
            url: normalizeEngineBaseUrl(res.data.url),
            secret: res.data.secret || '',
          };
          return {
            url: this.cachedConfig.url,
            secret: this.cachedConfig.secret || '',
            source: 'kv',
          };
        }
      } catch {
        this.lastKvTryAt = 0;
      }
    }

    const envUrl = (process.env.TORRENT_ENGINE_URL || '').trim();
    const envSecret = (process.env.TORRENT_ENGINE_SECRET || '').trim();
    if (envUrl) {
      try {
        return {
          url: normalizeEngineBaseUrl(envUrl),
          secret: envSecret,
          source: 'env',
        };
      } catch {
        // Ignore malformed env URL
      }
    }

    return { url: '', secret: '', source: 'none' };
  }

  public async setConfig(rawUrl: string, secret = ''): Promise<TorrentEngineStatusSummary> {
    const cleanUrl = normalizeEngineBaseUrl(rawUrl);
    if (!cleanUrl) {
      throw new Error('Provide a valid Torrent Engine URL (e.g. https://engine.yourdomain.com).');
    }
    const cleanSecret = secret.trim();
    this.cachedConfig = { url: cleanUrl, secret: cleanSecret || undefined };
    this.lastKvTryAt = Date.now();
    if (this.kv.isReady()) {
      await this.kv.kvPut(ENGINE_KV_KEY, this.cachedConfig).catch(() => undefined);
    }
    return this.getStatus();
  }

  public async clearConfig(): Promise<void> {
    this.cachedConfig = null;
    this.lastKvTryAt = Date.now();
    if (this.kv.isReady()) {
      await this.kv.kvPut(ENGINE_KV_KEY, null).catch(() => undefined);
    }
  }

  public async getSecret(): Promise<string> {
    const cfg = await this.resolveConfig();
    return cfg.secret;
  }

  public async syncTelegramCredentials(params: {
    apiId: number;
    apiHash: string;
    sessionString: string;
    targetChat: string;
    callbackUrl?: string;
  }): Promise<{ ok: boolean; telegramBridgeReady?: boolean; error?: string }> {
    const cfg = await this.resolveConfig();
    if (!cfg.url) return { ok: false, error: 'Torrent Engine URL not configured' };
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cfg.secret) headers['X-Torrent-Engine-Secret'] = cfg.secret;
      const res = await fetch(`${cfg.url}/api/config/telegram`, {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(6000),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        telegramBridgeReady?: boolean;
        error?: string;
      };
      if (!res.ok) {
        return { ok: false, error: data.error || `HTTP ${res.status}` };
      }
      return { ok: Boolean(data.ok), telegramBridgeReady: Boolean(data.telegramBridgeReady) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Sync failed' };
    }
  }

  public async getStatus(): Promise<TorrentEngineStatusSummary> {
    const cfg = await this.resolveConfig();
    if (!cfg.url) {
      if (await nativeTorrentEngine.isAvailable()) {
        const stats = nativeTorrentEngine.getHealthStats();
        return {
          configured: true,
          healthy: true,
          isBuiltIn: true,
          url: 'built-in://streamvault-webtorrent',
          source: 'built-in',
          activeTorrents: stats.activeTorrents,
          diskUsedBytes: stats.diskUsedBytes,
          maxCacheBytes: stats.maxCacheBytes,
        };
      }
      return {
        configured: false,
        healthy: false,
        url: '',
        source: 'none',
      };
    }

    try {
      const res = await fetch(`${cfg.url}/health`, {
        headers: cfg.secret ? { 'X-Torrent-Engine-Secret': cfg.secret } : undefined,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        return {
          configured: true,
          healthy: false,
          url: cfg.url,
          source: cfg.source,
          error: `Engine returned HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as {
        ok?: boolean;
        activeTorrents?: number;
        diskUsedBytes?: number;
        maxCacheBytes?: number;
        telegramBridgeReady?: boolean;
        archivedCount?: number;
      };
      return {
        configured: true,
        healthy: Boolean(data.ok),
        url: cfg.url,
        source: cfg.source,
        activeTorrents: data.activeTorrents ?? 0,
        diskUsedBytes: data.diskUsedBytes ?? 0,
        maxCacheBytes: data.maxCacheBytes,
        telegramBridgeReady: Boolean(data.telegramBridgeReady),
        archivedCount: data.archivedCount ?? 0,
      };
    } catch (err) {
      return {
        configured: true,
        healthy: false,
        url: cfg.url,
        source: cfg.source,
        error: err instanceof Error ? err.message : 'Unable to reach Torrent Engine',
      };
    }
  }

  private toAbsoluteUrl(baseUrl: string, maybeRelative: string | undefined): string | undefined {
    if (!maybeRelative) return undefined;
    if (/^https?:\/\//i.test(maybeRelative)) return maybeRelative;
    return `${baseUrl}${maybeRelative.startsWith('/') ? '' : '/'}${maybeRelative}`;
  }

  public async resolveTorrentToStream(params: {
    magnetUri: string;
    torrentBuffer?: Buffer;
    targetName?: string;
    waitMs?: number;
    callbackUrl?: string;
  }): Promise<TorrentResolveResult> {
    const cfg = await this.resolveConfig();
    if (!cfg.url) {
      if (!nativeTorrentEngine.isServerlessBlocked()) {
        return nativeTorrentEngine.resolveTorrentToStream({
          magnetUri: params.magnetUri,
          torrentBuffer: params.torrentBuffer,
          targetName: params.targetName,
          waitMs: params.waitMs,
        });
      }
      return {
        status: 'unconfigured',
        infoHash: extractInfoHashFromMagnet(params.magnetUri) || undefined,
        message:
          'Vercel Serverless cannot hold BitTorrent P2P sockets open. Deploy StreamVault using the included Dockerfile / Node runtime (Built-in BitTorrent Engine, zero setup) or set TORRENT_ENGINE_URL.',
      };
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (cfg.secret) headers['X-Torrent-Engine-Secret'] = cfg.secret;

      const res = await fetch(`${cfg.url}/api/torrent/add`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          magnetUri: params.magnetUri,
          torrentBase64: params.torrentBuffer ? params.torrentBuffer.toString('base64') : undefined,
          targetName: params.targetName,
          waitMs: params.waitMs ?? 7000,
          callbackUrl: params.callbackUrl,
        }),
        signal: AbortSignal.timeout((params.waitMs ?? 7000) + 4000),
      });

      const data = (await res.json()) as {
        status?: 'ready' | 'downloading' | 'error';
        infoHash?: string;
        fileIdx?: number;
        fileName?: string;
        sizeBytes?: number;
        progress?: number;
        downloadSpeed?: number;
        numPeers?: number;
        streamPath?: string;
        downloadPath?: string;
        message?: string;
        error?: string;
      };

      if (!res.ok || data.status === 'error') {
        return {
          status: 'error',
          message: data.error || data.message || `Torrent Engine error (HTTP ${res.status}).`,
        };
      }

      if (data.status === 'ready' && data.streamPath) {
        return {
          status: 'ready',
          infoHash: data.infoHash,
          fileIdx: data.fileIdx,
          fileName: data.fileName,
          sizeBytes: data.sizeBytes,
          progress: data.progress,
          downloadSpeed: data.downloadSpeed,
          numPeers: data.numPeers,
          streamUrl: this.toAbsoluteUrl(cfg.url, data.streamPath),
          downloadUrl: this.toAbsoluteUrl(cfg.url, data.downloadPath || data.streamPath),
        };
      }

      return {
        status: 'downloading',
        infoHash: data.infoHash || extractInfoHashFromMagnet(params.magnetUri) || undefined,
        fileIdx: data.fileIdx,
        progress: data.progress ?? 0,
        downloadSpeed: data.downloadSpeed ?? 0,
        numPeers: data.numPeers ?? 0,
        message:
          data.message ||
          `Connecting to peers in your Torrent Engine (${data.numPeers ?? 0} peers)...`,
      };
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message : 'Unable to reach Custom Torrent Engine.',
      };
    }
  }

  public async checkTorrentProgress(params: {
    infoHash?: string;
    fileIdx?: number;
    magnetUri?: string;
    targetName?: string;
  }): Promise<TorrentResolveResult> {
    const cfg = await this.resolveConfig();
    if (!cfg.url) {
      if (!nativeTorrentEngine.isServerlessBlocked()) {
        return nativeTorrentEngine.checkTorrentProgress(params);
      }
      return {
        status: 'unconfigured',
        message:
          'Vercel Serverless cannot hold BitTorrent P2P sockets open. Deploy via the included Dockerfile / Node runtime or set TORRENT_ENGINE_URL.',
      };
    }

    const hash = params.infoHash || (params.magnetUri ? extractInfoHashFromMagnet(params.magnetUri) : null);
    if (!hash) {
      if (params.magnetUri) {
        return this.resolveTorrentToStream({
          magnetUri: params.magnetUri,
          targetName: params.targetName,
          waitMs: 5000,
        });
      }
      return { status: 'error', message: 'Missing torrent infoHash.' };
    }

    try {
      const qs = new URLSearchParams({ infoHash: hash });
      if (typeof params.fileIdx === 'number') qs.set('fileIdx', String(params.fileIdx));
      const res = await fetch(`${cfg.url}/api/torrent/status?${qs.toString()}`, {
        headers: cfg.secret ? { 'X-Torrent-Engine-Secret': cfg.secret } : undefined,
        signal: AbortSignal.timeout(6000),
      });

      if (res.status === 404 && params.magnetUri) {
        // Engine restarted or evicted — re-enqueue automatically
        return this.resolveTorrentToStream({
          magnetUri: params.magnetUri,
          targetName: params.targetName,
          waitMs: 6000,
        });
      }

      const data = (await res.json()) as {
        status?: 'ready' | 'downloading' | 'error';
        infoHash?: string;
        fileIdx?: number;
        fileName?: string;
        sizeBytes?: number;
        progress?: number;
        downloadSpeed?: number;
        numPeers?: number;
        streamPath?: string;
        downloadPath?: string;
        message?: string;
        error?: string;
      };

      if (!res.ok || data.status === 'error') {
        return {
          status: 'error',
          message: data.error || data.message || `Torrent Engine error (HTTP ${res.status}).`,
        };
      }

      if (data.status === 'ready' && data.streamPath) {
        return {
          status: 'ready',
          infoHash: data.infoHash,
          fileIdx: data.fileIdx,
          fileName: data.fileName,
          sizeBytes: data.sizeBytes,
          progress: data.progress,
          downloadSpeed: data.downloadSpeed,
          numPeers: data.numPeers,
          streamUrl: this.toAbsoluteUrl(cfg.url, data.streamPath),
          downloadUrl: this.toAbsoluteUrl(cfg.url, data.downloadPath || data.streamPath),
        };
      }

      return {
        status: 'downloading',
        infoHash: data.infoHash || hash,
        fileIdx: data.fileIdx,
        progress: data.progress ?? 0,
        downloadSpeed: data.downloadSpeed ?? 0,
        numPeers: data.numPeers ?? 0,
        message: data.message || 'Buffering torrent metadata & initial pieces...',
      };
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message : 'Unable to query Torrent Engine status.',
      };
    }
  }
}

export { CustomTorrentEngineClient };

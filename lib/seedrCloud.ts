import { normalizeTitleForMatch } from './communityMetadata.js';

export interface SeedrTokenState {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs: number;
  email?: string;
}

export interface SeedrStatusSummary {
  connected: boolean;
  accountLabel?: string;
  spaceMaxBytes?: number;
  spaceUsedBytes?: number;
  error?: string;
}

export interface SeedrResolveResult {
  status: 'ready' | 'downloading' | 'unconfigured' | 'error';
  streamUrl?: string;
  fileName?: string;
  sizeBytes?: number;
  folderId?: number;
  torrentId?: number;
  progress?: number;
  message?: string;
}

interface SeedrFolderResponse {
  result?: boolean;
  error?: string;
  space_max?: number;
  space_used?: number;
  torrents?: Array<{
    id?: number;
    name?: string;
    size?: number;
    progress?: number | string;
    download_rate?: number;
    folder?: string;
    warnings?: string;
  }>;
  folders?: Array<{
    id?: number;
    name?: string;
    size?: number;
    last_update?: string;
  }>;
  files?: Array<{
    folder_file_id?: number;
    name?: string;
    size?: number;
    play_video?: boolean;
  }>;
}

const VIDEO_EXT_RE = /\.(mkv|mp4|webm|avi|mov|m4v|ts|m2ts)$/i;
const SEEDR_CLIENT_ID = 'seedr_xbmc';
const SEEDR_KV_KEY = 'streamvault_seedr_auth';

export interface SeedrKvStore {
  isReady(): boolean;
  kvGet<T>(key: string): Promise<{ data: T | null; error?: string }>;
  kvPut<T>(key: string, payload: T): Promise<unknown>;
}

export class SeedrCloudClient {
  private kv: SeedrKvStore;
  private cachedToken: SeedrTokenState | null = null;
  private lastKvTryAt = 0;

  constructor(kv: SeedrKvStore) {
    this.kv = kv;
  }

  private async loadToken(): Promise<SeedrTokenState | null> {
    if (this.cachedToken && (this.cachedToken.accessToken || this.cachedToken.refreshToken)) {
      return this.cachedToken;
    }
    if (this.kv.isReady() && Date.now() - this.lastKvTryAt > 2000) {
      this.lastKvTryAt = Date.now();
      try {
        const res = await this.kv.kvGet<SeedrTokenState>(SEEDR_KV_KEY);
        if (res.error) {
          this.lastKvTryAt = 0; // Retry next request on transient KV failure
        } else if (res.data && (typeof res.data.accessToken === 'string' || typeof res.data.refreshToken === 'string')) {
          this.cachedToken = res.data;
          return this.cachedToken;
        }
      } catch {
        this.lastKvTryAt = 0;
      }
    }

    const envRefresh = (process.env.SEEDR_REFRESH_TOKEN || '').trim();
    if (envRefresh) {
      this.cachedToken = { accessToken: '', refreshToken: envRefresh, expiresAtMs: 0 };
      return this.cachedToken;
    }
    return null;
  }

  private async saveToken(token: SeedrTokenState): Promise<void> {
    this.cachedToken = token;
    this.lastKvTryAt = Date.now();
    if (this.kv.isReady()) {
      await this.kv.kvPut(SEEDR_KV_KEY, token).catch(() => undefined);
    }
  }

  public async clearAuth(): Promise<void> {
    this.cachedToken = null;
    this.lastKvTryAt = Date.now();
    if (this.kv.isReady()) {
      await this.kv.kvPut(SEEDR_KV_KEY, null).catch(() => undefined);
    }
  }

  private async refreshAccessToken(token: SeedrTokenState): Promise<SeedrTokenState> {
    if (token.refreshToken) {
      const resp = await fetch('https://www.seedr.cc/oauth_test/token.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: token.refreshToken,
          client_id: SEEDR_CLIENT_ID,
        }),
        signal: AbortSignal.timeout(8000),
      });
      const json = (await resp.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
      };
      if (resp.ok && json.access_token) {
        const next: SeedrTokenState = {
          accessToken: json.access_token,
          refreshToken: json.refresh_token || token.refreshToken,
          expiresAtMs: Date.now() + Math.max(300, Number(json.expires_in || 3600) - 60) * 1000,
          email: token.email,
        };
        await this.saveToken(next);
        return next;
      }
    }

    const envEmail = (process.env.SEEDR_EMAIL || '').trim();
    const envPass = (process.env.SEEDR_PASSWORD || '').trim();
    if (envEmail && envPass) {
      return this.loginWithPassword(envEmail, envPass);
    }

    throw new Error('Seedr session expired. Re-link Seedr Cloud in Admin Console.');
  }

  private async getValidAccessToken(): Promise<string> {
    let tok = await this.loadToken();
    if (!tok) {
      const envEmail = (process.env.SEEDR_EMAIL || '').trim();
      const envPass = (process.env.SEEDR_PASSWORD || '').trim();
      if (envEmail && envPass) {
        tok = await this.loginWithPassword(envEmail, envPass);
      }
    }
    if (!tok) {
      throw new Error('Seedr Cloud Engine is not connected yet.');
    }
    if (!tok.accessToken || tok.expiresAtMs <= Date.now()) {
      tok = await this.refreshAccessToken(tok);
    }
    return tok.accessToken;
  }

  public async isConfigured(): Promise<boolean> {
    const tok = await this.loadToken();
    if (tok && (tok.accessToken || tok.refreshToken)) return true;
    return Boolean((process.env.SEEDR_EMAIL || '').trim() && (process.env.SEEDR_PASSWORD || '').trim());
  }

  public async startDeviceAuth(): Promise<{
    deviceCode: string;
    userCode: string;
    verificationUrl: string;
    expiresIn: number;
  }> {
    const resp = await fetch(`https://www.seedr.cc/api/device/code?client_id=${SEEDR_CLIENT_ID}`, {
      signal: AbortSignal.timeout(8000),
    });
    const data = (await resp.json()) as {
      device_code?: string;
      user_code?: string;
      verification_url?: string;
      expires_in?: number;
      error?: string;
    };
    if (!resp.ok || !data.device_code || !data.user_code) {
      throw new Error(data.error || 'Could not start Seedr device linking.');
    }
    return {
      deviceCode: data.device_code,
      userCode: data.user_code,
      verificationUrl: data.verification_url || 'https://www.seedr.cc/devices',
      expiresIn: data.expires_in || 1800,
    };
  }

  public async pollDeviceAuth(deviceCode: string): Promise<{
    authorized: boolean;
    pending?: boolean;
    error?: string;
  }> {
    const resp = await fetch(
      `https://www.seedr.cc/api/device/authorize?client_id=${SEEDR_CLIENT_ID}&device_code=${encodeURIComponent(deviceCode)}`,
      { signal: AbortSignal.timeout(8000) },
    );
    const data = (await resp.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (data.access_token) {
      await this.saveToken({
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAtMs: Date.now() + Math.max(300, Number(data.expires_in || 3600) - 60) * 1000,
      });
      return { authorized: true };
    }
    if (data.error === 'authorization_pending' || data.error === 'slow_down') {
      return { authorized: false, pending: true };
    }
    return {
      authorized: false,
      error: data.error_description || data.error || 'Seedr device authorization failed.',
    };
  }

  public async loginWithPassword(email: string, password: string): Promise<SeedrTokenState> {
    const resp = await fetch('https://www.seedr.cc/oauth_test/token.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: SEEDR_CLIENT_ID,
        type: 'login',
        username: email.trim(),
        password,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error_description?: string;
      error?: string;
    };
    if (!resp.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || 'Invalid Seedr email or password.');
    }
    const token: SeedrTokenState = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAtMs: Date.now() + Math.max(300, Number(data.expires_in || 3600) - 60) * 1000,
      email: email.trim(),
    };
    await this.saveToken(token);
    return token;
  }

  private async callResource<T extends object>(
    func: string,
    params: Record<string, string> = {},
    retryOnAuth = true,
  ): Promise<T> {
    const accessToken = await this.getValidAccessToken();
    const body = new URLSearchParams({ access_token: accessToken, func, ...params });
    const resp = await fetch('https://www.seedr.cc/oauth_test/resource.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(10000),
    });
    const data = (await resp.json().catch(() => ({}))) as T & { error?: string };
    if ((resp.status === 401 || data.error === 'access_denied' || data.error === 'invalid_token') && retryOnAuth) {
      const tok = await this.loadToken();
      if (tok) {
        await this.refreshAccessToken(tok);
        return this.callResource<T>(func, params, false);
      }
    }
    return data;
  }

  public async getStatus(): Promise<SeedrStatusSummary> {
    const configured = await this.isConfigured();
    if (!configured) {
      return { connected: false };
    }
    try {
      const folder = await this.callResource<SeedrFolderResponse>('folder');
      if (folder.error) {
        return { connected: false, error: folder.error };
      }
      return {
        connected: true,
        accountLabel: this.cachedToken?.email || 'Seedr Cloud Linked',
        spaceMaxBytes: folder.space_max,
        spaceUsedBytes: folder.space_used,
      };
    } catch (err) {
      return {
        connected: false,
        error: err instanceof Error ? err.message : 'Unable to reach Seedr Cloud',
      };
    }
  }

  private async pickBestVideoFileInFolder(
    folderId: number,
    depth = 0,
  ): Promise<{ folderFileId: number; name: string; size: number } | null> {
    const state = await this.callResource<SeedrFolderResponse>('folder', {
      folder_id: String(folderId),
    });
    const files = Array.isArray(state.files) ? state.files : [];
    const videoFiles = files
      .filter((f) => typeof f.folder_file_id === 'number' && (VIDEO_EXT_RE.test(f.name || '') || f.play_video))
      .sort((a, b) => (b.size || 0) - (a.size || 0));

    if (videoFiles[0]?.folder_file_id) {
      return {
        folderFileId: videoFiles[0].folder_file_id,
        name: videoFiles[0].name || 'video.mp4',
        size: videoFiles[0].size || 0,
      };
    }

    if (depth < 2 && Array.isArray(state.folders)) {
      for (const sub of state.folders) {
        if (typeof sub.id === 'number') {
          const nested = await this.pickBestVideoFileInFolder(sub.id, depth + 1);
          if (nested) return nested;
        }
      }
    }
    return null;
  }

  private async fetchDirectStreamUrl(folderFileId: number): Promise<{ url: string; name?: string }> {
    const res = await this.callResource<{ result?: boolean; url?: string; name?: string; error?: string }>(
      'fetch_file',
      { folder_file_id: String(folderFileId) },
    );
    if (!res.url) {
      throw new Error(res.error || 'Could not obtain Seedr direct stream URL.');
    }
    return { url: res.url, name: res.name };
  }

  private findMatchingRootFolder(
    root: SeedrFolderResponse,
    targetName: string,
  ): { id: number; name: string; size?: number } | null {
    const folders = Array.isArray(root.folders) ? root.folders : [];
    if (folders.length === 0) return null;
    const normTarget = normalizeTitleForMatch(targetName);
    const words = normTarget.split(' ').filter((w) => w.length >= 2);

    let best: { id: number; name: string; size?: number } | null = null;
    let bestOverlap = 0;

    for (const f of folders) {
      if (typeof f.id !== 'number' || !f.name) continue;
      const normF = normalizeTitleForMatch(f.name);
      if (normTarget && (normF === normTarget || normF.includes(normTarget) || normTarget.includes(normF))) {
        return { id: f.id, name: f.name, size: f.size };
      }
      if (words.length > 0) {
        const fWords = new Set(normF.split(' '));
        const overlap = words.filter((w) => fWords.has(w)).length;
        const score = overlap / Math.max(1, words.length);
        if (score >= 0.5 && overlap > bestOverlap) {
          bestOverlap = overlap;
          best = { id: f.id, name: f.name, size: f.size };
        }
      }
    }
    return best;
  }

  public async checkTorrentProgress(params: {
    folderId?: number;
    torrentId?: number;
    targetName?: string;
  }): Promise<SeedrResolveResult> {
    if (params.folderId) {
      const picked = await this.pickBestVideoFileInFolder(params.folderId);
      if (picked) {
        const direct = await this.fetchDirectStreamUrl(picked.folderFileId);
        return {
          status: 'ready',
          streamUrl: direct.url,
          fileName: picked.name,
          sizeBytes: picked.size,
          folderId: params.folderId,
        };
      }
    }

    const root = await this.callResource<SeedrFolderResponse>('folder');
    if (params.targetName) {
      const matchedFolder = this.findMatchingRootFolder(root, params.targetName);
      if (matchedFolder) {
        const picked = await this.pickBestVideoFileInFolder(matchedFolder.id);
        if (picked) {
          const direct = await this.fetchDirectStreamUrl(picked.folderFileId);
          return {
            status: 'ready',
            streamUrl: direct.url,
            fileName: picked.name,
            sizeBytes: picked.size,
            folderId: matchedFolder.id,
          };
        }
      }
    }

    const normTarget = params.targetName ? normalizeTitleForMatch(params.targetName) : '';
    const targetWords = normTarget.split(' ').filter((w) => w.length >= 2);
    const torrents = Array.isArray(root.torrents) ? root.torrents : [];
    const active =
      torrents.find((t) => params.torrentId && t.id === params.torrentId) ||
      torrents.find((t) => {
        if (!t.name || !normTarget) return false;
        const normT = normalizeTitleForMatch(t.name);
        if (normT === normTarget || normT.includes(normTarget) || normTarget.includes(normT)) return true;
        if (targetWords.length === 0) return false;
        const tWords = new Set(normT.split(' '));
        const hits = targetWords.filter((w) => tWords.has(w)).length;
        return hits / targetWords.length >= 0.5;
      }) ||
      (torrents.length === 1 ? torrents[0] : undefined);

    if (active) {
      const progressNum = Math.min(99, Math.max(0, Math.round(Number(active.progress || 0))));
      return {
        status: 'downloading',
        torrentId: active.id,
        progress: progressNum,
        fileName: active.name,
        message: `Downloading in Seedr Cloud (${progressNum}%)...`,
      };
    }

    // Check most recently updated folder if torrent finished right between folder & torrent polls
    const recentFolder = [...(root.folders || [])]
      .filter((f) => typeof f.id === 'number')
      .sort((a, b) => (Date.parse(b.last_update || '') || 0) - (Date.parse(a.last_update || '') || 0))[0];
    if (recentFolder?.id && Date.now() - (Date.parse(recentFolder.last_update || '') || 0) < 180_000) {
      const picked = await this.pickBestVideoFileInFolder(recentFolder.id);
      if (picked) {
        const direct = await this.fetchDirectStreamUrl(picked.folderFileId);
        return {
          status: 'ready',
          streamUrl: direct.url,
          fileName: picked.name,
          sizeBytes: picked.size,
          folderId: recentFolder.id,
        };
      }
    }

    return {
      status: 'downloading',
      torrentId: params.torrentId,
      progress: 5,
      fileName: params.targetName,
      message: 'Fetching torrent peers in Seedr Cloud...',
    };
  }

  private async freeOldestSeedrFolders(protectedName?: string): Promise<boolean> {
    try {
      const root = await this.callResource<SeedrFolderResponse>('folder');
      const normProtected = protectedName ? normalizeTitleForMatch(protectedName) : '';
      const deleteTargets: Array<{ type: 'folder' | 'torrent'; id: string }> = [];

      const folders = [...(root.folders || [])]
        .filter((f) => typeof f.id === 'number')
        .filter((f) => {
          if (!normProtected || !f.name) return true;
          return normalizeTitleForMatch(f.name) !== normProtected;
        })
        .sort((a, b) => {
          const ta = Date.parse(a.last_update || '') || 0;
          const tb = Date.parse(b.last_update || '') || 0;
          return ta - tb;
        });

      for (const f of folders.slice(0, 2)) {
        deleteTargets.push({ type: 'folder', id: String(f.id) });
      }

      if (deleteTargets.length === 0 && Array.isArray(root.torrents) && root.torrents.length > 0) {
        const stalled = root.torrents.find((t) => typeof t.id === 'number');
        if (stalled?.id) deleteTargets.push({ type: 'torrent', id: String(stalled.id) });
      }

      if (deleteTargets.length === 0) return false;
      await this.callResource('delete', { delete_arr: JSON.stringify(deleteTargets) });
      return true;
    } catch {
      return false;
    }
  }

  public async resolveTorrentToStream(input: {
    magnetUri?: string;
    torrentBuffer?: Buffer;
    torrentFileName?: string;
    targetName: string;
    waitMs?: number;
  }): Promise<SeedrResolveResult> {
    const configured = await this.isConfigured();
    if (!configured) {
      return {
        status: 'unconfigured',
        message: 'Connect Seedr Cloud in Admin Console (1-click device code) to stream magnet / .torrent links directly.',
      };
    }

    const submitTorrent = async (): Promise<{
      result?: boolean | number;
      user_torrent_id?: number;
      title?: string;
      error?: string;
    }> => {
      if (input.torrentBuffer) {
        const accessToken = await this.getValidAccessToken();
        const form = new FormData();
        form.append('access_token', accessToken);
        form.append('func', 'add_torrent');
        form.append(
          'torrent_file',
          new Blob([new Uint8Array(input.torrentBuffer)], { type: 'application/x-bittorrent' }),
          input.torrentFileName || 'upload.torrent',
        );
        const resp = await fetch('https://www.seedr.cc/oauth_test/resource.php', {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(10000),
        });
        return (await resp.json().catch(() => ({}))) as {
          result?: boolean | number;
          user_torrent_id?: number;
          title?: string;
          error?: string;
        };
      }
      if (input.magnetUri) {
        return this.callResource<{
          result?: boolean | number;
          user_torrent_id?: number;
          title?: string;
          error?: string;
        }>('add_torrent', {
          torrent_magnet: input.magnetUri,
        });
      }
      return { result: false, error: 'missing_input' };
    };

    try {
      const rootBefore = await this.callResource<SeedrFolderResponse>('folder');
      const existingFolder = this.findMatchingRootFolder(rootBefore, input.targetName);
      if (existingFolder) {
        const picked = await this.pickBestVideoFileInFolder(existingFolder.id);
        if (picked) {
          const direct = await this.fetchDirectStreamUrl(picked.folderFileId);
          return {
            status: 'ready',
            streamUrl: direct.url,
            fileName: picked.name,
            sizeBytes: picked.size,
            folderId: existingFolder.id,
          };
        }
      }

      if (!input.torrentBuffer && !input.magnetUri) {
        return { status: 'error', message: 'Provide a magnet link or .torrent file.' };
      }

      let addedRes = await submitTorrent();
      const isSpaceErr =
        addedRes.result === false &&
        addedRes.error &&
        (addedRes.error === 'not_enough_space_added_to_wishlist' || addedRes.error.includes('space'));

      // LRU space cleanup: automatically remove oldest cached Seedr folders when free tier fills up, then retry
      if (isSpaceErr) {
        const freed = await this.freeOldestSeedrFolders(input.targetName);
        if (freed) {
          addedRes = await submitTorrent();
        }
      }

      if (addedRes.result === false && addedRes.error) {
        return {
          status: 'error',
          message:
            addedRes.error === 'not_enough_space_added_to_wishlist' ||
            addedRes.error.includes('space')
              ? 'Seedr Cloud storage is full — clear older folders or upgrade Seedr storage.'
              : `Seedr error: ${addedRes.error}`,
        };
      }

      const deadline = Date.now() + Math.min(9500, Math.max(1500, input.waitMs ?? 7000));
      let latest: SeedrResolveResult = {
        status: 'downloading',
        torrentId: addedRes.user_torrent_id,
        progress: 0,
        fileName: addedRes.title || input.targetName,
      };

      while (Date.now() < deadline) {
        const check = await this.checkTorrentProgress({
          torrentId: addedRes.user_torrent_id,
          targetName: addedRes.title || input.targetName,
        });
        if (check.status === 'ready') {
          return check;
        }
        latest = check;
        await new Promise((r) => setTimeout(r, 1800));
      }

      return latest;
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message : 'Seedr torrent resolution failed.',
      };
    }
  }
}

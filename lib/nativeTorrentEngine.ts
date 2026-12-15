import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Request, Response } from 'express';
import { getMkvPatchWindowEnd, isEbmlStream, patchMkvDefaultAudioTrack } from './mkvTracks.js';
import { parseTorrentBuffer } from './torrentParser.js';

export interface NativeTorrentResolveResult {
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

export interface NativeCompletedFileEvent {
  infoHash: string;
  fileName: string;
  localPath: string;
  sizeBytes: number;
}

interface TrackedTorrentEntry {
  torrent: any;
  infoHash: string;
  targetName: string;
  createdAt: number;
  lastAccessAt: number;
  notifiedDone: boolean;
  warmedFileIndices: Set<number>;
  activeLookahead?: { from: number; to: number; priority: number };
}

const DEFAULT_PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'https://tracker.moeblog.cn:443/announce',
  'https://tracker.zhuqiy.com:443/announce',
  'https://tracker.pmman.tech:443/announce',
];

const SERVERLESS_MAX_SLICE_BYTES = 8 * 1024 * 1024; // 8 MB aligns cleanly with 4K piece sizes
const DATA_DIR = path.resolve(
  process.env.TORRENT_DATA_DIR || path.join(os.tmpdir(), 'streamvault-torrents'),
);

function extractBtihHex(magnetUri: string): string | null {
  const m = String(magnetUri || '').match(/xt=urn:btih:([a-fA-F0-9]{40}|[A-Z2-7]{32})/i);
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

function inferMimeType(fileName: string): string {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) return 'video/mp2t';
  if (lower.endsWith('.flv')) return 'video/x-flv';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.aac')) return 'audio/mp4';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function pickPrimaryFile(torrent: any): { file: any; idx: number } | null {
  const files: any[] = Array.isArray(torrent?.files) ? torrent.files : [];
  if (files.length === 0) return null;
  const videoRegex = /\.(mp4|mkv|webm|mov|avi|m4v|ts|m2ts|flv)$/i;
  const videoCandidates = files
    .map((file, idx) => ({ file, idx }))
    .filter(({ file }) => videoRegex.test(String(file?.name || '')) && !/sample/i.test(String(file?.name || '')));
  const pool =
    videoCandidates.length > 0
      ? videoCandidates
      : files.map((file, idx) => ({ file, idx }));
  pool.sort((a, b) => Number(b.file?.length || 0) - Number(a.file?.length || 0));
  return pool[0] || null;
}

function focusTorrentOnFile(torrent: any, fileIdx: number): void {
  try {
    const files: any[] = Array.isArray(torrent?.files) ? torrent.files : [];
    files.forEach((f, idx) => {
      if (idx === fileIdx) {
        f.select(1);
      } else if (!/\.(srt|vtt|ass)$/i.test(String(f?.name || ''))) {
        f.deselect();
      }
    });
  } catch {
    // Ignore file priority timing errors
  }
}

class NativeTorrentEngine {
  private client: any = null;
  private memoryStoreCtor: any = null;
  private clientInitPromise: Promise<any | null> | null = null;
  private trackedTorrents = new Map<string, TrackedTorrentEntry>();
  private completionListeners = new Set<(event: NativeCompletedFileEvent) => void>();

  public isDisabled(): boolean {
    return process.env.STREAMVAULT_ENABLE_NATIVE_TORRENT === '0';
  }

  public isServerlessRuntime(): boolean {
    return process.env.VERCEL === '1' || process.env.VERCEL === 'true';
  }

  private getMaxCacheBytes(): number {
    if (this.isServerlessRuntime()) return 128 * 1024 * 1024;
    return Math.max(2, Number(process.env.MAX_TORRENT_CACHE_GB || process.env.MAX_CACHE_GB || 50)) * 1024 * 1024 * 1024;
  }

  private getIdleEvictMs(): number {
    if (this.isServerlessRuntime()) return 90_000;
    return Math.max(10, Number(process.env.TORRENT_IDLE_EVICT_MINUTES || 180)) * 60_000;
  }

  /**
   * Immediately prioritizes the first 24 MB + trailing 8 MB of a 4K/30GB+ video file so
   * MP4 moov atoms, huge MKV Cues seek tables, and initial keyframes are pre-warmed immediately.
   */
  private warmVideoFileOnReady(entry: TrackedTorrentEntry, fileIdx: number): void {
    if (entry.warmedFileIndices.has(fileIdx)) return;
    const torrent = entry.torrent;
    const file = torrent?.files?.[fileIdx];
    const pieceLength = Number(torrent?.pieceLength || 0);
    const totalPieces = Array.isArray(torrent?.pieces) ? torrent.pieces.length : 0;
    if (!torrent?.ready || !file || pieceLength <= 0 || totalPieces <= 0) return;

    entry.warmedFileIndices.add(fileIdx);
    try {
      const fileOffset = Number(file.offset || 0);
      const fileLength = Number(file.length || 0);
      if (fileLength <= 0) return;

      const fileStartPiece = Math.max(0, Math.floor(fileOffset / pieceLength));
      const fileEndPiece = Math.min(totalPieces - 1, Math.floor((fileOffset + fileLength - 1) / pieceLength));

      // Header warm: first 24 MB sequential + first 8 MB critical
      const headBytes = this.isServerlessRuntime() ? 12 * 1024 * 1024 : 24 * 1024 * 1024;
      const headPieces = Math.max(1, Math.ceil(headBytes / pieceLength));
      const headEnd = Math.min(fileEndPiece, fileStartPiece + headPieces - 1);
      torrent.select(fileStartPiece, headEnd, 18);
      const critHeadBytes = this.isServerlessRuntime() ? 4 * 1024 * 1024 : 8 * 1024 * 1024;
      const critHeadPieces = Math.max(1, Math.ceil(critHeadBytes / pieceLength));
      torrent.critical(fileStartPiece, Math.min(headEnd, fileStartPiece + critHeadPieces - 1));

      // Footer warm: last 8 MB on Node/Docker (2 MB serverless) for 38 GB MKV Cues & MP4 moov-at-end
      const tailBytes = this.isServerlessRuntime() ? 2 * 1024 * 1024 : 8 * 1024 * 1024;
      const tailPieces = Math.max(1, Math.ceil(tailBytes / pieceLength));
      const tailStart = Math.max(fileStartPiece, fileEndPiece - tailPieces + 1);
      if (tailStart > headEnd) {
        torrent.select(tailStart, fileEndPiece, 15);
        torrent.critical(tailStart, fileEndPiece);
      }
    } catch {
      // Non-fatal piece warm-up failure
    }
  }

  /**
   * Slides a high-priority sequential lookahead window ahead of the live playback offset
   * (128 MB ahead + 16 MB backward cushion on Node/Docker for 30-38 GB 4K; 32 MB on Vercel)
   * and marks the immediate 24 MB right at the playhead critical for zero-stall seeking.
   */
  private advanceSequentialLookahead(entry: TrackedTorrentEntry, file: any, fileByteOffset: number): void {
    const torrent = entry.torrent;
    const pieceLength = Number(torrent?.pieceLength || 0);
    const totalPieces = Array.isArray(torrent?.pieces) ? torrent.pieces.length : 0;
    const fileLength = Number(file?.length || 0);
    if (!torrent?.ready || torrent.destroyed || pieceLength <= 0 || totalPieces <= 0 || fileLength <= 0) {
      return;
    }

    try {
      const fileOffset = Number(file.offset || 0);
      const safeByte = Math.max(0, Math.min(fileLength - 1, fileByteOffset));
      const startPiece = Math.max(0, Math.floor((fileOffset + safeByte) / pieceLength));
      const fileStartPiece = Math.max(0, Math.floor(fileOffset / pieceLength));
      const fileEndPiece = Math.min(totalPieces - 1, Math.floor((fileOffset + fileLength - 1) / pieceLength));

      const isServerless = this.isServerlessRuntime();
      const lookaheadBytes = isServerless ? 32 * 1024 * 1024 : 128 * 1024 * 1024;
      const backCushionBytes = isServerless ? 0 : 16 * 1024 * 1024;
      const backPieces = backCushionBytes > 0 ? Math.floor(backCushionBytes / pieceLength) : 0;
      const windowStartPiece = Math.max(fileStartPiece, startPiece - backPieces);
      const aheadPieces = Math.max(2, Math.ceil(lookaheadBytes / pieceLength));
      const endPiece = Math.min(fileEndPiece, startPiece + aheadPieces - 1);
      const priority = 25;

      if (
        entry.activeLookahead &&
        entry.activeLookahead.from === windowStartPiece &&
        entry.activeLookahead.to === endPiece
      ) {
        const criticalBytes = isServerless ? 12 * 1024 * 1024 : 24 * 1024 * 1024;
        const critPieces = Math.max(1, Math.ceil(criticalBytes / pieceLength));
        const critEnd = Math.min(endPiece, startPiece + critPieces - 1);
        torrent.critical(startPiece, critEnd);
        return;
      }

      if (entry.activeLookahead) {
        try {
          torrent.deselect(entry.activeLookahead.from, entry.activeLookahead.to, entry.activeLookahead.priority);
        } catch {
          // Ignore stale deselect errors
        }
      }

      torrent.select(windowStartPiece, endPiece, priority);
      entry.activeLookahead = { from: windowStartPiece, to: endPiece, priority };

      const criticalBytes = isServerless ? 12 * 1024 * 1024 : 24 * 1024 * 1024;
      const critPieces = Math.max(1, Math.ceil(criticalBytes / pieceLength));
      const critEnd = Math.min(endPiece, startPiece + critPieces - 1);
      torrent.critical(startPiece, critEnd);
    } catch {
      // Ignore piece selection timing errors
    }
  }

  private async loadWebTorrentCtor(): Promise<{ WebTorrent: any; MemoryChunkStore: any } | null> {
    if (this.isDisabled()) return null;
    try {
      const mod = await import('webtorrent');
      let memStore: any = null;
      try {
        const memMod = await import('memory-chunk-store');
        memStore = memMod.default || memMod;
      } catch {
        // Optional memory store
      }
      return { WebTorrent: mod.default || mod, MemoryChunkStore: memStore };
    } catch {
      try {
        const siblingPath = path.resolve(process.cwd(), 'torrent-engine/node_modules/webtorrent/index.js');
        if (fs.existsSync(siblingPath)) {
          const mod = await import(pathToFileURL(siblingPath).href);
          return { WebTorrent: mod.default || mod, MemoryChunkStore: null };
        }
      } catch {
        // Unable to load fallback webtorrent module
      }
      return null;
    }
  }

  private async ensureClient(): Promise<any | null> {
    if (this.client) return this.client;
    if (this.clientInitPromise) return this.clientInitPromise;
    this.clientInitPromise = (async () => {
      const loaded = await this.loadWebTorrentCtor();
      if (!loaded?.WebTorrent) return null;
      this.memoryStoreCtor = loaded.MemoryChunkStore;
      if (!this.isServerlessRuntime()) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const instance = new loaded.WebTorrent({
        maxConns: this.isServerlessRuntime() ? 64 : 220,
        dht: true,
        tracker: true,
        lsd: !this.isServerlessRuntime(),
      });
      instance.on('error', (err: any) => {
        console.warn('[NativeTorrentEngine] Client warning:', err?.message || err);
      });
      this.client = instance;
      return instance;
    })();
    return this.clientInitPromise;
  }

  public onCompletedFile(listener: (event: NativeCompletedFileEvent) => void): () => void {
    this.completionListeners.add(listener);
    return () => {
      this.completionListeners.delete(listener);
    };
  }

  private notifyDoneIfNeeded(entry: TrackedTorrentEntry): void {
    if (entry.notifiedDone || this.isServerlessRuntime()) return;
    const picked = pickPrimaryFile(entry.torrent);
    if (!picked) return;
    const localPath = path.join(entry.torrent.path || DATA_DIR, String(picked.file.path || picked.file.name || ''));
    if (!localPath || !fs.existsSync(localPath)) return;
    entry.notifiedDone = true;
    const payload: NativeCompletedFileEvent = {
      infoHash: entry.infoHash,
      fileName: String(picked.file.name || entry.targetName || `${entry.infoHash}.bin`),
      localPath,
      sizeBytes: Number(picked.file.length || 0),
    };
    for (const listener of this.completionListeners) {
      try {
        listener(payload);
      } catch {
        // Non-fatal listener failure
      }
    }
  }

  private async evictIfNeeded(keepInfoHash: string): Promise<void> {
    const entries = Array.from(this.trackedTorrents.values());
    let totalBytes = 0;
    for (const item of entries) {
      totalBytes += Number(item.torrent?.downloaded || item.torrent?.length || 0);
    }
    const now = Date.now();
    const maxCacheBytes = this.getMaxCacheBytes();
    const idleEvictMs = this.getIdleEvictMs();
    entries.sort((a, b) => a.lastAccessAt - b.lastAccessAt);

    for (const item of entries) {
      if (item.infoHash === keepInfoHash) continue;
      const isIdle = now - item.lastAccessAt > idleEvictMs;
      const overLimit = totalBytes > maxCacheBytes;
      if (!isIdle && !overLimit) break;

      const itemBytes = Number(item.torrent?.downloaded || item.torrent?.length || 0);
      this.trackedTorrents.delete(item.infoHash);
      await new Promise<void>((resolve) => {
        try {
          item.torrent.destroy({ destroyStore: true }, () => resolve());
        } catch {
          resolve();
        }
      });
      totalBytes = Math.max(0, totalBytes - itemBytes);
    }
  }

  private buildReadyPayload(entry: TrackedTorrentEntry, explicitFileIdx?: number): NativeTorrentResolveResult {
    const picked =
      typeof explicitFileIdx === 'number' && entry.torrent.files?.[explicitFileIdx]
        ? { file: entry.torrent.files[explicitFileIdx], idx: explicitFileIdx }
        : pickPrimaryFile(entry.torrent);

    if (!picked || !entry.torrent.ready) {
      return {
        status: 'downloading',
        infoHash: entry.infoHash,
        progress: Math.round((entry.torrent.progress || 0) * 100),
        downloadSpeed: Math.round(entry.torrent.downloadSpeed || 0),
        numPeers: entry.torrent.numPeers || 0,
        fileName: entry.targetName || entry.torrent.name || entry.infoHash,
        message: `Built-in BitTorrent engine connecting to peers (${entry.torrent.numPeers || 0} peers)...`,
      };
    }

    focusTorrentOnFile(entry.torrent, picked.idx);
    this.warmVideoFileOnReady(entry, picked.idx);

    const streamPath = `/api/torrent/native/stream/${entry.infoHash}/${picked.idx}`;
    return {
      status: 'ready',
      infoHash: entry.infoHash,
      fileIdx: picked.idx,
      fileName: String(picked.file.name || entry.targetName || `${entry.infoHash}.bin`),
      sizeBytes: Number(picked.file.length || 0),
      progress: Math.round((entry.torrent.progress || 0) * 100),
      downloadSpeed: Math.round(entry.torrent.downloadSpeed || 0),
      numPeers: entry.torrent.numPeers || 0,
      streamUrl: streamPath,
      downloadUrl: `${streamPath}?download=1`,
    };
  }

  public async isAvailable(): Promise<boolean> {
    if (this.isDisabled()) return false;
    const client = await this.ensureClient();
    return Boolean(client);
  }

  public getHealthStats(): {
    available: boolean;
    activeTorrents: number;
    diskUsedBytes: number;
    maxCacheBytes: number;
  } {
    let diskUsedBytes = 0;
    for (const entry of this.trackedTorrents.values()) {
      diskUsedBytes += Number(entry.torrent?.downloaded || 0);
    }
    return {
      available: !this.isDisabled() && Boolean(this.client),
      activeTorrents: this.trackedTorrents.size,
      diskUsedBytes,
      maxCacheBytes: this.getMaxCacheBytes(),
    };
  }

  public hasReadyFile(infoHash: string, fileIdx = 0): boolean {
    const cleanHash = String(infoHash || '').trim().toLowerCase();
    const entry = this.trackedTorrents.get(cleanHash);
    return Boolean(entry && entry.torrent?.ready && entry.torrent.files?.[fileIdx]);
  }

  public async resolveTorrentToStream(params: {
    magnetUri: string;
    torrentBuffer?: Buffer;
    targetName?: string;
    waitMs?: number;
  }): Promise<NativeTorrentResolveResult> {
    const client = await this.ensureClient();
    if (!client) {
      return {
        status: 'unconfigured',
        infoHash: extractBtihHex(params.magnetUri) || undefined,
        message: 'Built-in BitTorrent runtime failed to initialize on this host.',
      };
    }

    const hasBuffer = Buffer.isBuffer(params.torrentBuffer) && params.torrentBuffer.length > 0;
    const cleanMagnet = (params.magnetUri || '').trim();
    const source: string | Buffer = hasBuffer ? (params.torrentBuffer as Buffer) : cleanMagnet;
    if (!source || (!hasBuffer && !/^magnet:\?.*xt=urn:(?:btih|btmh):/i.test(cleanMagnet))) {
      return { status: 'error', message: 'Provide a valid magnet:? URI or .torrent file.' };
    }

    const parsedBuf = hasBuffer ? parseTorrentBuffer(params.torrentBuffer as Buffer) : null;
    const knownHash = hasBuffer ? (parsedBuf?.infoHash || null) : extractBtihHex(cleanMagnet);
    const maxWait = this.isServerlessRuntime() ? 7000 : 12_000;
    const waitLimitMs = Math.min(maxWait, Math.max(1000, Number(params.waitMs ?? 6000)));

    try {
      let entry = knownHash ? this.trackedTorrents.get(knownHash) : undefined;
      if (!entry && knownHash) {
        const existingInClient = client.get(knownHash);
        if (existingInClient) {
          entry = {
            torrent: existingInClient,
            infoHash: knownHash,
            targetName: String(params.targetName || existingInClient.name || knownHash),
            createdAt: Date.now(),
            lastAccessAt: Date.now(),
            notifiedDone: false,
            warmedFileIndices: new Set<number>(),
          };
          this.trackedTorrents.set(knownHash, entry);
        }
      }

      if (!entry) {
        const addOptions: Record<string, any> = {
          destroyStoreOnDestroy: true,
          announce: DEFAULT_PUBLIC_TRACKERS,
        };
        if (this.isServerlessRuntime() && this.memoryStoreCtor) {
          addOptions.store = this.memoryStoreCtor;
        } else {
          fs.mkdirSync(DATA_DIR, { recursive: true });
          addOptions.path = DATA_DIR;
        }

        const torrent = await new Promise<any>((resolve, reject) => {
          const added = client.add(source, addOptions);
          const onErr = (err: any) => {
            reject(err instanceof Error ? err : new Error(String(err)));
          };
          added.once('error', onErr);
          if (added.infoHash) {
            added.removeListener('error', onErr);
            resolve(added);
          } else {
            added.once('infoHash', () => {
              added.removeListener('error', onErr);
              resolve(added);
            });
          }
        });

        const infoHash = String(torrent.infoHash || knownHash || '').toLowerCase();
        entry = this.trackedTorrents.get(infoHash) || {
          torrent,
          infoHash,
          targetName: String(params.targetName || torrent.name || infoHash),
          createdAt: Date.now(),
          lastAccessAt: Date.now(),
          notifiedDone: false,
          warmedFileIndices: new Set<number>(),
        };
        this.trackedTorrents.set(infoHash, entry);

        const activeEntry = entry;
        torrent.once('done', () => this.notifyDoneIfNeeded(activeEntry));
        if (torrent.done) {
          this.notifyDoneIfNeeded(activeEntry);
        }
        void this.evictIfNeeded(infoHash);
      }

      entry.lastAccessAt = Date.now();
      if (!entry.torrent.ready) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitLimitMs);
          entry!.torrent.once('ready', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      return this.buildReadyPayload(entry);
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message : 'Built-in BitTorrent engine could not load torrent.',
      };
    }
  }

  public async checkTorrentProgress(params: {
    infoHash?: string;
    fileIdx?: number;
    magnetUri?: string;
    torrentBuffer?: Buffer;
    targetName?: string;
    waitMs?: number;
  }): Promise<NativeTorrentResolveResult> {
    if (this.isDisabled()) {
      return {
        status: 'unconfigured',
        message: 'Built-in BitTorrent engine is disabled by configuration.',
      };
    }

    const waitLimit = params.waitMs ?? (this.isServerlessRuntime() ? 7000 : 12_000);
    const hasBuffer = Buffer.isBuffer(params.torrentBuffer) && params.torrentBuffer.length > 0;
    const hash =
      (params.infoHash || '').trim().toLowerCase() ||
      (params.magnetUri ? extractBtihHex(params.magnetUri) || '' : '');

    if (!hash && !hasBuffer) {
      if (params.magnetUri) {
        return this.resolveTorrentToStream({
          magnetUri: params.magnetUri,
          targetName: params.targetName,
          waitMs: waitLimit,
        });
      }
      return { status: 'error', message: 'Missing torrent infoHash.' };
    }

    let entry = hash ? this.trackedTorrents.get(hash) : undefined;
    if (!entry) {
      if (hasBuffer || params.magnetUri) {
        return this.resolveTorrentToStream({
          magnetUri: params.magnetUri || '',
          torrentBuffer: params.torrentBuffer,
          targetName: params.targetName,
          waitMs: waitLimit,
        });
      }
      return { status: 'error', message: 'Torrent session expired before completion.' };
    }

    entry.lastAccessAt = Date.now();
    if (!entry.torrent.ready && waitLimit > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitLimit);
        entry!.torrent.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.buildReadyPayload(entry, params.fileIdx);
  }

  public async readTorrentHeaderSlice(
    infoHash: string,
    fileIdx: number,
    maxBytes = 65536,
    timeoutMs = 3500,
  ): Promise<Buffer | null> {
    const cleanHash = String(infoHash || '').trim().toLowerCase();
    const entry = this.trackedTorrents.get(cleanHash);
    if (!entry || !entry.torrent?.ready) return null;
    const file = entry.torrent.files?.[fileIdx];
    if (!file || !file.length) return null;

    const end = Math.min(Number(file.length) - 1, Math.max(0, maxBytes - 1));
    this.advanceSequentialLookahead(entry, file, 0);

    return new Promise<Buffer | null>((resolve) => {
      const rs = file.createReadStream({ start: 0, end });
      const chunks: Buffer[] = [];
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          rs.destroy();
        } catch {
          // Ignore
        }
        resolve(chunks.length > 0 ? Buffer.concat(chunks) : null);
      }, timeoutMs);

      rs.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      rs.once('error', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(chunks.length > 0 ? Buffer.concat(chunks) : null);
      });
      rs.once('end', () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(chunks.length > 0 ? Buffer.concat(chunks) : null);
      });
    });
  }

  public async streamTorrentRange(
    infoHash: string,
    fileIdx: number,
    req: Request,
    res: Response,
    wantsDownload = false,
    trackNumber: number | null = null,
  ): Promise<boolean> {
    const cleanHash = String(infoHash || '').trim().toLowerCase();
    const entry = this.trackedTorrents.get(cleanHash);
    if (!entry || !entry.torrent?.ready) {
      return false;
    }

    const file = entry.torrent.files?.[fileIdx];
    if (!file) {
      return false;
    }

    entry.lastAccessAt = Date.now();
    focusTorrentOnFile(entry.torrent, fileIdx);
    this.warmVideoFileOnReady(entry, fileIdx);
    req.socket?.setNoDelay?.(true);
    res.socket?.setNoDelay?.(true);

    const total = Number(file.length || 0);
    if (total <= 0) {
      res.status(404).json({ error: 'Empty torrent file.' });
      return true;
    }

    const mimeType = inferMimeType(String(file.name || 'streamvault.mp4'));
    const safeName = path.basename(String(file.name || 'streamvault.mp4')).replace(/["\r\n]/g, '_');

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader(
      'Content-Disposition',
      wantsDownload ? `attachment; filename="${safeName}"` : `inline; filename="${safeName}"`,
    );

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = total - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const m = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/i);
      if (!m || (!m[1] && !m[2])) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return true;
      }
      if (!m[1] && m[2]) {
        // RFC 7233 suffix range (e.g. bytes=-65536 for MKV trailer Cues / MP4 moov-at-end)
        const suffix = Number(m[2]);
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return true;
      }
      statusCode = 206;
      if (req.method !== 'HEAD' && this.isServerlessRuntime() && !wantsDownload) {
        end = Math.min(end, start + SERVERLESS_MAX_SLICE_BYTES - 1);
      }
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    } else if (req.method !== 'HEAD' && this.isServerlessRuntime() && !wantsDownload && total > SERVERLESS_MAX_SLICE_BYTES) {
      // Un-ranged GET returns 200 OK; VLC sees Accept-Ranges: bytes and uses Range seeks
      end = Math.min(total - 1, SERVERLESS_MAX_SLICE_BYTES - 1);
    }

    // Prioritize sequential 48 MB lookahead + 8 MB critical tip right ahead of `start`
    this.advanceSequentialLookahead(entry, file, start);

    const firstByteTimeoutMs = this.isServerlessRuntime() ? 18_000 : 30_000;
    const HEADER_PATCH_LIMIT = 65536;
    const shouldPatchHeader =
      trackNumber !== null &&
      !wantsDownload &&
      /\.mkv$/i.test(String(file.name || '')) &&
      start < HEADER_PATCH_LIMIT;

    if (shouldPatchHeader && req.method !== 'HEAD') {
      const cappedHeadEnd = Math.min(total - 1, HEADER_PATCH_LIMIT - 1);
      const fullHead = await this.readTorrentHeaderSlice(cleanHash, fileIdx, cappedHeadEnd + 1, firstByteTimeoutMs);
      if (!fullHead || fullHead.length === 0) {
        if (!res.headersSent) {
          res.status(503).json({
            error:
              'BitTorrent peers did not deliver piece data within timeout. Ensure the torrent has active TCP/HTTP seeders or deploy StreamVault on Docker/Node for full 4K swarms.',
          });
        }
        return true;
      }
      const patchBuf =
        isEbmlStream(fullHead) && getMkvPatchWindowEnd(fullHead)
          ? patchMkvDefaultAudioTrack(fullHead, trackNumber!)
          : null;
      const mergedHead = patchBuf ? patchBuf.patched : fullHead;
      const sliceStart = Math.min(start, mergedHead.length);
      const effectiveEnd = Math.min(end, mergedHead.length - 1);
      const outSlice = mergedHead.subarray(sliceStart, effectiveEnd + 1);
      const outStatus = start > 0 || effectiveEnd < total - 1 ? 206 : statusCode;
      res.status(outStatus);
      res.setHeader('Content-Length', String(outSlice.length));
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (outStatus === 206) {
        res.setHeader('Content-Range', `bytes ${start}-${start + outSlice.length - 1}/${total}`);
      }
      res.end(outSlice);
      return true;
    }

    const contentLength = end - start + 1;

    if (req.method === 'HEAD') {
      res.status(statusCode);
      res.setHeader('Content-Length', String(contentLength));
      res.end();
      return true;
    }

    const readStream = file.createReadStream({ start, end });
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      try {
        readStream.destroy();
      } catch {
        // Ignore stream cleanup failure
      }
    };
    await new Promise<void>((resolve) => {
      let headersCommitted = false;
      let bytesSent = 0;
      let nextLookaheadShiftBytes = 2 * 1024 * 1024;
      let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        timer = null;
        if (!headersCommitted) {
          cleanup();
          if (!res.headersSent) {
            res.status(503).json({
              error:
                'BitTorrent peers did not deliver piece data within timeout. Ensure the torrent has active TCP/HTTP seeders or deploy StreamVault on Docker/Node for full 4K swarms.',
            });
          }
          resolve();
        }
      }, firstByteTimeoutMs);

      const clearWaitTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const onClientClose = () => {
        if (!res.writableFinished) {
          clearWaitTimer();
          cleanup();
          resolve();
        }
      };
      res.once('close', onClientClose);

      const handleError = (err: any) => {
        clearWaitTimer();
        cleanup();
        res.removeListener('close', onClientClose);
        if (!headersCommitted && !res.headersSent) {
          res.status(502).json({
            error: err?.message || 'BitTorrent piece stream failed.',
          });
        } else if (!res.writableEnded) {
          res.end();
        }
        resolve();
      };

      readStream.once('error', handleError);

      readStream.once('end', () => {
        if (!headersCommitted) {
          clearWaitTimer();
          res.removeListener('close', onClientClose);
          if (!res.headersSent) {
            res.status(statusCode);
            res.setHeader('Content-Length', '0');
            res.end();
          }
          resolve();
        }
      });

      readStream.once('data', (firstChunk: Buffer) => {
        clearWaitTimer();
        readStream.pause();
        headersCommitted = true;

        if (res.writableEnded || res.destroyed) {
          cleanup();
          res.removeListener('close', onClientClose);
          resolve();
          return;
        }

        res.status(statusCode);
        res.setHeader('Content-Length', String(contentLength));
        bytesSent += firstChunk.length;
        res.write(firstChunk);

        // Slide sequential lookahead forward every 2 MB during continuous 4K 30-38 GB streaming
        readStream.on('data', (chunk: Buffer) => {
          bytesSent += chunk.length;
          entry.lastAccessAt = Date.now();
          if (bytesSent >= nextLookaheadShiftBytes) {
            nextLookaheadShiftBytes = bytesSent + 2 * 1024 * 1024;
            this.advanceSequentialLookahead(entry, file, start + bytesSent);
          }
        });

        readStream.once('end', () => {
          res.removeListener('close', onClientClose);
          resolve();
        });

        readStream.resume();
        readStream.pipe(res);
      });
    });

    return true;
  }

  public async destroyAll(): Promise<void> {
    this.trackedTorrents.clear();
    if (!this.client) return;
    const oldClient = this.client;
    this.client = null;
    this.clientInitPromise = null;
    await new Promise<void>((resolve) => {
      try {
        oldClient.destroy(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

export const nativeTorrentEngine = new NativeTorrentEngine();

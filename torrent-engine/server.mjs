import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import WebTorrent from 'webtorrent';
import { TelegramClient, sessions as tgSessions } from 'telegram';

const PORT = Math.max(1, Number(process.env.PORT || 8787));
const ENGINE_SECRET = (process.env.TORRENT_ENGINE_SECRET || '').trim();
const DATA_DIR = path.resolve(
  process.env.TORRENT_DATA_DIR || path.join(os.tmpdir(), 'streamvault-torrents'),
);
const MAX_CACHE_BYTES = Math.max(2, Number(process.env.MAX_CACHE_GB || 15)) * 1024 * 1024 * 1024;
const MAX_TELEGRAM_BYTES = Math.min(3.9, Math.max(0.5, Number(process.env.MAX_TELEGRAM_GB || 1.95))) * 1000 * 1000 * 1000;
const IDLE_EVICT_MS = Math.max(10, Number(process.env.IDLE_EVICT_MINUTES || 180)) * 60_000;
const BRIDGE_CFG_FILE = path.join(DATA_DIR, '.tg-bridge-config.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

function loadInitialBridgeConfig() {
  const envCfg = {
    apiId: Number(process.env.TELEGRAM_API_ID || 0),
    apiHash: (process.env.TELEGRAM_API_HASH || '').trim(),
    sessionString: (process.env.TELEGRAM_SESSION_STRING || '').trim(),
    targetChat: (process.env.TELEGRAM_TARGET_CHAT || 'auto').trim() || 'auto',
    callbackUrl: (process.env.STREAMVAULT_CALLBACK_URL || '').trim(),
  };
  if (envCfg.apiId > 0 && envCfg.apiHash && envCfg.sessionString) {
    return envCfg;
  }
  try {
    if (fs.existsSync(BRIDGE_CFG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(BRIDGE_CFG_FILE, 'utf8'));
      return {
        apiId: Number(parsed.apiId || envCfg.apiId || 0),
        apiHash: String(parsed.apiHash || envCfg.apiHash || '').trim(),
        sessionString: String(parsed.sessionString || envCfg.sessionString || '').trim(),
        targetChat: String(parsed.targetChat || envCfg.targetChat || 'auto').trim() || 'auto',
        callbackUrl: String(parsed.callbackUrl || envCfg.callbackUrl || '').trim(),
      };
    }
  } catch {
    // Ignore corrupt bridge config
  }
  return envCfg;
}

let bridgeConfig = loadInitialBridgeConfig();
let archivedCount = 0;
let tgUploadQueue = Promise.resolve();

function isTelegramBridgeReady() {
  return Boolean(
    bridgeConfig.apiId > 0 &&
      bridgeConfig.apiHash &&
      bridgeConfig.sessionString,
  );
}

function saveBridgeConfig(nextCfg) {
  bridgeConfig = {
    ...bridgeConfig,
    ...nextCfg,
  };
  try {
    fs.writeFileSync(BRIDGE_CFG_FILE, JSON.stringify(bridgeConfig), 'utf8');
  } catch {
    // Non-fatal
  }
}

const app = express();
app.use(express.json({ limit: '8mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-Torrent-Engine-Secret');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Disposition',
  );
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

const client = new WebTorrent();
client.on('error', (err) => {
  console.error('[TorrentEngine] WebTorrent error:', err?.message || err);
});

/**
 * Tracks active torrents by lowercase infoHash for LRU disk eviction & status lookup.
 * @type {Map<string, { torrent: any, infoHash: string, targetName: string, createdAt: number, lastAccessAt: number, archiveState?: string, telegramMessageId?: number, archiveError?: string }>}
 */
const trackedTorrents = new Map();

async function uploadCompletedEntryToTelegram(entry) {
  if (!entry || entry.archiveState === 'uploading' || entry.archiveState === 'archived') return;
  const picked = pickPrimaryVideoFile(entry.torrent);
  if (!picked) return;

  if (Number(picked.file.length || 0) > MAX_TELEGRAM_BYTES) {
    entry.archiveState = 'skipped_over_2gb';
    return;
  }
  if (!isTelegramBridgeReady()) {
    entry.archiveState = 'unconfigured';
    return;
  }

  const localPath = path.join(entry.torrent.path || DATA_DIR, picked.file.path);
  if (!fs.existsSync(localPath)) {
    entry.archiveState = 'error';
    entry.archiveError = 'Downloaded video file missing from disk';
    return;
  }

  entry.archiveState = 'uploading';
  tgUploadQueue = tgUploadQueue.then(async () => {
    let tg = null;
    try {
      const target =
        bridgeConfig.targetChat && bridgeConfig.targetChat !== 'auto'
          ? /^-?\d+$/.test(bridgeConfig.targetChat)
            ? Number(bridgeConfig.targetChat)
            : bridgeConfig.targetChat
          : 'me';
      tg = new TelegramClient(
        new tgSessions.StringSession(bridgeConfig.sessionString),
        bridgeConfig.apiId,
        bridgeConfig.apiHash,
        { connectionRetries: 3 },
      );
      await tg.connect();
      const sent = await tg.sendFile(target, {
        file: localPath,
        caption: `SV_VAULT:${picked.file.name}`,
        forceDocument: true,
        workers: 4,
      });
      const msgId = Number(sent?.id || 0);
      if (!Number.isInteger(msgId) || msgId <= 0) {
        throw new Error('Telegram did not return a message ID');
      }
      entry.telegramMessageId = msgId;
      entry.archiveState = 'archived';
      archivedCount += 1;
      console.log(`[TorrentEngine] Archived ${picked.file.name} -> Telegram msg/${msgId}`);

      if (bridgeConfig.callbackUrl) {
        const headers = { 'Content-Type': 'application/json' };
        if (ENGINE_SECRET) headers['X-Torrent-Engine-Secret'] = ENGINE_SECRET;
        await fetch(bridgeConfig.callbackUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            infoHash: entry.infoHash,
            telegramMessageId: msgId,
            fileName: picked.file.name,
            sizeBytes: Number(picked.file.length || 0),
          }),
          signal: AbortSignal.timeout(8000),
        }).catch((err) => {
          console.warn('[TorrentEngine] Callback error:', err?.message || err);
        });
      }
    } catch (err) {
      entry.archiveState = 'error';
      entry.archiveError = err instanceof Error ? err.message : 'Telegram upload failed';
      console.error('[TorrentEngine] Telegram archive failed:', entry.archiveError);
    } finally {
      if (tg) {
        await tg.disconnect().catch(() => undefined);
      }
    }
  });
}

function signMediaToken(infoHash, fileIdx) {
  if (!ENGINE_SECRET) return '';
  return crypto
    .createHmac('sha256', ENGINE_SECRET)
    .update(`${infoHash}:${fileIdx}`)
    .digest('hex')
    .slice(0, 32);
}

function verifySecretHeader(req) {
  if (!ENGINE_SECRET) return true;
  const provided = String(req.headers['x-torrent-engine-secret'] || '').trim();
  if (!provided || provided.length !== ENGINE_SECRET.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(ENGINE_SECRET));
}

function verifyMediaRequest(req, infoHash, fileIdx) {
  if (!ENGINE_SECRET) return true;
  if (verifySecretHeader(req)) return true;
  const sig = typeof req.query.sig === 'string' ? req.query.sig.trim() : '';
  const expected = signMediaToken(infoHash, fileIdx);
  if (!sig || sig.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

function extractBtihFromMagnet(magnetUri) {
  const m = String(magnetUri || '').match(/xt=urn:btih:([a-fA-F0-9]{40}|[A-Z2-7]{32})/i);
  if (!m) return null;
  const raw = m[1];
  if (/^[a-fA-F0-9]{40}$/.test(raw)) return raw.toLowerCase();
  // Base32 32-char BTIH -> hex
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes = [];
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

function inferMimeType(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) return 'video/mp2t';
  if (lower.endsWith('.flv')) return 'video/x-flv';
  return 'application/octet-stream';
}

function pickPrimaryVideoFile(torrent) {
  const files = Array.isArray(torrent?.files) ? torrent.files : [];
  if (files.length === 0) return null;
  const videoRegex = /\.(mp4|mkv|webm|mov|avi|m4v|ts|m2ts|flv)$/i;
  const candidates = files
    .map((file, idx) => ({ file, idx }))
    .filter(({ file }) => videoRegex.test(file.name) && !/sample/i.test(file.name));
  const pool =
    candidates.length > 0
      ? candidates
      : files.map((file, idx) => ({ file, idx }));
  pool.sort((a, b) => (b.file.length || 0) - (a.file.length || 0));
  return pool[0] || null;
}

function focusTorrentOnVideoFile(torrent, fileIdx) {
  try {
    torrent.files.forEach((f, idx) => {
      if (idx === fileIdx) {
        f.select(1);
      } else if (!/\.(srt|vtt|ass)$/i.test(f.name)) {
        f.deselect();
      }
    });
  } catch {
    // Ignore file selection timing errors
  }
}

async function evictCacheIfNeeded(keepInfoHash) {
  const entries = Array.from(trackedTorrents.values());
  let totalBytes = 0;
  for (const item of entries) {
    totalBytes += Number(item.torrent?.downloaded || item.torrent?.length || 0);
  }
  const now = Date.now();
  // Prefer evicting torrents already safely archived in Telegram Vault before active unarchived streams
  entries.sort((a, b) => {
    const aArch = a.archiveState === 'archived' ? 0 : 1;
    const bArch = b.archiveState === 'archived' ? 0 : 1;
    if (aArch !== bArch) return aArch - bArch;
    return a.lastAccessAt - b.lastAccessAt;
  });

  for (const item of entries) {
    if (item.infoHash === keepInfoHash) continue;
    const isIdle = now - item.lastAccessAt > IDLE_EVICT_MS;
    const overLimit = totalBytes > MAX_CACHE_BYTES;
    if (!isIdle && !overLimit) break;

    const itemBytes = Number(item.torrent?.downloaded || item.torrent?.length || 0);
    trackedTorrents.delete(item.infoHash);
    await new Promise((resolve) => {
      try {
        item.torrent.destroy({ destroyStore: true }, () => resolve());
      } catch {
        resolve();
      }
    });
    totalBytes = Math.max(0, totalBytes - itemBytes);
  }
}

function buildStatusPayload(entry, explicitFileIdx) {
  const { torrent, infoHash } = entry;
  const picked =
    typeof explicitFileIdx === 'number' && torrent.files?.[explicitFileIdx]
      ? { file: torrent.files[explicitFileIdx], idx: explicitFileIdx }
      : pickPrimaryVideoFile(torrent);

  if (!picked || !torrent.ready) {
    return {
      status: 'downloading',
      infoHash,
      progress: Math.round((torrent.progress || 0) * 100),
      downloadSpeed: Math.round(torrent.downloadSpeed || 0),
      numPeers: torrent.numPeers || 0,
      targetName: entry.targetName || torrent.name || infoHash,
      message: 'Fetching torrent metadata & connecting to peers...',
    };
  }

  const sig = signMediaToken(infoHash, picked.idx);
  const sigQuery = sig ? `?sig=${sig}` : '';
  return {
    status: 'ready',
    infoHash,
    fileIdx: picked.idx,
    fileName: picked.file.name,
    sizeBytes: Number(picked.file.length || 0),
    progress: Math.round((torrent.progress || 0) * 100),
    downloadSpeed: Math.round(torrent.downloadSpeed || 0),
    numPeers: torrent.numPeers || 0,
    streamPath: `/stream/${infoHash}/${picked.idx}${sigQuery}`,
    downloadPath: `/download/${infoHash}/${picked.idx}${sigQuery}`,
    archiveState: entry.archiveState || 'pending',
    ...(entry.telegramMessageId
      ? {
          telegramMessageId: entry.telegramMessageId,
          tgStreamUrl: `/api/tg/stream/${entry.telegramMessageId}`,
        }
      : {}),
  };
}

app.get('/health', (_req, res) => {
  let totalBytes = 0;
  for (const entry of trackedTorrents.values()) {
    totalBytes += Number(entry.torrent?.downloaded || 0);
  }
  res.json({
    ok: true,
    engine: 'streamvault-webtorrent',
    activeTorrents: trackedTorrents.size,
    diskUsedBytes: totalBytes,
    maxCacheBytes: MAX_CACHE_BYTES,
    telegramBridgeReady: isTelegramBridgeReady(),
    archivedCount,
  });
});

app.post('/api/config/telegram', (req, res) => {
  if (!verifySecretHeader(req)) {
    res.status(401).json({ error: 'Unauthorized torrent engine secret.' });
    return;
  }
  const { apiId, apiHash, sessionString, targetChat, callbackUrl } = req.body || {};
  const parsedApiId = Number(apiId || 0);
  if (!Number.isInteger(parsedApiId) || parsedApiId <= 0 || typeof apiHash !== 'string' || typeof sessionString !== 'string' || !sessionString.trim()) {
    res.status(400).json({ error: 'Valid Telegram apiId, apiHash, and sessionString are required.' });
    return;
  }
  saveBridgeConfig({
    apiId: parsedApiId,
    apiHash: apiHash.trim(),
    sessionString: sessionString.trim(),
    targetChat: typeof targetChat === 'string' && targetChat.trim() ? targetChat.trim() : 'auto',
    ...(typeof callbackUrl === 'string' && callbackUrl.trim() ? { callbackUrl: callbackUrl.trim() } : {}),
  });

  for (const entry of trackedTorrents.values()) {
    if (entry.torrent.done && (!entry.archiveState || entry.archiveState === 'unconfigured')) {
      void uploadCompletedEntryToTelegram(entry);
    }
  }
  res.json({ ok: true, telegramBridgeReady: isTelegramBridgeReady() });
});

app.post('/api/torrent/add', async (req, res) => {
  if (!verifySecretHeader(req)) {
    res.status(401).json({ error: 'Unauthorized torrent engine secret.' });
    return;
  }

  const { magnetUri, torrentBase64, targetName, waitMs, callbackUrl } = req.body || {};
  if (typeof callbackUrl === 'string' && callbackUrl.trim() && callbackUrl.trim() !== bridgeConfig.callbackUrl) {
    saveBridgeConfig({ callbackUrl: callbackUrl.trim() });
  }
  let source = null;
  let knownHash = null;

  if (typeof torrentBase64 === 'string' && torrentBase64.trim()) {
    source = Buffer.from(torrentBase64.replace(/^data:[^;]+;base64,/i, '').trim(), 'base64');
  } else if (typeof magnetUri === 'string' && /^magnet:\?.*xt=urn:(?:btih|btmh):/i.test(magnetUri.trim())) {
    source = magnetUri.trim();
    knownHash = extractBtihFromMagnet(source);
  } else {
    res.status(400).json({ error: 'Provide magnetUri or torrentBase64.' });
    return;
  }

  const waitLimitMs = Math.min(15_000, Math.max(1000, Number(waitMs || 7000)));

  try {
    let entry = knownHash ? trackedTorrents.get(knownHash) : null;

    if (!entry) {
      const torrent = await new Promise((resolve, reject) => {
        const added = client.add(source, {
          path: DATA_DIR,
          destroyStoreOnDestroy: true,
        });
        const onError = (err) => {
          reject(err instanceof Error ? err : new Error(String(err)));
        };
        added.once('error', onError);
        if (added.infoHash) {
          added.removeListener('error', onError);
          resolve(added);
        } else {
          added.once('infoHash', () => {
            added.removeListener('error', onError);
            resolve(added);
          });
        }
      });

      const infoHash = String(torrent.infoHash).toLowerCase();
      entry = trackedTorrents.get(infoHash) || {
        torrent,
        infoHash,
        targetName: String(targetName || torrent.name || infoHash),
        createdAt: Date.now(),
        lastAccessAt: Date.now(),
        archiveState: 'pending',
      };
      trackedTorrents.set(infoHash, entry);
      torrent.once('done', () => {
        void uploadCompletedEntryToTelegram(entry);
      });
      if (torrent.done) {
        void uploadCompletedEntryToTelegram(entry);
      }
      void evictCacheIfNeeded(infoHash);
    }

    entry.lastAccessAt = Date.now();
    if (!entry.torrent.ready) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, waitLimitMs);
        entry.torrent.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    if (entry.torrent.ready) {
      const picked = pickPrimaryVideoFile(entry.torrent);
      if (picked) {
        focusTorrentOnVideoFile(entry.torrent, picked.idx);
      }
    }

    res.json(buildStatusPayload(entry));
  } catch (err) {
    res.status(502).json({
      status: 'error',
      error: err instanceof Error ? err.message : 'Failed to initialize torrent.',
    });
  }
});

app.get('/api/torrent/status', (req, res) => {
  if (!verifySecretHeader(req)) {
    res.status(401).json({ error: 'Unauthorized torrent engine secret.' });
    return;
  }
  const infoHash = String(req.query.infoHash || '').trim().toLowerCase();
  const fileIdx =
    req.query.fileIdx !== undefined && /^\d+$/.test(String(req.query.fileIdx))
      ? Number(req.query.fileIdx)
      : undefined;

  if (!infoHash || !trackedTorrents.has(infoHash)) {
    res.status(404).json({ status: 'error', error: 'Torrent not active in engine.' });
    return;
  }

  const entry = trackedTorrents.get(infoHash);
  entry.lastAccessAt = Date.now();
  if (entry.torrent.ready) {
    const picked =
      typeof fileIdx === 'number' && entry.torrent.files?.[fileIdx]
        ? { file: entry.torrent.files[fileIdx], idx: fileIdx }
        : pickPrimaryVideoFile(entry.torrent);
    if (picked) focusTorrentOnVideoFile(entry.torrent, picked.idx);
  }
  res.json(buildStatusPayload(entry, fileIdx));
});

function handleMediaStream(isDownload) {
  return (req, res) => {
    const infoHash = String(req.params.infoHash || '').trim().toLowerCase();
    const fileIdx = Number(req.params.fileIdx || 0);
    if (!verifyMediaRequest(req, infoHash, fileIdx)) {
      res.status(403).json({ error: 'Invalid or missing stream signature.' });
      return;
    }

    const entry = trackedTorrents.get(infoHash);
    if (!entry || !entry.torrent.ready) {
      res.status(404).json({ error: 'Torrent is not active or still fetching metadata.' });
      return;
    }

    const file = entry.torrent.files?.[fileIdx];
    if (!file) {
      res.status(404).json({ error: 'Video file index not found in torrent.' });
      return;
    }

    entry.lastAccessAt = Date.now();
    focusTorrentOnVideoFile(entry.torrent, fileIdx);

    const total = Number(file.length || 0);
    if (total <= 0) {
      res.status(404).json({ error: 'Empty torrent file.' });
      return;
    }

    const mimeType = inferMimeType(file.name);
    const safeName = path.basename(file.name || 'streamvault.mp4').replace(/["\r\n]/g, '_');

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    if (isDownload) {
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    }

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = total - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const m = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/i);
      if (!m) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      start = m[1] ? Number(m[1]) : 0;
      end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    }

    const contentLength = end - start + 1;
    res.status(statusCode);
    res.setHeader('Content-Length', String(contentLength));

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const readStream = file.createReadStream({ start, end });
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      try {
        readStream.destroy();
      } catch {
        // Ignore cleanup errors
      }
    };

    req.on('close', cleanup);
    readStream.on('error', (err) => {
      console.error('[TorrentEngine] ReadStream error:', err?.message || err);
      cleanup();
      if (!res.headersSent) {
        res.status(502).end();
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    readStream.pipe(res);
  };
}

app.get('/stream/:infoHash/:fileIdx', handleMediaStream(false));
app.head('/stream/:infoHash/:fileIdx', handleMediaStream(false));
app.get('/download/:infoHash/:fileIdx', handleMediaStream(true));
app.head('/download/:infoHash/:fileIdx', handleMediaStream(true));

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[StreamVault Torrent Engine] Listening on http://0.0.0.0:${PORT}`);
  console.log(`[StreamVault Torrent Engine] Cache dir: ${DATA_DIR} (max ${(MAX_CACHE_BYTES / 1024 ** 3).toFixed(0)} GB)`);
});

function shutdown() {
  console.log('[StreamVault Torrent Engine] Shutting down...');
  server.close(() => undefined);
  client.destroy(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

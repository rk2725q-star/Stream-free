import 'dotenv/config';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { telegramStorage } from './lib/telegramStorage.js';
import { getMediaBinaries, hlsTranscoder, probeMediaUrl } from './lib/hlsTranscoder.js';
import { decryptVaultPayload, encryptVaultPayload } from './lib/vaultCrypto.js';
import {
  QUALITY_RANK,
  fetchAutoMetadata,
  inferPrintTypeFromTextOrUrl,
  inferQualityFromTextOrUrl,
  normalizeDuplicateKey,
  parseSizeBytesFromTextOrUrl,
  scoreCommunityCopyQuality,
  type PrintType,
  type StreamQuality,
} from './lib/communityMetadata.js';
import {
  isFamelackUrl,
  isLiveChannelUrlHint,
  resolveFamelackChannel,
} from './lib/liveChannels.js';
import {
  extractReleaseDetailsFromName,
  parseMagnetUri,
  parseTorrentBuffer,
  type ParsedTorrentInfo,
} from './lib/torrentParser.js';
import {
  CustomTorrentEngineClient,
  extractInfoHashFromMagnet,
  type TorrentResolveResult,
} from './lib/torrentEngine.js';
import { nativeTorrentEngine } from './lib/nativeTorrentEngine.js';
import {
  addContentToPrivateFiles,
  autoOrganizeMxFolders,
  copyPrivateNodes,
  createPrivateFolder,
  deletePrivateNodes,
  deriveStorageItemIds,
  ensureUserFileSystem,
  movePrivateNodes,
  removeContentFromPrivateFiles,
  renamePrivateNode,
  type FileNodeRef,
  type UserPrivateFileSystem,
} from './lib/userFileManager.js';
import {
  getMkvPatchWindowEnd,
  isEbmlStream,
  parseContainerAudioTracks,
  patchMkvDefaultAudioTrack,
  type MkvAudioTrackInfo,
} from './lib/mkvTracks.js';
import {
  buildUniqueTvCodeMap,
  computeLegacyTvShortCode5,
  computeLegacyTvShortCode7,
  computeLegacyTvShortCode8,
  computeTvShortCode,
  normalizeTvCodeInput,
} from './src/lib/tvCode.js';

function isValidEmailFormat(email: unknown): email is string {
  return (
    typeof email === 'string' &&
    email.trim().length >= 3 &&
    email.trim().length <= 160 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  );
}

function deriveSigningKey(): string {
  const explicit = (process.env.SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  const seed = [
    process.env.ENCRYPTION_KEY || '',
    process.env.ADMIN_SECRET || '',
    process.env.TELEGRAM_BOT_TOKEN || '',
    process.env.STORAGE_CHANNEL_ID || '',
    process.env.TELEGRAM_API_ID || '',
    process.env.TELEGRAM_API_HASH || '',
    process.env.TELEGRAM_SESSION_STRING || '',
  ]
    .map((v) => v.trim())
    .filter(Boolean)
    .join(':');
  if (seed) {
    return crypto
      .createHmac('sha256', 'streamvault-serverless-signing-key-v1')
      .update(seed)
      .digest('hex');
  }
  const keyFile = path.resolve(process.cwd(), 'data', '.signing-key');
  try {
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) return hex;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, generated, { encoding: 'utf8', mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

// Deterministic across serverless instances when env credentials are configured
const SESSION_SIGNING_KEY = deriveSigningKey();
const ADMIN_COOKIE_NAME = 'sv_admin_session';
const USER_COOKIE_NAME = 'sv_user_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const USER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

interface ClaimedAdminSecret {
  salt: string;
  hashHex: string;
}
let claimedAdminSecret: ClaimedAdminSecret | null = null;

function hashPasswordScrypt(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

const ENV_ADMIN_SALT = crypto.randomBytes(16).toString('hex');
const ENV_ADMIN_HASH =
  process.env.ADMIN_SECRET && process.env.ADMIN_SECRET.trim().length > 0
    ? hashPasswordScrypt(process.env.ADMIN_SECRET.trim(), ENV_ADMIN_SALT)
    : null;

function isEnvSecretConfigured(): boolean {
  return Boolean(ENV_ADMIN_HASH);
}

function verifyAdminPassword(candidate: string): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  if (ENV_ADMIN_HASH) {
    const candidateHash = Buffer.from(hashPasswordScrypt(candidate, ENV_ADMIN_SALT), 'hex');
    const targetHash = Buffer.from(ENV_ADMIN_HASH, 'hex');
    return candidateHash.length === targetHash.length && crypto.timingSafeEqual(candidateHash, targetHash);
  }
  if (claimedAdminSecret) {
    const candidateHash = Buffer.from(hashPasswordScrypt(candidate, claimedAdminSecret.salt), 'hex');
    const targetHash = Buffer.from(claimedAdminSecret.hashHex, 'hex');
    return candidateHash.length === targetHash.length && crypto.timingSafeEqual(candidateHash, targetHash);
  }
  return false;
}

const RATE_WINDOW_MS = 15 * 60 * 1000;
const RATE_MAX_ATTEMPTS = 5;
const authAttempts = new Map<string, { count: number; resetAt: number }>();

function checkAdminRateLimit(req: Request, res: Response, next: NextFunction): void {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = authAttempts.get(clientIp);

  if (!entry || now > entry.resetAt) {
    authAttempts.set(clientIp, { count: 1, resetAt: now + RATE_WINDOW_MS });
    next();
    return;
  }

  if (entry.count >= RATE_MAX_ATTEMPTS) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfterSec));
    res.status(429).json({
      error: `Too many authentication attempts. Try again in ${Math.ceil(retryAfterSec / 60)} minute(s).`,
    });
    return;
  }

  entry.count += 1;
  next();
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = decodeURIComponent(part.slice(eqIndex + 1).trim());
    result[key] = val;
  }
  return result;
}

interface AdminTokenPayload {
  role?: string;
  email?: string;
  exp?: number;
}

function createSignedAdminToken(adminEmail: string): string {
  const payload = JSON.stringify({
    role: 'admin',
    email: adminEmail.trim().toLowerCase(),
    exp: Date.now() + SESSION_TTL_MS,
    nonce: crypto.randomBytes(12).toString('hex'),
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function decodeSignedAdminToken(token: string | undefined): AdminTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payloadB64).digest();
  const actualSig = Buffer.from(sigB64, 'base64url');
  if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as AdminTokenPayload;
    if (parsed.role === 'admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now()) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function isHttpsRequest(req: Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return req.secure || xfProto.includes('https');
}

function setAdminSessionCookie(req: Request, res: Response, token: string): void {
  const secure = isHttpsRequest(req);
  res.cookie(ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

function clearAdminSessionCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  res.clearCookie(ADMIN_COOKIE_NAME, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
  });
}

interface SignedUserClaims {
  uid: string;
  name?: string;
  email?: string;
  role?: 'user' | 'admin';
}

function createSignedUserToken(uid: string, meta?: { name?: string; email?: string; role?: 'user' | 'admin' }): string {
  const encMeta = meta ? encryptVaultPayload(meta) : undefined;
  const payload = JSON.stringify({
    role: 'user',
    uid,
    ...(encMeta ? { sec: encMeta } : {}),
    exp: Date.now() + USER_SESSION_TTL_MS,
    nonce: crypto.randomBytes(10).toString('hex'),
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function decodeSignedUserToken(token: string | undefined): SignedUserClaims | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payloadB64).digest();
  const actualSig = Buffer.from(sigB64, 'base64url');
  if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      role?: string;
      uid?: string;
      sec?: unknown;
      exp?: number;
    };
    if (
      parsed.role === 'user' &&
      typeof parsed.uid === 'string' &&
      typeof parsed.exp === 'number' &&
      parsed.exp > Date.now()
    ) {
      let meta: { name?: string; email?: string; role?: 'user' | 'admin' } = {};
      if (parsed.sec) {
        try {
          meta = decryptVaultPayload<{ name?: string; email?: string; role?: 'user' | 'admin' }>(parsed.sec) || {};
        } catch {
          meta = {};
        }
      }
      return { uid: parsed.uid, ...meta };
    }
    return null;
  } catch {
    return null;
  }
}

function setUserSessionCookie(req: Request, res: Response, token: string): void {
  const secure = isHttpsRequest(req);
  res.cookie(USER_COOKIE_NAME, token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: USER_SESSION_TTL_MS,
  });
}

function clearUserSessionCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  res.clearCookie(USER_COOKIE_NAME, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
  });
}

function verifyCsrfOrigin(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
  const customHeader = req.headers['x-requested-with'];

  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) {
        next();
        return;
      }
    } catch {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
  }

  if (customHeader === 'StreamVault') {
    next();
    return;
  }

  res.status(403).json({ error: 'Cross-site request rejected.' });
}

interface AuthenticatedRequest extends Request {
  adminEmail?: string;
}

function requireAdminSession(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[ADMIN_COOKIE_NAME];
  const bearerHeader = req.headers.authorization;
  const bearerToken =
    bearerHeader && bearerHeader.startsWith('Bearer ') ? bearerHeader.slice(7).trim() : undefined;

  const decoded = decodeSignedAdminToken(cookieToken) ?? decodeSignedAdminToken(bearerToken);
  if (decoded) {
    req.adminEmail = decoded.email || 'admin';
    next();
    return;
  }

  res.status(401).json({ error: 'Admin session required.' });
}

function isMagnetUri(rawUrl: string): boolean {
  return /^magnet:\?.*xt=urn:(?:btih|btmh):/i.test(rawUrl.trim());
}

function extractTelegramStreamMessageId(rawUrl: string): number | null {
  const trimmed = rawUrl.trim();
  const m = trimmed.match(/^(?:tg:\/\/msg\/|\/api\/tg\/stream\/)(\d{1,20})/i);
  if (m) {
    const id = Number(m[1]);
    return Number.isInteger(id) && id > 0 ? id : null;
  }
  const tMe = trimmed.match(/^https?:\/\/(?:t\.me|telegram\.me)\/(?:c\/\d+|[A-Za-z0-9_]{3,64})\/(\d{1,20})/i);
  if (tMe) {
    const id = Number(tMe[1]);
    return Number.isInteger(id) && id > 0 ? id : null;
  }
  return null;
}

function normalizeTelegramStreamUrl(rawUrl: string): string {
  const tgId = extractTelegramStreamMessageId(rawUrl);
  return tgId ? `/api/tg/stream/${tgId}` : rawUrl.trim();
}

function validateStreamUrlSafety(rawUrl: string): { valid: boolean; reason?: string } {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length < 8 || rawUrl.length > 4000) {
    return { valid: false, reason: 'Stream URL must be between 8 and 4000 characters.' };
  }
  const trimmed = rawUrl.replace(/[\r\n\t]+/g, '').trim();
  if (/^(tg:\/\/msg\/\d+(?:\?.*)?|\/(?:f|api\/(?:tg|files|torrent\/native)\/stream)\/.+)$/i.test(trimmed)) {
    return { valid: true };
  }
  if (/^magnet:/i.test(trimmed)) {
    if (!parseMagnetUri(trimmed)) {
      return { valid: false, reason: 'Invalid magnet URI (missing btih infohash).' };
    }
    return { valid: true };
  }
  const normalizedHttp = /\s/.test(trimmed) ? trimmed.replace(/ /g, '%20') : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(normalizedHttp);
  } catch {
    return { valid: false, reason: 'Stream URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Stream URL must be http(s), tg://msg/, or a magnet link.' };
  }
  const lowerPath = parsed.pathname.toLowerCase();
  if (/\.(zip|rar|7z)$/.test(lowerPath) || lowerPath.includes('/get_zip_')) {
    return {
      valid: false,
      reason: 'Archive links (.zip/.rar) cannot stream. Provide the inner direct video URL, magnet link, or Telegram Vault file instead.',
    };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname === '169.254.169.254' ||
    hostname.startsWith('10.') ||
    hostname.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
  ) {
    return { valid: false, reason: 'Private or loopback network addresses are not permitted.' };
  }
  return { valid: true };
}

function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^::ffff:/, '');
  const version = net.isIP(normalized);
  if (version === 4) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
    if (normalized.startsWith('fe80') || normalized.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function resolveAndVerifyPublicUrl(rawUrl: string): Promise<{ ok: boolean; url?: URL; reason?: string }> {
  const basic = validateStreamUrlSafety(rawUrl);
  if (!basic.valid) return { ok: false, reason: basic.reason };
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Only HTTP/HTTPS stream URLs can be fetched.' };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, reason: 'Private or loopback network addresses are not permitted.' };
    }
    return { ok: true, url: parsed };
  }
  try {
    const records = await dns.lookup(host, { all: true });
    if (!records || records.length === 0) {
      return { ok: false, reason: 'Could not resolve stream hostname.' };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { ok: false, reason: 'Stream hostname resolves to a restricted network address.' };
      }
    }
    return { ok: true, url: parsed };
  } catch {
    return { ok: false, reason: 'DNS lookup failed for stream hostname.' };
  }
}

function inferIndustryFromLanguage(language?: string): string {
  const lang = (language || '').trim().toLowerCase();
  if (lang.includes('tamil')) return 'Tamil (Kollywood)';
  if (lang.includes('telugu') || lang.includes('telegu')) return 'Telugu (Tollywood)';
  if (lang.includes('kannada') || lang.includes('karnataka')) return 'Kannada (Karnataka)';
  if (lang.includes('malayalam')) return 'Malayalam (Mollywood)';
  if (lang.includes('hindi')) return 'Hindi (Bollywood)';
  if (lang.includes('english')) return 'Hollywood';
  return 'World Cinema';
}

function isValidThumbnailUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length < 1 || trimmed.length > 250000) return false;
  return /^(https?:\/\/.+|data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$|\/src\/assets\/images\/.+|\/uploads\/.+|\/api\/tg\/(?:media|stream)\/\d+|\/api\/tg\/file\/[A-Za-z0-9_-]{8,220})$/.test(
    trimmed,
  );
}

interface ServerSeriesEpisode {
  id: string;
  episodeNumber: number;
  title: string;
  duration: string;
  streamUrl: string;
}

interface ServerSeriesSeason {
  seasonNumber: number;
  title: string;
  episodes: ServerSeriesEpisode[];
}

export interface ServerBackupStreamSource {
  id: string;
  streamUrl: string;
  sourceMagnet?: string;
  quality?: StreamQuality;
  sizeBytes?: number;
  addedByName?: string;
  addedAtMs: number;
}

interface ServerContentItem {
  id: string;
  title: string;
  type: 'movie' | 'series' | 'live';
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
  seasons?: ServerSeriesSeason[];
  featured: boolean;
  quality?: StreamQuality;
  printType?: PrintType;
  privateOnly?: boolean;
  sizeBytes?: number;
  sourceMagnet?: string;
  backupSources?: ServerBackupStreamSource[];
  deadReportKeys?: string[];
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

function sanitizeSlugId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base || 'title'}-${suffix}`;
}

function validateServerContentPayload(
  body: unknown,
  options?: { allowEmptyThumbnail?: boolean },
): {
  error?: string;
  data?: Omit<
    ServerContentItem,
    'id' | 'views' | 'weeklyViews' | 'dailyViews' | 'lastViewedAtMs' | 'createdAtMs' | 'updatedAtMs' | 'createdBy' | 'uploadSource' | 'uploadedByUid' | 'uploadedByName'
  >;
} {
  if (!body || typeof body !== 'object') {
    return { error: 'Invalid request body.' };
  }
  const b = body as Record<string, unknown>;
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (title.length < 1 || title.length > 160) {
    return { error: 'Title must be between 1 and 160 characters.' };
  }
  const type =
    b.type === 'live' ? 'live' : b.type === 'series' ? 'series' : b.type === 'movie' ? 'movie' : null;
  if (!type) {
    return { error: 'Type must be movie, series, or live.' };
  }
  const year = Number(b.year);
  if (!Number.isInteger(year) || year < 1900 || year > 2100) {
    return { error: 'Year must be an integer between 1900 and 2100.' };
  }
  const imdb = Number(b.imdb);
  if (Number.isNaN(imdb) || imdb < 0 || imdb > 10) {
    return { error: 'IMDb rating must be between 0 and 10.' };
  }
  const duration = typeof b.duration === 'string' ? b.duration.trim() : '';
  if (duration.length < 1 || duration.length > 60) {
    return { error: 'Duration must be between 1 and 60 characters.' };
  }
  const genre = Array.isArray(b.genre)
    ? b.genre
        .filter((g): g is string => typeof g === 'string' && g.trim().length > 0 && g.trim().length <= 40)
        .map((g) => g.trim())
        .slice(0, 8)
    : [];
  if (genre.length === 0) {
    return { error: 'Select between 1 and 8 genres.' };
  }
  const language = typeof b.language === 'string' ? b.language.trim() : '';
  if (language.length < 1 || language.length > 80) {
    return { error: 'Language must be between 1 and 80 characters.' };
  }
  const industry =
    typeof b.industry === 'string' && b.industry.trim().length > 0
      ? b.industry.trim()
      : inferIndustryFromLanguage(language);
  if (industry.length < 1 || industry.length > 60) {
    return { error: 'Industry must be between 1 and 60 characters.' };
  }
  const description = typeof b.description === 'string' ? b.description.trim() : '';
  if (description.length < 1 || description.length > 2000) {
    return { error: 'Description must be between 1 and 2000 characters.' };
  }
  const thumbRaw = typeof b.thumbnailUrl === 'string' ? b.thumbnailUrl.trim() : '';
  if (thumbRaw.length > 0 || !options?.allowEmptyThumbnail) {
    if (!isValidThumbnailUrl(thumbRaw)) {
      return { error: 'Provide a valid thumbnail image URL or upload an image.' };
    }
  }
  const rawStreamInput = typeof b.streamUrl === 'string' ? b.streamUrl.trim() : '';
  const streamUrl = normalizeTelegramStreamUrl(rawStreamInput);
  const streamCheck = validateStreamUrlSafety(streamUrl);
  if (!streamCheck.valid) {
    return { error: streamCheck.reason || 'Invalid stream URL.' };
  }

  let seasons: ServerSeriesSeason[] | undefined;
  if (type === 'series' && Array.isArray(b.seasons) && b.seasons.length > 0) {
    if (b.seasons.length > 30) {
      return { error: 'Maximum 30 seasons allowed per series.' };
    }
    const normalizedSeasons: ServerSeriesSeason[] = [];
    for (let sIdx = 0; sIdx < b.seasons.length; sIdx += 1) {
      const rawSeason = b.seasons[sIdx] as Record<string, unknown> | null;
      if (!rawSeason || typeof rawSeason !== 'object') {
        return { error: `Invalid season at position ${sIdx + 1}.` };
      }
      const seasonNumber = Number(rawSeason.seasonNumber ?? sIdx + 1);
      if (!Number.isInteger(seasonNumber) || seasonNumber < 1 || seasonNumber > 50) {
        return { error: 'Season number must be between 1 and 50.' };
      }
      const seasonTitle = typeof rawSeason.title === 'string' ? rawSeason.title.trim() : '';
      if (seasonTitle.length < 1 || seasonTitle.length > 80) {
        return { error: `Season ${seasonNumber} title must be 1–80 characters.` };
      }
      const rawEpisodes = Array.isArray(rawSeason.episodes) ? rawSeason.episodes : [];
      if (rawEpisodes.length === 0 || rawEpisodes.length > 100) {
        return { error: `Season ${seasonNumber} must have 1–100 episodes.` };
      }
      const normalizedEpisodes: ServerSeriesEpisode[] = [];
      for (let eIdx = 0; eIdx < rawEpisodes.length; eIdx += 1) {
        const rawEp = rawEpisodes[eIdx] as Record<string, unknown> | null;
        if (!rawEp || typeof rawEp !== 'object') {
          return { error: `Invalid episode in Season ${seasonNumber}.` };
        }
        const epId =
          typeof rawEp.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(rawEp.id)
            ? rawEp.id
            : `s${seasonNumber}-e${eIdx + 1}`;
        const episodeNumber = Number(rawEp.episodeNumber ?? eIdx + 1);
        const epTitle = typeof rawEp.title === 'string' ? rawEp.title.trim() : '';
        const epDuration = typeof rawEp.duration === 'string' ? rawEp.duration.trim() : '';
        const epStreamRaw = typeof rawEp.streamUrl === 'string' ? rawEp.streamUrl.trim() : '';
        const epStreamUrl = normalizeTelegramStreamUrl(epStreamRaw);
        if (!Number.isInteger(episodeNumber) || episodeNumber < 1 || episodeNumber > 500) {
          return { error: `Invalid episode number in Season ${seasonNumber}.` };
        }
        if (epTitle.length < 1 || epTitle.length > 160) {
          return { error: `Season ${seasonNumber} Episode ${episodeNumber} needs a title (1–160 chars).` };
        }
        if (epDuration.length < 1 || epDuration.length > 40) {
          return { error: `Season ${seasonNumber} Episode ${episodeNumber} needs a duration.` };
        }
        const epUrlCheck = validateStreamUrlSafety(epStreamUrl);
        if (!epUrlCheck.valid) {
          return {
            error: `Season ${seasonNumber} Episode ${episodeNumber}: ${epUrlCheck.reason || 'Invalid stream URL.'}`,
          };
        }
        normalizedEpisodes.push({
          id: epId,
          episodeNumber,
          title: epTitle,
          duration: epDuration,
          streamUrl: epStreamUrl,
        });
      }
      normalizedSeasons.push({
        seasonNumber,
        title: seasonTitle,
        episodes: normalizedEpisodes,
      });
    }
    seasons = normalizedSeasons;
  }

  const rawQuality = typeof b.quality === 'string' ? b.quality.trim().toUpperCase() : '';
  const quality: StreamQuality | undefined =
    rawQuality === 'SD' || rawQuality === 'HD' || rawQuality === 'FHD' || rawQuality === '4K'
      ? (rawQuality as StreamQuality)
      : inferQualityFromTextOrUrl(streamUrl) || undefined;
  const rawPrintType = typeof b.printType === 'string' ? b.printType.trim().toUpperCase() : '';
  const urlPrint = inferPrintTypeFromTextOrUrl(streamUrl);
  const printType: PrintType | undefined =
    rawPrintType === 'HQ' || urlPrint.printType === 'HQ'
      ? 'HQ'
      : rawPrintType === 'HD' || urlPrint.printType === 'HD'
        ? 'HD'
        : undefined;
  const privateOnly = printType === 'HQ' || Boolean(b.privateOnly);
  const collections = Array.isArray(b.collections)
    ? b.collections
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0 && c.trim().length <= 40)
        .map((c) => c.trim())
        .slice(0, 6)
    : undefined;
  const rawSize = Number(b.sizeBytes);
  const sizeBytes =
    Number.isFinite(rawSize) && rawSize > 0
      ? Math.round(rawSize)
      : parseSizeBytesFromTextOrUrl(streamUrl);
  const rawSourceMagnet = typeof b.sourceMagnet === 'string' ? b.sourceMagnet.trim() : '';
  const sourceMagnet =
    rawSourceMagnet && isMagnetUri(rawSourceMagnet) && rawSourceMagnet.length <= 4000
      ? rawSourceMagnet
      : undefined;

  return {
    data: {
      title,
      type,
      year,
      imdb: Number(imdb.toFixed(1)),
      duration,
      genre,
      language,
      industry,
      ...(collections && collections.length > 0 ? { collections } : {}),
      description,
      thumbnailUrl: thumbRaw,
      streamUrl,
      ...(quality ? { quality } : {}),
      ...(printType ? { printType } : {}),
      ...(privateOnly ? { privateOnly: true } : {}),
      ...(sizeBytes ? { sizeBytes } : {}),
      ...(sourceMagnet ? { sourceMagnet } : {}),
      ...(seasons ? { seasons } : {}),
      featured: Boolean(b.featured),
    },
  };
}

interface CatalogStorageEnvelope {
  items: ServerContentItem[];
  deletedIds?: Record<string, number>;
  savedAtMs?: number;
}

function parseCatalogStorageData(raw: unknown): {
  items: ServerContentItem[];
  deletedIds: Record<string, number>;
} | null {
  if (Array.isArray(raw)) {
    return {
      items: (raw as ServerContentItem[]).map((item) => ({
        ...item,
        industry: item.industry?.trim() || inferIndustryFromLanguage(item.language),
      })),
      deletedIds: {},
    };
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as CatalogStorageEnvelope).items)) {
    const env = raw as CatalogStorageEnvelope;
    return {
      items: env.items.map((item) => ({
        ...item,
        industry: item.industry?.trim() || inferIndustryFromLanguage(item.language),
      })),
      deletedIds: env.deletedIds && typeof env.deletedIds === 'object' ? { ...env.deletedIds } : {},
    };
  }
  return null;
}

function pruneOldTombstones(deletedIds: Record<string, number>): Record<string, number> {
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const next: Record<string, number> = {};
  for (const [id, ts] of Object.entries(deletedIds)) {
    if (typeof ts === 'number' && ts >= cutoff) {
      next[id] = ts;
    }
  }
  return next;
}

class CatalogStore {
  private readonly dataFile: string;
  private items: ServerContentItem[] = [];
  private deletedIds: Record<string, number> = {};
  private version = 1;
  private etag = '"v1-empty"';
  private lastSyncedAt = 0;
  private syncInFlight: Promise<boolean> | null = null;
  private readonly sseClients = new Set<Response>();
  public telegramSynced = false;
  public lastTelegramError: string | null = null;

  constructor(dataDir: string) {
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
    } catch {
      // Non-fatal
    }
    this.dataFile = path.resolve(dataDir, 'catalog.json');
    this.loadFromDisk();
    this.recomputeEtag();
  }

  private isTelegramEnabled(): boolean {
    return telegramStorage.isReady();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.dataFile)) return;
      const raw = fs.readFileSync(this.dataFile, 'utf8');
      const parsed = parseCatalogStorageData(JSON.parse(raw) as unknown);
      if (parsed) {
        this.items = parsed.items;
        this.deletedIds = pruneOldTombstones(parsed.deletedIds);
      }
    } catch {
      this.items = [];
      this.deletedIds = {};
    }
  }

  private flushNow(): void {
    try {
      const tmpFile = `${this.dataFile}.tmp`;
      const payload: CatalogStorageEnvelope = {
        items: this.items,
        deletedIds: pruneOldTombstones(this.deletedIds),
        savedAtMs: Date.now(),
      };
      fs.writeFileSync(tmpFile, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpFile, this.dataFile);
    } catch {
      // Non-fatal on ephemeral environments
    }
  }

  public async ensureFresh(maxAgeMs = process.env.VERCEL ? 1500 : 8000): Promise<void> {
    if (!this.isTelegramEnabled()) {
      return;
    }
    if (Date.now() - this.lastSyncedAt < maxAgeMs && this.telegramSynced) {
      return;
    }
    await this.syncFromTelegram();
  }

  public async syncFromTelegram(): Promise<boolean> {
    if (!this.isTelegramEnabled()) {
      return true;
    }
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = (async () => {
      try {
        const res = await telegramStorage.kvGet<unknown>('streamvault_catalog');
        if (res.found) {
          const parsed = parseCatalogStorageData(res.data);
          if (!parsed) {
            throw new Error('Invalid catalog format stored in Telegram.');
          }
          const combinedDeleted: Record<string, number> = { ...parsed.deletedIds };
          let hadUnsynced = false;

          for (const [delId, delTs] of Object.entries(this.deletedIds)) {
            if (delTs > (combinedDeleted[delId] ?? 0)) {
              combinedDeleted[delId] = delTs;
              hadUnsynced = true;
            }
          }

          const mergedMap = new Map<string, ServerContentItem>();
          for (const remoteItem of parsed.items) {
            const delTs = combinedDeleted[remoteItem.id] ?? 0;
            if (delTs < remoteItem.updatedAtMs) {
              mergedMap.set(remoteItem.id, remoteItem);
            }
          }

          for (const localItem of this.items) {
            const delTs = combinedDeleted[localItem.id] ?? 0;
            if (delTs >= localItem.updatedAtMs) {
              continue;
            }
            const existing = mergedMap.get(localItem.id);
            if (!existing || localItem.updatedAtMs > existing.updatedAtMs) {
              mergedMap.set(localItem.id, localItem);
              hadUnsynced = true;
            }
          }

          this.deletedIds = pruneOldTombstones(combinedDeleted);
          this.items = Array.from(mergedMap.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
          this.version += 1;
          this.recomputeEtag();
          this.flushNow();
          this.broadcast();
          if (hadUnsynced) {
            await telegramStorage.kvPut('streamvault_catalog', {
              items: this.items,
              deletedIds: this.deletedIds,
              savedAtMs: Date.now(),
            });
          }
        } else if (this.items.length > 0 || Object.keys(this.deletedIds).length > 0) {
          await telegramStorage.kvPut('streamvault_catalog', {
            items: this.items,
            deletedIds: pruneOldTombstones(this.deletedIds),
            savedAtMs: Date.now(),
          });
        }
        this.telegramSynced = true;
        this.lastTelegramError = null;
        this.lastSyncedAt = Date.now();
        return true;
      } catch (err) {
        this.telegramSynced = false;
        this.lastTelegramError = err instanceof Error ? err.message : 'Telegram sync failed';
        return false;
      } finally {
        this.syncInFlight = null;
      }
    })();
    return this.syncInFlight;
  }

  public async pushToTelegramNow(): Promise<boolean> {
    if (!this.isTelegramEnabled()) {
      return false;
    }
    try {
      const envelope: CatalogStorageEnvelope = {
        items: this.items,
        deletedIds: pruneOldTombstones(this.deletedIds),
        savedAtMs: Date.now(),
      };
      await telegramStorage.kvPut('streamvault_catalog', envelope);
      this.telegramSynced = true;
      this.lastTelegramError = null;
      this.lastSyncedAt = Date.now();
      return true;
    } catch (err) {
      this.telegramSynced = false;
      this.lastTelegramError = err instanceof Error ? err.message : 'Telegram save failed';
      return false;
    }
  }

  private recomputeEtag(): void {
    const signature = this.items.map((i) => `${i.id}:${i.updatedAtMs}:${i.featured ? 1 : 0}:${i.views}`).join('|');
    const hash = crypto.createHash('sha1').update(`${this.items.length}:${signature}`).digest('hex').slice(0, 12);
    this.etag = `W/"v${this.items.length}-${hash}"`;
  }

  private getPublicItems(): ServerContentItem[] {
    return this.items.filter((i) => !i.privateOnly && i.printType !== 'HQ');
  }

  public getPrivateItemsForUser(uid: string): ServerContentItem[] {
    return this.items.filter(
      (i) => (i.privateOnly || i.printType === 'HQ') && i.uploadedByUid === uid,
    );
  }

  private broadcast(): void {
    const payload = `event: catalog\ndata: ${JSON.stringify({
      version: this.version,
      items: this.getPublicItems(),
    })}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  public addSseClient(res: Response): void {
    this.sseClients.add(res);
    res.write(
      `event: catalog\ndata: ${JSON.stringify({
        version: this.version,
        items: this.getPublicItems(),
      })}\n\n`,
    );
  }

  public removeSseClient(res: Response): void {
    this.sseClients.delete(res);
  }

  public getSnapshot(): { version: number; etag: string; items: ServerContentItem[] } {
    return { version: this.version, etag: this.etag, items: this.getPublicItems() };
  }

  public getById(id: string): ServerContentItem | null {
    return this.items.find((item) => item.id === id) ?? null;
  }

  private async ensureSyncedBeforeWrite(): Promise<void> {
    if (!this.isTelegramEnabled()) return;
    const ok = await this.syncFromTelegram();
    if (!ok) {
      throw new Error(
        this.lastTelegramError || 'Unable to sync latest catalog from Telegram before saving.',
      );
    }
  }

  public async create(
    payload: NonNullable<ReturnType<typeof validateServerContentPayload>['data']>,
    createdBy: string,
  ): Promise<{ item: ServerContentItem; persistedToCloud: boolean }> {
    await this.ensureSyncedBeforeWrite();
    const now = Date.now();
    const item: ServerContentItem = {
      id: sanitizeSlugId(payload.title),
      ...payload,
      views: 0,
      weeklyViews: 0,
      dailyViews: 0,
      lastViewedAtMs: now,
      createdAtMs: now,
      updatedAtMs: now,
      createdBy,
      uploadSource: 'admin',
    };
    this.items = [item, ...this.items];
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    const persistedToCloud = await this.pushToTelegramNow();
    if (this.isTelegramEnabled() && !persistedToCloud) {
      throw new Error(this.lastTelegramError || 'Failed to save title to Telegram storage.');
    }
    return { item, persistedToCloud };
  }

  public async publishCommunityItem(
    payload: NonNullable<ReturnType<typeof validateServerContentPayload>['data']>,
    uploader: { uid: string; name: string },
    checkUrlAlive: (url: string) => Promise<boolean>,
  ): Promise<{
    status: 'created' | 'upgraded' | 'deduplicated' | 'skipped_lower_quality' | 'saved_private_hq';
    item: ServerContentItem;
    persistedToCloud: boolean;
    removedDuplicateCount?: number;
    previousSizeBytes?: number;
  }> {
    await this.ensureSyncedBeforeWrite();
    const incomingKey = normalizeDuplicateKey(payload.title, payload.year);
    const cleanIncomingUrl = payload.streamUrl.trim();
    const isTheatreHq = payload.printType === 'HQ' || payload.privateOnly === true;

    // Theatre / HQ prints stay strictly inside the uploader's private 15 PB My Storage — never public
    if (isTheatreHq) {
      const ownExisting = this.items.find(
        (it) =>
          (it.privateOnly || it.printType === 'HQ') &&
          it.uploadedByUid === uploader.uid &&
          (normalizeDuplicateKey(it.title, it.year) === incomingKey ||
            it.streamUrl.trim() === cleanIncomingUrl),
      );
      if (ownExisting) {
        return {
          status: 'saved_private_hq',
          item: ownExisting,
          persistedToCloud: true,
        };
      }
      const now = Date.now();
      const privateItem: ServerContentItem = {
        id: sanitizeSlugId(payload.title),
        ...payload,
        printType: 'HQ',
        privateOnly: true,
        quality: payload.quality || inferQualityFromTextOrUrl(payload.streamUrl) || 'SD',
        featured: false,
        views: 0,
        weeklyViews: 0,
        dailyViews: 0,
        lastViewedAtMs: now,
        createdAtMs: now,
        updatedAtMs: now,
        createdBy: uploader.name,
        uploadSource: 'community',
        uploadedByUid: uploader.uid,
        uploadedByName: uploader.name,
      };
      this.items = [privateItem, ...this.items];
      this.version += 1;
      this.recomputeEtag();
      this.flushNow();
      // Do NOT broadcast private HQ uploads to public catalog SSE feed
      const persistedToCloud = await this.pushToTelegramNow();
      if (this.isTelegramEnabled() && !persistedToCloud) {
        throw new Error(this.lastTelegramError || 'Failed to save upload to Telegram storage.');
      }
      return { status: 'saved_private_hq', item: privateItem, persistedToCloud };
    }

    const matchingIndices: number[] = [];
    for (let i = 0; i < this.items.length; i += 1) {
      const it = this.items[i];
      if (it.privateOnly || it.printType === 'HQ') continue;
      if (
        normalizeDuplicateKey(it.title, it.year) === incomingKey ||
        it.streamUrl.trim() === cleanIncomingUrl
      ) {
        matchingIndices.push(i);
      }
    }

    if (matchingIndices.length > 0) {
      // Admin-curated titles always remain canonical; never overwrite with user upload
      const adminHitIdx = matchingIndices.find((idx) => this.items[idx].uploadSource !== 'community');
      if (adminHitIdx !== undefined) {
        return { status: 'deduplicated', item: this.items[adminHitIdx], persistedToCloud: true };
      }

      // If legacy duplicates existed for the same community title, pick highest quality survivor & purge older copies
      const sortedMatches = [...matchingIndices].sort(
        (a, b) => scoreCommunityCopyQuality(this.items[b]) - scoreCommunityCopyQuality(this.items[a]),
      );
      const bestIdx = sortedMatches[0];
      const existing = this.items[bestIdx];
      const strayDuplicateIds = new Set(
        sortedMatches.slice(1).map((idx) => this.items[idx].id),
      );

      const [existingAlive, incomingAlive] = await Promise.all([
        checkUrlAlive(existing.streamUrl),
        checkUrlAlive(cleanIncomingUrl),
      ]);

      const existingQuality: StreamQuality =
        existing.quality || inferQualityFromTextOrUrl(existing.streamUrl) || 'HD';
      const incomingQuality: StreamQuality =
        payload.quality || inferQualityFromTextOrUrl(payload.streamUrl) || 'HD';
      const existingQRank = QUALITY_RANK[existingQuality];
      const incomingQRank = QUALITY_RANK[incomingQuality];

      const existingSizeBytes =
        existing.sizeBytes || parseSizeBytesFromTextOrUrl(existing.streamUrl) || 0;
      const incomingSizeBytes =
        payload.sizeBytes || parseSizeBytesFromTextOrUrl(cleanIncomingUrl) || 0;

      const existingScore = scoreCommunityCopyQuality({
        ...existing,
        quality: existingQuality,
        sizeBytes: existingSizeBytes || undefined,
      });
      const incomingScore = scoreCommunityCopyQuality({
        ...payload,
        quality: incomingQuality,
        sizeBytes: incomingSizeBytes || undefined,
        uploadSource: 'community',
      });

      const isLowerQualityThanExisting = existingAlive && incomingQRank < existingQRank;
      const isLargerSameTierBitrate =
        existingAlive &&
        incomingAlive &&
        incomingQRank === existingQRank &&
        incomingSizeBytes > 0 &&
        existingSizeBytes > 0 &&
        incomingSizeBytes > existingSizeBytes * 1.02;
      const shouldUpgrade =
        !isLowerQualityThanExisting &&
        ((!existingAlive && incomingAlive) ||
          incomingQRank > existingQRank ||
          isLargerSameTierBitrate ||
          (incomingAlive === existingAlive && incomingScore > existingScore));

      if (shouldUpgrade) {
        const mergedBackups: ServerBackupStreamSource[] = [...(existing.backupSources || [])];
        if (
          existingAlive &&
          existing.streamUrl.trim() !== payload.streamUrl.trim() &&
          !mergedBackups.some((b) => b.streamUrl.trim() === existing.streamUrl.trim())
        ) {
          mergedBackups.unshift({
            id: `m_${crypto.randomBytes(4).toString('hex')}`,
            streamUrl: existing.streamUrl,
            ...(existing.sourceMagnet ? { sourceMagnet: existing.sourceMagnet } : {}),
            quality: existingQuality,
            ...(existingSizeBytes ? { sizeBytes: existingSizeBytes } : {}),
            addedByName: existing.uploadedByName || existing.createdBy,
            addedAtMs: existing.updatedAtMs || Date.now(),
          });
        }
        const upgraded: ServerContentItem = {
          ...existing,
          streamUrl: payload.streamUrl,
          quality: incomingQuality,
          printType: payload.printType ?? existing.printType ?? 'HD',
          privateOnly: false,
          sizeBytes: (incomingSizeBytes || existingSizeBytes) || undefined,
          sourceMagnet: payload.sourceMagnet ?? existing.sourceMagnet,
          backupSources: mergedBackups.slice(0, 5),
          deadReportKeys: [],
          seasons: payload.seasons ?? existing.seasons,
          collections:
            payload.collections && payload.collections.length > 0
              ? payload.collections
              : existing.collections,
          language:
            payload.language.length > existing.language.length ? payload.language : existing.language,
          thumbnailUrl: payload.thumbnailUrl || existing.thumbnailUrl,
          description:
            payload.description.length > existing.description.length
              ? payload.description
              : existing.description,
          genre: payload.genre.length >= existing.genre.length ? payload.genre : existing.genre,
          imdb: Math.max(existing.imdb, payload.imdb),
          duration: payload.duration || existing.duration,
          uploadedByUid: uploader.uid,
          uploadedByName: uploader.name,
          updatedAtMs: Date.now(),
        };
        this.items[bestIdx] = upgraded;
        if (strayDuplicateIds.size > 0) {
          const now = Date.now();
          for (const remId of strayDuplicateIds) this.deletedIds[remId] = now;
          this.items = this.items.filter((it) => !strayDuplicateIds.has(it.id));
        }
        this.version += 1;
        this.recomputeEtag();
        this.flushNow();
        this.broadcast();
        const persistedToCloud = await this.pushToTelegramNow();
        if (this.isTelegramEnabled() && !persistedToCloud) {
          throw new Error(this.lastTelegramError || 'Failed to update best copy in Telegram storage.');
        }
        return {
          status: 'upgraded',
          item: upgraded,
          persistedToCloud,
          removedDuplicateCount: strayDuplicateIds.size,
          previousSizeBytes: existingSizeBytes || undefined,
        };
      }

      // Preserve distinct live incoming URLs as backup mirrors even when keeping a higher-quality primary
      let addedBackupMirror = false;
      const existingBackups = [...(existing.backupSources || [])];
      if (
        incomingAlive &&
        cleanIncomingUrl !== existing.streamUrl.trim() &&
        !existingBackups.some((b) => b.streamUrl.trim() === cleanIncomingUrl)
      ) {
        existingBackups.unshift({
          id: `m_${crypto.randomBytes(4).toString('hex')}`,
          streamUrl: cleanIncomingUrl,
          ...(payload.sourceMagnet ? { sourceMagnet: payload.sourceMagnet } : {}),
          quality: incomingQuality,
          ...(incomingSizeBytes ? { sizeBytes: incomingSizeBytes } : {}),
          addedByName: uploader.name,
          addedAtMs: Date.now(),
        });
        this.items[bestIdx] = {
          ...existing,
          backupSources: existingBackups.slice(0, 5),
        };
        addedBackupMirror = true;
      }

      if (strayDuplicateIds.size > 0 || addedBackupMirror) {
        if (strayDuplicateIds.size > 0) {
          const now = Date.now();
          for (const remId of strayDuplicateIds) this.deletedIds[remId] = now;
          this.items = this.items.filter((it) => !strayDuplicateIds.has(it.id));
        }
        this.version += 1;
        this.recomputeEtag();
        this.flushNow();
        this.broadcast();
        await this.pushToTelegramNow().catch(() => undefined);
      }

      return {
        status: isLowerQualityThanExisting ? 'skipped_lower_quality' : 'deduplicated',
        item: this.items[bestIdx] ?? existing,
        persistedToCloud: true,
        removedDuplicateCount: strayDuplicateIds.size,
      };
    }

    const now = Date.now();
    const resolvedQuality: StreamQuality =
      payload.quality || inferQualityFromTextOrUrl(payload.streamUrl) || 'HD';
    const item: ServerContentItem = {
      id: sanitizeSlugId(payload.title),
      ...payload,
      quality: resolvedQuality,
      printType: payload.printType ?? 'HD',
      privateOnly: false,
      featured: false,
      views: 0,
      weeklyViews: 0,
      dailyViews: 0,
      lastViewedAtMs: now,
      createdAtMs: now,
      updatedAtMs: now,
      createdBy: uploader.name,
      uploadSource: 'community',
      uploadedByUid: uploader.uid,
      uploadedByName: uploader.name,
    };
    this.items = [item, ...this.items];
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    const persistedToCloud = await this.pushToTelegramNow();
    if (this.isTelegramEnabled() && !persistedToCloud) {
      throw new Error(this.lastTelegramError || 'Failed to save upload to Telegram storage.');
    }
    return { status: 'created', item, persistedToCloud };
  }

  public async removeCommunityItem(id: string, uid: string): Promise<'removed' | 'forbidden' | 'not_found'> {
    await this.ensureSyncedBeforeWrite();
    const target = this.items.find((i) => i.id === id);
    if (!target) return 'not_found';
    if (target.uploadedByUid !== uid) {
      return 'forbidden';
    }
    const ok = await this.remove(id);
    return ok ? 'removed' : 'not_found';
  }

  public async updateCommunityItem(
    id: string,
    uid: string,
    payload: NonNullable<ReturnType<typeof validateServerContentPayload>['data']>,
  ): Promise<{
    status: 'updated' | 'forbidden' | 'not_found';
    item?: ServerContentItem;
    persistedToCloud?: boolean;
  }> {
    await this.ensureSyncedBeforeWrite();
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return { status: 'not_found' };
    const current = this.items[idx];
    if (current.uploadedByUid !== uid) {
      return { status: 'forbidden' };
    }
    const updated: ServerContentItem = {
      ...current,
      ...payload,
      featured: current.featured,
      updatedAtMs: Date.now(),
    };
    this.items[idx] = updated;
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    const persistedToCloud = await this.pushToTelegramNow();
    if (this.isTelegramEnabled() && !persistedToCloud) {
      throw new Error(this.lastTelegramError || 'Failed to save edited upload to Telegram storage.');
    }
    return { status: 'updated', item: updated, persistedToCloud };
  }

  public async recordDeadReportAndMaybePromote(params: {
    contentId: string;
    reporterKey: string;
    primaryAlive: boolean;
    renewedPrimaryUrl?: string;
    verifiedBackupMirrorId?: string;
  }): Promise<{
    scope: 'global_promoted' | 'global_renewed' | 'user_only';
    item: ServerContentItem | null;
    promotedMirror?: ServerBackupStreamSource;
    reportCount: number;
  }> {
    await this.ensureSyncedBeforeWrite();
    const idx = this.items.findIndex((i) => i.id === params.contentId);
    if (idx === -1) {
      return { scope: 'user_only', item: null, reportCount: 0 };
    }
    const current = this.items[idx];
    const reports = new Set<string>(current.deadReportKeys || []);
    reports.add(params.reporterKey);
    const deadReportKeys = Array.from(reports).slice(-25);

    // Hybrid consensus: never alter global primary from 1 accidental click while link is alive.
    // Promote globally only when server confirms primary is dead OR >=3 unique reporters flag it.
    const shouldPromoteGlobally =
      !params.primaryAlive ||
      (current.uploadSource === 'community' ? deadReportKeys.length >= 3 : deadReportKeys.length >= 5);

    if (shouldPromoteGlobally && params.renewedPrimaryUrl && params.renewedPrimaryUrl !== current.streamUrl) {
      const updated: ServerContentItem = {
        ...current,
        streamUrl: params.renewedPrimaryUrl,
        deadReportKeys: [],
        updatedAtMs: Date.now(),
      };
      this.items[idx] = updated;
      this.version += 1;
      this.recomputeEtag();
      this.flushNow();
      this.broadcast();
      await this.pushToTelegramNow().catch(() => undefined);
      return { scope: 'global_renewed', item: updated, reportCount: 0 };
    }

    if (shouldPromoteGlobally && params.verifiedBackupMirrorId) {
      const backups = current.backupSources || [];
      const chosen = backups.find((b) => b.id === params.verifiedBackupMirrorId);
      if (chosen) {
        const remainingBackups = backups.filter((b) => b.id !== chosen.id);
        // Keep previous URL at the tail just in case user wants Undo or later recovery
        if (current.streamUrl.trim() && current.streamUrl.trim() !== chosen.streamUrl.trim()) {
          remainingBackups.push({
            id: `m_${crypto.randomBytes(4).toString('hex')}`,
            streamUrl: current.streamUrl,
            ...(current.sourceMagnet ? { sourceMagnet: current.sourceMagnet } : {}),
            ...(current.quality ? { quality: current.quality } : {}),
            ...(current.sizeBytes ? { sizeBytes: current.sizeBytes } : {}),
            addedByName: current.uploadedByName || current.createdBy,
            addedAtMs: current.updatedAtMs || Date.now(),
          });
        }
        const updated: ServerContentItem = {
          ...current,
          streamUrl: chosen.streamUrl,
          sourceMagnet: chosen.sourceMagnet ?? current.sourceMagnet,
          quality: chosen.quality ?? current.quality,
          sizeBytes: chosen.sizeBytes ?? current.sizeBytes,
          backupSources: remainingBackups.slice(0, 5),
          deadReportKeys: [],
          updatedAtMs: Date.now(),
        };
        this.items[idx] = updated;
        this.version += 1;
        this.recomputeEtag();
        this.flushNow();
        this.broadcast();
        await this.pushToTelegramNow().catch(() => undefined);
        return {
          scope: 'global_promoted',
          item: updated,
          promotedMirror: chosen,
          reportCount: 0,
        };
      }
    }

    this.items[idx] = { ...current, deadReportKeys };
    this.flushNow();
    await this.pushToTelegramNow().catch(() => undefined);
    return {
      scope: 'user_only',
      item: this.items[idx],
      reportCount: deadReportKeys.length,
    };
  }

  public async addOrPromoteRepairMirror(params: {
    contentId: string;
    newSource: ServerBackupStreamSource;
    replacePrimary: boolean;
  }): Promise<{
    scope: 'global_repaired' | 'user_only';
    item: ServerContentItem | null;
    mirror: ServerBackupStreamSource;
  }> {
    await this.ensureSyncedBeforeWrite();
    const idx = this.items.findIndex((i) => i.id === params.contentId);
    if (idx === -1) {
      return { scope: 'user_only', item: null, mirror: params.newSource };
    }
    const current = this.items[idx];
    const existingBackups = [...(current.backupSources || [])];

    if (params.replacePrimary) {
      if (
        current.streamUrl.trim() &&
        current.streamUrl.trim() !== params.newSource.streamUrl.trim() &&
        !existingBackups.some((b) => b.streamUrl.trim() === current.streamUrl.trim())
      ) {
        existingBackups.unshift({
          id: `m_${crypto.randomBytes(4).toString('hex')}`,
          streamUrl: current.streamUrl,
          ...(current.sourceMagnet ? { sourceMagnet: current.sourceMagnet } : {}),
          ...(current.quality ? { quality: current.quality } : {}),
          ...(current.sizeBytes ? { sizeBytes: current.sizeBytes } : {}),
          addedByName: current.uploadedByName || current.createdBy,
          addedAtMs: current.updatedAtMs || Date.now(),
        });
      }
      const updated: ServerContentItem = {
        ...current,
        streamUrl: params.newSource.streamUrl,
        sourceMagnet: params.newSource.sourceMagnet ?? current.sourceMagnet,
        quality: params.newSource.quality ?? current.quality,
        sizeBytes: params.newSource.sizeBytes ?? current.sizeBytes,
        backupSources: existingBackups.slice(0, 5),
        deadReportKeys: [],
        updatedAtMs: Date.now(),
      };
      this.items[idx] = updated;
      this.version += 1;
      this.recomputeEtag();
      this.flushNow();
      this.broadcast();
      await this.pushToTelegramNow().catch(() => undefined);
      return { scope: 'global_repaired', item: updated, mirror: params.newSource };
    }

    const deduped = existingBackups.filter(
      (b) => b.streamUrl.trim() !== params.newSource.streamUrl.trim(),
    );
    deduped.unshift(params.newSource);
    const updated: ServerContentItem = {
      ...current,
      backupSources: deduped.slice(0, 5),
    };
    this.items[idx] = updated;
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    await this.pushToTelegramNow().catch(() => undefined);
    return { scope: 'user_only', item: updated, mirror: params.newSource };
  }

  public async update(
    id: string,
    payload: NonNullable<ReturnType<typeof validateServerContentPayload>['data']>,
  ): Promise<{ item: ServerContentItem; persistedToCloud: boolean } | null> {
    await this.ensureSyncedBeforeWrite();
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return null;
    const updated: ServerContentItem = {
      ...this.items[idx],
      ...payload,
      updatedAtMs: Date.now(),
    };
    this.items[idx] = updated;
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    const persistedToCloud = await this.pushToTelegramNow();
    if (this.isTelegramEnabled() && !persistedToCloud) {
      throw new Error(this.lastTelegramError || 'Failed to update title in Telegram storage.');
    }
    return { item: updated, persistedToCloud };
  }

  public async archiveByInfoHash(
    infoHash: string,
    telegramMessageId: number,
    sizeBytes?: number,
  ): Promise<number> {
    await this.ensureSyncedBeforeWrite();
    const cleanHash = infoHash.toLowerCase();
    const tgStreamUrl = `/api/tg/stream/${telegramMessageId}`;
    let updatedCount = 0;

    const matchesHash = (url: string, magnet?: string): boolean => {
      if (url.toLowerCase().includes(`/stream/${cleanHash}/`)) return true;
      if (isMagnetUri(url) && extractInfoHashFromMagnet(url) === cleanHash) return true;
      if (magnet && extractInfoHashFromMagnet(magnet) === cleanHash) return true;
      return false;
    };

    for (let idx = 0; idx < this.items.length; idx += 1) {
      const item = this.items[idx];
      let touched = false;
      let nextStreamUrl = item.streamUrl;
      let nextMagnet = item.sourceMagnet;

      if (matchesHash(item.streamUrl, item.sourceMagnet) && !item.streamUrl.startsWith('/api/tg/stream/')) {
        if (isMagnetUri(item.streamUrl) && !nextMagnet) nextMagnet = item.streamUrl;
        nextStreamUrl = tgStreamUrl;
        touched = true;
      }

      let nextSeasons = item.seasons;
      if (Array.isArray(item.seasons)) {
        nextSeasons = item.seasons.map((s) => ({
          ...s,
          episodes: s.episodes.map((ep) => {
            if (matchesHash(ep.streamUrl) && !ep.streamUrl.startsWith('/api/tg/stream/')) {
              touched = true;
              if (isMagnetUri(ep.streamUrl) && !nextMagnet) nextMagnet = ep.streamUrl;
              return { ...ep, streamUrl: tgStreamUrl };
            }
            return ep;
          }),
        }));
      }

      let nextBackups = item.backupSources;
      if (Array.isArray(item.backupSources)) {
        nextBackups = item.backupSources.map((b) => {
          if (matchesHash(b.streamUrl, b.sourceMagnet) && !b.streamUrl.startsWith('/api/tg/stream/')) {
            touched = true;
            return {
              ...b,
              streamUrl: tgStreamUrl,
              sourceMagnet: b.sourceMagnet || (isMagnetUri(b.streamUrl) ? b.streamUrl : undefined),
              ...(sizeBytes ? { sizeBytes } : {}),
            };
          }
          return b;
        });
      }

      if (touched) {
        this.items[idx] = {
          ...item,
          streamUrl: nextStreamUrl,
          ...(nextMagnet ? { sourceMagnet: nextMagnet } : {}),
          ...(sizeBytes && (!item.sizeBytes || sizeBytes > item.sizeBytes) ? { sizeBytes } : {}),
          ...(nextSeasons ? { seasons: nextSeasons } : {}),
          ...(nextBackups ? { backupSources: nextBackups } : {}),
          updatedAtMs: Date.now(),
        };
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      this.version += 1;
      this.recomputeEtag();
      this.flushNow();
      this.broadcast();
      await this.pushToTelegramNow().catch(() => undefined);
    }
    return updatedCount;
  }

  public async toggleFeatured(id: string): Promise<ServerContentItem | null> {
    await this.ensureSyncedBeforeWrite();
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return null;
    const updated: ServerContentItem = {
      ...this.items[idx],
      featured: !this.items[idx].featured,
      updatedAtMs: Date.now(),
    };
    this.items[idx] = updated;
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    const persisted = await this.pushToTelegramNow();
    if (this.isTelegramEnabled() && !persisted) {
      throw new Error(this.lastTelegramError || 'Failed to update featured status in Telegram storage.');
    }
    return updated;
  }

  public async remove(id: string): Promise<boolean> {
    const res = await this.removeMany({ ids: [id] });
    return res.deletedIds.length > 0;
  }

  public async removeMany(options: {
    ids?: string[];
    deleteAll?: boolean;
  }): Promise<{ deletedIds: string[]; persistedToCloud: boolean }> {
    await this.ensureSyncedBeforeWrite();
    const now = Date.now();
    const idSet = new Set(options.ids ?? []);
    const removedIds: string[] = [];

    const next = options.deleteAll
      ? (() => {
          for (const item of this.items) {
            removedIds.push(item.id);
            this.deletedIds[item.id] = now;
          }
          return [] as ServerContentItem[];
        })()
      : this.items.filter((item) => {
          if (idSet.has(item.id)) {
            removedIds.push(item.id);
            this.deletedIds[item.id] = now;
            return false;
          }
          return true;
        });

    if (removedIds.length === 0) {
      return { deletedIds: [], persistedToCloud: true };
    }

    this.items = next;
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    const persistedToCloud = await this.pushToTelegramNow();
    if (this.isTelegramEnabled() && !persistedToCloud) {
      throw new Error(this.lastTelegramError || 'Failed to delete selected titles from Telegram storage.');
    }
    return { deletedIds: removedIds, persistedToCloud };
  }

  public async recordView(id: string): Promise<boolean> {
    // Always sync fresh before incrementing + saving so a view never overwrites a recent upload
    const synced = await this.syncFromTelegram();
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    const now = Date.now();
    const current = this.items[idx];
    const sameDay = now - current.lastViewedAtMs < 24 * 60 * 60 * 1000;
    const sameWeek = now - current.lastViewedAtMs < 7 * 24 * 60 * 60 * 1000;
    this.items[idx] = {
      ...current,
      views: current.views + 1,
      dailyViews: (sameDay ? current.dailyViews : 0) + 1,
      weeklyViews: (sameWeek ? current.weeklyViews : 0) + 1,
      lastViewedAtMs: now,
      updatedAtMs: now,
    };
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    // Only write back to Telegram when sync succeeded, never overwrite with stale state
    if (this.isTelegramEnabled() && synced && (process.env.VERCEL || current.views % 5 === 0)) {
      await this.pushToTelegramNow();
    }
    return true;
  }
}

interface ServerWatchProgress {
  contentId: string;
  title: string;
  thumbnailUrl: string;
  position: number;
  durationSec: number;
  watchedAtMs: number;
}

interface StoredUserRecord {
  uid: string;
  name: string;
  email: string;
  passwordSalt: string;
  passwordHash: string;
  photoUrl: string;
  role: 'user' | 'admin';
  watchlist: string[];
  storageItemIds?: string[];
  fileSystem?: UserPrivateFileSystem;
  watchHistory: ServerWatchProgress[];
  createdAtMs: number;
  updatedAtMs: number;
}

class UserStore {
  private readonly dataFile: string;
  private users: StoredUserRecord[] = [];
  private lastSyncedAt = 0;
  private syncInFlight: Promise<boolean> | null = null;

  constructor(dataDir: string) {
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
    } catch {
      // Non-fatal
    }
    this.dataFile = path.resolve(dataDir, 'users.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.dataFile)) return;
      const raw = fs.readFileSync(this.dataFile, 'utf8');
      const parsed = decryptVaultPayload<unknown>(JSON.parse(raw));
      if (Array.isArray(parsed)) {
        this.users = parsed as StoredUserRecord[];
      }
    } catch {
      this.users = [];
    }
  }

  private flushNow(): void {
    try {
      const tmp = `${this.dataFile}.tmp`;
      const encrypted = encryptVaultPayload(this.users);
      fs.writeFileSync(tmp, JSON.stringify(encrypted), 'utf8');
      fs.renameSync(tmp, this.dataFile);
    } catch {
      // Non-fatal
    }
  }

  public restoreFromSessionClaims(claims: SignedUserClaims): StoredUserRecord | null {
    const existing = this.findByUid(claims.uid);
    if (existing) return existing;
    if (!claims.email) return null;
    const now = Date.now();
    const ephemeral: StoredUserRecord = {
      uid: claims.uid,
      name: claims.name || claims.email.split('@')[0],
      email: claims.email,
      passwordSalt: '',
      passwordHash: '',
      photoUrl: '',
      role: claims.role || 'user',
      watchlist: [],
      storageItemIds: [],
      fileSystem: { folders: [], files: [] },
      watchHistory: [],
      createdAtMs: now,
      updatedAtMs: 0,
    };
    this.users.push(ephemeral);
    return ephemeral;
  }

  public async ensureFresh(maxAgeMs = process.env.VERCEL ? 1500 : 8000): Promise<void> {
    if (!telegramStorage.isReady()) {
      return;
    }
    if (Date.now() - this.lastSyncedAt < maxAgeMs && this.lastSyncedAt > 0) {
      return;
    }
    await this.syncFromTelegram();
  }

  public async syncFromTelegram(): Promise<boolean> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = (async () => {
      try {
        const res = await telegramStorage.kvGet<StoredUserRecord[]>('streamvault_users');
        if (res.found && Array.isArray(res.data)) {
          const map = new Map<string, StoredUserRecord>();
          for (const u of res.data) {
            map.set(u.uid, u);
          }
          let hadUnsynced = false;
          for (const local of this.users) {
            const existing = map.get(local.uid);
            if (!existing || local.updatedAtMs > existing.updatedAtMs) {
              map.set(local.uid, local);
              hadUnsynced = true;
            }
          }
          this.users = Array.from(map.values());
          this.flushNow();
          if (hadUnsynced) {
            await telegramStorage.kvPut('streamvault_users', this.users);
          }
        } else if (this.users.length > 0) {
          await telegramStorage.kvPut('streamvault_users', this.users);
        }
        this.lastSyncedAt = Date.now();
        return true;
      } catch {
        return false;
      } finally {
        this.syncInFlight = null;
      }
    })();
    return this.syncInFlight;
  }

  public count(): number {
    return this.users.length;
  }

  public findByEmail(email: string): StoredUserRecord | null {
    const clean = email.trim().toLowerCase();
    return this.users.find((u) => u.email.toLowerCase() === clean) ?? null;
  }

  public findByUid(uid: string): StoredUserRecord | null {
    return this.users.find((u) => u.uid === uid) ?? null;
  }

  public sanitizePublic(user: StoredUserRecord) {
    const fileSystem = ensureUserFileSystem(user.fileSystem, user.storageItemIds ?? []);
    const storageItemIds = deriveStorageItemIds(fileSystem);
    return {
      user: {
        uid: user.uid,
        email: user.email,
        displayName: user.name,
        photoURL: user.photoUrl,
        emailVerified: true,
      },
      profile: {
        uid: user.uid,
        name: user.name,
        email: user.email,
        photoUrl: user.photoUrl,
        role: user.role,
        watchlist: user.watchlist,
        storageItemIds,
        storageQuotaPb: 15,
        fileSystem,
        createdAtMs: user.createdAtMs,
        updatedAtMs: user.updatedAtMs,
      },
      watchHistory: user.watchHistory,
    };
  }

  public async register(name: string, email: string, password: string): Promise<StoredUserRecord> {
    await this.ensureFresh(2000);
    const cleanEmail = email.trim().toLowerCase();
    if (this.findByEmail(cleanEmail)) {
      throw new Error('An account with this email already exists.');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPasswordScrypt(password, salt);
    const now = Date.now();
    const record: StoredUserRecord = {
      uid: `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
      name: name.trim().slice(0, 80) || cleanEmail.split('@')[0],
      email: cleanEmail,
      passwordSalt: salt,
      passwordHash: hash,
      photoUrl: '',
      role: 'user',
      watchlist: [],
      storageItemIds: [],
      fileSystem: { folders: [], files: [] },
      watchHistory: [],
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.users.push(record);
    this.flushNow();
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut('streamvault_users', this.users).catch(() => undefined);
    }
    return record;
  }

  public verifyLogin(email: string, password: string): StoredUserRecord | null {
    const user = this.findByEmail(email);
    if (!user) return null;
    const candidate = Buffer.from(hashPasswordScrypt(password, user.passwordSalt), 'hex');
    const target = Buffer.from(user.passwordHash, 'hex');
    if (candidate.length !== target.length || !crypto.timingSafeEqual(candidate, target)) {
      return null;
    }
    return user;
  }

  public async toggleWatchlist(uid: string, contentId: string): Promise<string[] | null> {
    await this.ensureFresh(2000);
    const user = this.findByUid(uid);
    if (!user) return null;
    const exists = user.watchlist.includes(contentId);
    user.watchlist = exists
      ? user.watchlist.filter((id) => id !== contentId)
      : [contentId, ...user.watchlist].slice(0, 50);
    user.updatedAtMs = Date.now();
    this.flushNow();
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut('streamvault_users', this.users).catch(() => undefined);
    }
    return user.watchlist;
  }

  public async addStorageItem(
    uid: string,
    contentId: string,
    folderId: string | null = null,
  ): Promise<{ storageItemIds: string[]; fileSystem: UserPrivateFileSystem }> {
    await this.ensureFresh(2000);
    const user = this.findByUid(uid);
    if (!user) return { storageItemIds: [], fileSystem: { folders: [], files: [] } };
    const currentFs = ensureUserFileSystem(user.fileSystem, user.storageItemIds ?? []);
    const nextFs = addContentToPrivateFiles(currentFs, contentId, folderId);
    const nextIds = deriveStorageItemIds(nextFs);
    user.fileSystem = nextFs;
    user.storageItemIds = nextIds;
    user.updatedAtMs = Date.now();
    this.flushNow();
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut('streamvault_users', this.users).catch(() => undefined);
    }
    return { storageItemIds: nextIds, fileSystem: nextFs };
  }

  public async toggleStorageItem(
    uid: string,
    contentId: string,
  ): Promise<{ storageItemIds: string[]; fileSystem: UserPrivateFileSystem } | null> {
    await this.ensureFresh(2000);
    const user = this.findByUid(uid);
    if (!user) return null;
    const currentFs = ensureUserFileSystem(user.fileSystem, user.storageItemIds ?? []);
    const currentIds = deriveStorageItemIds(currentFs);
    const exists = currentIds.includes(contentId);
    const nextFs = exists
      ? removeContentFromPrivateFiles(currentFs, contentId)
      : addContentToPrivateFiles(currentFs, contentId, null);
    const nextIds = deriveStorageItemIds(nextFs);
    user.fileSystem = nextFs;
    user.storageItemIds = nextIds;
    user.updatedAtMs = Date.now();
    this.flushNow();
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut('streamvault_users', this.users).catch(() => undefined);
    }
    return { storageItemIds: nextIds, fileSystem: nextFs };
  }

  public async mutateFileSystem(
    uid: string,
    mutator: (current: UserPrivateFileSystem) => UserPrivateFileSystem,
  ): Promise<{ storageItemIds: string[]; fileSystem: UserPrivateFileSystem } | null> {
    await this.ensureFresh(2000);
    const user = this.findByUid(uid);
    if (!user) return null;
    const currentFs = ensureUserFileSystem(user.fileSystem, user.storageItemIds ?? []);
    const nextFs = mutator(currentFs);
    const nextIds = deriveStorageItemIds(nextFs);
    user.fileSystem = nextFs;
    user.storageItemIds = nextIds;
    user.updatedAtMs = Date.now();
    this.flushNow();
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut('streamvault_users', this.users).catch(() => undefined);
    }
    return { storageItemIds: nextIds, fileSystem: nextFs };
  }

  public async saveWatchProgress(uid: string, entry: ServerWatchProgress): Promise<ServerWatchProgress[] | null> {
    await this.ensureFresh(5000);
    const user = this.findByUid(uid);
    if (!user) return null;
    const next = [
      entry,
      ...user.watchHistory.filter((h) => h.contentId !== entry.contentId),
    ].slice(0, 30);
    user.watchHistory = next;
    user.updatedAtMs = Date.now();
    this.flushNow();
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut('streamvault_users', this.users).catch(() => undefined);
    }
    return user.watchHistory;
  }
}

export async function createStreamVaultApp(): Promise<Express> {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/files/chunk', (req: Request, res: Response, next: NextFunction) => {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    if (req.method === 'POST' && !ct.includes('application/json')) {
      express.raw({ type: '*/*', limit: '25mb' })(req, res, next);
      return;
    }
    next();
  });
  app.use(express.json({ limit: '4mb' }));

  const dataDir = process.env.VERCEL
    ? '/tmp/streamvault-data'
    : path.resolve(process.cwd(), 'data');
  const uploadsDir = process.env.VERCEL
    ? '/tmp/streamvault-uploads'
    : path.resolve(process.cwd(), 'uploads');
  try {
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
  } catch {
    // Non-fatal
  }
  app.use('/uploads', express.static(uploadsDir, { dotfiles: 'deny', index: false }));

  const catalogStore = new CatalogStore(dataDir);
  const userStore = new UserStore(dataDir);
  const torrentEngine = new CustomTorrentEngineClient(telegramStorage);
  const resolvedMagnetCache = new Map<string, { url: string; expiresAt: number }>();

  let adminConfigLoaded = false;
  const loadClaimedAdminIfNeeded = async () => {
    if (adminConfigLoaded || isEnvSecretConfigured() || claimedAdminSecret) return;
    if (!telegramStorage.isReady()) return;
    adminConfigLoaded = true;
    try {
      const admRes = await telegramStorage.kvGet<ClaimedAdminSecret>('streamvault_admin_config');
      if (admRes.found && admRes.data?.salt && admRes.data?.hashHex) {
        claimedAdminSecret = admRes.data;
      }
    } catch {
      adminConfigLoaded = false;
    }
  };

  const syncAllFromTelegram = async () => {
    await loadClaimedAdminIfNeeded();
    await catalogStore.syncFromTelegram();
    await userStore.syncFromTelegram();
    await syncPermLinksFromTelegram();
  };

  interface PermanentFileRecord {
    id: string;
    code: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    sourceKind: 'upload' | 'url_mirror' | 'tg_post' | 'tg_bot' | 'tg_vault' | 'torrent';
    tgChatId?: string;
    tgMessageId?: number;
    tgFileId?: string;
    localFileName?: string;
    originalSource?: string;
    torrentStreamUrl?: string;
    torrentDownloadUrl?: string;
    sourceMagnet?: string;
    torrentBase64?: string;
    torrentGzBase64?: string;
    torrentInfoHash?: string;
    torrentFileIdx?: number;
    torrentStatus?: 'ready' | 'downloading' | 'unconfigured';
    torrentProgress?: number;
    downloadsCount: number;
    createdByUid?: string;
    createdAtMs: number;
  }

  const permLinksFile = path.join(dataDir, 'permanent-files.json');
  const permChunksRoot = path.join(uploadsDir, 'perm-chunks');
  try {
    if (!fs.existsSync(permChunksRoot)) fs.mkdirSync(permChunksRoot, { recursive: true });
  } catch {
    // Non-fatal
  }

  let permanentLinks: PermanentFileRecord[] = [];
  let permSyncLoaded = false;

  try {
    if (fs.existsSync(permLinksFile)) {
      const parsed = JSON.parse(fs.readFileSync(permLinksFile, 'utf8')) as PermanentFileRecord[];
      if (Array.isArray(parsed)) permanentLinks = parsed;
    }
  } catch {
    // Start fresh
  }

  const persistPermanentLinksLocal = () => {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${permLinksFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(permanentLinks, null, 2), 'utf8');
      fs.renameSync(tmp, permLinksFile);
    } catch {
      // Non-fatal
    }
  };

  const syncPermLinksFromTelegram = async () => {
    if (!telegramStorage.isReady()) return;
    try {
      const kv = await telegramStorage.kvGet<PermanentFileRecord[]>('streamvault_permanent_links');
      if (kv.found && Array.isArray(kv.data)) {
        const merged = new Map<string, PermanentFileRecord>();
        for (const item of kv.data) merged.set(item.code, item);
        for (const item of permanentLinks) {
          if (!merged.has(item.code)) merged.set(item.code, item);
        }
        permanentLinks = Array.from(merged.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
        persistPermanentLinksLocal();
      }
      permSyncLoaded = true;
    } catch {
      // Ignore sync error
    }
  };

  const pushPermLinksToTelegram = async () => {
    persistPermanentLinksLocal();
    if (!telegramStorage.isReady()) return;
    try {
      await telegramStorage.kvPut('streamvault_permanent_links', permanentLinks);
    } catch {
      // Non-fatal
    }
  };

  const extractPermanentFileCode = (rawUrl: string): string | null => {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) return null;
    const rel = trimmed.match(/^\/(?:f|api\/files\/(?:stream|playlist|meta))\/([a-zA-Z0-9_-]{4,24})(?:[/?#.]|$)/i);
    if (rel) return rel[1];
    try {
      const u = new URL(trimmed);
      const m = u.pathname.match(/^\/(?:f|api\/files\/(?:stream|playlist|meta))\/([a-zA-Z0-9_-]{4,24})(?:\/|\.m3u$|$)/i);
      if (m) return m[1];
    } catch {
      // Ignore invalid URL
    }
    return null;
  };

  const resolvePermanentFileRecordByCode = async (code: string): Promise<PermanentFileRecord | null> => {
    const cleanCode = (code || '').trim();
    if (!cleanCode) return null;
    if (!permSyncLoaded && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
    }
    let link = permanentLinks.find((l) => l.code === cleanCode) || null;
    if (!link && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
      link = permanentLinks.find((l) => l.code === cleanCode) || null;
    }
    return link;
  };

  const buildPermanentFileStreamPath = (link: PermanentFileRecord): string => {
    const extMatch = (link.fileName || '').match(/\.[a-zA-Z0-9]{1,8}$/);
    const ext = extMatch ? extMatch[0].toLowerCase() : '.mp4';
    const cleanSlug =
      (link.fileName || 'stream')
        .replace(/\.[a-zA-Z0-9]{1,8}$/, '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || 'stream';
    return `/api/files/stream/${encodeURIComponent(link.code)}/${cleanSlug}${ext}`;
  };

  const normalizePermanentFileStreamUrl = async (rawUrl: string): Promise<{
    matched: boolean;
    streamUrl: string;
    link?: PermanentFileRecord;
  }> => {
    const code = extractPermanentFileCode(rawUrl);
    if (!code) return { matched: false, streamUrl: rawUrl };
    const link = await resolvePermanentFileRecordByCode(code);
    if (!link) return { matched: true, streamUrl: rawUrl };
    return {
      matched: true,
      streamUrl: buildPermanentFileStreamPath(link),
      link,
    };
  };

  const MAX_AUTO_TELEGRAM_ARCHIVE_BYTES = 1.95 * 1000 * 1000 * 1000;
  let nativeTgArchiveQueue: Promise<void> = Promise.resolve();
  nativeTorrentEngine.onCompletedFile((evt) => {
    if (!telegramStorage.isReady() || evt.sizeBytes <= 0 || evt.sizeBytes > MAX_AUTO_TELEGRAM_ARCHIVE_BYTES) {
      return;
    }
    nativeTgArchiveQueue = nativeTgArchiveQueue.then(async () => {
      try {
        const mimeType = inferMimeFromFileName(evt.fileName, 'video/x-matroska');
        const uploaded = await telegramStorage.uploadFileToVault(evt.localPath, evt.fileName, mimeType);
        const msgId = Number(uploaded.messageId || 0);
        if (!Number.isInteger(msgId) || msgId <= 0) return;

        let linkChanged = false;
        for (const rec of permanentLinks) {
          if (rec.torrentInfoHash?.toLowerCase() === evt.infoHash && !rec.tgMessageId) {
            rec.tgChatId = uploaded.chatId;
            rec.tgMessageId = msgId;
            if (uploaded.fileId) rec.tgFileId = uploaded.fileId;
            rec.sizeBytes = uploaded.sizeBytes || rec.sizeBytes;
            rec.torrentStatus = 'ready';
            rec.torrentProgress = 100;
            linkChanged = true;
          }
        }
        if (linkChanged) {
          await pushPermLinksToTelegram();
        }
        await catalogStore.archiveByInfoHash(evt.infoHash, msgId, uploaded.sizeBytes || evt.sizeBytes);
      } catch (err) {
        console.warn('[NativeTorrentEngine] Auto Telegram archive skipped:', err instanceof Error ? err.message : err);
      }
    });
  });

  const addPermanentLinkRecord = (
    input: Omit<PermanentFileRecord, 'id' | 'code' | 'downloadsCount' | 'createdAtMs'> & { code?: string },
  ): PermanentFileRecord => {
    let code = (input.code || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
    if (!code) {
      do {
        code = crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, '').slice(0, 8);
      } while (permanentLinks.some((l) => l.code === code));
    }
    const rec: PermanentFileRecord = {
      id: `pf_${crypto.randomBytes(4).toString('hex')}`,
      code,
      fileName: input.fileName || 'file.bin',
      mimeType: input.mimeType || 'application/octet-stream',
      sizeBytes: Math.max(0, Number(input.sizeBytes) || 0),
      sourceKind: input.sourceKind,
      ...(input.tgChatId ? { tgChatId: input.tgChatId } : {}),
      ...(input.tgMessageId ? { tgMessageId: input.tgMessageId } : {}),
      ...(input.tgFileId ? { tgFileId: input.tgFileId } : {}),
      ...(input.localFileName ? { localFileName: input.localFileName } : {}),
      ...(input.originalSource ? { originalSource: input.originalSource } : {}),
      ...(input.torrentStreamUrl ? { torrentStreamUrl: input.torrentStreamUrl } : {}),
      ...(input.torrentDownloadUrl ? { torrentDownloadUrl: input.torrentDownloadUrl } : {}),
      ...(input.sourceMagnet ? { sourceMagnet: input.sourceMagnet } : {}),
      ...(input.torrentBase64 ? { torrentBase64: input.torrentBase64 } : {}),
      ...(input.torrentGzBase64 ? { torrentGzBase64: input.torrentGzBase64 } : {}),
      ...(input.torrentInfoHash ? { torrentInfoHash: input.torrentInfoHash } : {}),
      ...(typeof input.torrentFileIdx === 'number' ? { torrentFileIdx: input.torrentFileIdx } : {}),
      ...(input.torrentStatus ? { torrentStatus: input.torrentStatus } : {}),
      ...(typeof input.torrentProgress === 'number' ? { torrentProgress: input.torrentProgress } : {}),
      downloadsCount: 0,
      ...(input.createdByUid ? { createdByUid: input.createdByUid } : {}),
      createdAtMs: Date.now(),
    };
    permanentLinks.unshift(rec);
    void pushPermLinksToTelegram();
    return rec;
  };

  telegramStorage.startPermanentLinkBotPoller((entry) => {
    const rec = addPermanentLinkRecord({
      fileName: entry.fileName,
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      sourceKind: 'tg_bot',
      tgChatId: entry.tgChatId,
      tgMessageId: entry.tgMessageId,
      ...(entry.tgFileId ? { tgFileId: entry.tgFileId } : {}),
    });
    const baseUrl =
      (process.env.STREAMVAULT_PUBLIC_URL || '').trim() ||
      `http://localhost:${Number(process.env.PORT) || 3000}`;
    return { code: rec.code, baseUrl };
  });

  // Warm-start sync when running as a persistent server; serverless handlers also call ensureFresh()
  if (!process.env.VERCEL) {
    void syncAllFromTelegram();
  }

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, mode: 'direct-telegram-serverless' });
  });

  // ── User Auth & Watchlist/History ───────────────────────────────────────────
  async function getRequestUser(req: Request): Promise<StoredUserRecord | null> {
    const cookies = parseCookies(req.headers.cookie);
    const decoded = decodeSignedUserToken(cookies[USER_COOKIE_NAME]);
    if (!decoded) return null;
    await userStore.ensureFresh().catch(() => undefined);
    const found = userStore.findByUid(decoded.uid);
    if (found) return found;
    return userStore.restoreFromSessionClaims(decoded);
  }

  app.get('/api/auth/me', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await getRequestUser(req);
    if (!user) {
      res.json({ user: null, profile: null, watchHistory: [], privateStorageItems: [] });
      return;
    }
    // Slide cookie lifetime cleanly across page refreshes
    setUserSessionCookie(
      req,
      res,
      createSignedUserToken(user.uid, { name: user.name, email: user.email, role: user.role }),
    );
    await catalogStore.ensureFresh().catch(() => undefined);
    res.json({
      ...userStore.sanitizePublic(user),
      privateStorageItems: catalogStore.getPrivateItemsForUser(user.uid),
    });
  });

  app.post('/api/auth/register', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const { name, email, password } = req.body as {
      name?: unknown;
      email?: unknown;
      password?: unknown;
    };
    if (!isValidEmailFormat(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }
    try {
      const displayName = typeof name === 'string' && name.trim() ? name.trim() : email.split('@')[0];
      const record = await userStore.register(displayName, email, password);
      const token = createSignedUserToken(record.uid, {
        name: record.name,
        email: record.email,
        role: record.role,
      });
      setUserSessionCookie(req, res, token);
      res.status(201).json(userStore.sanitizePublic(record));
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Registration failed.' });
    }
  });

  app.post('/api/auth/login', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const { email, password } = req.body as { email?: unknown; password?: unknown };
    if (!isValidEmailFormat(email) || typeof password !== 'string') {
      res.status(400).json({ error: 'Invalid email or password.' });
      return;
    }
    await userStore.ensureFresh().catch(() => undefined);
    const record = userStore.verifyLogin(email, password);
    if (!record) {
      res.status(401).json({ error: 'Incorrect email or password.' });
      return;
    }
    const token = createSignedUserToken(record.uid, {
      name: record.name,
      email: record.email,
      role: record.role,
    });
    setUserSessionCookie(req, res, token);
    res.json(userStore.sanitizePublic(record));
  });

  app.post('/api/auth/logout', verifyCsrfOrigin, (req: Request, res: Response) => {
    clearUserSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/auth/watchlist', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const { contentId } = req.body as { contentId?: unknown };
    if (typeof contentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(contentId)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const watchlist = await userStore.toggleWatchlist(user.uid, contentId);
    res.json({ ok: true, watchlist: watchlist ?? [] });
  });

  app.post('/api/auth/history', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const { contentId, title, thumbnailUrl, position, durationSec } = req.body as {
      contentId?: unknown;
      title?: unknown;
      thumbnailUrl?: unknown;
      position?: unknown;
      durationSec?: unknown;
    };
    if (typeof contentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(contentId)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const entry: ServerWatchProgress = {
      contentId,
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 160) : 'Untitled',
      thumbnailUrl: typeof thumbnailUrl === 'string' ? thumbnailUrl.slice(0, 1000) : '',
      position: Math.max(0, Math.floor(Number(position) || 0)),
      durationSec: Math.max(0, Math.floor(Number(durationSec) || 0)),
      watchedAtMs: Date.now(),
    };
    const watchHistory = await userStore.saveWatchProgress(user.uid, entry);
    res.json({ ok: true, watchHistory: watchHistory ?? [] });
  });

  // ── User 15 PB Cloud Storage, Auto-Metadata, Quality & Deduplicated Publish ──
  async function checkStreamUrlAlive(url: string): Promise<boolean> {
    const trimmed = url.trim();
    const permCode = extractPermanentFileCode(trimmed);
    if (permCode) {
      const link = await resolvePermanentFileRecordByCode(permCode);
      return Boolean(link);
    }
    if (isMagnetUri(trimmed)) return true;
    const tgId = extractTelegramStreamMessageId(trimmed);
    if (tgId) {
      if (!telegramStorage.isReady()) return false;
      const meta = await telegramStorage.inspectMediaById(tgId).catch(() => null);
      return Boolean(meta);
    }
    try {
      const check = validateStreamUrlSafety(url);
      if (!check.valid) return false;
      const { response } = await fetchWithSafeRedirects(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-1' },
        signal: AbortSignal.timeout(6000),
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok || response.status === 206;
    } catch {
      return false;
    }
  }

  async function detectQualityFromStreamUrl(url: string): Promise<{
    quality: StreamQuality | null;
    source: 'url' | 'hls' | 'header' | 'torrent' | null;
    printType?: PrintType | 'unknown';
    printLabel?: string | null;
    sizeBytes?: number;
  }> {
    const trimmed = url.trim();
    if (!trimmed) return { quality: null, source: null, printType: 'unknown', printLabel: null };
    const permCode = extractPermanentFileCode(trimmed);
    if (permCode) {
      const link = await resolvePermanentFileRecordByCode(permCode);
      if (link) {
        const permQuality = inferQualityFromTextOrUrl(link.fileName || link.sourceMagnet || trimmed);
        const permPrint = inferPrintTypeFromTextOrUrl(link.fileName || link.sourceMagnet || trimmed);
        return {
          quality: permQuality || null,
          source: permQuality ? 'header' : null,
          printType: permPrint.printType,
          printLabel: permPrint.label,
          sizeBytes: link.sizeBytes || undefined,
        };
      }
    }
    if (/^magnet:/i.test(trimmed)) {
      const mag = parseMagnetUri(trimmed);
      const pr = inferPrintTypeFromTextOrUrl(trimmed);
      return {
        quality: mag?.quality || inferQualityFromTextOrUrl(trimmed),
        source: mag?.quality ? 'torrent' : null,
        printType: mag?.printType || pr.printType,
        printLabel: mag?.printLabel ?? pr.label,
        sizeBytes: mag?.sizeBytes,
      };
    }
    const tgMsgId = extractTelegramStreamMessageId(trimmed);
    if (tgMsgId && telegramStorage.isReady()) {
      const tgMeta = await telegramStorage.inspectMediaById(tgMsgId).catch(() => null);
      if (tgMeta) {
        const tgQuality = inferQualityFromTextOrUrl(tgMeta.fileName);
        const tgPrint = inferPrintTypeFromTextOrUrl(tgMeta.fileName);
        return {
          quality: tgQuality || null,
          source: tgQuality ? 'header' : null,
          printType: tgPrint.printType,
          printLabel: tgPrint.label,
          sizeBytes: tgMeta.totalBytes,
        };
      }
    }
    const textQuality = inferQualityFromTextOrUrl(trimmed);
    const textPrint = inferPrintTypeFromTextOrUrl(trimmed);
    let urlSizeBytes = parseSizeBytesFromTextOrUrl(trimmed);

    try {
      const { response, finalUrl } = await fetchWithSafeRedirects(trimmed, {
        method: 'GET',
        headers: { Range: 'bytes=0-32767' },
        signal: AbortSignal.timeout(3200),
      });
      const ct = (response.headers.get('content-type') || '').toLowerCase();
      const disp = response.headers.get('content-disposition') || '';
      const clHeader = response.headers.get('content-length') || '';
      const crHeader = response.headers.get('content-range') || '';
      const totalMatch = /\/(\d+)$/.exec(crHeader);
      const sizeBytes = totalMatch
        ? Number(totalMatch[1])
        : clHeader && !crHeader
          ? Number(clHeader)
          : urlSizeBytes;

      const bodyChunks: Uint8Array[] = [];
      let readLen = 0;
      const reader = response.body?.getReader();
      if (reader) {
        while (readLen < 16384) {
          const { value, done } = await reader.read();
          if (done || !value) break;
          bodyChunks.push(value);
          readLen += value.byteLength;
        }
        await reader.cancel().catch(() => undefined);
      }

      const dispPrint =
        textPrint.printType !== 'unknown'
          ? textPrint
          : inferPrintTypeFromTextOrUrl(`${disp} ${finalUrl}`);

      const dispQuality = textQuality || inferQualityFromTextOrUrl(`${disp} ${finalUrl}`);
      if (dispQuality) {
        return {
          quality: dispQuality,
          source: textQuality ? 'url' : 'header',
          printType: dispPrint.printType,
          printLabel: dispPrint.label,
          sizeBytes,
        };
      }

      const sampleText = Buffer.concat(bodyChunks).toString('utf8');
      if (ct.includes('mpegurl') || sampleText.trimStart().startsWith('#EXTM3U')) {
        const resMatches = Array.from(sampleText.matchAll(/RESOLUTION=\d+x(\d+)/gi));
        const maxH = resMatches.reduce((m, r) => Math.max(m, Number(r[1]) || 0), 0);
        if (maxH >= 2000) return { quality: '4K', source: 'hls', printType: dispPrint.printType, printLabel: dispPrint.label };
        if (maxH >= 1000) return { quality: 'FHD', source: 'hls', printType: dispPrint.printType, printLabel: dispPrint.label };
        if (maxH >= 680) return { quality: 'HD', source: 'hls', printType: dispPrint.printType, printLabel: dispPrint.label };
        if (maxH > 0) return { quality: 'SD', source: 'hls', printType: dispPrint.printType, printLabel: dispPrint.label };
      }

      if (ct.includes('text/html')) {
        const htmlQuality = inferQualityFromTextOrUrl(sampleText.slice(0, 6000));
        const htmlPrint =
          dispPrint.printType !== 'unknown'
            ? dispPrint
            : inferPrintTypeFromTextOrUrl(sampleText.slice(0, 6000));
        if (htmlQuality) {
          return {
            quality: htmlQuality,
            source: 'header',
            printType: htmlPrint.printType,
            printLabel: htmlPrint.label,
            sizeBytes,
          };
        }
      }

      if (sizeBytes && Number.isFinite(sizeBytes) && sizeBytes > 250 * 1024 * 1024) {
        const sizeQuality: StreamQuality =
          sizeBytes >= 4.5e9
            ? '4K'
            : sizeBytes >= 1.45e9
              ? 'FHD'
              : sizeBytes >= 750e6
                ? 'HD'
                : 'SD';
        return {
          quality: sizeQuality,
          source: 'header',
          printType: dispPrint.printType,
          printLabel: dispPrint.label,
          sizeBytes,
        };
      }
      return {
        quality: textQuality,
        source: textQuality ? 'url' : null,
        printType: dispPrint.printType,
        printLabel: dispPrint.label,
        sizeBytes,
      };
    } catch {
      return {
        quality: textQuality,
        source: textQuality ? 'url' : null,
        printType: textPrint.printType,
        printLabel: textPrint.label,
        sizeBytes: urlSizeBytes,
      };
    }
  }

  app.post('/api/user/auto-metadata', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const { title, year, type, streamUrl, language } = req.body as {
      title?: unknown;
      year?: unknown;
      type?: unknown;
      streamUrl?: unknown;
      language?: unknown;
    };
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    const parsedYear = Number(year);
    const cleanStream = typeof streamUrl === 'string' ? streamUrl.trim() : '';
    const parsedType =
      type === 'live' || (type !== 'series' && isFamelackUrl(cleanStream))
        ? 'live'
        : type === 'series'
          ? 'series'
          : 'movie';
    if (!cleanTitle || cleanTitle.length > 160) {
      res.status(400).json({ error: 'Enter a valid movie, series, or live channel title.' });
      return;
    }
    if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 2100) {
      res.status(400).json({ error: 'Enter a valid release year (1900–2100).' });
      return;
    }
    const [metadata, probedQuality] = await Promise.all([
      fetchAutoMetadata({
        title: cleanTitle,
        year: parsedYear,
        type: parsedType,
        streamUrlHint: cleanStream || undefined,
        languageHint: typeof language === 'string' ? language.trim() : undefined,
      }),
      cleanStream
        ? detectQualityFromStreamUrl(cleanStream)
        : Promise.resolve({
            quality: null,
            source: null,
            printType: undefined,
            printLabel: undefined,
            sizeBytes: undefined,
          }),
    ]);

    if (!metadata.quality && probedQuality.quality) {
      metadata.quality = probedQuality.quality;
      metadata.qualitySource = probedQuality.source;
    }
    if ((!metadata.printType || metadata.printType === 'unknown') && probedQuality.printType) {
      metadata.printType = probedQuality.printType;
      metadata.printLabel = probedQuality.printLabel ?? null;
    }
    if (!metadata.sizeBytes && probedQuality.sizeBytes) {
      metadata.sizeBytes = probedQuality.sizeBytes;
    }
    res.json({ metadata });
  });

  app.post('/api/user/publish', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required to publish to your 15 PB Cloud Storage.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
    let rawStreamUrl = typeof body.streamUrl === 'string' ? body.streamUrl.trim() : '';
    const rawType =
      body.type === 'live' || (body.type !== 'series' && isFamelackUrl(rawStreamUrl))
        ? 'live'
        : body.type === 'series'
          ? 'series'
          : 'movie';
    const rawYear = Number(body.year);

    if (!rawTitle || rawTitle.length > 160) {
      res.status(400).json({ error: 'Title is required (max 160 characters).' });
      return;
    }
    if (!Number.isInteger(rawYear) || rawYear < 1900 || rawYear > 2100) {
      res.status(400).json({ error: 'Release year must be between 1900 and 2100.' });
      return;
    }

    // If user pasted a tg://msg/<id> URL, normalize cleanly; if magnet URI & Custom Torrent Engine is linked, resolve immediately
    let resolvedSizeBytes = typeof body.sizeBytes === 'number' && body.sizeBytes > 0 ? body.sizeBytes : undefined;
    let sourceMagnet =
      typeof body.sourceMagnet === 'string' && isMagnetUri(body.sourceMagnet)
        ? body.sourceMagnet.trim()
        : undefined;

    const tgMsgId = extractTelegramStreamMessageId(rawStreamUrl);
    if (tgMsgId) {
      rawStreamUrl = `/api/tg/stream/${tgMsgId}`;
      if (!resolvedSizeBytes && telegramStorage.isReady()) {
        const tgMeta = await telegramStorage.inspectMediaById(tgMsgId).catch(() => null);
        if (tgMeta?.totalBytes) resolvedSizeBytes = tgMeta.totalBytes;
      }
    } else {
      const permNorm = await normalizePermanentFileStreamUrl(rawStreamUrl);
      if (permNorm.matched && permNorm.link) {
        rawStreamUrl = permNorm.streamUrl;
        if (!resolvedSizeBytes && permNorm.link.sizeBytes > 0) {
          resolvedSizeBytes = permNorm.link.sizeBytes;
        }
        if (!sourceMagnet && permNorm.link.sourceMagnet) {
          sourceMagnet = permNorm.link.sourceMagnet;
        }
      } else if (isMagnetUri(rawStreamUrl)) {
        sourceMagnet = rawStreamUrl;
        const magParsed = parseMagnetUri(rawStreamUrl);
        if (magParsed?.sizeBytes && !resolvedSizeBytes) resolvedSizeBytes = magParsed.sizeBytes;
        const engineAttempt = await torrentEngine.resolveTorrentToStream({
          magnetUri: rawStreamUrl,
          targetName: magParsed?.name || rawTitle,
          waitMs: 5500,
        });
        if (engineAttempt.status === 'ready' && engineAttempt.streamUrl) {
          rawStreamUrl = engineAttempt.streamUrl;
          if (engineAttempt.sizeBytes) resolvedSizeBytes = engineAttempt.sizeBytes;
        }
      }
    }

    const urlCheck = validateStreamUrlSafety(rawStreamUrl);
    if (!urlCheck.valid) {
      res.status(400).json({ error: urlCheck.reason || 'Invalid stream URL.' });
      return;
    }

    // Auto-fill missing metadata cleanly when user only submits Title + Year + Stream URL
    const needsAutoMeta =
      !body.description ||
      !body.duration ||
      !Array.isArray(body.genre) ||
      body.genre.length === 0 ||
      !body.industry ||
      body.thumbnailUrl === undefined;

    const needsQualityDetect =
      typeof body.quality !== 'string' ||
      !body.quality.trim() ||
      !resolvedSizeBytes ||
      typeof body.printType !== 'string';
    const [autoMeta, probedQuality] = await Promise.all([
      needsAutoMeta
        ? fetchAutoMetadata({
            title: rawTitle,
            year: rawYear,
            type: rawType,
            streamUrlHint: sourceMagnet || rawStreamUrl,
            languageHint: typeof body.language === 'string' ? body.language.trim() : undefined,
          })
        : Promise.resolve(null),
      needsQualityDetect
        ? detectQualityFromStreamUrl(sourceMagnet || rawStreamUrl)
        : Promise.resolve({ quality: null, source: null, printType: undefined, printLabel: undefined, sizeBytes: undefined }),
    ]);

    const finalLanguage =
      typeof body.language === 'string' && body.language.trim()
        ? body.language.trim().slice(0, 80)
        : autoMeta?.language || 'Multi Audio';
    const finalIndustry =
      typeof body.industry === 'string' && body.industry.trim()
        ? body.industry.trim().slice(0, 60)
        : autoMeta?.industry || inferIndustryFromLanguage(finalLanguage);
    const finalCollections =
      Array.isArray(body.collections) && body.collections.length > 0
        ? body.collections
        : autoMeta?.collections;
    const bodyPrint =
      typeof body.printType === 'string' && (body.printType === 'HD' || body.printType === 'HQ')
        ? body.printType
        : undefined;
    const resolvedPrintType: PrintType | undefined =
      bodyPrint ||
      (probedQuality.printType === 'HQ' || autoMeta?.printType === 'HQ'
        ? 'HQ'
        : probedQuality.printType === 'HD' ||
            autoMeta?.printType === 'HD' ||
            rawType === 'live' ||
            isLiveChannelUrlHint(rawStreamUrl)
          ? 'HD'
          : undefined);
    const hasExplicitEmptyThumbnail =
      Object.prototype.hasOwnProperty.call(body, 'thumbnailUrl') && body.thumbnailUrl === '';
    const finalThumbnail = hasExplicitEmptyThumbnail
      ? ''
      : typeof body.thumbnailUrl === 'string' && body.thumbnailUrl.trim()
        ? isValidThumbnailUrl(body.thumbnailUrl.trim())
          ? body.thumbnailUrl.trim()
          : ''
        : autoMeta?.thumbnailUrl || '';

    const normalizedSeasons =
      rawType === 'series'
        ? Array.isArray(body.seasons) && body.seasons.length > 0
          ? (body.seasons as ServerSeriesSeason[]).map((s) => ({
              ...s,
              episodes: Array.isArray(s.episodes)
                ? s.episodes.map((ep) => ({
                    ...ep,
                    streamUrl:
                      typeof ep.streamUrl === 'string'
                        ? normalizeTelegramStreamUrl(ep.streamUrl)
                        : ep.streamUrl,
                  }))
                : [],
            }))
          : [
              {
                seasonNumber: 1,
                title: 'Season 1',
                episodes: [
                  {
                    id: 's1-e1',
                    episodeNumber: 1,
                    title: 'Episode 1',
                    duration: autoMeta?.duration || '45m',
                    streamUrl: rawStreamUrl,
                  },
                ],
              },
            ]
        : undefined;

    const resolvedQuality =
      (typeof body.quality === 'string' && body.quality.trim().toUpperCase()) ||
      probedQuality.quality ||
      autoMeta?.quality ||
      inferQualityFromTextOrUrl(sourceMagnet || rawStreamUrl) ||
      undefined;
    if (!resolvedSizeBytes && 'sizeBytes' in probedQuality && probedQuality.sizeBytes) {
      resolvedSizeBytes = probedQuality.sizeBytes;
    }

    const seriesDurationSummary =
      rawType === 'series' && normalizedSeasons
        ? `${normalizedSeasons.length} ${normalizedSeasons.length === 1 ? 'Season' : 'Seasons'} · ${normalizedSeasons.reduce((sum, s) => sum + (s.episodes?.length || 0), 0)} Eps`
        : undefined;

    const validated = validateServerContentPayload(
      {
        title: rawTitle,
        type: rawType,
        year: rawYear,
        imdb:
          typeof body.imdb === 'number' && !Number.isNaN(body.imdb)
            ? body.imdb
            : autoMeta?.imdb ?? (rawType === 'live' ? 8.0 : 7.2),
        duration:
          typeof body.duration === 'string' && body.duration.trim()
            ? body.duration.trim()
            : rawType === 'live'
              ? autoMeta?.duration || 'LIVE 24/7'
              : rawType === 'series'
                ? seriesDurationSummary || '1 Season · 1 Ep'
                : autoMeta?.duration || '2h 05m',
        genre:
          Array.isArray(body.genre) && body.genre.length > 0
            ? body.genre
            : autoMeta?.genre || (rawType === 'live' ? ['Live TV', 'Entertainment'] : ['Drama']),
        language: finalLanguage,
        industry: finalIndustry,
        ...(finalCollections && finalCollections.length > 0 ? { collections: finalCollections } : {}),
        description:
          typeof body.description === 'string' && body.description.trim()
            ? body.description.trim()
            : autoMeta?.description || `${rawTitle} (${rawYear}) — Community stream on StreamVault.`,
        thumbnailUrl: finalThumbnail,
        streamUrl: rawStreamUrl,
        ...(resolvedQuality ? { quality: resolvedQuality } : {}),
        ...(resolvedPrintType ? { printType: resolvedPrintType, privateOnly: resolvedPrintType === 'HQ' } : {}),
        ...(resolvedSizeBytes ? { sizeBytes: resolvedSizeBytes } : {}),
        ...(sourceMagnet ? { sourceMagnet } : {}),
        ...(normalizedSeasons ? { seasons: normalizedSeasons } : {}),
        featured: false,
      },
      { allowEmptyThumbnail: true },
    );

    if (validated.error || !validated.data) {
      res.status(400).json({ error: validated.error || 'Invalid upload data.' });
      return;
    }

    try {
      const result = await catalogStore.publishCommunityItem(
        validated.data,
        { uid: user.uid, name: user.name },
        checkStreamUrlAlive,
      );
      const targetFolderId = typeof body.folderId === 'string' && body.folderId.trim() ? body.folderId.trim() : null;
      const storageState = await userStore.addStorageItem(user.uid, result.item.id, targetFolderId);
      const qLabel = result.item.quality || 'HD';
      const newSizeLabel = result.item.sizeBytes ? `${(result.item.sizeBytes / 1e9).toFixed(2)} GB` : '';
      const prevSizeLabel = result.previousSizeBytes ? `${(result.previousSizeBytes / 1e9).toFixed(2)} GB` : '';
      const message =
        result.status === 'saved_private_hq'
          ? 'Saved Theatre / HQ Print privately to your 15 PB My Storage (hidden from Public Community — only HD prints appear publicly).'
          : result.status === 'created'
            ? `Published (${qLabel}${newSizeLabel ? ` · ${newSizeLabel}` : ''}) to your 15 PB My Storage & Community Uploads!`
            : result.status === 'upgraded'
              ? newSizeLabel && prevSizeLabel
                ? `Upgraded Public Community to higher-bitrate ${qLabel} (${newSizeLabel}, replacing ${prevSizeLabel})!`
                : `Upgraded Public Community to best ${qLabel} copy & removed older lower-quality copies!`
              : result.status === 'skipped_lower_quality'
                ? `Auto-skipped lower quality for Public Community — kept existing ${qLabel} copy & linked to your 15 PB My Storage!`
                : `Already on StreamVault (${qLabel}${newSizeLabel ? ` · ${newSizeLabel}` : ''}) — kept single best copy & saved to your 15 PB My Storage!`;

      res.status(result.status === 'created' ? 201 : 200).json({
        status: result.status,
        item: result.item,
        storageItemIds: storageState.storageItemIds,
        fileSystem: storageState.fileSystem,
        persistedToCloud: result.persistedToCloud,
        message,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to save upload to Telegram storage.',
      });
    }
  });

  app.post('/api/user/storage/toggle', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const { contentId } = req.body as { contentId?: unknown };
    if (typeof contentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(contentId)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const updated = await userStore.toggleStorageItem(user.uid, contentId);
    res.json({
      ok: true,
      storageItemIds: updated?.storageItemIds ?? [],
      fileSystem: updated?.fileSystem,
    });
  });

  // Private per-user MX-Player-style File Manager ("Your Files") — never exposed publicly
  app.post('/api/user/files', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action : '';

    const parseNodeRefs = (raw: unknown): FileNodeRef[] => {
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((r): r is { kind: string; id: string } => Boolean(r && typeof r === 'object'))
        .filter(
          (r) =>
            (r.kind === 'folder' || r.kind === 'file') &&
            typeof r.id === 'string' &&
            /^[a-zA-Z0-9_-]{1,128}$/.test(r.id),
        )
        .map((r) => ({ kind: r.kind as 'folder' | 'file', id: r.id }));
    };

    try {
      const result = await userStore.mutateFileSystem(user.uid, (currentFs) => {
        switch (action) {
          case 'create_folder': {
            const name = typeof body.name === 'string' ? body.name : '';
            const parentId = typeof body.parentId === 'string' ? body.parentId : null;
            return createPrivateFolder(currentFs, name, parentId).fs;
          }
          case 'rename': {
            const kind = body.kind === 'folder' ? 'folder' : body.kind === 'file' ? 'file' : null;
            const id = typeof body.id === 'string' ? body.id : '';
            const name = typeof body.name === 'string' ? body.name : '';
            if (!kind || !id) throw new Error('Invalid rename target.');
            return renamePrivateNode(currentFs, { kind, id }, name);
          }
          case 'move': {
            const refs = parseNodeRefs(body.items);
            const targetFolderId =
              typeof body.targetFolderId === 'string' ? body.targetFolderId : null;
            if (refs.length === 0) throw new Error('Select at least one item to move.');
            return movePrivateNodes(currentFs, refs, targetFolderId);
          }
          case 'copy': {
            const refs = parseNodeRefs(body.items);
            const targetFolderId =
              typeof body.targetFolderId === 'string' ? body.targetFolderId : null;
            if (refs.length === 0) throw new Error('Select at least one item to copy.');
            return copyPrivateNodes(
              currentFs,
              refs,
              targetFolderId,
              (contentId) => catalogStore.getById(contentId)?.title || 'Movie',
            );
          }
          case 'delete': {
            const refs = parseNodeRefs(body.items);
            if (refs.length === 0) throw new Error('Select at least one item to remove.');
            return deletePrivateNodes(currentFs, refs);
          }
          case 'auto_organize': {
            return autoOrganizeMxFolders(
              currentFs,
              (contentId) => catalogStore.getById(contentId)?.type,
            );
          }
          default:
            throw new Error('Unsupported file manager action.');
        }
      });

      if (!result) {
        res.status(404).json({ error: 'User profile not found.' });
        return;
      }

      res.json({
        ok: true,
        fileSystem: result.fileSystem,
        storageItemIds: result.storageItemIds,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'File operation failed.',
      });
    }
  });

  app.post('/api/user/upload-thumbnail', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    await handleThumbnailUploadRequest(req, res);
  });

  app.put('/api/user/uploads/:id', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required to edit your upload.' });
      return;
    }
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }

    await catalogStore.ensureFresh();
    let existing = catalogStore.getById(id);
    if (!existing) {
      await catalogStore.syncFromTelegram();
      existing = catalogStore.getById(id);
    }
    if (!existing) {
      res.status(404).json({ error: 'Upload not found.' });
      return;
    }
    if (existing.uploadedByUid !== user.uid) {
      res.status(403).json({ error: 'You can only edit your own uploaded titles.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawTitle = typeof body.title === 'string' ? body.title.trim() : existing.title;
    const rawType =
      body.type === 'live'
        ? 'live'
        : body.type === 'series'
          ? 'series'
          : body.type === 'movie'
            ? 'movie'
            : existing.type;
    const rawYear = body.year !== undefined ? Number(body.year) : existing.year;
    let rawStreamUrl =
      typeof body.streamUrl === 'string' && body.streamUrl.trim()
        ? body.streamUrl.trim()
        : existing.streamUrl;

    let resolvedSizeBytes =
      typeof body.sizeBytes === 'number' && body.sizeBytes > 0 ? body.sizeBytes : existing.sizeBytes;
    let sourceMagnet =
      typeof body.sourceMagnet === 'string' && isMagnetUri(body.sourceMagnet)
        ? body.sourceMagnet.trim()
        : existing.sourceMagnet;

    const tgMsgId = extractTelegramStreamMessageId(rawStreamUrl);
    if (tgMsgId) {
      rawStreamUrl = `/api/tg/stream/${tgMsgId}`;
      if (telegramStorage.isReady()) {
        const tgMeta = await telegramStorage.inspectMediaById(tgMsgId).catch(() => null);
        if (tgMeta?.totalBytes) resolvedSizeBytes = tgMeta.totalBytes;
      }
    } else {
      const permNorm = await normalizePermanentFileStreamUrl(rawStreamUrl);
      if (permNorm.matched && permNorm.link) {
        rawStreamUrl = permNorm.streamUrl;
        if (!resolvedSizeBytes && permNorm.link.sizeBytes > 0) {
          resolvedSizeBytes = permNorm.link.sizeBytes;
        }
        if (!sourceMagnet && permNorm.link.sourceMagnet) {
          sourceMagnet = permNorm.link.sourceMagnet;
        }
      } else if (isMagnetUri(rawStreamUrl)) {
      sourceMagnet = rawStreamUrl;
      const magParsed = parseMagnetUri(rawStreamUrl);
      if (magParsed?.sizeBytes && !resolvedSizeBytes) resolvedSizeBytes = magParsed.sizeBytes;
      const engineAttempt = await torrentEngine.resolveTorrentToStream({
        magnetUri: rawStreamUrl,
        targetName: magParsed?.name || rawTitle,
        waitMs: 5500,
      });
      if (engineAttempt.status === 'ready' && engineAttempt.streamUrl) {
        rawStreamUrl = engineAttempt.streamUrl;
        if (engineAttempt.sizeBytes) resolvedSizeBytes = engineAttempt.sizeBytes;
      }
      }
    }

    const normalizedSeasons =
      rawType === 'series'
        ? Array.isArray(body.seasons) && body.seasons.length > 0
          ? (body.seasons as ServerSeriesSeason[]).map((s) => ({
              ...s,
              episodes: Array.isArray(s.episodes)
                ? s.episodes.map((ep) => ({
                    ...ep,
                    streamUrl:
                      typeof ep.streamUrl === 'string'
                        ? normalizeTelegramStreamUrl(ep.streamUrl)
                        : ep.streamUrl,
                  }))
                : [],
            }))
          : existing.seasons
        : undefined;

    if (rawType === 'series' && normalizedSeasons && normalizedSeasons.length > 0) {
      const firstEp = normalizedSeasons.flatMap((s) => s.episodes).find((ep) => ep.streamUrl?.trim());
      if (firstEp?.streamUrl?.trim()) {
        rawStreamUrl = normalizeTelegramStreamUrl(firstEp.streamUrl);
      }
    }

    const seriesDurationSummary =
      rawType === 'series' && normalizedSeasons
        ? `${normalizedSeasons.length} ${normalizedSeasons.length === 1 ? 'Season' : 'Seasons'} · ${normalizedSeasons.reduce((sum, s) => sum + (s.episodes?.length || 0), 0)} Eps`
        : undefined;

    const bodyPrint =
      typeof body.printType === 'string' && (body.printType === 'HD' || body.printType === 'HQ')
        ? body.printType
        : existing.printType;
    const finalLanguage =
      typeof body.language === 'string' && body.language.trim()
        ? body.language.trim().slice(0, 80)
        : existing.language;
    const finalIndustry =
      typeof body.industry === 'string' && body.industry.trim()
        ? body.industry.trim().slice(0, 60)
        : existing.industry;
    const finalThumb =
      Object.prototype.hasOwnProperty.call(body, 'thumbnailUrl')
        ? typeof body.thumbnailUrl === 'string'
          ? body.thumbnailUrl.trim()
          : ''
        : existing.thumbnailUrl;

    const validated = validateServerContentPayload(
      {
        title: rawTitle,
        type: rawType,
        year: rawYear,
        imdb:
          typeof body.imdb === 'number' && !Number.isNaN(body.imdb)
            ? body.imdb
            : existing.imdb,
        duration:
          typeof body.duration === 'string' && body.duration.trim()
            ? body.duration.trim()
            : rawType === 'series'
              ? seriesDurationSummary || existing.duration
              : existing.duration,
        genre:
          Array.isArray(body.genre) && body.genre.length > 0
            ? body.genre
            : existing.genre,
        language: finalLanguage,
        industry: finalIndustry,
        collections:
          Array.isArray(body.collections)
            ? body.collections
            : existing.collections,
        description:
          typeof body.description === 'string' && body.description.trim()
            ? body.description.trim()
            : existing.description,
        thumbnailUrl: finalThumb,
        streamUrl: rawStreamUrl,
        quality:
          (typeof body.quality === 'string' && body.quality.trim().toUpperCase()) ||
          existing.quality,
        ...(bodyPrint ? { printType: bodyPrint, privateOnly: bodyPrint === 'HQ' } : {}),
        ...(resolvedSizeBytes ? { sizeBytes: resolvedSizeBytes } : {}),
        ...(sourceMagnet ? { sourceMagnet } : {}),
        ...(normalizedSeasons ? { seasons: normalizedSeasons } : {}),
        featured: existing.featured,
      },
      { allowEmptyThumbnail: true },
    );

    if (validated.error || !validated.data) {
      res.status(400).json({ error: validated.error || 'Invalid edit data.' });
      return;
    }

    try {
      const result = await catalogStore.updateCommunityItem(id, user.uid, validated.data);
      if (result.status === 'not_found' || !result.item) {
        res.status(404).json({ error: 'Upload not found.' });
        return;
      }
      if (result.status === 'forbidden') {
        res.status(403).json({ error: 'You can only edit your own uploaded titles.' });
        return;
      }
      res.json({
        ok: true,
        item: result.item,
        persistedToCloud: Boolean(result.persistedToCloud),
        message: `Updated "${result.item.title}" successfully!`,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to save edits to Telegram storage.',
      });
    }
  });

  app.delete('/api/user/uploads/:id', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const outcome = await catalogStore.removeCommunityItem(id, user.uid);
    if (outcome === 'not_found') {
      res.status(404).json({ error: 'Upload not found.' });
      return;
    }
    if (outcome === 'forbidden') {
      res.status(403).json({ error: 'You can only remove your own community uploads.' });
      return;
    }
    res.json({ ok: true });
  });

  // ── Public Catalog Feed & Live SSE ──────────────────────────────────────────
  app.get('/api/catalog', async (req: Request, res: Response) => {
    const forceFresh = req.query.fresh === '1';
    if (forceFresh) {
      await catalogStore.syncFromTelegram();
    } else {
      await catalogStore.ensureFresh(process.env.VERCEL ? 4000 : 8000);
    }
    const snap = catalogStore.getSnapshot();

    const telegramConfigured = telegramStorage.isReady();
    if (telegramConfigured && !catalogStore.telegramSynced && snap.items.length === 0) {
      res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.status(503).json({
        error: catalogStore.lastTelegramError || 'Catalog sync temporarily unavailable.',
      });
      return;
    }

    if (!forceFresh && catalogStore.telegramSynced && snap.items.length > 0) {
      // Cache non-empty valid catalog briefly on CDN edge so concurrent users share 1 read instead of colliding MTProto sockets
      res.setHeader('Cache-Control', 'public, max-age=10, s-maxage=20, stale-while-revalidate=60');
    } else {
      res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
    }

    res.setHeader('ETag', snap.etag);
    if (!forceFresh && req.headers['if-none-match'] === snap.etag) {
      res.status(304).end();
      return;
    }
    res.json({ version: snap.version, items: snap.items, synced: catalogStore.telegramSynced });
  });

  app.get('/api/catalog/stream', async (req: Request, res: Response) => {
    await catalogStore.ensureFresh();
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    catalogStore.addSseClient(res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        catalogStore.removeSseClient(res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      catalogStore.removeSseClient(res);
    });
  });

  // ── Admin Auth ──────────────────────────────────────────────────────────────
  app.get('/api/admin/status', async (req: Request, res: Response) => {
    await loadClaimedAdminIfNeeded();
    const cookies = parseCookies(req.headers.cookie);
    const bearerHeader = req.headers.authorization;
    const bearerToken =
      bearerHeader && bearerHeader.startsWith('Bearer ') ? bearerHeader.slice(7).trim() : undefined;
    const decoded =
      decodeSignedAdminToken(cookies[ADMIN_COOKIE_NAME]) ?? decodeSignedAdminToken(bearerToken);
    res.json({
      configured: isEnvSecretConfigured(),
      claimed: Boolean(claimedAdminSecret),
      authenticated: Boolean(decoded),
    });
  });

  app.post('/api/admin/setup', verifyCsrfOrigin, checkAdminRateLimit, async (req: Request, res: Response) => {
    await loadClaimedAdminIfNeeded();
    if (isEnvSecretConfigured() || claimedAdminSecret) {
      res.status(409).json({ error: 'Admin password is already configured.' });
      return;
    }
    const { email, password } = req.body as { email?: unknown; password?: unknown };
    if (!isValidEmailFormat(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (typeof password !== 'string' || password.trim().length < 8 || password.length > 128) {
      res.status(400).json({ error: 'Admin password must be between 8 and 128 characters.' });
      return;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hashHex = hashPasswordScrypt(password.trim(), salt);
    claimedAdminSecret = { salt, hashHex };
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut('streamvault_admin_config', claimedAdminSecret).catch(() => undefined);
    }

    const token = createSignedAdminToken(email);
    setAdminSessionCookie(req, res, token);
    res.json({ ok: true, token });
  });

  app.post('/api/admin/login', verifyCsrfOrigin, checkAdminRateLimit, async (req: Request, res: Response) => {
    await loadClaimedAdminIfNeeded();
    if (!isEnvSecretConfigured() && !claimedAdminSecret) {
      res.status(412).json({ error: 'Admin password has not been set up yet.' });
      return;
    }
    const { email, password } = req.body as { email?: unknown; password?: unknown };
    if (!isValidEmailFormat(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (typeof password !== 'string' || !verifyAdminPassword(password.trim())) {
      res.status(401).json({ error: 'Invalid admin password.' });
      return;
    }
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    authAttempts.delete(clientIp);

    const token = createSignedAdminToken(email);
    setAdminSessionCookie(req, res, token);
    res.json({ ok: true, token });
  });

  app.post('/api/admin/logout', verifyCsrfOrigin, (req: Request, res: Response) => {
    clearAdminSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/admin/stats', requireAdminSession, async (_req: Request, res: Response) => {
    await userStore.ensureFresh();
    await catalogStore.ensureFresh();
    res.json({
      totalUsersCount: userStore.count(),
      catalogCount: catalogStore.getSnapshot().items.length,
      telegramSynced: catalogStore.telegramSynced,
      lastTelegramError: catalogStore.lastTelegramError,
    });
  });

  // ── Direct Telegram Linking & Management (Zero Railway / Python) ────────────
  app.get('/api/admin/tg/status', requireAdminSession, async (_req: Request, res: Response) => {
    const status = await telegramStorage.getStatus();
    if (status.connected) {
      await catalogStore.ensureFresh();
      await userStore.ensureFresh();
    }
    res.json({
      ...status,
      backendReachable: status.apiConfigured,
      catalogSynced: catalogStore.telegramSynced,
      lastTelegramError: status.error || catalogStore.lastTelegramError,
      totalUsersCount: userStore.count(),
    });
  });

  app.post('/api/admin/tg/auth/send-code', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { phone } = req.body as { phone?: string };
      if (!phone || typeof phone !== 'string') {
        res.status(400).json({ error: 'Phone number is required.' });
        return;
      }
      const result = await telegramStorage.sendCode(phone);
      if (result.delivery_method === 'direct') {
        await syncAllFromTelegram();
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to send code' });
    }
  });

  app.post('/api/admin/tg/auth/resend-code', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { phone, phone_code_hash, session_string } = req.body as {
        phone?: string;
        phone_code_hash?: string;
        session_string?: string;
      };
      const result = await telegramStorage.resendCode({
        phone: String(phone || ''),
        phoneCodeHash: String(phone_code_hash || ''),
        sessionString: String(session_string || ''),
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to resend code' });
    }
  });

  app.post('/api/admin/tg/auth/qr-start', verifyCsrfOrigin, requireAdminSession, async (_req: Request, res: Response) => {
    try {
      const result = await telegramStorage.qrStart();
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to generate Telegram QR login' });
    }
  });

  app.post('/api/admin/tg/auth/qr-poll', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { session_string } = req.body as { session_string?: string };
      const result = await telegramStorage.qrPoll(String(session_string || ''));
      if (result.status === 'authorized') {
        await syncAllFromTelegram();
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'QR login check failed' });
    }
  });

  app.post('/api/admin/tg/auth/verify-code', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { phone, phone_code_hash, code, session_string } = req.body as {
        phone?: string;
        phone_code_hash?: string;
        code?: string;
        session_string?: string;
      };
      const result = await telegramStorage.verifyCode({
        phone: String(phone || ''),
        phoneCodeHash: String(phone_code_hash || ''),
        code: String(code || ''),
        sessionString: String(session_string || ''),
      });
      if (!result.needs_password) {
        await syncAllFromTelegram();
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Verification failed' });
    }
  });

  app.post('/api/admin/tg/auth/verify-2fa', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { session_string, password } = req.body as {
        session_string?: string;
        password?: string;
      };
      const result = await telegramStorage.verify2fa({
        sessionString: String(session_string || ''),
        password: String(password || ''),
      });
      await syncAllFromTelegram();
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '2FA verification failed' });
    }
  });

  app.post('/api/admin/tg/auth/set-session', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { session_string, target_chat } = req.body as {
        session_string?: string;
        target_chat?: string;
      };
      const user = await telegramStorage.setSession(String(session_string || ''), target_chat);
      await syncAllFromTelegram();
      res.json({ ok: true, user, target_chat: telegramStorage.getTargetChat() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid session string' });
    }
  });

  app.post('/api/admin/tg/set-bot', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { bot_token, target_chat } = req.body as {
        bot_token?: string;
        target_chat?: string;
      };
      const status = await telegramStorage.setBotConfig(
        String(bot_token || ''),
        String(target_chat || ''),
      );
      await syncAllFromTelegram();
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to link Telegram Bot' });
    }
  });

  app.get('/api/admin/tg/dialogs', requireAdminSession, async (_req: Request, res: Response) => {
    try {
      const dialogs = await telegramStorage.listDialogs();
      res.json({ ok: true, target_chat: telegramStorage.getTargetChat(), dialogs });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list dialogs' });
    }
  });

  app.post('/api/admin/tg/target', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { target_chat } = req.body as { target_chat?: string };
      const updated = await telegramStorage.setTargetChat(String(target_chat || 'auto'));
      await catalogStore.pushToTelegramNow();
      await userStore.syncFromTelegram();
      res.json({ ok: true, target_chat: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to switch channel' });
    }
  });

  app.post('/api/admin/tg/create-vault', verifyCsrfOrigin, requireAdminSession, async (_req: Request, res: Response) => {
    try {
      const targetChat = await telegramStorage.switchToAutoPrivateVault();
      await catalogStore.pushToTelegramNow();
      await userStore.syncFromTelegram();
      res.json({ ok: true, target_chat: targetChat });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create private vault channel' });
    }
  });

  app.post('/api/admin/tg/sync', verifyCsrfOrigin, requireAdminSession, async (_req: Request, res: Response) => {
    const ok = await catalogStore.pushToTelegramNow();
    await userStore.syncFromTelegram();
    if (!ok) {
      res.status(502).json({ ok: false, error: catalogStore.lastTelegramError || 'Telegram sync failed.' });
      return;
    }
    res.json({ ok: true, count: catalogStore.getSnapshot().items.length });
  });

  app.post('/api/admin/tg/recover', verifyCsrfOrigin, requireAdminSession, async (req: AuthenticatedRequest, res: Response) => {
    try {
      await catalogStore.syncFromTelegram();
      const scanned = await telegramStorage.scanChannelVideosForRecovery(500);
      const existing = catalogStore.getSnapshot().items;
      const knownStreams = new Set<string>();
      for (const item of existing) {
        if (item.streamUrl) knownStreams.add(item.streamUrl);
        for (const season of item.seasons || []) {
          for (const ep of season.episodes || []) {
            if (ep.streamUrl) knownStreams.add(ep.streamUrl);
          }
        }
      }
      let recoveredCount = 0;
      for (const vid of scanned) {
        if (knownStreams.has(vid.streamUrl)) continue;
        const parsedName = extractReleaseDetailsFromName(vid.fileName, vid.sizeBytes);
        const title = parsedName.title || vid.fileName.replace(/\.[^.]+$/, '');
        const year = parsedName.year || new Date(vid.dateMs).getFullYear();
        const quality = parsedName.quality || 'HD';
        await catalogStore.create(
          {
            title,
            description: `${title} (${year}) — Recovered from Private Telegram Channel`,
            type: 'movie',
            genre: ['Drama'],
            industry: 'Catalog',
            year,
            imdb: 7.5,
            duration: '2h 00m',
            language: parsedName.language || 'Multi Audio',
            quality,
            sizeBytes: vid.sizeBytes,
            thumbnailUrl: 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=800&q=80',
            streamUrl: vid.streamUrl,
            featured: false,
            privateOnly: false,
          },
          req.adminEmail || 'admin-recover',
        );
        knownStreams.add(vid.streamUrl);
        recoveredCount += 1;
      }
      res.json({
        ok: true,
        recoveredCount,
        scannedVideos: scanned.length,
        totalCatalog: catalogStore.getSnapshot().items.length,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to recover catalog from Telegram channel.',
      });
    }
  });

  // ── Custom Unlimited Torrent Engine & Telegram Vault Streaming ──────────────
  async function hasUserOrAdminAuth(req: Request): Promise<boolean> {
    const cookies = parseCookies(req.headers.cookie);
    const bearerHeader = req.headers.authorization;
    const bearerToken =
      bearerHeader && bearerHeader.startsWith('Bearer ') ? bearerHeader.slice(7).trim() : undefined;
    if (decodeSignedAdminToken(cookies[ADMIN_COOKIE_NAME]) ?? decodeSignedAdminToken(bearerToken)) {
      return true;
    }
    const u = await getRequestUser(req);
    return Boolean(u);
  }

  app.get('/api/torrent-engine/status', async (_req: Request, res: Response) => {
    const status = await torrentEngine.getStatus();
    res.json(status);
  });

  app.post('/api/admin/torrent-engine/config', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const { url, secret, syncTelegram } = req.body as {
      url?: unknown;
      secret?: unknown;
      syncTelegram?: unknown;
    };
    if (typeof url !== 'string' || !url.trim()) {
      res.status(400).json({ error: 'Torrent Engine URL is required.' });
      return;
    }
    try {
      let status = await torrentEngine.setConfig(url, typeof secret === 'string' ? secret : '');
      if (syncTelegram !== false && status.healthy) {
        const creds = telegramStorage.getBridgeCredentials();
        if (creds) {
          const proto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
          const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
          const callbackUrl = host ? `${proto}://${host}/api/torrent-engine/archived` : undefined;
          const syncRes = await torrentEngine.syncTelegramCredentials({ ...creds, callbackUrl });
          if (syncRes.ok) {
            status = { ...status, telegramBridgeReady: syncRes.telegramBridgeReady ?? true };
          }
        }
      }
      res.json({ ok: true, status });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid Torrent Engine URL.' });
    }
  });

  app.post('/api/admin/torrent-engine/sync-telegram', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const creds = telegramStorage.getBridgeCredentials();
    if (!creds) {
      res.status(400).json({ error: 'Telegram MTProto Storage must be connected first.' });
      return;
    }
    const proto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const callbackUrl = host ? `${proto}://${host}/api/torrent-engine/archived` : undefined;
    const syncRes = await torrentEngine.syncTelegramCredentials({ ...creds, callbackUrl });
    if (!syncRes.ok) {
      res.status(502).json({ error: syncRes.error || 'Could not sync Telegram credentials to Torrent Engine.' });
      return;
    }
    res.json({ ok: true, telegramBridgeReady: Boolean(syncRes.telegramBridgeReady) });
  });

  app.post('/api/torrent-engine/archived', async (req: Request, res: Response) => {
    const expectedSecret = await torrentEngine.getSecret();
    if (expectedSecret) {
      const provided = String(req.headers['x-torrent-engine-secret'] || '').trim();
      if (
        !provided ||
        provided.length !== expectedSecret.length ||
        !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expectedSecret))
      ) {
        res.status(401).json({ error: 'Unauthorized engine callback.' });
        return;
      }
    }
    const { infoHash, telegramMessageId, sizeBytes } = req.body as {
      infoHash?: unknown;
      telegramMessageId?: unknown;
      sizeBytes?: unknown;
    };
    const cleanHash = typeof infoHash === 'string' ? infoHash.trim().toLowerCase() : '';
    const msgId = Number(telegramMessageId);
    if (!/^[a-f0-9]{40}$/.test(cleanHash) || !Number.isInteger(msgId) || msgId <= 0) {
      res.status(400).json({ error: 'Valid infoHash and telegramMessageId are required.' });
      return;
    }
    const updatedCount = await catalogStore.archiveByInfoHash(
      cleanHash,
      msgId,
      typeof sizeBytes === 'number' && sizeBytes > 0 ? sizeBytes : undefined,
    );
    streamProbeCache.clear();
    for (const [k, v] of resolvedMagnetCache.entries()) {
      if (extractInfoHashFromMagnet(k) === cleanHash || v.url.toLowerCase().includes(`/stream/${cleanHash}/`)) {
        resolvedMagnetCache.delete(k);
      }
    }
    res.json({ ok: true, updatedCount, tgStreamUrl: `/api/tg/stream/${msgId}` });
  });

  app.post('/api/admin/torrent-engine/disconnect', verifyCsrfOrigin, requireAdminSession, async (_req: Request, res: Response) => {
    await torrentEngine.clearConfig();
    res.json({ ok: true });
  });

  app.get('/api/tg/videos', async (req: Request, res: Response) => {
    if (!(await hasUserOrAdminAuth(req))) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    if (!telegramStorage.isReady()) {
      res.json({ connected: false, videos: [] });
      return;
    }
    try {
      const parsedLimit = Number(req.query.limit);
      const safeLimit = Number.isInteger(parsedLimit) && parsedLimit >= 1 ? Math.min(parsedLimit, 100) : 60;
      const videos = await telegramStorage.listRecentVaultVideos(safeLimit);
      const enriched = videos.map((v) => {
        const meta = extractReleaseDetailsFromName(v.fileName);
        return {
          ...v,
          suggestedTitle: meta.title,
          suggestedYear: meta.year,
          quality: inferQualityFromTextOrUrl(v.fileName),
          printType: inferPrintTypeFromTextOrUrl(v.fileName).printType,
        };
      });
      res.json({ connected: true, videos: enriched });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to list Telegram Vault videos.',
      });
    }
  });

  app.post('/api/torrent/resolve', verifyCsrfOrigin, async (req: Request, res: Response) => {
    if (!(await hasUserOrAdminAuth(req))) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }

    const { urlOrMagnet, torrentBase64, fileName, resolveToStream } = req.body as {
      urlOrMagnet?: unknown;
      torrentBase64?: unknown;
      fileName?: unknown;
      resolveToStream?: unknown;
    };

    let parsedTorrent: ParsedTorrentInfo | null = null;
    let torrentBuf: Buffer | undefined;

    if (typeof torrentBase64 === 'string' && torrentBase64.trim()) {
      const cleanB64 = torrentBase64.replace(/^data:[^;]+;base64,/i, '').trim();
      torrentBuf = Buffer.from(cleanB64, 'base64');
      if (torrentBuf.length === 0 || torrentBuf.length > 4 * 1024 * 1024) {
        res.status(400).json({ error: 'Invalid .torrent file size (must be under 4 MB).' });
        return;
      }
      try {
        parsedTorrent = parseTorrentBuffer(torrentBuf);
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Could not parse .torrent file.',
        });
        return;
      }
    } else if (typeof urlOrMagnet === 'string' && urlOrMagnet.trim()) {
      const input = urlOrMagnet.trim();
      const permCode = extractPermanentFileCode(input);
      if (permCode) {
        const link = await resolvePermanentFileRecordByCode(permCode);
        if (link) {
          const parsedMeta = extractReleaseDetailsFromName(link.fileName);
          const permQuality = inferQualityFromTextOrUrl(link.fileName || link.sourceMagnet || '');
          const permPrint = inferPrintTypeFromTextOrUrl(link.fileName || link.sourceMagnet || '');
          res.json({
            kind: 'permanent_file',
            found: true,
            code: link.code,
            streamUrl: buildPermanentFileStreamPath(link),
            fileName: link.fileName,
            title: parsedMeta.title,
            year: parsedMeta.year,
            quality: permQuality,
            printType: permPrint.printType,
            sizeBytes: link.sizeBytes,
            sourceMagnet: link.sourceMagnet,
            torrentStatus: link.torrentStatus,
          });
          return;
        }
        res.json({
          kind: 'permanent_file',
          found: false,
          code: permCode,
          error: 'Permanent File Link code was not found in StreamVault.',
        });
        return;
      }
      const tgMsgId = extractTelegramStreamMessageId(input);
      if (tgMsgId) {
        const canonicalUrl = `/api/tg/stream/${tgMsgId}`;
        if (telegramStorage.isReady()) {
          const tgMeta = await telegramStorage.inspectMediaById(tgMsgId).catch(() => null);
          if (tgMeta) {
            const parsedMeta = extractReleaseDetailsFromName(tgMeta.fileName);
            const tgQuality = inferQualityFromTextOrUrl(tgMeta.fileName);
            const tgPrint = inferPrintTypeFromTextOrUrl(tgMeta.fileName);
            res.json({
              kind: 'telegram_vault',
              found: true,
              messageId: tgMsgId,
              streamUrl: canonicalUrl,
              fileName: tgMeta.fileName,
              title: parsedMeta.title,
              year: parsedMeta.year,
              quality: tgQuality,
              printType: tgPrint.printType,
              sizeBytes: tgMeta.totalBytes,
            });
            return;
          }
        }
        res.json({
          kind: 'telegram_vault',
          found: false,
          messageId: tgMsgId,
          streamUrl: canonicalUrl,
          error:
            'Telegram message was not found in your connected StreamVault Private Storage channel. Forward/leech the video into your connected Telegram Vault channel, then pick it with the Telegram Vault button.',
        });
        return;
      }
      if (/^magnet:/i.test(input)) {
        parsedTorrent = parseMagnetUri(input);
        if (!parsedTorrent) {
          res.status(400).json({ error: 'Invalid magnet link (missing btih hash).' });
          return;
        }
      } else {
        if (isFamelackUrl(input)) {
          const liveInfo = await resolveFamelackChannel(input).catch(() => null);
          if (liveInfo) {
            res.json({
              kind: 'live_channel',
              isLive: true,
              streamUrl: liveInfo.streamUrl,
              pageUrl: input,
              title: liveInfo.title,
              type: 'live',
              year: new Date().getFullYear(),
              language: liveInfo.languageLabel,
              industry: liveInfo.industry,
              genre: liveInfo.genre,
              duration: 'LIVE 24/7',
              quality: '1080p',
              printType: 'HD',
              description: liveInfo.description,
              youtubeUrl: liveInfo.youtubeUrl || undefined,
              channelKind: liveInfo.kind,
            });
            return;
          }
        }
        // Inspect HTTP/HTTPS link: could be a .torrent download URL OR direct video/HLS stream
        try {
          const { response, finalUrl } = await fetchWithSafeRedirects(input, {
            method: 'GET',
            headers: { Accept: 'application/x-bittorrent, */*' },
            signal: AbortSignal.timeout(7000),
          });
          const ct = (response.headers.get('content-type') || '').toLowerCase();
          const disp = (response.headers.get('content-disposition') || '').toLowerCase();
          const looksTorrentHeader =
            ct.includes('bittorrent') ||
            disp.includes('.torrent') ||
            /\.torrent(\?|$)/i.test(finalUrl) ||
            /attachment\.php/i.test(finalUrl);

          const chunks: Uint8Array[] = [];
          let total = 0;
          const reader = response.body?.getReader();
          const cap = looksTorrentHeader ? 2 * 1024 * 1024 : 32768;
          if (reader) {
            while (total < cap) {
              const { value, done } = await reader.read();
              if (done || !value) break;
              chunks.push(value);
              total += value.byteLength;
              if (!looksTorrentHeader && total >= 64) {
                const headChar = chunks[0]?.[0];
                if (headChar !== 0x64) break;
              }
            }
            await reader.cancel().catch(() => undefined);
          }

          const rawBuf = Buffer.concat(chunks);
          const isBencodeTorrent = rawBuf.length > 20 && rawBuf[0] === 0x64 && rawBuf.includes(Buffer.from('4:info'));

          if (isBencodeTorrent) {
            torrentBuf = rawBuf;
            parsedTorrent = parseTorrentBuffer(rawBuf);
          } else if (
            looksTorrentHeader ||
            ct.includes('text/html') ||
            ct.includes('application/xhtml+xml') ||
            response.status === 403 ||
            response.status === 503
          ) {
            const fallbackMeta = extractReleaseDetailsFromName(input);
            res.json({
              kind: 'blocked_torrent_url',
              needsTorrentFileOrMagnet: true,
              fallbackTitle: fallbackMeta.title,
              error:
                'This torrent host blocked automatic .torrent download (Cloudflare / login wall). Tap the .torrent button to upload the downloaded file OR paste its magnet:? link directly.',
            });
            return;
          } else {
            const detected = await detectQualityFromStreamUrl(input);
            res.json({
              kind: 'direct_url',
              streamUrl: input,
              quality: detected.quality,
              qualitySource: detected.source,
              printType: detected.printType,
              printLabel: detected.printLabel,
              sizeBytes: detected.sizeBytes,
            });
            return;
          }
        } catch {
          const fallbackMeta = extractReleaseDetailsFromName(input);
          const likelyTorrentSite = /\.torrent(\?|$)|attachment\.php|tamilmv|torrent/i.test(input);
          if (likelyTorrentSite) {
            res.json({
              kind: 'blocked_torrent_url',
              needsTorrentFileOrMagnet: true,
              fallbackTitle: fallbackMeta.title,
              error:
                'This torrent host blocked server download. Drop/select the .torrent file or paste its magnet:? link directly.',
            });
            return;
          }
          const detected = await detectQualityFromStreamUrl(input);
          res.json({
            kind: 'direct_url',
            streamUrl: input,
            quality: detected.quality,
            qualitySource: detected.source,
            printType: detected.printType,
            printLabel: detected.printLabel,
            sizeBytes: detected.sizeBytes,
          });
          return;
        }
      }
    } else {
      res.status(400).json({ error: 'Provide a magnet link, .torrent URL, or .torrent file.' });
      return;
    }

    const shouldConvert = resolveToStream !== false;
    const reqProto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const callbackUrl = reqHost ? `${reqProto}://${reqHost}/api/torrent-engine/archived` : undefined;
    const engine = shouldConvert
      ? await torrentEngine.resolveTorrentToStream({
          magnetUri: parsedTorrent.magnetUri,
          torrentBuffer: torrentBuf,
          targetName: parsedTorrent.name,
          waitMs: 7000,
          callbackUrl,
        })
      : { status: 'unconfigured' as const };

    if (engine.status === 'ready' && engine.streamUrl) {
      resolvedMagnetCache.set(parsedTorrent.magnetUri, {
        url: engine.streamUrl,
        expiresAt: Date.now() + 30 * 60_000,
      });
    }

    res.json({
      kind: 'torrent',
      parsed: parsedTorrent,
      engine,
    });
  });

  app.get('/api/torrent/status', async (req: Request, res: Response) => {
    if (!(await hasUserOrAdminAuth(req))) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const infoHash = typeof req.query.infoHash === 'string' ? req.query.infoHash.trim() : undefined;
    const fileIdx = req.query.fileIdx !== undefined ? Number(req.query.fileIdx) : undefined;
    const targetName = typeof req.query.targetName === 'string' ? req.query.targetName.trim() : undefined;
    const contentId =
      typeof req.query.contentId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(req.query.contentId)
        ? req.query.contentId
        : undefined;
    let magnetUri: string | undefined;
    if (contentId) {
      const existing = catalogStore.getById(contentId);
      if (existing) {
        if (/^magnet:/i.test(existing.streamUrl)) magnetUri = existing.streamUrl;
        else if (existing.sourceMagnet) magnetUri = existing.sourceMagnet;
      }
    }
    const status = await torrentEngine.checkTorrentProgress({
      infoHash,
      fileIdx: fileIdx !== undefined && Number.isFinite(fileIdx) ? fileIdx : undefined,
      magnetUri,
      targetName,
    });
    if (status.status === 'ready' && status.streamUrl && contentId) {
      const existingItem = catalogStore.getById(contentId);
      if (existingItem && /^magnet:/i.test(existingItem.streamUrl)) {
        void catalogStore.update(contentId, {
          ...existingItem,
          streamUrl: status.streamUrl,
          sourceMagnet: existingItem.sourceMagnet || existingItem.streamUrl,
          ...(status.sizeBytes ? { sizeBytes: status.sizeBytes } : {}),
        }).catch(() => undefined);
      }
    }
    res.json(status);
  });

  interface CachedMkvHeader {
    buf: Buffer;
    totalSizeLabel: string;
    outType: string;
    patchWindowEnd: number;
    expiresAt: number;
  }
  const mkvHeaderCache = new Map<string, CachedMkvHeader>();
  const containerTrackCache = new Map<string, { tracks: MkvAudioTrackInfo[]; expiresAt: number }>();

  function resolveMediaContentType(rawType: string, urlHint: string, dispHint: string): string {
    const hint = `${urlHint} ${dispHint}`.toLowerCase();
    let outType = rawType || 'video/mp4';
    if (outType.includes('application/octet-stream') || outType.includes('binary/octet-stream')) {
      if (/\.webm(\?|"|$|\s)/i.test(hint)) outType = 'video/webm';
      else if (/\.mkv(\?|"|$|\s)/i.test(hint)) outType = 'video/x-matroska';
      else if (/\.ts(\?|"|$|\s)/i.test(hint)) outType = 'video/mp2t';
      else outType = 'video/mp4';
    }
    return outType;
  }

  function cacheMkvHeaderBuffer(
    urlKey: string,
    buf: Buffer,
    totalSizeLabel: string,
    outType: string,
  ): void {
    const windowEnd = getMkvPatchWindowEnd(buf);
    if (!windowEnd) return;
    if (mkvHeaderCache.size >= 16) {
      const oldestKey = mkvHeaderCache.keys().next().value;
      if (oldestKey) mkvHeaderCache.delete(oldestKey);
    }
    mkvHeaderCache.set(urlKey, {
      buf,
      totalSizeLabel,
      outType,
      patchWindowEnd: windowEnd,
      expiresAt: Date.now() + 5 * 60_000,
    });
  }

  function parseTrackQueryParam(req: Request): number | null {
    return typeof req.query.track === 'string' && /^\d{1,2}$/.test(req.query.track)
      ? Number(req.query.track)
      : null;
  }

  async function readTelegramHeadBuffer(
    msgId: number,
    totalBytes: number,
    chatId?: string,
    limitBytes = 65536,
  ): Promise<Buffer | null> {
    if (!telegramStorage.isReady() || totalBytes <= 0) return null;
    const endByte = Math.min(totalBytes - 1, limitBytes - 1);
    const chunks: Buffer[] = [];
    const abortSignal = { aborted: false };
    const timer = setTimeout(() => {
      abortSignal.aborted = true;
    }, 3500);
    try {
      await telegramStorage.streamMediaRange(
        msgId,
        0,
        endByte,
        async (chunk) => {
          chunks.push(Buffer.from(chunk));
        },
        chatId,
        abortSignal,
      );
      return chunks.length > 0 ? Buffer.concat(chunks) : null;
    } catch {
      return chunks.length > 0 ? Buffer.concat(chunks) : null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function servePatchedMkvPrefixIfApplicable(opts: {
    req: Request;
    res: Response;
    cacheKey: string;
    total: number;
    start: number;
    end: number;
    statusCode: number;
    trackParam: number | null;
    wantsDownload: boolean;
    outType: string;
    fetchHead: (headEndByte: number) => Promise<Buffer | null>;
  }): Promise<boolean> {
    const { req, res, cacheKey, total, start, end, statusCode, trackParam, wantsDownload, outType, fetchHead } = opts;
    const HEADER_PATCH_LIMIT = 65536;
    if (trackParam === null || wantsDownload || req.method === 'HEAD') return false;
    const cachedHead = mkvHeaderCache.get(cacheKey);
    const validCache = cachedHead && cachedHead.expiresAt > Date.now() ? cachedHead : undefined;
    const patchEnd = validCache ? validCache.patchWindowEnd : HEADER_PATCH_LIMIT;
    if (start >= patchEnd) return false;

    let headBuf = validCache?.buf || null;
    if (!headBuf) {
      const targetHeadEnd = Math.min(total - 1, HEADER_PATCH_LIMIT - 1);
      headBuf = await fetchHead(targetHeadEnd);
      if (headBuf && headBuf.length > 0 && isEbmlStream(headBuf)) {
        cacheMkvHeaderBuffer(cacheKey, headBuf, String(total), outType);
      }
    }
    if (!headBuf || headBuf.length === 0 || !isEbmlStream(headBuf)) return false;

    const patchedResult = patchMkvDefaultAudioTrack(headBuf, trackParam);
    const activeBuf = patchedResult ? patchedResult.patched : headBuf;
    const sliceStart = Math.min(start, activeBuf.length);
    const outEnd = Math.min(end, activeBuf.length - 1);
    const outSlice = activeBuf.subarray(sliceStart, outEnd + 1);
    const outStatus = sliceStart > 0 || outEnd < total - 1 ? 206 : statusCode;

    res.status(outStatus);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    if (outStatus === 206) {
      res.setHeader('Content-Range', `bytes ${sliceStart}-${outEnd}/${total}`);
    }
    res.setHeader('Content-Length', String(outSlice.length));
    res.end(outSlice);
    return true;
  }

  async function probePermanentLinkAudioTracks(link: PermanentFileRecord): Promise<MkvAudioTrackInfo[]> {
    const cacheKey = `file:${link.code}:${link.sizeBytes}`;
    const cached = containerTrackCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.tracks;
    }

    const mediaLike =
      /^video\//i.test(link.mimeType || '') ||
      /\.(mp4|mkv|webm|mov|m4v|ts|avi)(\?|$)/i.test(link.fileName || '');
    if (!mediaLike) return [];

    let headBuf: Buffer | null = null;
    const headLen = 65536;
    if (link.localFileName) {
      const fullPath = path.join(uploadsDir, link.localFileName);
      if (fs.existsSync(fullPath)) {
        const fd = fs.openSync(fullPath, 'r');
        try {
          const statSize = fs.statSync(fullPath).size;
          const readCount = Math.min(statSize, headLen);
          if (readCount > 0) {
            const b = Buffer.alloc(readCount);
            fs.readSync(fd, b, 0, readCount, 0);
            headBuf = b;
            if (isEbmlStream(b)) {
              cacheMkvHeaderBuffer(`file:${link.code}`, b, String(statSize), link.mimeType || 'video/x-matroska');
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    } else if (link.tgMessageId && link.sizeBytes > 0) {
      headBuf = await readTelegramHeadBuffer(link.tgMessageId, link.sizeBytes, link.tgChatId, headLen);
      if (headBuf && isEbmlStream(headBuf)) {
        cacheMkvHeaderBuffer(`file:${link.code}`, headBuf, String(link.sizeBytes), link.mimeType || 'video/x-matroska');
      }
    } else if (link.sourceKind === 'torrent' && link.torrentInfoHash && typeof link.torrentFileIdx === 'number') {
      headBuf = await nativeTorrentEngine.readTorrentHeaderSlice(link.torrentInfoHash, link.torrentFileIdx, headLen, 3000);
      if (headBuf && isEbmlStream(headBuf) && link.sizeBytes > 0) {
        cacheMkvHeaderBuffer(`file:${link.code}`, headBuf, String(link.sizeBytes), link.mimeType || 'video/x-matroska');
      }
    }

    const tracks = headBuf ? parseContainerAudioTracks(headBuf) : [];
    if (containerTrackCache.size > 100) containerTrackCache.clear();
    containerTrackCache.set(cacheKey, { tracks, expiresAt: Date.now() + 5 * 60_000 });
    return tracks;
  }

  async function probeInternalStreamAudioTracks(internalUrl: string): Promise<MkvAudioTrackInfo[]> {
    const fileMatch = internalUrl.match(/^\/api\/files\/stream\/([^/?#]+)/i);
    if (fileMatch) {
      const code = decodeURIComponent(fileMatch[1]);
      if (!permSyncLoaded && telegramStorage.isReady()) {
        await syncPermLinksFromTelegram();
      }
      const link = permanentLinks.find((l) => l.code === code);
      return link ? probePermanentLinkAudioTracks(link) : [];
    }

    const tgMatch = internalUrl.match(/^\/api\/tg\/stream\/(\d+)/i);
    if (tgMatch) {
      const msgId = Number(tgMatch[1]);
      const cacheKey = `tg:${msgId}`;
      const cached = containerTrackCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) return cached.tracks;
      const meta = await telegramStorage.inspectMediaById(msgId).catch(() => null);
      if (!meta || !meta.totalBytes) return [];
      const headBuf = await readTelegramHeadBuffer(msgId, meta.totalBytes, undefined, 65536);
      if (headBuf && isEbmlStream(headBuf)) {
        cacheMkvHeaderBuffer(cacheKey, headBuf, String(meta.totalBytes), meta.mimeType || 'video/x-matroska');
      }
      const tracks = headBuf ? parseContainerAudioTracks(headBuf) : [];
      containerTrackCache.set(cacheKey, { tracks, expiresAt: Date.now() + 5 * 60_000 });
      return tracks;
    }

    const torMatch = internalUrl.match(/^\/api\/torrent\/native\/stream\/([a-f0-9]{40})\/(\d+)/i);
    if (torMatch) {
      const infoHash = torMatch[1].toLowerCase();
      const fileIdx = Number(torMatch[2]);
      const cacheKey = `tor:${infoHash}:${fileIdx}`;
      const cached = containerTrackCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) return cached.tracks;
      const headBuf = await nativeTorrentEngine.readTorrentHeaderSlice(infoHash, fileIdx, 65536, 3000);
      const tracks = headBuf ? parseContainerAudioTracks(headBuf) : [];
      containerTrackCache.set(cacheKey, { tracks, expiresAt: Date.now() + 5 * 60_000 });
      return tracks;
    }

    return [];
  }

  // ── Thumbnail Serving from Telegram (Globally Cached on Vercel Edge) ────────
  const handleTelegramMediaGet = async (req: Request, res: Response) => {
    const rawId = req.params.messageId;
    if (!rawId || !/^\d{1,20}$/.test(rawId)) {
      res.status(400).json({ error: 'Invalid Telegram message ID.' });
      return;
    }
    const msgId = Number(rawId);
    const wantsDownload = req.query.download === '1';
    req.socket?.setNoDelay?.(true);
    res.socket?.setNoDelay?.(true);

    try {
      const meta = await telegramStorage.inspectMediaById(msgId);
      if (meta && (meta.isVideo || wantsDownload || req.headers.range || meta.totalBytes > 4 * 1024 * 1024)) {
        const total = meta.totalBytes;
        const safeName = path.basename(meta.fileName || `streamvault_${msgId}.mp4`).replace(/["\r\n]/g, '_');

        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', meta.mimeType || 'video/mp4');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('ETag', `"tg-${msgId}-${total}"`);
        if (meta.dateMs) {
          res.setHeader('Last-Modified', new Date(meta.dateMs).toUTCString());
        }
        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        res.setHeader('X-Accel-Buffering', 'no');
        if (wantsDownload) {
          res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        }

        const MAX_SERVERLESS_SLICE = process.env.VERCEL ? 4 * 1024 * 1024 : total;
        const rangeHeader = req.headers.range;
        let start = 0;
        let end = wantsDownload && !rangeHeader ? total - 1 : Math.min(total - 1, MAX_SERVERLESS_SLICE - 1);
        let statusCode = rangeHeader ? 206 : !wantsDownload && total > MAX_SERVERLESS_SLICE ? 206 : 200;

        if (req.method === 'HEAD' && !rangeHeader) {
          res.status(200);
          res.setHeader('Content-Length', String(total));
          res.end();
          return;
        }

        if (rangeHeader) {
          const m = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/i);
          if (!m || (!m[1] && !m[2])) {
            res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
            return;
          }
          let requestedEnd: number;
          if (!m[1] && m[2]) {
            // Suffix byte range (e.g. bytes=-65536 for MKV Cues / MP4 moov tail metadata)
            const suffixLen = Number(m[2]);
            if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
              res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
              return;
            }
            start = Math.max(0, total - suffixLen);
            requestedEnd = total - 1;
          } else {
            start = Number(m[1]);
            requestedEnd = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
          }
          if (!Number.isFinite(start) || !Number.isFinite(requestedEnd) || start > requestedEnd || start >= total) {
            res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
            return;
          }
          end = Math.min(requestedEnd, start + MAX_SERVERLESS_SLICE - 1);
          statusCode = 206;
        }

        const trackParam = parseTrackQueryParam(req);
        if (trackParam !== null) {
          res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        }
        const handledPatched = await servePatchedMkvPrefixIfApplicable({
          req,
          res,
          cacheKey: `tg:${msgId}`,
          total,
          start,
          end,
          statusCode,
          trackParam,
          wantsDownload,
          outType: meta.mimeType || 'video/x-matroska',
          fetchHead: (headEndByte) => readTelegramHeadBuffer(msgId, headEndByte + 1, undefined, headEndByte + 1),
        });
        if (handledPatched) return;

        const contentLength = end - start + 1;
        res.status(statusCode);
        if (statusCode === 206) {
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        }
        res.setHeader('Content-Length', String(contentLength));

        if (req.method === 'HEAD') {
          res.end();
          return;
        }

        const abortSignal = { aborted: false };
        req.on('close', () => {
          if (!res.writableEnded) abortSignal.aborted = true;
        });

        await telegramStorage
          .streamMediaRange(
            msgId,
            start,
            end,
            async (chunk) => {
              if (abortSignal.aborted || res.writableEnded) {
                throw new Error('Client closed stream');
              }
              if (!res.write(chunk)) {
                await new Promise<void>((resolve) => {
                  const onDone = () => {
                    res.off('drain', onDone);
                    res.off('close', onDone);
                    resolve();
                  };
                  res.once('drain', onDone);
                  res.once('close', onDone);
                });
              }
            },
            undefined,
            abortSignal,
          )
          .catch((err) => {
            if (!abortSignal.aborted) throw err;
          });
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }

      const media = await telegramStorage.downloadMediaById(msgId);
      if (!media) {
        res.status(404).json({ error: 'Media not found in Telegram Vault.' });
        return;
      }
      res.setHeader('Content-Type', media.mimeType);
      res.setHeader('Content-Length', String(media.buffer.length));
      res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.send(media.buffer);
    } catch (err) {
      if (!res.headersSent) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Unable to stream media from Telegram.',
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };
  app.get('/api/tg/media/:messageId', handleTelegramMediaGet);
  app.get('/api/tg/stream/:messageId', handleTelegramMediaGet);
  app.head('/api/tg/stream/:messageId', handleTelegramMediaGet);
  app.get('/api/tg/stream/:messageId/:fileName', handleTelegramMediaGet);
  app.head('/api/tg/stream/:messageId/:fileName', handleTelegramMediaGet);

  app.get('/api/tg/file/:fileId', async (req: Request, res: Response) => {
    const fileId = req.params.fileId;
    if (!fileId || !/^[A-Za-z0-9_-]{8,220}$/.test(fileId)) {
      res.status(400).json({ error: 'Invalid Telegram file ID.' });
      return;
    }
    try {
      const media = await telegramStorage.downloadBotFileById(fileId);
      if (!media) {
        res.status(404).json({ error: 'Thumbnail not found.' });
        return;
      }
      res.setHeader('Content-Type', media.mimeType);
      res.setHeader('Content-Length', String(media.buffer.length));
      res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.send(media.buffer);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch thumbnail from Telegram Bot.',
      });
    }
  });

  // ── Admin Content CRUD (Direct to Telegram) ─────────────────────────────────
  app.post('/api/admin/contents', verifyCsrfOrigin, requireAdminSession, async (req: AuthenticatedRequest, res: Response) => {
    const validated = validateServerContentPayload(req.body);
    if (validated.error || !validated.data) {
      res.status(400).json({ error: validated.error || 'Invalid content payload.' });
      return;
    }
    try {
      const result = await catalogStore.create(validated.data, req.adminEmail || 'admin');
      res.status(201).json(result);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to save title to Telegram storage.',
      });
    }
  });

  app.put('/api/admin/contents/:id', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const validated = validateServerContentPayload(req.body);
    if (validated.error || !validated.data) {
      res.status(400).json({ error: validated.error || 'Invalid content payload.' });
      return;
    }
    try {
      const result = await catalogStore.update(id, validated.data);
      if (!result) {
        res.status(404).json({ error: 'Title not found.' });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to update title in Telegram storage.',
      });
    }
  });

  app.patch('/api/admin/contents/:id/featured', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    try {
      const item = await catalogStore.toggleFeatured(id);
      if (!item) {
        res.status(404).json({ error: 'Title not found.' });
        return;
      }
      res.json({ item });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to update featured status in Telegram storage.',
      });
    }
  });

  app.delete('/api/admin/contents/:id', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    try {
      const removed = await catalogStore.remove(id);
      if (!removed) {
        res.status(404).json({ error: 'Title not found.' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to delete title from Telegram storage.',
      });
    }
  });

  app.post('/api/admin/contents/bulk-delete', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const { ids, deleteAll } = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      ids?: unknown;
      deleteAll?: unknown;
    };

    if (deleteAll === true) {
      try {
        const result = await catalogStore.removeMany({ deleteAll: true });
        res.json({
          ok: true,
          deletedCount: result.deletedIds.length,
          deletedIds: result.deletedIds,
          persistedToCloud: result.persistedToCloud,
        });
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Unable to clear catalog from Telegram storage.',
        });
      }
      return;
    }

    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ error: 'Select at least one movie or series to delete.' });
      return;
    }

    const validIds = Array.from(
      new Set(
        ids.filter(
          (id): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id),
        ),
      ),
    ).slice(0, 2000);

    if (validIds.length === 0) {
      res.status(400).json({ error: 'No valid content IDs provided.' });
      return;
    }

    try {
      const result = await catalogStore.removeMany({ ids: validIds });
      res.json({
        ok: true,
        deletedCount: result.deletedIds.length,
        deletedIds: result.deletedIds,
        persistedToCloud: result.persistedToCloud,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to delete selected titles from Telegram storage.',
      });
    }
  });

  app.post('/api/admin/validate-stream', verifyCsrfOrigin, requireAdminSession, (req: Request, res: Response) => {
    const { streamUrl } = req.body as { streamUrl?: unknown };
    const check = validateStreamUrlSafety(typeof streamUrl === 'string' ? streamUrl : '');
    if (!check.valid) {
      res.status(400).json({ valid: false, error: check.reason });
      return;
    }
    res.json({ valid: true });
  });

  async function handleThumbnailUploadRequest(req: Request, res: Response): Promise<void> {
    const { dataUrl } = req.body as { dataUrl?: unknown };
    if (typeof dataUrl !== 'string') {
      res.status(400).json({ error: 'Missing image payload.' });
      return;
    }

    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!match) {
      res.status(400).json({ error: 'Only PNG, JPEG, and WebP images are supported.' });
      return;
    }

    const mime = match[1];
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length === 0 || buffer.length > 3 * 1024 * 1024) {
      res.status(400).json({ error: 'Thumbnail image must be smaller than 3 MB.' });
      return;
    }

    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
    const fileName = `thumb_${crypto.randomUUID()}.${ext}`;

    if (telegramStorage.isReady()) {
      try {
        const uploaded = await telegramStorage.uploadMedia(buffer, fileName, mime);
        const thumbnailUrl = uploaded.fileId
          ? `/api/tg/file/${uploaded.fileId}`
          : `/api/tg/media/${uploaded.messageId}`;
        res.json({ thumbnailUrl, storedIn: 'telegram' });
        return;
      } catch {
        // Fall through to inline/local fallback
      }
    }

    if (process.env.VERCEL) {
      res.json({ thumbnailUrl: dataUrl, storedIn: 'inline' });
      return;
    }

    const targetPath = path.resolve(uploadsDir, fileName);
    if (!targetPath.startsWith(uploadsDir + path.sep)) {
      res.status(400).json({ error: 'Invalid file destination.' });
      return;
    }
    fs.writeFileSync(targetPath, buffer);
    res.json({ thumbnailUrl: `/uploads/${fileName}`, storedIn: 'local' });
  }

  app.post('/api/admin/upload-thumbnail', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    await handleThumbnailUploadRequest(req, res);
  });

  app.post('/api/view/:id', async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    await catalogStore.recordView(id);
    res.json({ ok: true, id });
  });

  // ── External URL Stream Probe & SSRF-Safe Range Proxy ───────────────────────
  const streamProbeCache = new Map<
    string,
    { payload: Record<string, unknown>; expiresAt: number }
  >();

  async function resolvePlayableWithEngineState(
    rawUrl: string,
    sourceMagnet: string | undefined,
    title: string,
  ): Promise<{ url: string; engineResult?: TorrentResolveResult }> {
    const tgId = extractTelegramStreamMessageId(rawUrl);
    if (tgId) {
      return { url: `/api/tg/stream/${tgId}` };
    }

    // Unwrap StreamVault /f/:code permanent share links directly to their media stream (never iframe index.html!)
    const shareMatch = rawUrl.trim().match(/^(?:https?:\/\/[^/]+)?\/f\/([a-zA-Z0-9]{4,16})(?:[/?#].*)?$/i);
    if (shareMatch) {
      const shareCode = shareMatch[1];
      if (!permSyncLoaded && telegramStorage.isReady()) {
        await syncPermLinksFromTelegram();
      }
      let permLink = permanentLinks.find((l) => l.code === shareCode);
      if (!permLink && telegramStorage.isReady()) {
        await syncPermLinksFromTelegram();
        permLink = permanentLinks.find((l) => l.code === shareCode);
      }
      if (permLink) {
        const extMatch = (permLink.fileName || '').match(/\.[a-zA-Z0-9]{1,8}$/);
        const ext = extMatch ? extMatch[0].toLowerCase() : '.bin';
        const cleanBase =
          (permLink.fileName || 'file')
            .replace(/\.[a-zA-Z0-9]{1,8}$/, '')
            .replace(/[^a-zA-Z0-9._-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 64) || 'file';
        return { url: `/api/files/stream/${encodeURIComponent(permLink.code)}/${cleanBase}${ext}` };
      }
    }

    const isMagnet = isMagnetUri(rawUrl);
    let needsRefreshFromMagnet = false;
    if (!isMagnet && sourceMagnet && /\/stream\/[a-f0-9]{40}\/\d+/i.test(rawUrl)) {
      const alive = await checkStreamUrlAlive(rawUrl);
      if (!alive) needsRefreshFromMagnet = true;
    }

    if (!isMagnet && !needsRefreshFromMagnet) {
      return { url: rawUrl };
    }

    const magnetToUse = isMagnet ? rawUrl.trim() : sourceMagnet!;
    const cached = resolvedMagnetCache.get(magnetToUse);
    if (cached && cached.expiresAt > Date.now()) {
      return { url: cached.url, engineResult: { status: 'ready', streamUrl: cached.url } };
    }

    const magInfo = parseMagnetUri(magnetToUse);
    const resolved = await torrentEngine.resolveTorrentToStream({
      magnetUri: magnetToUse,
      targetName: magInfo?.name || title,
      waitMs: 6500,
    });
    if (resolved.status === 'ready' && resolved.streamUrl) {
      resolvedMagnetCache.set(magnetToUse, {
        url: resolved.streamUrl,
        expiresAt: Date.now() + 30 * 60_000,
      });
      return { url: resolved.streamUrl, engineResult: resolved };
    }
    return {
      url: rawUrl,
      engineResult: {
        ...resolved,
        fileName: resolved.fileName || magInfo?.name || title,
      },
    };
  }

  async function resolvePlayableStreamFromStored(
    rawUrl: string,
    sourceMagnet: string | undefined,
    title: string,
  ): Promise<string> {
    const out = await resolvePlayableWithEngineState(rawUrl, sourceMagnet, title);
    return out.url;
  }

  async function resolveContentStreamWithState(
    contentId: string,
    episodeId?: string,
    mirrorId?: string,
  ): Promise<{ url: string; engineResult?: TorrentResolveResult } | null> {
    await catalogStore.ensureFresh();
    let fromStore = catalogStore.getById(contentId);
    if (!fromStore) {
      await catalogStore.syncFromTelegram();
      fromStore = catalogStore.getById(contentId);
    }
    if (!fromStore) return null;
    const cleanEp = episodeId && /^[a-zA-Z0-9_-]{1,128}$/.test(episodeId) ? episodeId : undefined;
    if (cleanEp && fromStore.seasons) {
      for (const s of fromStore.seasons) {
        const found = s.episodes.find((e) => e.id === cleanEp);
        if (found?.streamUrl) {
          return resolvePlayableWithEngineState(found.streamUrl, fromStore.sourceMagnet, fromStore.title);
        }
      }
    }
    if (mirrorId && Array.isArray(fromStore.backupSources)) {
      const mirror = fromStore.backupSources.find((b) => b.id === mirrorId);
      if (mirror?.streamUrl) {
        return resolvePlayableWithEngineState(
          mirror.streamUrl,
          mirror.sourceMagnet ?? fromStore.sourceMagnet,
          fromStore.title,
        );
      }
    }
    if (!fromStore.streamUrl) return null;
    const primaryRes = await resolvePlayableWithEngineState(
      fromStore.streamUrl,
      fromStore.sourceMagnet,
      fromStore.title,
    );
    const stillUnresolvedMagnet = isMagnetUri(primaryRes.url);
    if (stillUnresolvedMagnet && Array.isArray(fromStore.backupSources) && fromStore.backupSources.length > 0) {
      for (const backup of fromStore.backupSources) {
        const candidate = await resolvePlayableWithEngineState(
          backup.streamUrl,
          backup.sourceMagnet,
          fromStore.title,
        );
        if (!/^magnet:/i.test(candidate.url) && (await checkStreamUrlAlive(candidate.url))) {
          return candidate;
        }
      }
    }
    return primaryRes;
  }

  async function resolveContentStreamUrl(
    contentId: string,
    episodeId?: string,
    mirrorId?: string,
  ): Promise<string | null> {
    const res = await resolveContentStreamWithState(contentId, episodeId, mirrorId);
    return res ? res.url : null;
  }

  function signProxyTarget(contentId: string, targetUrl: string): string {
    return crypto
      .createHmac('sha256', SESSION_SIGNING_KEY)
      .update(`${contentId}:${targetUrl}`)
      .digest('base64url');
  }

  function verifyProxyTarget(contentId: string, targetUrl: string, sig: string | undefined): boolean {
    if (!sig) return false;
    const expected = signProxyTarget(contentId, targetUrl);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(sig, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function buildSignedProxyUrl(contentId: string, targetUrl: string): string {
    const sig = signProxyTarget(contentId, targetUrl);
    return `/api/stream-proxy/${encodeURIComponent(contentId)}?seg=${encodeURIComponent(targetUrl)}&sig=${encodeURIComponent(
      sig,
    )}`;
  }

  function detectKnownEmbedUrl(rawUrl: string): string | null {
    try {
      const u = new URL(rawUrl);
      const host = u.hostname.toLowerCase();

      if (host === 'youtu.be' || host.endsWith('youtube.com')) {
        let videoId = '';
        if (host === 'youtu.be') {
          videoId = u.pathname.split('/').filter(Boolean)[0] || '';
        } else if (u.pathname.startsWith('/shorts/')) {
          videoId = u.pathname.split('/')[2] || '';
        } else if (u.pathname.startsWith('/embed/')) {
          return rawUrl;
        } else {
          videoId = u.searchParams.get('v') || '';
        }
        if (videoId && /^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
          return `https://www.youtube.com/embed/${videoId}?autoplay=1&rel=0`;
        }
      }

      if (host.endsWith('vimeo.com')) {
        const match = /^\/(?:video\/)?(\d+)/.exec(u.pathname);
        if (match) return `https://player.vimeo.com/video/${match[1]}?autoplay=1`;
      }

      if (host === 'dai.ly' || host.endsWith('dailymotion.com')) {
        const videoId =
          host === 'dai.ly'
            ? u.pathname.slice(1)
            : u.pathname.replace(/^\/embed\/video\//, '').replace(/^\/video\//, '').split('_')[0];
        if (videoId && /^[a-zA-Z0-9]+$/.test(videoId)) {
          return `https://www.dailymotion.com/embed/video/${videoId}?autoplay=1`;
        }
      }

      if (host === 'drive.google.com') {
        const fileMatch = /\/file\/d\/([a-zA-Z0-9_-]+)/.exec(u.pathname);
        const fileId = fileMatch?.[1] || u.searchParams.get('id');
        if (fileId && /^[a-zA-Z0-9_-]+$/.test(fileId)) {
          return `https://drive.google.com/file/d/${fileId}/preview`;
        }
      }

      if (host.endsWith('streamable.com')) {
        const id = u.pathname.replace(/^\/e\//, '').replace(/^\//, '').split('/')[0];
        if (id && /^[a-zA-Z0-9]+$/.test(id)) {
          return `https://streamable.com/e/${id}`;
        }
      }

      if (host.endsWith('archive.org') && u.pathname.startsWith('/details/')) {
        const id = u.pathname.replace('/details/', '').split('/')[0];
        if (id) return `https://archive.org/embed/${id}`;
      }
    } catch {
      return null;
    }
    return null;
  }

  async function fetchWithSafeRedirects(
    startUrl: string,
    options: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
    maxRedirects = 5,
  ): Promise<{ response: globalThis.Response; finalUrl: string }> {
    let currentUrl = startUrl;
    for (let i = 0; i <= maxRedirects; i++) {
      const check = await resolveAndVerifyPublicUrl(currentUrl);
      if (!check.ok || !check.url) {
        throw new Error(check.reason || 'Blocked unsafe stream destination');
      }
      const upstreamHeaders: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
        Accept: '*/*',
        Referer: `${check.url.origin}/`,
        ...options.headers,
      };
      const resp = await fetch(check.url.toString(), {
        method: options.method || 'GET',
        headers: upstreamHeaders,
        redirect: 'manual',
        signal: options.signal,
      });

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        await resp.body?.cancel().catch(() => undefined);
        if (!loc) {
          return { response: resp, finalUrl: currentUrl };
        }
        currentUrl = new URL(loc, check.url).toString();
        continue;
      }

      return { response: resp, finalUrl: currentUrl };
    }
    throw new Error('Too many upstream redirects');
  }

  function extractDirectMediaFromHtml(html: string, baseUrl: string): string | null {
    const candidates: string[] = [];
    const patterns = [
      /<meta[^>]+property=["']og:video(?::secure_url|:url)?["'][^>]+content=["']([^"']+)["']/gi,
      /<(?:video|source)[^>]+src=["']([^"']+)["']/gi,
      /(?:file|src|source|url)\s*:\s*["'](https?:\/\/[^"'\s<>]+?(?:\.(?:m3u8|mp4|webm|mkv)|stream=1)[^"'\s<>]*)["']/gi,
      /["'](https?:\/\/[^"'\s<>]+?\.(?:m3u8|mp4|webm|mkv)(?:\?[^"'\s<>]*)?)["']/gi,
    ];
    for (const regex of patterns) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(html)) !== null) {
        if (match[1]) candidates.push(match[1]);
      }
    }
    for (const raw of candidates) {
      try {
        const cleaned = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
        if (/\.(?:js|css|png|jpe?g|webp|gif|svg|woff2?)(\?|$)/i.test(cleaned)) continue;
        const resolved = new URL(cleaned, baseUrl).toString();
        if (validateStreamUrlSafety(resolved).valid) {
          return resolved;
        }
      } catch {
        // Ignore malformed URL
      }
    }
    return null;
  }

  function extractNestedIframeFromHtml(html: string, baseUrl: string): string | null {
    const regex = /<iframe[^>]+src=["']([^"']+)["']/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
      const raw = match[1];
      if (!raw || raw.startsWith('javascript:') || raw.startsWith('about:')) continue;
      if (/googlesyndication|doubleclick|googletagmanager|acscdn|facebook\.com/i.test(raw)) continue;
      try {
        const resolved = new URL(raw.replace(/&amp;/g, '&').trim(), baseUrl).toString();
        if (validateStreamUrlSafety(resolved).valid) {
          return resolved;
        }
      } catch {
        // Ignore
      }
    }
    return null;
  }

  async function resolveFinalMediaUrl(
    candidateUrl: string,
  ): Promise<{ finalUrl: string; kind: 'hls' | 'video' | 'html'; contentType: string }> {
    const { response, finalUrl } = await fetchWithSafeRedirects(candidateUrl, {
      method: 'GET',
      headers: { Range: 'bytes=0-2047' },
      signal: AbortSignal.timeout(8000),
    });

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    let firstChunk = '';
    if (response.body) {
      const reader = response.body.getReader();
      try {
        const { value } = await reader.read();
        if (value) {
          firstChunk = new TextDecoder().decode(value.slice(0, 512));
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }

    const isHls =
      contentType.includes('mpegurl') ||
      contentType.includes('x-mpegurl') ||
      /\.m3u8(\?.*)?$/i.test(finalUrl) ||
      firstChunk.trimStart().startsWith('#EXTM3U');

    if (isHls) return { finalUrl, kind: 'hls', contentType };
    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
      return { finalUrl, kind: 'html', contentType };
    }
    return { finalUrl, kind: 'video', contentType };
  }

  function rewriteHlsManifest(manifestText: string, manifestUrl: string, contentId: string): string {
    const lines = manifestText.split(/\r?\n/);
    return lines
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          return line.replace(/URI=(["'])([^"']+)\1/g, (_full, quote: string, uriVal: string) => {
            try {
              const abs = new URL(uriVal, manifestUrl).toString();
              if (!validateStreamUrlSafety(abs).valid) return `URI=${quote}${uriVal}${quote}`;
              return `URI=${quote}${buildSignedProxyUrl(contentId, abs)}${quote}`;
            } catch {
              return `URI=${quote}${uriVal}${quote}`;
            }
          });
        }
        try {
          const abs = new URL(trimmed, manifestUrl).toString();
          if (!validateStreamUrlSafety(abs).valid) return line;
          return buildSignedProxyUrl(contentId, abs);
        } catch {
          return line;
        }
      })
      .join('\n');
  }

  function escapeXml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  async function readHtmlBody(resp: globalThis.Response): Promise<string> {
    const reader = resp.body?.getReader();
    let text = '';
    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;
      while (bytes < 262_144) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
      }
      await reader.cancel().catch(() => undefined);
    }
    return text;
  }

  const directMediaExtractCache = new Map<
    string,
    { url: string; kind: 'hls' | 'video'; extractedFromHtml: boolean; expiresAt: number }
  >();

  async function resolveDirectMediaForExternalUrl(rawUrl: string): Promise<{
    url: string;
    kind: 'hls' | 'video';
    extractedFromHtml: boolean;
  }> {
    const trimmed = rawUrl.trim();
    if (!trimmed || /^\/api\/tg\/stream\//i.test(trimmed) || isMagnetUri(trimmed)) {
      return { url: trimmed, kind: 'video', extractedFromHtml: false };
    }
    const permNorm = await normalizePermanentFileStreamUrl(trimmed);
    if (permNorm.matched && permNorm.link) {
      return { url: permNorm.streamUrl, kind: 'video', extractedFromHtml: true };
    }
    if (/\.m3u8(\?.*)?$/i.test(trimmed)) {
      return { url: trimmed, kind: 'hls', extractedFromHtml: false };
    }
    if (/\.(mp4|mkv|m4v|webm|mov|avi|ts|m2ts)(\?.*)?$/i.test(trimmed)) {
      return { url: trimmed, kind: 'video', extractedFromHtml: false };
    }

    const cached = directMediaExtractCache.get(trimmed);
    if (cached && cached.expiresAt > Date.now()) {
      return { url: cached.url, kind: cached.kind, extractedFromHtml: cached.extractedFromHtml };
    }

    const storeAndReturn = (url: string, kind: 'hls' | 'video', extractedFromHtml: boolean) => {
      if (directMediaExtractCache.size > 300) {
        directMediaExtractCache.clear();
      }
      directMediaExtractCache.set(trimmed, {
        url,
        kind,
        extractedFromHtml,
        expiresAt: Date.now() + 5 * 60_000,
      });
      return { url, kind, extractedFromHtml };
    };

    if (isFamelackUrl(trimmed)) {
      const liveInfo = await resolveFamelackChannel(trimmed).catch(() => null);
      if (liveInfo && liveInfo.kind !== 'embed' && liveInfo.streamUrl) {
        return storeAndReturn(liveInfo.streamUrl, 'hls', true);
      }
    }

    try {
      const { response, finalUrl } = await fetchWithSafeRedirects(trimmed, {
        method: 'GET',
        headers: { Range: 'bytes=0-65535' },
        signal: AbortSignal.timeout(7500),
      });
      const ct = (response.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('mpegurl') || ct.includes('x-mpegurl') || /\.m3u8(\?.*)?$/i.test(finalUrl)) {
        await response.body?.cancel().catch(() => undefined);
        return storeAndReturn(finalUrl, 'hls', false);
      }

      if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
        const html = await readHtmlBody(response);
        let extractedMedia = extractDirectMediaFromHtml(html, finalUrl);
        if (!extractedMedia) {
          const nestedIframe = extractNestedIframeFromHtml(html, finalUrl);
          if (nestedIframe && !detectKnownEmbedUrl(nestedIframe)) {
            try {
              const nestedFetch = await fetchWithSafeRedirects(nestedIframe, {
                method: 'GET',
                headers: { Range: 'bytes=0-16383' },
                signal: AbortSignal.timeout(5500),
              });
              const nestedCt = (nestedFetch.response.headers.get('content-type') || '').toLowerCase();
              if (nestedCt.includes('text/html')) {
                const nestedHtml = await readHtmlBody(nestedFetch.response);
                extractedMedia = extractDirectMediaFromHtml(nestedHtml, nestedFetch.finalUrl);
              } else {
                await nestedFetch.response.body?.cancel().catch(() => undefined);
                extractedMedia = nestedFetch.finalUrl;
              }
            } catch {
              // Ignore nested probe failure
            }
          }
        }
        if (extractedMedia) {
          let resolvedUrl = extractedMedia;
          let resolvedKind: 'hls' | 'video' = /\.m3u8(\?.*)?$/i.test(extractedMedia) ? 'hls' : 'video';
          try {
            const resolved = await resolveFinalMediaUrl(extractedMedia);
            if (resolved.kind !== 'html') {
              resolvedUrl = resolved.finalUrl;
              resolvedKind = resolved.kind;
            }
          } catch {
            // Keep extractedMedia
          }
          return storeAndReturn(resolvedUrl, resolvedKind, true);
        }
        return { url: finalUrl, kind: 'video', extractedFromHtml: false };
      }

      await response.body?.cancel().catch(() => undefined);
      return storeAndReturn(finalUrl, 'video', false);
    } catch {
      return { url: trimmed, kind: 'video', extractedFromHtml: false };
    }
  }

  function findContentByTvCode(rawCode: string): {
    code: string;
    item: ServerContentItem;
    episode?: ServerSeriesEpisode;
  } | null {
    const clean = normalizeTvCodeInput(rawCode);
    if (clean.length < 5 || clean.length > 8) return null;
    const allItems = catalogStore.getSnapshot().items;
    const uniqueMap = buildUniqueTvCodeMap(allItems);

    for (const item of allItems) {
      const codePrimary = uniqueMap.get(item.id) || computeTvShortCode(item.title, item.id);
      const code7 = computeLegacyTvShortCode7(item.title, item.id);
      const code5 = computeLegacyTvShortCode5(item.title, item.id);
      const code8 = computeLegacyTvShortCode8(item.title, item.id);
      if (
        codePrimary.toUpperCase() === clean ||
        code7.toUpperCase() === clean ||
        code5 === clean ||
        code8 === clean
      ) {
        return { code: codePrimary, item };
      }
      if (item.type === 'series' && Array.isArray(item.seasons)) {
        for (const s of item.seasons) {
          for (const ep of s.episodes) {
            const epPrimary =
              uniqueMap.get(`${item.id}::${ep.id}`) || computeTvShortCode(item.title, item.id, ep.id);
            const epCode7 = computeLegacyTvShortCode7(item.title, item.id, ep.id);
            const epCode5 = computeLegacyTvShortCode5(item.title, item.id, ep.id);
            const epCode8 = computeLegacyTvShortCode8(item.title, item.id, ep.id);
            if (
              epPrimary.toUpperCase() === clean ||
              epCode7.toUpperCase() === clean ||
              epCode5 === clean ||
              epCode8 === clean
            ) {
              return { code: epPrimary, item, episode: ep };
            }
          }
        }
      }
    }
    return null;
  }

  function buildPlaylistPayload(options: {
    format: 'm3u' | 'xspf';
    displayTitle: string;
    directUrl: string;
    proxyUrl: string;
    useProxyOnly: boolean;
  }): { body: string; contentType: string; ext: 'm3u' | 'xspf' } {
    const tracks: Array<{ label: string; url: string }> = [];
    if (options.useProxyOnly) {
      tracks.push({ label: `${options.displayTitle} (Proxy)`, url: options.proxyUrl });
      if (options.directUrl !== options.proxyUrl) {
        tracks.push({ label: `${options.displayTitle} (Direct)`, url: options.directUrl });
      }
    } else {
      tracks.push({ label: options.displayTitle, url: options.directUrl });
      if (options.proxyUrl !== options.directUrl && !options.directUrl.includes('/api/tg/stream/')) {
        tracks.push({ label: `${options.displayTitle} (StreamVault Proxy Backup)`, url: options.proxyUrl });
      }
    }

    if (options.format === 'xspf') {
      const trackXml = tracks
        .map(
          (t) =>
            `    <track>\n      <location>${escapeXml(t.url)}</location>\n      <title>${escapeXml(t.label)}</title>\n    </track>`,
        )
        .join('\n');
      return {
        body: `<?xml version="1.0" encoding="UTF-8"?>\n<playlist version="1" xmlns="http://xspf.org/ns/0/">\n  <title>${escapeXml(options.displayTitle)}</title>\n  <trackList>\n${trackXml}\n  </trackList>\n</playlist>\n`,
        contentType: 'application/xspf+xml; charset=utf-8',
        ext: 'xspf',
      };
    }

    const m3uLines = tracks.map((t) => `#EXTINF:-1,${t.label}\n${t.url}`).join('\n');
    return {
      body: `#EXTM3U\n${m3uLines}\n`,
      contentType: 'audio/x-mpegurl; charset=utf-8',
      ext: 'm3u',
    };
  }

  // Direct VLC .m3u / .xspf playlist generator for Laptop & Android TV browsers
  app.get('/api/vlc/playlist/:id', async (req: Request, res: Response) => {
    const requestedXspf =
      /\.xspf$/i.test(req.params.id || '') || String(req.query.format || '').toLowerCase() === 'xspf';
    const rawId = (req.params.id || '').replace(/\.(?:m3u8?|xspf)$/i, '');
    if (!rawId || !/^[a-zA-Z0-9_-]{1,128}$/.test(rawId)) {
      res.status(400).send('Invalid content ID.');
      return;
    }
    const epId =
      typeof req.query.ep === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(req.query.ep)
        ? req.query.ep
        : undefined;
    const mirrorId =
      typeof req.query.mirror === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(req.query.mirror)
        ? req.query.mirror
        : undefined;
    const useProxy = req.query.proxy === '1';

    await catalogStore.ensureFresh();
    let item = catalogStore.getById(rawId);
    if (!item) {
      await catalogStore.syncFromTelegram();
      item = catalogStore.getById(rawId);
    }
    const streamUrl = await resolveContentStreamUrl(rawId, epId, mirrorId);
    if (!item || !streamUrl) {
      res.status(404).send('Stream not found.');
      return;
    }
    if (isMagnetUri(streamUrl)) {
      res.status(503).json({
        error: 'Torrent is buffering in Custom Torrent Engine or Engine URL is not linked yet.',
      });
      return;
    }

    const originProto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
    const baseOrigin = `${originProto}://${String(host).split(',')[0].trim()}`;
    const qParts: string[] = [];
    if (epId) qParts.push(`ep=${encodeURIComponent(epId)}`);
    if (mirrorId) qParts.push(`mirror=${encodeURIComponent(mirrorId)}`);
    const epSuffix = qParts.length > 0 ? `?${qParts.join('&')}` : '';
    const extracted = await resolveDirectMediaForExternalUrl(streamUrl);
    const resolvedStreamUrl = extracted.url;
    const absoluteStreamUrl = resolvedStreamUrl.startsWith('/')
      ? `${baseOrigin}${resolvedStreamUrl}`
      : resolvedStreamUrl;
    const proxyStreamUrl = `${baseOrigin}/api/stream-proxy/${encodeURIComponent(rawId)}${epSuffix}`;

    const activeEp = epId
      ? item.seasons?.flatMap((s) => s.episodes).find((e) => e.id === epId)
      : undefined;
    const displayTitle = (
      activeEp ? `${item.title} - Ep ${activeEp.episodeNumber}` : item.title
    )
      .replace(/[\r\n]+/g, ' ')
      .trim();
    const safeSlug =
      displayTitle
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'streamvault';

    const playlist = buildPlaylistPayload({
      format: requestedXspf ? 'xspf' : 'm3u',
      displayTitle,
      directUrl: absoluteStreamUrl,
      proxyUrl: proxyStreamUrl,
      useProxyOnly: useProxy,
    });
    res.setHeader('Content-Type', playlist.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}.${playlist.ext}"`);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.send(playlist.body);
  });

  // JSON lookup for 8-character TV stream codes (/tv page on Smart TV / Android TV / PC)
  app.get('/api/tv/resolve/:code', async (req: Request, res: Response) => {
    await catalogStore.ensureFresh();
    let match = findContentByTvCode(req.params.code || '');
    if (!match) {
      await catalogStore.syncFromTelegram();
      match = findContentByTvCode(req.params.code || '');
    }
    if (!match) {
      res.status(404).json({ error: 'Invalid or unknown TV stream code.' });
      return;
    }

    const { code, item, episode } = match;
    const epId = episode?.id;
    const resolved = await resolveContentStreamWithState(item.id, epId);
    const originProto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
    const baseOrigin = `${originProto}://${String(host).split(',')[0].trim()}`;

    const rawUrl = resolved?.url || episode?.streamUrl || item.streamUrl;
    const extracted = await resolveDirectMediaForExternalUrl(rawUrl);
    const resolvedDirect = extracted.url;
    const directUrl = resolvedDirect.startsWith('/') ? `${baseOrigin}${resolvedDirect}` : resolvedDirect;
    const epQuery = epId ? `?ep=${encodeURIComponent(epId)}` : '';
    const proxyUrl = `${baseOrigin}/api/stream-proxy/${encodeURIComponent(item.id)}${epQuery}`;
    const shortStreamUrl = `${baseOrigin}/${code}`;

    res.json({
      code,
      watchPath: `/watch/${encodeURIComponent(item.id)}${epId ? `?ep=${encodeURIComponent(epId)}&tv=1` : '?tv=1'}`,
      shortStreamUrl,
      directUrl,
      proxyUrl,
      isMagnet: isMagnetUri(rawUrl),
      item: {
        id: item.id,
        title: item.title,
        type: item.type,
        year: item.year,
        language: item.language,
        quality: item.quality,
        duration: item.duration,
        thumbnailUrl: item.thumbnailUrl,
      },
      episode: episode
        ? {
            id: episode.id,
            episodeNumber: episode.episodeNumber,
            title: episode.title,
            duration: episode.duration,
          }
        : null,
    });
  });

  // Short 8-character TV & VLC Network Stream endpoint (/t/FALL8K3P or /api/tv/stream/FALL8K3P)
  const handleTvShortStream = async (req: Request, res: Response) => {
    const rawParam = (req.params.code || '').trim();
    const extMatch = rawParam.match(/^([a-zA-Z0-9-]{4,12})\.(m3u8?|xspf|mp4|mkv|webm)$/i);
    const cleanCode = normalizeTvCodeInput(extMatch ? extMatch[1] : rawParam);
    const requestedExt = extMatch ? extMatch[2].toLowerCase() : '';

    await catalogStore.ensureFresh();
    let match = findContentByTvCode(cleanCode);
    if (!match) {
      await catalogStore.syncFromTelegram();
      match = findContentByTvCode(cleanCode);
    }
    if (!match) {
      if (requestedExt || req.query.raw === '1') {
        res.status(404).json({ error: 'Unknown TV code.' });
        return;
      }
      res.redirect(302, `/tv?code=${encodeURIComponent(cleanCode)}&notfound=1`);
      return;
    }

    const { code, item, episode } = match;
    const epId = episode?.id;
    const streamUrl = await resolveContentStreamUrl(item.id, epId);
    if (!streamUrl || isMagnetUri(streamUrl)) {
      res.redirect(
        302,
        `/watch/${encodeURIComponent(item.id)}${epId ? `?ep=${encodeURIComponent(epId)}&tv=1` : '?tv=1'}`,
      );
      return;
    }

    const originProto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
    const baseOrigin = `${originProto}://${String(host).split(',')[0].trim()}`;
    const extracted = await resolveDirectMediaForExternalUrl(streamUrl);
    const absoluteStreamUrl = extracted.url.startsWith('/')
      ? `${baseOrigin}${extracted.url}`
      : extracted.url;
    const epQuery = epId ? `?ep=${encodeURIComponent(epId)}` : '';
    const proxyStreamUrl = `${baseOrigin}/api/stream-proxy/${encodeURIComponent(item.id)}${epQuery}`;
    const displayTitle = episode ? `${item.title} - Ep ${episode.episodeNumber}` : item.title;

    if (requestedExt === 'm3u' || requestedExt === 'xspf' || req.query.playlist === '1') {
      const playlist = buildPlaylistPayload({
        format: requestedExt === 'xspf' ? 'xspf' : 'm3u',
        displayTitle,
        directUrl: absoluteStreamUrl,
        proxyUrl: proxyStreamUrl,
        useProxyOnly: req.query.proxy === '1',
      });
      res.setHeader('Content-Type', playlist.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${code}.${playlist.ext}"`);
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.send(playlist.body);
      return;
    }

    const ua = String(req.headers['user-agent'] || '');
    const isMediaPlayerUa =
      /(VLC|LibVLC|Lavf|ExoPlayer|mpv|Kodi|NSPlayer|Stagefright|MXPlayer|Dalvik|AppleCoreMedia|curl|Wget|ffmpeg)/i.test(
        ua,
      );

    if (isMediaPlayerUa || req.query.raw === '1' || /^(mp4|mkv|webm|m3u8)$/i.test(requestedExt)) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.redirect(302, req.query.proxy === '1' ? proxyStreamUrl : absoluteStreamUrl);
      return;
    }

    res.redirect(
      302,
      `/watch/${encodeURIComponent(item.id)}${epId ? `?ep=${encodeURIComponent(epId)}&tv=1` : '?tv=1'}`,
    );
  };
  app.get('/api/tv/stream/:code', handleTvShortStream);
  app.head('/api/tv/stream/:code', handleTvShortStream);
  app.get('/t/:code', handleTvShortStream);
  app.head('/t/:code', handleTvShortStream);
  app.get('/:code([a-zA-Z]+[2-9][a-zA-Z0-9]+)', handleTvShortStream);
  app.head('/:code([a-zA-Z]+[2-9][a-zA-Z0-9]+)', handleTvShortStream);

  // Direct high-speed CDN or Telegram download (auto-resolves magnet via Custom Torrent Engine)
  app.get('/api/download/:id', async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const epId =
      typeof req.query.ep === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(req.query.ep)
        ? req.query.ep
        : undefined;
    const mirrorId =
      typeof req.query.mirror === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(req.query.mirror)
        ? req.query.mirror
        : undefined;

    const resolvedUrl = await resolveContentStreamUrl(id, epId, mirrorId);
    const wantsHtml = String(req.headers.accept || '').includes('text/html');
    if (!resolvedUrl) {
      res.status(404).json({ error: 'File stream not found.' });
      return;
    }
    if (isMagnetUri(resolvedUrl)) {
      if (wantsHtml) {
        const backPath = `/watch/${encodeURIComponent(id)}`;
        res.status(503).setHeader('Content-Type', 'text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Torrent Download Needs Engine</title></head>
<body style="margin:0;min-height:100vh;background:#09090b;color:#f4f4f5;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;">
<div style="max-width:440px;width:100%;background:#18181b;border:1px solid #27272a;border-radius:16px;padding:24px;text-align:center;">
<h2 style="margin:0 0 8px;font-size:18px;color:#fff;">24/7 Torrent Engine Not Linked</h2>
<p style="margin:0 0 18px;font-size:13px;line-height:1.5;color:#a1a1aa;">Telegram itself cannot convert raw .torrent / magnet links without a connected torrent server. Connect your 24/7 Torrent Engine URL in Admin Console, or upload/forward this movie to Telegram Vault.</p>
<a href="${backPath}" style="display:inline-block;padding:10px 18px;border-radius:10px;background:#e50914;color:#fff;text-decoration:none;font-size:13px;font-weight:600;">Back to Title Page</a>
</div></body></html>`);
        return;
      }
      res.status(503).json({
        error: 'Torrent is buffering in Custom Torrent Engine (or Engine URL is not linked yet). Please retry shortly.',
      });
      return;
    }
    if (/^\/api\/(?:tg|files|torrent\/native)\/stream\//i.test(resolvedUrl)) {
      const joinChar = resolvedUrl.includes('?') ? '&' : '?';
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.redirect(302, `${resolvedUrl}${joinChar}download=1`);
      return;
    }
    const permDownloadNorm = await normalizePermanentFileStreamUrl(resolvedUrl);
    if (permDownloadNorm.matched && permDownloadNorm.link) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.redirect(302, `${permDownloadNorm.streamUrl}?download=1`);
      return;
    }

    let downloadTargetUrl = /\s/.test(resolvedUrl.trim())
      ? resolvedUrl.trim().replace(/ /g, '%20')
      : resolvedUrl.trim();
    const check = validateStreamUrlSafety(downloadTargetUrl);
    if (!check.valid || !/^https?:\/\//i.test(downloadTargetUrl)) {
      res.status(400).json({ error: 'Download URL is not a direct HTTP/HTTPS file.' });
      return;
    }

    // For normal HTML player webpages (e.g. onestream.today), extract the direct .mp4/.mkv media URL automatically
    if (!/\.(mp4|mkv|webm|mov|avi|m4v|ts)(\?|$)|\/(ff_get|get_file|download\/)/i.test(downloadTargetUrl)) {
      try {
        const { response, finalUrl } = await fetchWithSafeRedirects(downloadTargetUrl, {
          method: 'GET',
          headers: { Range: 'bytes=0-65535' },
          signal: AbortSignal.timeout(6500),
        });
        const ct = (response.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
          const reader = response.body?.getReader();
          let html = '';
          if (reader) {
            const dec = new TextDecoder();
            let bytes = 0;
            while (bytes < 200_000) {
              const { value, done } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              html += dec.decode(value, { stream: true });
            }
            await reader.cancel().catch(() => undefined);
          }
          const extracted = extractDirectMediaFromHtml(html, finalUrl);
          if (extracted && validateStreamUrlSafety(extracted).valid) {
            downloadTargetUrl = extracted;
          }
        } else {
          await response.body?.cancel().catch(() => undefined);
          if (finalUrl && validateStreamUrlSafety(finalUrl).valid) {
            downloadTargetUrl = finalUrl;
          }
        }
      } catch {
        // Keep original validated URL on timeout
      }
    }

    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.redirect(302, downloadTargetUrl);
  });

  app.get('/api/stream-probe/:id', async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const epId =
      typeof req.query.ep === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(req.query.ep)
        ? req.query.ep
        : undefined;
    const mirrorId =
      typeof req.query.mirror === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(req.query.mirror)
        ? req.query.mirror
        : undefined;
    const qParts: string[] = [];
    if (epId) qParts.push(`ep=${encodeURIComponent(epId)}`);
    if (mirrorId) qParts.push(`mirror=${encodeURIComponent(mirrorId)}`);
    const epSuffix = qParts.length > 0 ? `?${qParts.join('&')}` : '';

    const resolvedState = await resolveContentStreamWithState(id, epId, mirrorId);
    if (!resolvedState) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }
    const streamUrl = resolvedState.url;

    const permProbeNorm = await normalizePermanentFileStreamUrl(streamUrl);
    const effectiveInternalStream =
      /^\/api\/(?:tg|files|torrent\/native)\/stream\//i.test(streamUrl)
        ? streamUrl
        : permProbeNorm.matched && permProbeNorm.link
          ? permProbeNorm.streamUrl
          : null;

    if (effectiveInternalStream) {
      const detectedTracks = await probeInternalStreamAudioTracks(effectiveInternalStream).catch(() => []);
      res.json({
        kind: 'video',
        directUrl: effectiveInternalStream,
        proxyUrl: effectiveInternalStream,
        ...(detectedTracks.length > 0 ? { audioTracks: detectedTracks } : {}),
      });
      return;
    }

    if (isMagnetUri(streamUrl)) {
      if (resolvedState.engineResult?.status === 'downloading') {
        res.json({
          kind: 'torrent_buffering',
          progress: resolvedState.engineResult.progress ?? 0,
          infoHash: resolvedState.engineResult.infoHash,
          fileIdx: resolvedState.engineResult.fileIdx,
          targetName: resolvedState.engineResult.fileName,
          numPeers: resolvedState.engineResult.numPeers,
          downloadSpeed: resolvedState.engineResult.downloadSpeed,
          message: resolvedState.engineResult.message,
          directUrl: streamUrl,
        });
        return;
      }
      res.json({
        kind: 'torrent_engine_unconfigured',
        magnetUri: streamUrl,
        infoHash: resolvedState.engineResult?.infoHash,
        message:
          resolvedState.engineResult?.message ||
          'Vercel Serverless terminates P2P sockets after each request. Deploy StreamVault via the included Dockerfile (Built-in BitTorrent Engine, zero setup) or set TORRENT_ENGINE_URL.',
        directUrl: streamUrl,
      });
      return;
    }

    const probeCacheKey = `${id}:${epId || 'main'}:${streamUrl}`;
    const cachedProbe = streamProbeCache.get(probeCacheKey);
    if (cachedProbe && cachedProbe.expiresAt > Date.now()) {
      res.json(cachedProbe.payload);
      return;
    }

    const sendProbeResult = (payload: Record<string, unknown>, ttlMs = 5 * 60_000) => {
      if (ttlMs > 0) {
        if (streamProbeCache.size > 500) {
          streamProbeCache.clear();
        }
        streamProbeCache.set(probeCacheKey, { payload, expiresAt: Date.now() + ttlMs });
      }
      res.json(payload);
    };

    const knownEmbed = detectKnownEmbedUrl(streamUrl);
    if (knownEmbed) {
      sendProbeResult({ kind: 'embed', embedUrl: knownEmbed, directUrl: streamUrl });
      return;
    }

    if (isFamelackUrl(streamUrl)) {
      const liveInfo = await resolveFamelackChannel(streamUrl).catch(() => null);
      if (liveInfo) {
        if (liveInfo.kind === 'embed' && liveInfo.youtubeUrl) {
          const ytEmbed = detectKnownEmbedUrl(liveInfo.youtubeUrl);
          if (ytEmbed) {
            sendProbeResult({ kind: 'embed', embedUrl: ytEmbed, directUrl: liveInfo.youtubeUrl });
            return;
          }
        } else if (liveInfo.streamUrl) {
          sendProbeResult({
            kind: 'hls',
            directUrl: liveInfo.streamUrl,
            proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
            extractedFromHtml: true,
          });
          return;
        }
      }
    }

    const lower = streamUrl.toLowerCase();
    if (/\.m3u8(\?.*)?$/i.test(lower)) {
      sendProbeResult({
        kind: 'hls',
        directUrl: streamUrl,
        proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
      });
      return;
    }

    const readHtmlBody = async (resp: globalThis.Response): Promise<string> => {
      const reader = resp.body?.getReader();
      let text = '';
      if (reader) {
        const decoder = new TextDecoder();
        let bytes = 0;
        while (bytes < 262_144) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          text += decoder.decode(value, { stream: true });
        }
        await reader.cancel().catch(() => undefined);
      }
      return text;
    };

    try {
      const { response, finalUrl } = await fetchWithSafeRedirects(streamUrl, {
        method: 'GET',
        headers: { Range: 'bytes=0-65535' },
        signal: AbortSignal.timeout(8000),
      });

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const xFrame = (response.headers.get('x-frame-options') || '').toLowerCase();
      const csp = (response.headers.get('content-security-policy') || '').toLowerCase();

      if (
        contentType.includes('mpegurl') ||
        contentType.includes('x-mpegurl') ||
        /\.m3u8(\?.*)?$/i.test(finalUrl)
      ) {
        await response.body?.cancel().catch(() => undefined);
        sendProbeResult({
          kind: 'hls',
          directUrl: finalUrl,
          proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
        });
        return;
      }

      if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
        const text = await readHtmlBody(response);
        let extractedMedia = extractDirectMediaFromHtml(text, finalUrl);

        if (!extractedMedia) {
          const nestedIframe = extractNestedIframeFromHtml(text, finalUrl);
          if (nestedIframe) {
            const nestedEmbed = detectKnownEmbedUrl(nestedIframe);
            if (nestedEmbed) {
              sendProbeResult({ kind: 'embed', embedUrl: nestedEmbed, directUrl: nestedIframe });
              return;
            }
            try {
              const nestedFetch = await fetchWithSafeRedirects(nestedIframe, {
                method: 'GET',
                headers: { Range: 'bytes=0-16383' },
                signal: AbortSignal.timeout(6000),
              });
              const nestedCt = (nestedFetch.response.headers.get('content-type') || '').toLowerCase();
              if (nestedCt.includes('text/html')) {
                const nestedHtml = await readHtmlBody(nestedFetch.response);
                extractedMedia = extractDirectMediaFromHtml(nestedHtml, nestedFetch.finalUrl);
              } else {
                await nestedFetch.response.body?.cancel().catch(() => undefined);
                extractedMedia = nestedFetch.finalUrl;
              }
            } catch {
              // Ignore nested probe error
            }
          }
        }

        if (extractedMedia) {
          let resolvedUrl = extractedMedia;
          let resolvedKind: 'hls' | 'video' = /\.m3u8(\?.*)?$/i.test(extractedMedia) ? 'hls' : 'video';
          try {
            const resolved = await resolveFinalMediaUrl(extractedMedia);
            if (resolved.kind !== 'html') {
              resolvedUrl = resolved.finalUrl;
              resolvedKind = resolved.kind;
            }
          } catch {
            // Keep extractedMedia
          }

          sendProbeResult({
            kind: resolvedKind,
            directUrl: resolvedUrl,
            proxyUrl: buildSignedProxyUrl(id, resolvedUrl),
            extractedFromHtml: true,
          });
          return;
        }

        const driveEmbed = detectKnownEmbedUrl(finalUrl);
        if (driveEmbed) {
          sendProbeResult({ kind: 'embed', embedUrl: driveEmbed, directUrl: finalUrl });
          return;
        }

        const remotePermShareMatch = finalUrl.match(/^(https?:\/\/[^/]+)\/f\/([a-zA-Z0-9]{4,16})(?:[/?#].*)?$/i);
        if (remotePermShareMatch) {
          const directStream = `${remotePermShareMatch[1]}/api/files/stream/${remotePermShareMatch[2]}`;
          sendProbeResult({
            kind: 'video',
            directUrl: directStream,
            proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
          });
          return;
        }

        const blocksIframe =
          xFrame.includes('deny') ||
          xFrame.includes('sameorigin') ||
          /frame-ancestors\s+'none'|frame-ancestors\s+'self'/i.test(csp);
        const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
        const isSelfStreamVaultPage = Boolean(reqHost && finalUrl.toLowerCase().includes(`://${reqHost}`));

        if (!blocksIframe && !isSelfStreamVaultPage && finalUrl.startsWith('https://')) {
          sendProbeResult({ kind: 'embed', embedUrl: finalUrl, directUrl: finalUrl }, 60_000);
          return;
        }

        res.json({ kind: 'webpage', pageUrl: finalUrl, directUrl: finalUrl });
        return;
      }

      let firstChunk = '';
      let audioTracks: MkvAudioTrackInfo[] | undefined;
      if (response.body) {
        const reader = response.body.getReader();
        const collected: Buffer[] = [];
        let totalRead = 0;
        let checkedPrefix = false;

        while (totalRead < 65536) {
          const { value, done } = await reader.read();
          if (done || !value) break;
          collected.push(Buffer.from(value));
          totalRead += value.byteLength;

          if (!checkedPrefix && totalRead >= 4) {
            checkedPrefix = true;
            const prefixBuf = Buffer.concat(collected);
            firstChunk = prefixBuf.subarray(0, 256).toString('utf8');
            if (firstChunk.trimStart().startsWith('#EXTM3U')) {
              break;
            }
            if (!isEbmlStream(prefixBuf)) {
              break;
            }
          }
        }
        await reader.cancel().catch(() => undefined);

        if (collected.length > 0) {
          const fullBuf = Buffer.concat(collected);
          if (!firstChunk) {
            firstChunk = fullBuf.subarray(0, 256).toString('utf8');
          }
          if (isEbmlStream(fullBuf)) {
            const parsed = parseContainerAudioTracks(fullBuf);
            if (parsed.length > 0) {
              audioTracks = parsed;
              const cr = response.headers.get('content-range') || '';
              const crMatch = /^bytes\s+\d+-\d+\/(\d+|\*)$/i.exec(cr.trim());
              const totalSizeLabel = crMatch ? crMatch[1] : response.headers.get('content-length') || '*';
              const outType = resolveMediaContentType(
                response.headers.get('content-type') || '',
                finalUrl,
                response.headers.get('content-disposition') || '',
              );
              cacheMkvHeaderBuffer(finalUrl, fullBuf, totalSizeLabel, outType);
            }
          } else {
            const parsed = parseContainerAudioTracks(fullBuf);
            if (parsed.length > 0) {
              audioTracks = parsed;
            }
          }
        }
      }

      if (firstChunk.trimStart().startsWith('#EXTM3U')) {
        sendProbeResult({
          kind: 'hls',
          directUrl: finalUrl,
          proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
        });
        return;
      }

      sendProbeResult({
        kind: 'video',
        directUrl: finalUrl,
        proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
        ...(audioTracks ? { audioTracks } : {}),
      });
    } catch {
      res.json({
        kind: 'video',
        directUrl: streamUrl,
        proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
      });
    }
  });

  app.post('/api/catalog/:id/report-dead', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    await catalogStore.ensureFresh();
    const item = catalogStore.getById(id);
    if (!item) {
      res.status(404).json({ error: 'Title not found.' });
      return;
    }

    const reqUser = await getRequestUser(req).catch(() => null);
    const ipHash = crypto
      .createHash('sha1')
      .update(`${req.ip || 'anon'}|${req.headers['user-agent'] || ''}`)
      .digest('hex')
      .slice(0, 12);
    const reporterKey = reqUser ? `u:${reqUser.uid}` : `g:${ipHash}`;

    const rawUrl = item.streamUrl.trim();
    const primaryAlive = rawUrl
      ? !/^magnet:/i.test(rawUrl) && (await checkStreamUrlAlive(rawUrl))
      : false;

    let renewedPrimaryUrl: string | undefined;
    if (!primaryAlive && item.sourceMagnet) {
      const candidate = await resolvePlayableStreamFromStored(rawUrl, item.sourceMagnet, item.title);
      if (candidate !== rawUrl && !/^magnet:/i.test(candidate) && (await checkStreamUrlAlive(candidate))) {
        renewedPrimaryUrl = candidate;
      }
    }

    const backups = Array.isArray(item.backupSources) ? item.backupSources : [];
    let verifiedBackup: ServerBackupStreamSource | undefined;
    for (const b of backups) {
      const candidate = await resolvePlayableStreamFromStored(
        b.streamUrl,
        b.sourceMagnet ?? item.sourceMagnet,
        item.title,
      );
      if (!/^magnet:/i.test(candidate) && (await checkStreamUrlAlive(candidate))) {
        verifiedBackup = b;
        break;
      }
    }
    const chosenFallback = verifiedBackup || backups[0];

    const outcome = await catalogStore.recordDeadReportAndMaybePromote({
      contentId: id,
      reporterKey,
      primaryAlive,
      renewedPrimaryUrl,
      verifiedBackupMirrorId: verifiedBackup?.id,
    });

    res.json({
      ok: true,
      scope: outcome.scope,
      primaryStillAlive: primaryAlive,
      activeMirrorId:
        outcome.scope === 'user_only' ? chosenFallback?.id || null : null,
      renewedStreamUrl: renewedPrimaryUrl || null,
      backups: (outcome.item?.backupSources || backups).map((b) => ({
        id: b.id,
        quality: b.quality,
        sizeBytes: b.sizeBytes,
        addedByName: b.addedByName,
      })),
      message:
        outcome.scope === 'global_renewed'
          ? 'Expired link detected & auto-renewed via Custom Torrent Engine for all viewers!'
          : outcome.scope === 'global_promoted'
            ? 'Dead link verified — switched primary stream to a working backup mirror.'
            : chosenFallback
              ? 'Primary link is still live for others — switched to Backup Mirror only for your player (click Undo anytime).'
              : 'No backup mirror stored yet. Paste a replacement URL or magnet link below to repair.',
    });
  });

  app.post('/api/catalog/:id/repair', verifyCsrfOrigin, async (req: Request, res: Response) => {
    if (!(await hasUserOrAdminAuth(req))) {
      res.status(401).json({ error: 'Sign in required to submit a replacement link.' });
      return;
    }
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    await catalogStore.ensureFresh();
    const item = catalogStore.getById(id);
    if (!item) {
      res.status(404).json({ error: 'Title not found.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const input = typeof body.urlOrMagnet === 'string' ? body.urlOrMagnet.trim() : '';
    if (!input) {
      res.status(400).json({ error: 'Paste a working stream URL or magnet:? link.' });
      return;
    }

    let resolvedStream = input;
    let magnetUri: string | undefined;
    let parsedMeta: ReturnType<typeof parseMagnetUri> = null;
    if (isMagnetUri(input)) {
      parsedMeta = parseMagnetUri(input);
      if (!parsedMeta) {
        res.status(400).json({ error: 'Invalid magnet link.' });
        return;
      }
      magnetUri = input;
      const engineRes = await torrentEngine.resolveTorrentToStream({
        magnetUri: input,
        targetName: parsedMeta.name || item.title,
        waitMs: 6500,
      });
      if (engineRes.status === 'ready' && engineRes.streamUrl) {
        resolvedStream = engineRes.streamUrl;
      }
    }

    const safeCheck = validateStreamUrlSafety(resolvedStream);
    if (!safeCheck.valid) {
      res.status(400).json({ error: safeCheck.reason || 'Invalid replacement stream URL.' });
      return;
    }

    const reqUser = await getRequestUser(req).catch(() => null);
    const primaryDead = !(await checkStreamUrlAlive(item.streamUrl));
    const detected = await detectQualityFromStreamUrl(magnetUri || resolvedStream);

    const newMirror: ServerBackupStreamSource = {
      id: `m_${crypto.randomBytes(4).toString('hex')}`,
      streamUrl: resolvedStream,
      ...(magnetUri ? { sourceMagnet: magnetUri } : {}),
      ...(detected.quality ? { quality: detected.quality } : {}),
      ...((parsedMeta?.sizeBytes || detected.sizeBytes)
        ? { sizeBytes: parsedMeta?.sizeBytes || detected.sizeBytes }
        : {}),
      addedByName: reqUser?.name || 'Admin',
      addedAtMs: Date.now(),
    };

    const result = await catalogStore.addOrPromoteRepairMirror({
      contentId: id,
      newSource: newMirror,
      replacePrimary: primaryDead,
    });

    res.json({
      ok: true,
      scope: result.scope,
      mirrorId: result.scope === 'user_only' ? newMirror.id : null,
      item: result.item,
      message:
        result.scope === 'global_repaired'
          ? 'Expired primary stream repaired & updated for all viewers!'
          : 'Original link is still healthy for others — saved & activated your new mirror only for you (Undo anytime)!',
    });
  });

  app.get('/api/stream-proxy/:id', async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const epId =
      typeof req.query.ep === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(req.query.ep)
        ? req.query.ep
        : undefined;
    const mirrorId =
      typeof req.query.mirror === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(req.query.mirror)
        ? req.query.mirror
        : undefined;

    let targetUrl: string | null = null;
    const segParam = typeof req.query.seg === 'string' ? req.query.seg : undefined;
    const sigParam = typeof req.query.sig === 'string' ? req.query.sig : undefined;

    if (segParam) {
      if (!verifyProxyTarget(id, segParam, sigParam)) {
        res.status(403).json({ error: 'Invalid or expired stream segment signature.' });
        return;
      }
      targetUrl = segParam;
    } else {
      const storedUrl = await resolveContentStreamUrl(id, epId, mirrorId);
      if (storedUrl) {
        const extracted = await resolveDirectMediaForExternalUrl(storedUrl);
        targetUrl = extracted.url;
      }
    }

    if (!targetUrl) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }

    if (/^\/api\/(?:tg|files|torrent\/native)\/stream\//i.test(targetUrl)) {
      const trackNum = parseTrackQueryParam(req);
      const redirectUrl =
        trackNum !== null && !/[?&]track=/i.test(targetUrl)
          ? `${targetUrl}${targetUrl.includes('?') ? '&' : '?'}track=${trackNum}`
          : targetUrl;
      res.redirect(307, redirectUrl);
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const trackParam =
        typeof req.query.track === 'string' && /^\d{1,2}$/.test(req.query.track)
          ? Number(req.query.track)
          : null;
      const HEADER_PATCH_LIMIT = 65536;
      const forwardHeaders: Record<string, string> = {};
      const MAX_PROXY_CHUNK_BYTES = process.env.VERCEL ? 4 * 1024 * 1024 : 64 * 1024 * 1024;
      req.socket?.setNoDelay?.(true);
      res.socket?.setNoDelay?.(true);
      let reqStart = 0;
      let reqEnd: number | null = null;
      const hasClientRange = typeof req.headers.range === 'string';

      if (hasClientRange) {
        const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(req.headers.range!.trim());
        if (rangeMatch) {
          reqStart = Number(rangeMatch[1]);
          const parsedEnd = rangeMatch[2] ? Number(rangeMatch[2]) : null;
          reqEnd =
            parsedEnd !== null && Number.isFinite(parsedEnd) && parsedEnd >= reqStart
              ? parsedEnd
              : null;
        }
      }

      const desiredEnd =
        reqEnd !== null
          ? Math.min(reqEnd, reqStart + MAX_PROXY_CHUNK_BYTES - 1)
          : reqStart + MAX_PROXY_CHUNK_BYTES - 1;

      const rawCachedHead = trackParam !== null && !segParam ? mkvHeaderCache.get(targetUrl) : undefined;
      const cachedHead = rawCachedHead && rawCachedHead.expiresAt > Date.now() ? rawCachedHead : undefined;
      const effectivePatchEnd = cachedHead ? cachedHead.patchWindowEnd : HEADER_PATCH_LIMIT;

      // Fast-path: serve small header/metadata ranges straight from RAM cache without touching upstream
      if (
        cachedHead &&
        trackParam !== null &&
        !segParam &&
        reqStart < cachedHead.buf.length &&
        desiredEnd < cachedHead.buf.length
      ) {
        const patchedResult = patchMkvDefaultAudioTrack(cachedHead.buf, trackParam);
        const servedHead = patchedResult ? patchedResult.patched : cachedHead.buf;
        const outEnd = Math.min(desiredEnd, servedHead.length - 1);
        const slice = servedHead.subarray(reqStart, outEnd + 1);
        res.setHeader('Content-Type', cachedHead.outType);
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(hasClientRange ? 206 : 200);
        if (hasClientRange) {
          res.setHeader('Content-Range', `bytes ${reqStart}-${outEnd}/${cachedHead.totalSizeLabel}`);
        }
        res.setHeader('Content-Length', String(slice.length));
        res.end(slice);
        return;
      }

      const shouldPatchMkvHeader = trackParam !== null && !segParam && reqStart < effectivePatchEnd;

      if (shouldPatchMkvHeader) {
        const upstreamEnd = Math.max(desiredEnd, HEADER_PATCH_LIMIT - 1);
        forwardHeaders.Range = `bytes=0-${upstreamEnd}`;
      } else if (hasClientRange && Number.isFinite(reqStart)) {
        forwardHeaders.Range = `bytes=${reqStart}-${desiredEnd}`;
      }

      const fetchProxyUpstream = async () => {
        const delaysMs = [350, 850];
        let attempt = 0;
        while (true) {
          const result = await fetchWithSafeRedirects(targetUrl!, {
            method: 'GET',
            headers: forwardHeaders,
            signal: controller.signal,
          });
          if (
            (result.response.status === 429 || result.response.status === 503) &&
            attempt < delaysMs.length &&
            !controller.signal.aborted
          ) {
            await result.response.body?.cancel().catch(() => undefined);
            const retryAfterSec = Number(result.response.headers.get('retry-after') || '0');
            const waitMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(1500, retryAfterSec * 1000)
                : delaysMs[attempt];
            attempt += 1;
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          return result;
        }
      };

      const { response, finalUrl } = await fetchProxyUpstream();

      if (!response.ok && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        res.status(response.status).json({ error: `Upstream returned HTTP ${response.status}` });
        return;
      }

      const rawContentType = (response.headers.get('content-type') || '').toLowerCase();
      const isManifest =
        rawContentType.includes('mpegurl') ||
        rawContentType.includes('x-mpegurl') ||
        /\.m3u8(\?.*)?$/i.test(finalUrl);

      if (isManifest) {
        const text = await response.text();
        if (text.trimStart().startsWith('#EXTM3U')) {
          const rewritten = rewriteHlsManifest(text, finalUrl, id);
          res.status(200);
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          res.send(rewritten);
          return;
        }
        res.status(200).send(text);
        return;
      }

      const outType = resolveMediaContentType(
        response.headers.get('content-type') || '',
        finalUrl,
        response.headers.get('content-disposition') || '',
      );

      res.setHeader('Content-Type', outType);
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('Accept-Ranges', response.headers.get('accept-ranges') || 'bytes');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader(
        'Cache-Control',
        trackParam !== null ? 'private, no-store' : 'private, max-age=300',
      );

      if (!response.body) {
        res.status(response.status).end();
        return;
      }

      if (shouldPatchMkvHeader && trackParam !== null) {
        const reader = response.body.getReader();
        const headChunks: Buffer[] = [];
        let headLen = 0;

        while (headLen < HEADER_PATCH_LIMIT) {
          const { value, done } = await reader.read();
          if (done || !value) break;
          headChunks.push(Buffer.from(value));
          headLen += value.byteLength;
        }

        let headBuf: Buffer = Buffer.concat(headChunks);
        const headerPart = Buffer.from(headBuf.subarray(0, Math.min(headBuf.length, HEADER_PATCH_LIMIT)));

        // Parse upstream Content-Range / Content-Length to serve exact requested sub-range
        const upstreamCr = response.headers.get('content-range') || '';
        const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(upstreamCr.trim());
        const upstreamEndByte = crMatch
          ? Number(crMatch[2])
          : (Number(response.headers.get('content-length') || headBuf.length) - 1);
        const totalEntityLabel = crMatch ? crMatch[3] : response.headers.get('content-length') || '*';
        cacheMkvHeaderBuffer(targetUrl, headerPart, totalEntityLabel, outType);

        const patchedResult = patchMkvDefaultAudioTrack(headerPart, trackParam);
        if (patchedResult) {
          headBuf =
            headBuf.length > headerPart.length
              ? Buffer.concat([patchedResult.patched, headBuf.subarray(headerPart.length)])
              : patchedResult.patched;
        }
        const outEnd = Math.min(desiredEnd, upstreamEndByte);
        const outLen = Math.max(0, outEnd - reqStart + 1);

        if (hasClientRange || response.status === 206) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${reqStart}-${outEnd}/${totalEntityLabel}`);
        } else {
          res.status(response.status);
        }
        res.setHeader('Content-Length', String(outLen));

        const sliceStart = Math.min(reqStart, headBuf.length);
        const sliceEnd = Math.min(headBuf.length, outEnd + 1);
        let bytesWritten = 0;
        if (sliceEnd > sliceStart) {
          const firstOut = headBuf.subarray(sliceStart, sliceEnd);
          res.write(firstOut);
          bytesWritten += firstOut.length;
        }

        if (bytesWritten >= outLen) {
          await reader.cancel().catch(() => undefined);
          res.end();
          return;
        }

        const remainingStream = new Readable({
          async read() {
            try {
              if (bytesWritten >= outLen || controller.signal.aborted) {
                await reader.cancel().catch(() => undefined);
                this.push(null);
                return;
              }
              const { value, done } = await reader.read();
              if (done || !value) {
                this.push(null);
                return;
              }
              const remainingBudget = outLen - bytesWritten;
              if (value.byteLength > remainingBudget) {
                this.push(Buffer.from(value.subarray(0, remainingBudget)));
                bytesWritten += remainingBudget;
                await reader.cancel().catch(() => undefined);
                this.push(null);
              } else {
                bytesWritten += value.byteLength;
                this.push(Buffer.from(value));
              }
            } catch (streamErr) {
              this.destroy(streamErr instanceof Error ? streamErr : undefined);
            }
          },
        });
        remainingStream.on('error', () => {
          if (!res.writableEnded) res.destroy();
        });
        remainingStream.pipe(res);
        return;
      }

      res.status(response.status);
      const contentLength = response.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = response.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);

      const nodeStream = Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream);
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.destroy();
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (!controller.signal.aborted && !res.headersSent) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Unable to stream from upstream source.',
        });
      }
    }
  });

  // ── Universal Permanent Non-Expiring File-to-Link & HTTP 206 Streaming ────

  function inferMimeFromFileName(name: string, fallback = 'application/octet-stream'): string {
    const low = name.toLowerCase();
    if (low.endsWith('.mp4') || low.endsWith('.m4v')) return 'video/mp4';
    if (low.endsWith('.mkv')) return 'video/x-matroska';
    if (low.endsWith('.webm')) return 'video/webm';
    if (low.endsWith('.mov')) return 'video/quicktime';
    if (low.endsWith('.avi')) return 'video/x-msvideo';
    if (low.endsWith('.ts') || low.endsWith('.m2ts')) return 'video/mp2t';
    if (low.endsWith('.mp3')) return 'audio/mpeg';
    if (low.endsWith('.m4a') || low.endsWith('.aac')) return 'audio/mp4';
    if (low.endsWith('.wav')) return 'audio/wav';
    if (low.endsWith('.ogg')) return 'audio/ogg';
    if (low.endsWith('.flac')) return 'audio/flac';
    if (low.endsWith('.png')) return 'image/png';
    if (low.endsWith('.jpg') || low.endsWith('.jpeg')) return 'image/jpeg';
    if (low.endsWith('.webp')) return 'image/webp';
    if (low.endsWith('.pdf')) return 'application/pdf';
    if (low.endsWith('.zip')) return 'application/zip';
    if (low.endsWith('.apk')) return 'application/vnd.android.package-archive';
    return fallback && fallback !== 'application/octet-stream' ? fallback : 'application/octet-stream';
  }

  app.post('/api/files/chunk/:uploadId/:chunkIndex', verifyCsrfOrigin, (req: Request, res: Response) => {
    const uploadId = String(req.params.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const chunkIndex = Number(req.params.chunkIndex);
    if (!uploadId || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
      res.status(400).json({ error: 'Valid uploadId and chunkIndex required.' });
      return;
    }
    const chunkBuf = Buffer.isBuffer(req.body) ? req.body : null;
    if (!chunkBuf || chunkBuf.length === 0) {
      res.status(400).json({ error: 'Raw binary chunk bytes required.' });
      return;
    }
    const dir = path.join(permChunksRoot, uploadId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${String(chunkIndex).padStart(6, '0')}.part`), chunkBuf);
    res.json({ ok: true, uploadId, chunkIndex, bytesReceived: chunkBuf.length });
  });

  app.get('/api/files/list', async (_req: Request, res: Response) => {
    if ((!permSyncLoaded || process.env.VERCEL) && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
    }
    const sanitized = permanentLinks.map(({ torrentBase64: _t, torrentGzBase64: _gz, ...rest }) => rest);
    res.json({ ok: true, links: sanitized });
  });

  const decodePermTorrentBuffer = (link: PermanentFileRecord): Buffer | undefined => {
    if (link.torrentGzBase64) {
      try {
        return zlib.gunzipSync(Buffer.from(link.torrentGzBase64, 'base64'));
      } catch {
        // Ignore corrupt gzip payload
      }
    }
    if (link.torrentBase64) {
      return Buffer.from(link.torrentBase64, 'base64');
    }
    return undefined;
  };

  app.get('/api/files/meta/:code', async (req: Request, res: Response) => {
    const cleanCode = String(req.params.code || '').trim();
    if (!permSyncLoaded && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
    }
    let link = permanentLinks.find((l) => l.code === cleanCode);
    if (!link && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
      link = permanentLinks.find((l) => l.code === cleanCode);
    }
    if (!link) {
      res.status(404).json({ error: 'Permanent file link not found.' });
      return;
    }

    // Auto-refresh buffering torrent status if needed
    if (link.sourceKind === 'torrent' && link.torrentStatus !== 'ready' && (link.torrentInfoHash || link.sourceMagnet || link.torrentBase64 || link.torrentGzBase64)) {
      const st = await torrentEngine
        .checkTorrentProgress({
          infoHash: link.torrentInfoHash,
          fileIdx: link.torrentFileIdx,
          magnetUri: link.sourceMagnet,
          torrentBuffer: decodePermTorrentBuffer(link),
          targetName: link.fileName,
        })
        .catch(() => null);
      if (st) {
        if (typeof st.progress === 'number') link.torrentProgress = st.progress;
        if (st.status === 'ready' && st.streamUrl) {
          link.torrentStatus = 'ready';
          link.torrentStreamUrl = st.streamUrl;
          link.torrentDownloadUrl = st.downloadUrl || st.streamUrl;
          if (st.sizeBytes) link.sizeBytes = st.sizeBytes;
          await pushPermLinksToTelegram();
        } else if (st.status === 'downloading') {
          link.torrentStatus = 'downloading';
        }
      }
    }

    const detectedTracks = await probePermanentLinkAudioTracks(link).catch(() => []);

    res.json({
      ok: true,
      neverExpires: true,
      link: {
        id: link.id,
        code: link.code,
        fileName: link.fileName,
        mimeType: link.mimeType,
        sizeBytes: link.sizeBytes,
        sourceKind: link.sourceKind,
        ...(link.torrentStatus ? { torrentStatus: link.torrentStatus } : {}),
        ...(typeof link.torrentProgress === 'number' ? { torrentProgress: link.torrentProgress } : {}),
        ...(link.sourceMagnet ? { sourceMagnet: link.sourceMagnet } : {}),
        ...(detectedTracks.length > 0 ? { audioTracks: detectedTracks } : {}),
        downloadsCount: link.downloadsCount,
        createdAtMs: link.createdAtMs,
      },
    });
  });

  const toPublicPermLink = (
    rec: PermanentFileRecord,
  ): Omit<PermanentFileRecord, 'torrentBase64' | 'torrentGzBase64'> => {
    const { torrentBase64: _t, torrentGzBase64: _gz, ...rest } = rec;
    return rest;
  };

  async function createTorrentPermanentLink(opts: {
    req: Request;
    user: StoredUserRecord | null;
    magnetUri?: string;
    torrentBuffer?: Buffer;
    originalSource?: string;
    overrideName?: string;
  }): Promise<PermanentFileRecord> {
    const parsed = opts.torrentBuffer
      ? parseTorrentBuffer(opts.torrentBuffer)
      : parseMagnetUri(opts.magnetUri || '');
    if (!parsed) {
      throw new Error('Provide a valid magnet:? URI or .torrent file.');
    }

    const proto = opts.req.headers['x-forwarded-proto'] === 'https' || opts.req.secure ? 'https' : 'http';
    const host = String(opts.req.headers['x-forwarded-host'] || opts.req.headers.host || '').split(',')[0].trim();
    const callbackUrl = host ? `${proto}://${host}/api/torrent-engine/archived` : undefined;

    const engine = await torrentEngine.resolveTorrentToStream({
      magnetUri: parsed.magnetUri,
      torrentBuffer: opts.torrentBuffer,
      targetName: (opts.overrideName || '').trim() || parsed.videoFileName || parsed.name,
      waitMs: 8500,
      callbackUrl,
    });

    if (engine.status === 'unconfigured') {
      throw new Error(
        engine.message ||
          'Vercel Serverless cannot keep BitTorrent P2P sockets open. Run StreamVault via the included Dockerfile / Node runtime (Built-in BitTorrent, zero setup) or set TORRENT_ENGINE_URL.',
      );
    }
    if (engine.status === 'error') {
      throw new Error(engine.message || 'Torrent Engine could not resolve this torrent link.');
    }

    const fileName = ((opts.overrideName || '').trim() || engine.fileName || parsed.videoFileName || `${parsed.name}.mkv`)
      .replace(/[\\/:*?"<>|]+/g, '_')
      .slice(0, 140);
    const mimeType = inferMimeFromFileName(fileName, 'video/x-matroska');
    const rec = addPermanentLinkRecord({
      fileName,
      mimeType,
      sizeBytes: engine.sizeBytes || parsed.sizeBytes || 0,
      sourceKind: 'torrent',
      ...(engine.streamUrl ? { torrentStreamUrl: engine.streamUrl } : {}),
      ...(engine.downloadUrl ? { torrentDownloadUrl: engine.downloadUrl } : {}),
      sourceMagnet: parsed.magnetUri,
      ...(opts.torrentBuffer && opts.torrentBuffer.length <= 2 * 1024 * 1024
        ? (() => {
            const gz = zlib.gzipSync(opts.torrentBuffer);
            return gz.length <= 450 * 1024 ? { torrentGzBase64: gz.toString('base64') } : {};
          })()
        : {}),
      torrentInfoHash: engine.infoHash || parsed.infoHash,
      ...(typeof engine.fileIdx === 'number' ? { torrentFileIdx: engine.fileIdx } : {}),
      torrentStatus: engine.status === 'ready' ? 'ready' : 'downloading',
      torrentProgress: typeof engine.progress === 'number' ? engine.progress : engine.status === 'ready' ? 1 : 0,
      ...(opts.originalSource ? { originalSource: opts.originalSource } : {}),
      ...(opts.user ? { createdByUid: opts.user.uid } : {}),
    });
    await pushPermLinksToTelegram();
    return rec;
  }

  app.post('/api/files/create', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const user = await getRequestUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      uploadId?: string;
      fileName?: string;
      mimeType?: string;
      sourceUrl?: string;
      tgMessageId?: number;
    };

    try {
      // Mode 1: Direct archive of existing Telegram Vault message ID
      if (body.tgMessageId && Number.isInteger(Number(body.tgMessageId))) {
        const msgId = Number(body.tgMessageId);
        const meta = await telegramStorage.inspectMediaById(msgId);
        if (!meta) {
          res.status(404).json({ error: 'Message ID not found in Telegram Vault.' });
          return;
        }
        const rec = addPermanentLinkRecord({
          fileName: (body.fileName || '').trim() || meta.fileName,
          mimeType: meta.mimeType,
          sizeBytes: meta.totalBytes,
          sourceKind: 'tg_vault',
          tgMessageId: msgId,
          ...(user ? { createdByUid: user.uid } : {}),
        });
        await pushPermLinksToTelegram();
        res.status(201).json({ ok: true, neverExpires: true, link: rec });
        return;
      }

      // Mode 2: Chunked browser file upload -> assemble temp file -> Telegram Vault or local permanent file
      if (body.uploadId) {
        const uploadId = String(body.uploadId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
        const dir = path.join(permChunksRoot, uploadId);
        if (!fs.existsSync(dir)) {
          res.status(404).json({ error: 'Chunk upload session not found.' });
          return;
        }
        const rawName = (body.fileName || 'shared-file.bin')
          .replace(/^\/+/, '')
          .replace(/[\\/:*?"<>|]+/g, '_')
          .slice(0, 140);
        const mimeType = inferMimeFromFileName(rawName, body.mimeType);
        const parts = fs.readdirSync(dir).sort();
        const assembledTmp = path.join(os.tmpdir(), `sv_up_${uploadId}_${rawName}`);
        const writeFd = fs.openSync(assembledTmp, 'w');
        let totalBytes = 0;
        try {
          for (const p of parts) {
            const buf = fs.readFileSync(path.join(dir, p));
            fs.writeSync(writeFd, buf);
            totalBytes += buf.length;
          }
        } finally {
          fs.closeSync(writeFd);
        }
        fs.rmSync(dir, { recursive: true, force: true });

        // Detect uploaded .torrent file and convert via Torrent Engine into streamable/downloadable link
        if (rawName.toLowerCase().endsWith('.torrent') || (totalBytes > 10 && totalBytes < 10 * 1024 * 1024)) {
          const headProbe = fs.readFileSync(assembledTmp).subarray(0, 64).toString('latin1');
          const looksBencode = /^d\d+:/i.test(headProbe);
          if (rawName.toLowerCase().endsWith('.torrent') || looksBencode) {
            const torrentBuf = fs.readFileSync(assembledTmp);
            fs.rmSync(assembledTmp, { force: true });
            const rec = await createTorrentPermanentLink({
              req,
              user,
              torrentBuffer: torrentBuf,
              overrideName: rawName.toLowerCase().endsWith('.torrent') ? undefined : rawName,
            });
            res.status(201).json({ ok: true, neverExpires: true, link: toPublicPermLink(rec) });
            return;
          }
        }

        if (telegramStorage.isReady()) {
          try {
            const uploaded = await telegramStorage.uploadFileToVault(assembledTmp, rawName, mimeType);
            fs.rmSync(assembledTmp, { force: true });
            const rec = addPermanentLinkRecord({
              fileName: rawName,
              mimeType,
              sizeBytes: uploaded.sizeBytes,
              sourceKind: 'upload',
              tgChatId: uploaded.chatId,
              tgMessageId: uploaded.messageId,
              ...(uploaded.fileId ? { tgFileId: uploaded.fileId } : {}),
              ...(user ? { createdByUid: user.uid } : {}),
            });
            await pushPermLinksToTelegram();
            res.status(201).json({ ok: true, neverExpires: true, link: rec });
            return;
          } catch (tgErr) {
            fs.rmSync(assembledTmp, { force: true });
            res.status(400).json({
              error: tgErr instanceof Error ? tgErr.message : 'Unable to upload file to Telegram Vault.',
            });
            return;
          }
        }

        // Local disk permanent storage when Telegram Vault is not configured
        const code = crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, '').slice(0, 8);
        const localFileName = `perm_${code}_${rawName}`;
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.copyFileSync(assembledTmp, path.join(uploadsDir, localFileName));
        fs.rmSync(assembledTmp, { force: true });

        const rec = addPermanentLinkRecord({
          code,
          fileName: rawName,
          mimeType,
          sizeBytes: totalBytes,
          sourceKind: 'upload',
          localFileName,
          ...(user ? { createdByUid: user.uid } : {}),
        });
        res.status(201).json({ ok: true, neverExpires: true, link: rec });
        return;
      }

      // Mode 3: Magnet link, .torrent URL, Telegram Copy Link (t.me/c/... or t.me/...), OR active URL
      if (body.sourceUrl && typeof body.sourceUrl === 'string') {
        let cleanUrl = body.sourceUrl.trim();
        if (isMagnetUri(cleanUrl)) {
          const rec = await createTorrentPermanentLink({
            req,
            user,
            magnetUri: cleanUrl,
            originalSource: cleanUrl,
            overrideName: body.fileName,
          });
          res.status(201).json({ ok: true, neverExpires: true, link: toPublicPermLink(rec) });
          return;
        }
        const tgDirectId = extractTelegramStreamMessageId(cleanUrl);
        if (tgDirectId) {
          if (!telegramStorage.isReady()) {
            res.status(400).json({ error: 'Telegram Storage is not connected yet.' });
            return;
          }
          const tgMeta = await telegramStorage.inspectMediaById(tgDirectId).catch(() => null);
          if (!tgMeta) {
            res.status(404).json({ error: 'Message ID not found in Telegram Vault.' });
            return;
          }
          const rec = addPermanentLinkRecord({
            fileName: (body.fileName || '').trim() || tgMeta.fileName,
            mimeType: tgMeta.mimeType,
            sizeBytes: tgMeta.totalBytes,
            sourceKind: 'tg_vault',
            tgMessageId: tgDirectId,
            originalSource: cleanUrl,
            ...(user ? { createdByUid: user.uid } : {}),
          });
          await pushPermLinksToTelegram();
          res.status(201).json({ ok: true, neverExpires: true, link: rec });
          return;
        }
        if (/^(?:t\.me|telegram\.me)\//i.test(cleanUrl)) {
          cleanUrl = `https://${cleanUrl}`;
        }
        if (/^https?:\/\/(?:t\.me|telegram\.me)\//i.test(cleanUrl)) {
          const archived = await telegramStorage.archivePublicPostToVault(cleanUrl, body.fileName);
          const rec = addPermanentLinkRecord({
            fileName: archived.fileName,
            mimeType: archived.mimeType,
            sizeBytes: archived.sizeBytes,
            sourceKind: 'tg_post',
            tgChatId: archived.chatId,
            tgMessageId: archived.messageId,
            ...(archived.fileId ? { tgFileId: archived.fileId } : {}),
            originalSource: cleanUrl,
            ...(user ? { createdByUid: user.uid } : {}),
          });
          await pushPermLinksToTelegram();
          res.status(201).json({ ok: true, neverExpires: true, link: rec });
          return;
        }

        const verified = await resolveAndVerifyPublicUrl(cleanUrl);
        if (!verified.ok || !verified.url) {
          res.status(400).json({ error: verified.reason || 'Invalid or blocked source URL.' });
          return;
        }

        const upstream = await fetch(verified.url.toString(), {
          redirect: 'follow',
          signal: AbortSignal.timeout(120_000),
        });
        if (!upstream.ok || !upstream.body) {
          res.status(400).json({
            error: `Source URL returned HTTP ${upstream.status}. If it is a .torrent or 24h link, it may require uploading the .torrent file directly or may have expired.`,
          });
          return;
        }

        const disp = upstream.headers.get('content-disposition') || '';
        const dispMatch = disp.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
        const pathTail = decodeURIComponent(verified.url.pathname.split('/').filter(Boolean).pop() || '');
        const fileName = ((body.fileName || '').trim() || dispMatch?.[1] || pathTail || `streamvault_${Date.now()}.bin`)
          .replace(/[\\/:*?"<>|]+/g, '_')
          .slice(0, 140);
        const upstreamCt = (upstream.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        const mimeType = inferMimeFromFileName(fileName, upstreamCt);

        const mirrorTmp = path.join(os.tmpdir(), `sv_mirror_${crypto.randomBytes(5).toString('hex')}_${fileName}`);
        const fd = fs.openSync(mirrorTmp, 'w');
        const reader = upstream.body.getReader();
        let totalBytes = 0;
        const MAX_URL_ARCHIVE = 512 * 1024 * 1024;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_URL_ARCHIVE) {
              throw new Error('Remote URL file exceeds 512 MB direct mirror limit. Upload or forward directly via Telegram Bot.');
            }
            fs.writeSync(fd, Buffer.from(value));
          }
        } catch (err) {
          fs.closeSync(fd);
          fs.rmSync(mirrorTmp, { force: true });
          throw err;
        }
        fs.closeSync(fd);

        // If fetched attachment is a .torrent file (e.g. 1TamilMV attachment URL), resolve via Torrent Engine!
        const isTorrentPayload =
          upstreamCt.includes('bittorrent') ||
          fileName.toLowerCase().endsWith('.torrent') ||
          (totalBytes < 10 * 1024 * 1024 && /^d\d+:/i.test(fs.readFileSync(mirrorTmp).subarray(0, 32).toString('latin1')));
        if (isTorrentPayload) {
          const torrentBuf = fs.readFileSync(mirrorTmp);
          fs.rmSync(mirrorTmp, { force: true });
          const rec = await createTorrentPermanentLink({
            req,
            user,
            torrentBuffer: torrentBuf,
            originalSource: cleanUrl,
            overrideName: body.fileName,
          });
          res.status(201).json({ ok: true, neverExpires: true, link: toPublicPermLink(rec) });
          return;
        }

        if (telegramStorage.isReady()) {
          const uploaded = await telegramStorage.uploadFileToVault(mirrorTmp, fileName, mimeType);
          fs.rmSync(mirrorTmp, { force: true });
          const rec = addPermanentLinkRecord({
            fileName,
            mimeType,
            sizeBytes: uploaded.sizeBytes,
            sourceKind: 'url_mirror',
            tgChatId: uploaded.chatId,
            tgMessageId: uploaded.messageId,
            ...(uploaded.fileId ? { tgFileId: uploaded.fileId } : {}),
            originalSource: cleanUrl,
            ...(user ? { createdByUid: user.uid } : {}),
          });
          await pushPermLinksToTelegram();
          res.status(201).json({ ok: true, neverExpires: true, link: rec });
          return;
        }

        const code = crypto.randomBytes(6).toString('base64url').replace(/[-_]/g, '').slice(0, 8);
        const localFileName = `perm_${code}_${fileName}`;
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.copyFileSync(mirrorTmp, path.join(uploadsDir, localFileName));
        fs.rmSync(mirrorTmp, { force: true });

        const rec = addPermanentLinkRecord({
          code,
          fileName,
          mimeType,
          sizeBytes: totalBytes,
          sourceKind: 'url_mirror',
          localFileName,
          originalSource: cleanUrl,
          ...(user ? { createdByUid: user.uid } : {}),
        });
        res.status(201).json({ ok: true, neverExpires: true, link: rec });
        return;
      }

      res.status(400).json({ error: 'Provide uploadId, sourceUrl, or tgMessageId.' });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to create permanent non-expiring link.',
      });
    }
  });

  app.delete('/api/files/:id', verifyCsrfOrigin, async (req: Request, res: Response) => {
    const id = req.params.id;
    const idx = permanentLinks.findIndex((l) => l.id === id || l.code === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Permanent link not found.' });
      return;
    }
    const [removed] = permanentLinks.splice(idx, 1);
    if (removed?.localFileName) {
      fs.rmSync(path.join(uploadsDir, removed.localFileName), { force: true });
    }
    await pushPermLinksToTelegram();
    res.json({ ok: true, links: permanentLinks });
  });

  const handlePermanentFileStream = async (req: Request, res: Response) => {
    const cleanCode = String(req.params.code || '').trim();
    if (!permSyncLoaded && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
    }
    let link = permanentLinks.find((l) => l.code === cleanCode);
    if (!link && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
      link = permanentLinks.find((l) => l.code === cleanCode);
    }
    if (!link) {
      res.status(404).json({ error: 'Permanent stream not found.' });
      return;
    }

    const wantsDownload = req.query.download === '1' || req.query.dl === '1';
    const trackParam = parseTrackQueryParam(req);
    req.socket?.setNoDelay?.(true);
    res.socket?.setNoDelay?.(true);
    const safeName = path.basename(link.fileName || `streamvault_${link.code}.bin`).replace(/["\r\n]/g, '_');

    const effectiveMime =
      !link.mimeType || link.mimeType === 'application/octet-stream'
        ? inferMimeFromFileName(link.fileName || '')
        : link.mimeType;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', effectiveMime || 'application/octet-stream');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', trackParam !== null ? 'private, no-store, max-age=0' : 'public, max-age=3600');
    res.setHeader(
      'Content-Disposition',
      `${wantsDownload ? 'attachment' : 'inline'}; filename="${safeName}"`,
    );

    if (req.method === 'GET' && !req.headers.range) {
      link.downloadsCount = (link.downloadsCount || 0) + 1;
      persistPermanentLinksLocal();
    }

    // Path A: Permanent local file storage (or fallback) -> O(1) disk byte-range streaming
    if (link.localFileName) {
      const fullPath = path.join(uploadsDir, link.localFileName);
      if (!fs.existsSync(fullPath)) {
        res.status(404).json({ error: 'Archived file payload missing from disk.' });
        return;
      }
      const total = fs.statSync(fullPath).size;
      res.setHeader('ETag', `"sv-file-${link.code}-${total}"`);

      if (req.method === 'HEAD' && !req.headers.range) {
        res.status(200).setHeader('Content-Length', String(total)).end();
        return;
      }

      if (total === 0) {
        res.status(200).setHeader('Content-Length', '0').end();
        return;
      }

      let start = 0;
      let end = total - 1;
      let statusCode = 200;
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
        if (!m || (!m[1] && !m[2])) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        if (!m[1] && m[2]) {
          const suffix = Number(m[2]);
          start = Math.max(0, total - suffix);
        } else {
          start = Number(m[1]);
          end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }
        statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      }

      const patchedLocal = await servePatchedMkvPrefixIfApplicable({
        req,
        res,
        cacheKey: `file:${link.code}`,
        total,
        start,
        end,
        statusCode,
        trackParam,
        wantsDownload,
        outType: link.mimeType || 'video/x-matroska',
        fetchHead: async (headEndByte) => {
          const readLen = Math.min(total, headEndByte + 1);
          const fd = fs.openSync(fullPath, 'r');
          try {
            const b = Buffer.alloc(readLen);
            fs.readSync(fd, b, 0, readLen, 0);
            return b;
          } finally {
            fs.closeSync(fd);
          }
        },
      });
      if (patchedLocal) return;

      res.status(statusCode).setHeader('Content-Length', String(end - start + 1));
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const rs = fs.createReadStream(fullPath, { start, end });
      rs.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else if (!res.writableEnded) res.end();
      });
      req.on('close', () => rs.destroy());
      rs.pipe(res);
      return;
    }

    // Path B: Archived inside Private Telegram Storage Channel -> dynamic non-expiring MTProto / Bot streaming
    if (link.tgMessageId) {
      try {
        const tgMeta = await telegramStorage
          .inspectMediaById(link.tgMessageId, link.tgChatId)
          .catch(() => null);
        const total = tgMeta?.totalBytes || link.sizeBytes;

        if (!tgMeta && link.tgFileId && telegramStorage.isBotModeActive()) {
          const botMedia = await telegramStorage.downloadBotFileById(link.tgFileId);
          if (!botMedia) {
            res.status(404).json({ error: 'Archived media not found.' });
            return;
          }
          const bufTotal = botMedia.buffer.length;
          if (req.method === 'HEAD' && !req.headers.range) {
            res.status(200).setHeader('Content-Length', String(bufTotal)).end();
            return;
          }
          const rangeHeader = req.headers.range;
          if (rangeHeader) {
            const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
            if (!m || (!m[1] && !m[2])) {
              res.status(416).setHeader('Content-Range', `bytes */${bufTotal}`).end();
              return;
            }
            const start = !m[1] && m[2] ? Math.max(0, bufTotal - Number(m[2])) : Number(m[1]);
            const end = !m[1] && m[2] ? bufTotal - 1 : m[2] ? Math.min(bufTotal - 1, Number(m[2])) : bufTotal - 1;
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= bufTotal) {
              res.status(416).setHeader('Content-Range', `bytes */${bufTotal}`).end();
              return;
            }
            const slice = botMedia.buffer.subarray(start, end + 1);
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${bufTotal}`);
            res.setHeader('Content-Length', String(slice.length));
            if (req.method === 'HEAD') res.end();
            else res.send(slice);
            return;
          }
          res.status(200).setHeader('Content-Length', String(bufTotal));
          if (req.method === 'HEAD') res.end();
          else res.send(botMedia.buffer);
          return;
        }

        if (!total) {
          res.status(404).json({ error: 'Unable to determine archived file size.' });
          return;
        }

        res.setHeader('X-Accel-Buffering', 'no');
        const MAX_SERVERLESS_SLICE = process.env.VERCEL ? 4 * 1024 * 1024 : total;
        const rangeHeader = req.headers.range;
        let start = 0;
        let end = !rangeHeader ? Math.min(total - 1, MAX_SERVERLESS_SLICE - 1) : total - 1;
        // Never send HTTP 206 when client did not send a Range header — Android MediaPlayer / JioPhotos / TV players reject unrequested 206.
        let statusCode = rangeHeader ? 206 : 200;

        res.setHeader('ETag', `"sv-tg-${link.code}-${total}"`);
        if (req.method === 'HEAD' && !rangeHeader) {
          res.status(200).setHeader('Content-Length', String(total)).end();
          return;
        }

        if (rangeHeader) {
          const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
          if (!m || (!m[1] && !m[2])) {
            res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
            return;
          }
          let reqEnd: number;
          if (!m[1] && m[2]) {
            const suffix = Number(m[2]);
            start = Math.max(0, total - suffix);
            reqEnd = total - 1;
          } else {
            start = Number(m[1]);
            reqEnd = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
          }
          if (!Number.isFinite(start) || !Number.isFinite(reqEnd) || start < 0 || start > reqEnd || start >= total) {
            res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
            return;
          }
          end = Math.min(reqEnd, start + MAX_SERVERLESS_SLICE - 1);
          statusCode = 206;
        }

        const patchedTg = await servePatchedMkvPrefixIfApplicable({
          req,
          res,
          cacheKey: `file:${link.code}`,
          total,
          start,
          end,
          statusCode,
          trackParam,
          wantsDownload,
          outType: link.mimeType || 'video/x-matroska',
          fetchHead: (headEndByte) =>
            readTelegramHeadBuffer(link.tgMessageId!, headEndByte + 1, link.tgChatId, headEndByte + 1),
        });
        if (patchedTg) return;

        res.status(statusCode);
        if (statusCode === 206) {
          res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        }
        res.setHeader('Content-Length', String(end - start + 1));
        if (req.method === 'HEAD') {
          res.end();
          return;
        }

        const abortSignal = { aborted: false };
        req.on('close', () => {
          if (!res.writableEnded) abortSignal.aborted = true;
        });

        await telegramStorage
          .streamMediaRange(
            link.tgMessageId,
            start,
            end,
            async (chunk) => {
              if (abortSignal.aborted || res.writableEnded) throw new Error('Client aborted');
              if (!res.write(chunk)) {
                await new Promise<void>((resolve) => {
                  const onDone = () => {
                    res.off('drain', onDone);
                    res.off('close', onDone);
                    resolve();
                  };
                  res.once('drain', onDone);
                  res.once('close', onDone);
                });
              }
            },
            link.tgChatId,
            abortSignal,
          )
          .catch((err) => {
            if (!abortSignal.aborted) throw err;
          });
        if (!res.writableEnded) res.end();
        return;
      } catch (err) {
        if (!res.headersSent) {
          res.status(502).json({
            error: err instanceof Error ? err.message : 'Unable to stream from Telegram Vault.',
          });
        } else if (!res.writableEnded) {
          res.end();
        }
        return;
      }
    }

    // Path C: Resolved Torrent Engine stream (Built-in WebTorrent or remote engine, HTTP 206 Range + download)
    if (link.sourceKind === 'torrent') {
      const parseNativePath = (candidate?: string): { infoHash: string; fileIdx: number } | null => {
        if (!candidate) return null;
        const m = candidate.match(/^\/api\/torrent\/native\/stream\/([a-f0-9]{40})\/(\d+)/i);
        return m ? { infoHash: m[1].toLowerCase(), fileIdx: Number(m[2]) } : null;
      };

      const checkNativeCandidate = parseNativePath(link.torrentStreamUrl);
      const cachedTorrentBuf = decodePermTorrentBuffer(link);
      const needsRefresh =
        (!link.torrentStreamUrl || (checkNativeCandidate && !nativeTorrentEngine.hasReadyFile(checkNativeCandidate.infoHash, checkNativeCandidate.fileIdx))) &&
        Boolean(link.torrentInfoHash || link.sourceMagnet || cachedTorrentBuf);

      if (needsRefresh) {
        const st = await torrentEngine
          .checkTorrentProgress({
            infoHash: link.torrentInfoHash,
            fileIdx: link.torrentFileIdx,
            magnetUri: link.sourceMagnet,
            torrentBuffer: cachedTorrentBuf,
            targetName: link.fileName,
            waitMs: process.env.VERCEL ? 8500 : 18_000,
          })
          .catch(() => null);
        if (st?.status === 'ready' && st.streamUrl) {
          link.torrentStatus = 'ready';
          link.torrentStreamUrl = st.streamUrl;
          link.torrentDownloadUrl = st.downloadUrl || st.streamUrl;
          if (typeof st.fileIdx === 'number') link.torrentFileIdx = st.fileIdx;
          if (st.sizeBytes) link.sizeBytes = st.sizeBytes;
          await pushPermLinksToTelegram();
        }
      }

      const nativeTarget = parseNativePath(link.torrentStreamUrl);
      if (nativeTarget) {
        const served = await nativeTorrentEngine.streamTorrentRange(
          nativeTarget.infoHash,
          nativeTarget.fileIdx,
          req,
          res,
          wantsDownload,
          trackParam,
        );
        if (served) return;
      }

      const baseUpstreamTarget = wantsDownload
        ? link.torrentDownloadUrl || link.torrentStreamUrl
        : link.torrentStreamUrl || link.torrentDownloadUrl;
      const upstreamTarget =
        baseUpstreamTarget && trackParam !== null && !wantsDownload && !/[?&]track=/i.test(baseUpstreamTarget)
          ? `${baseUpstreamTarget}${baseUpstreamTarget.includes('?') ? '&' : '?'}track=${trackParam}`
          : baseUpstreamTarget;
      if (!upstreamTarget || upstreamTarget.startsWith('/api/torrent/native/')) {
        res.setHeader('Retry-After', '3');
        res.status(503).json({
          error: 'Built-in BitTorrent engine is connecting to peers & fetching metadata. VLC/player will retry shortly.',
        });
        return;
      }

      try {
        const forwardHeaders: Record<string, string> = {};
        if (req.headers.range) forwardHeaders.Range = String(req.headers.range);
        const controller = new AbortController();
        req.on('close', () => controller.abort());
        const up = await fetch(upstreamTarget, {
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          headers: forwardHeaders,
          redirect: 'follow',
          signal: controller.signal,
        });
        if (!up.ok && up.status !== 206) {
          res.status(502).json({ error: `Torrent Engine upstream returned HTTP ${up.status}` });
          return;
        }
        res.status(up.status);
        const len = up.headers.get('content-length');
        if (len) res.setHeader('Content-Length', len);
        const rng = up.headers.get('content-range');
        if (rng) res.setHeader('Content-Range', rng);
        if (req.method === 'HEAD' || !up.body) {
          res.end();
          return;
        }
        const nodeStream = Readable.fromWeb(up.body as unknown as import('node:stream/web').ReadableStream);
        nodeStream.on('error', () => {
          if (!res.writableEnded) res.destroy();
        });
        nodeStream.pipe(res);
        return;
      } catch (err) {
        if (!res.headersSent) {
          res.status(502).json({
            error: err instanceof Error ? err.message : 'Unable to stream from Torrent Engine.',
          });
        }
        return;
      }
    }

    res.status(404).json({ error: 'Stream payload not found.' });
  };
  const handleNativeTorrentStream = async (req: Request, res: Response) => {
    const infoHash = String(req.params.infoHash || '').trim().toLowerCase();
    const fileIdx = Number(req.params.fileIdx || 0);
    const wantsDownload = req.query.download === '1' || req.query.download === 'true';
    const trackParam = parseTrackQueryParam(req);
    if (!/^[a-f0-9]{40}$/.test(infoHash) || !Number.isInteger(fileIdx) || fileIdx < 0) {
      res.status(400).json({ error: 'Valid torrent infoHash and file index required.' });
      return;
    }
    const served = await nativeTorrentEngine.streamTorrentRange(
      infoHash,
      fileIdx,
      req,
      res,
      wantsDownload,
      trackParam,
    );
    if (!served && !res.headersSent) {
      res.status(404).json({ error: 'Torrent file is not active yet or buffering metadata.' });
    }
  };
  app.get('/api/torrent/native/stream/:infoHash/:fileIdx', handleNativeTorrentStream);
  app.head('/api/torrent/native/stream/:infoHash/:fileIdx', handleNativeTorrentStream);
  app.get('/api/files/stream/:code', handlePermanentFileStream);
  app.head('/api/files/stream/:code', handlePermanentFileStream);
  app.get('/api/files/stream/:code/:fileName', handlePermanentFileStream);
  app.head('/api/files/stream/:code/:fileName', handlePermanentFileStream);

  app.get('/api/files/playlist/:code.m3u', async (req: Request, res: Response) => {
    const cleanCode = String(req.params.code || '').trim();
    if (!permSyncLoaded && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
    }
    let link = permanentLinks.find((l) => l.code === cleanCode);
    if (!link && telegramStorage.isReady()) {
      await syncPermLinksFromTelegram();
      link = permanentLinks.find((l) => l.code === cleanCode);
    }
    if (!link) {
      res.status(404).json({ error: 'Permanent file link not found.' });
      return;
    }
    const proto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
    const extMatch = (link.fileName || '').match(/\.[a-zA-Z0-9]{1,8}$/);
    const ext = extMatch ? extMatch[0].toLowerCase() : '.bin';
    const cleanSlug =
      (link.fileName || 'stream')
        .replace(/\.[a-zA-Z0-9]{1,8}$/, '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || 'stream';
    const streamUrl = `${proto}://${host}/api/files/stream/${encodeURIComponent(link.code)}/${cleanSlug}${ext}`;
    res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${link.code}.m3u"`);
    res.send(
      [
        '#EXTM3U',
        `#EXTINF:-1,${link.fileName}`,
        '#EXTVLCOPT:network-caching=20000',
        '#EXTVLCOPT:file-caching=15000',
        '#EXTVLCOPT:http-reconnect=true',
        '#EXTVLCOPT:http-continuous=true',
        streamUrl,
        '',
      ].join('\n'),
    );
  });

  // ── Universal FFmpeg Multi-Audio & Subtitle HLS Player Endpoints ──────────
  const transcoderConfigPath = path.join(dataDir, 'transcoder-config.json');
  const TRANSCODER_KV_KEY = 'streamvault_transcoder_config';
  let savedTranscoderUrl = '';
  try {
    if (fs.existsSync(transcoderConfigPath)) {
      const parsed = JSON.parse(fs.readFileSync(transcoderConfigPath, 'utf8')) as { url?: string };
      if (parsed.url) savedTranscoderUrl = parsed.url.trim().replace(/\/+$/, '');
    }
  } catch {
    // Ignore local read error
  }
  let transcoderSyncLoaded = false;

  const getEffectiveTranscoderUrl = async (): Promise<{ url: string; source: 'env' | 'kv' | 'none' }> => {
    const fromEnv = (process.env.TRANSCODER_URL || '').trim().replace(/\/+$/, '');
    if (fromEnv) return { url: fromEnv, source: 'env' };
    if (!transcoderSyncLoaded && telegramStorage.isReady()) {
      transcoderSyncLoaded = true;
      try {
        const kv = await telegramStorage.kvGet<{ url?: string }>(TRANSCODER_KV_KEY);
        if (kv?.found && kv.data?.url) {
          savedTranscoderUrl = kv.data.url.trim().replace(/\/+$/, '');
        }
      } catch {
        // Ignore KV error
      }
    }
    return savedTranscoderUrl ? { url: savedTranscoderUrl, source: 'kv' } : { url: '', source: 'none' };
  };

  const persistTranscoderUrl = async (nextUrl: string) => {
    savedTranscoderUrl = nextUrl.trim().replace(/\/+$/, '');
    transcoderSyncLoaded = true;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(transcoderConfigPath, JSON.stringify({ url: savedTranscoderUrl }, null, 2), 'utf8');
    } catch {
      // Read-only FS on Vercel
    }
    if (telegramStorage.isReady()) {
      await telegramStorage.kvPut(TRANSCODER_KV_KEY, { url: savedTranscoderUrl }).catch(() => undefined);
    }
  };

  app.get('/api/admin/transcoder/config', requireAdminSession, async (_req: Request, res: Response) => {
    const bins = getMediaBinaries();
    const localAvailable = Boolean(bins.ffmpegPath && bins.ffprobePath);
    const remote = await getEffectiveTranscoderUrl();
    let remoteHealthy = false;
    let remoteError = '';
    if (remote.url) {
      try {
        const up = await fetch(`${remote.url}/api/transcode/capabilities`, {
          signal: AbortSignal.timeout(4500),
        });
        const data = (await up.json().catch(() => null)) as { available?: boolean } | null;
        remoteHealthy = Boolean(up.ok && data?.available);
        if (!remoteHealthy) remoteError = `Remote endpoint returned HTTP ${up.status}`;
      } catch (err) {
        remoteError = err instanceof Error ? err.message : 'Unreachable';
      }
    }
    res.json({
      ok: true,
      localAvailable,
      remoteConfigured: Boolean(remote.url),
      remoteHealthy,
      remoteUrl: remote.url,
      source: remote.source,
      error: remoteError || undefined,
    });
  });

  app.post('/api/admin/transcoder/config', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim().replace(/\/+$/, '') : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Provide a valid https:// or http:// FFmpeg Transcoder URL.' });
      return;
    }
    const verified = await resolveAndVerifyPublicUrl(rawUrl);
    if (!verified.ok || !verified.url) {
      res.status(400).json({ error: verified.reason || 'Invalid or blocked Transcoder URL.' });
      return;
    }
    const cleanUrl = verified.url.toString().replace(/\/+$/, '');
    let healthy = false;
    let checkError = '';
    try {
      const up = await fetch(`${cleanUrl}/api/transcode/capabilities`, {
        signal: AbortSignal.timeout(5000),
      });
      const data = (await up.json().catch(() => null)) as { available?: boolean } | null;
      healthy = Boolean(up.ok && data?.available);
      if (!healthy) checkError = up.ok ? 'FFmpeg is not installed on target server' : `HTTP ${up.status}`;
    } catch (err) {
      checkError = err instanceof Error ? err.message : 'Unreachable';
    }
    await persistTranscoderUrl(cleanUrl);
    res.json({
      ok: true,
      remoteConfigured: true,
      remoteHealthy: healthy,
      remoteUrl: cleanUrl,
      source: 'kv',
      error: checkError || undefined,
    });
  });

  app.post('/api/admin/transcoder/disconnect', verifyCsrfOrigin, requireAdminSession, async (_req: Request, res: Response) => {
    await persistTranscoderUrl('');
    res.json({ ok: true });
  });

  app.get('/api/transcode/capabilities', async (_req: Request, res: Response) => {
    const bins = getMediaBinaries();
    const localAvailable = Boolean(bins.ffmpegPath && bins.ffprobePath);
    if (localAvailable) {
      res.json({ ok: true, available: true, mode: 'ffmpeg-hls' });
      return;
    }
    const remote = await getEffectiveTranscoderUrl();
    if (remote.url) {
      try {
        const up = await fetch(`${remote.url}/api/transcode/capabilities`, {
          signal: AbortSignal.timeout(4000),
        });
        if (up.ok) {
          res.json({ ok: true, available: true, mode: 'remote-ffmpeg-hls' });
          return;
        }
      } catch {
        // Remote transcoder unreachable
      }
    }
    res.json({ ok: true, available: false, mode: 'direct-only' });
  });

  app.get('/api/hls/start', async (req: Request, res: Response) => {
    const bins = getMediaBinaries();
    const hasLocalFfmpeg = Boolean(bins.ffmpegPath && bins.ffprobePath);
    const fileCode = typeof req.query.fileCode === 'string' ? req.query.fileCode.trim() : '';
    const contentId = typeof req.query.contentId === 'string' ? req.query.contentId.trim() : '';
    const epId = typeof req.query.ep === 'string' ? req.query.ep.trim() : '';
    const mirrorId = typeof req.query.mirrorId === 'string' ? req.query.mirrorId.trim() : '';
    const externalMediaUrl = typeof req.query.mediaUrl === 'string' ? req.query.mediaUrl.trim() : '';
    const allowHevc = req.query.hevc === '1' || req.query.hevc === 'true';
    const smartMode = req.query.smart === '1' || req.query.smart === 'true';
    const seekSec = Math.max(0, Math.floor(Number(req.query.seek || 0) || 0));

    if (!hasLocalFfmpeg) {
      const remote = await getEffectiveTranscoderUrl();
      if (remote.url && (fileCode || contentId)) {
        try {
          const proto = req.headers['x-forwarded-proto'] === 'https' || req.secure ? 'https' : 'http';
          const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
          let forwardMediaUrl = '';
          if (host) {
            if (fileCode) {
              if (!permSyncLoaded && telegramStorage.isReady()) {
                await syncPermLinksFromTelegram();
              }
              const link = permanentLinks.find((l) => l.code === fileCode);
              const tail = link ? `/${encodeURIComponent(link.fileName)}` : '';
              forwardMediaUrl = `${proto}://${host}/api/files/stream/${encodeURIComponent(fileCode)}${tail}`;
            } else if (contentId) {
              const pqs = new URLSearchParams();
              if (epId) pqs.set('ep', epId);
              if (mirrorId) pqs.set('mirrorId', mirrorId);
              const sfx = pqs.toString() ? `?${pqs.toString()}` : '';
              forwardMediaUrl = `${proto}://${host}/api/stream-proxy/${encodeURIComponent(contentId)}${sfx}`;
            }
          }

          const qs = new URLSearchParams();
          if (fileCode) qs.set('fileCode', fileCode);
          if (contentId) qs.set('contentId', contentId);
          if (epId) qs.set('ep', epId);
          if (mirrorId) qs.set('mirrorId', mirrorId);
          if (forwardMediaUrl) qs.set('mediaUrl', forwardMediaUrl);
          qs.set('hevc', allowHevc ? '1' : '0');
          qs.set('seek', String(seekSec));
          if (smartMode) qs.set('smart', '1');
          const up = await fetch(`${remote.url}/api/hls/start?${qs.toString()}`, {
            signal: AbortSignal.timeout(20_000),
          });
          const data = (await up.json()) as {
            ok?: boolean;
            available?: boolean;
            needsTransmux?: boolean;
            masterUrl?: string;
            [k: string]: unknown;
          };
          if (data.ok && data.masterUrl && data.masterUrl.startsWith('/')) {
            data.masterUrl = `${remote.url}${data.masterUrl}`;
          }
          res.status(up.status).json(data);
          return;
        } catch {
          // Fall through cleanly
        }
      }

      res.json({
        ok: false,
        available: false,
        reason: 'FFmpeg is not available in this serverless runtime; falling back to direct stream.',
      });
      return;
    }

    const localPort = req.socket.localPort || 3000;
    let sourceKey = '';
    let inputUrl = '';

    try {
      if (externalMediaUrl) {
        const verifiedMedia = await resolveAndVerifyPublicUrl(externalMediaUrl);
        if (!verifiedMedia.ok || !verifiedMedia.url) {
          res.status(400).json({ ok: false, error: verifiedMedia.reason || 'Invalid remote mediaUrl.' });
          return;
        }
        inputUrl = verifiedMedia.url.toString();
        sourceKey = `ext:${crypto.createHash('sha1').update(inputUrl).digest('hex').slice(0, 12)}`;
      } else if (fileCode) {
        if (!permSyncLoaded && telegramStorage.isReady()) {
          await syncPermLinksFromTelegram();
        }
        let link = permanentLinks.find((l) => l.code === fileCode);
        if (!link && telegramStorage.isReady()) {
          await syncPermLinksFromTelegram();
          link = permanentLinks.find((l) => l.code === fileCode);
        }
        if (!link) {
          res.status(404).json({ ok: false, error: 'Permanent file link not found.' });
          return;
        }
        sourceKey = `file:${link.code}`;
        if (link.localFileName) {
          const fullPath = path.join(uploadsDir, link.localFileName);
          if (!fs.existsSync(fullPath)) {
            res.status(404).json({ ok: false, error: 'Archived file payload missing from disk.' });
            return;
          }
          inputUrl = fullPath;
        } else {
          inputUrl = `http://127.0.0.1:${localPort}/api/files/stream/${encodeURIComponent(link.code)}/${encodeURIComponent(link.fileName)}`;
        }
      } else if (contentId && /^[a-zA-Z0-9_-]{1,128}$/.test(contentId)) {
        const qs = new URLSearchParams();
        if (epId && /^[a-zA-Z0-9_-]{1,128}$/.test(epId)) qs.set('ep', epId);
        if (mirrorId && /^[a-zA-Z0-9_-]{1,64}$/.test(mirrorId)) qs.set('mirrorId', mirrorId);
        const querySuffix = qs.toString() ? `?${qs.toString()}` : '';
        sourceKey = `content:${contentId}:${epId}:${mirrorId}`;
        inputUrl = `http://127.0.0.1:${localPort}/api/stream-proxy/${encodeURIComponent(contentId)}${querySuffix}`;
      } else {
        res.status(400).json({ ok: false, error: 'Provide fileCode, contentId, or mediaUrl.' });
        return;
      }

      if (smartMode) {
        const probe = await probeMediaUrl(inputUrl, sourceKey);
        const isBrowserMp4 = /\b(mp4|mov|m4a|3gp)\b/i.test(probe.formatName);
        const isSafeVideo = probe.videoCodec === 'h264' && !/10/i.test(probe.pixFmt || '');
        const singleSafeAudio =
          probe.audioTracks.length <= 1 &&
          (probe.audioTracks.length === 0 || ['aac', 'mp3'].includes(probe.audioTracks[0].codec));
        if (isBrowserMp4 && isSafeVideo && singleSafeAudio && probe.subtitleTracks.length === 0) {
          res.json({
            ok: true,
            available: true,
            needsTransmux: false,
            probe,
          });
          return;
        }
      }

      const sess = await hlsTranscoder.startOrGetSession({
        sourceKey,
        inputUrl,
        allowHevc,
        seekSec,
      });

      res.json({
        ok: true,
        available: true,
        needsTransmux: true,
        sessionId: sess.id,
        masterUrl: `/api/hls/${sess.id}/master.m3u8`,
        copyVideo: sess.copyVideo,
        useFmp4: sess.useFmp4,
        seekSec: sess.seekSec,
        probe: sess.probe,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        available: true,
        error: err instanceof Error ? err.message : 'Unable to start HLS transmux session.',
      });
    }
  });

  app.get('/api/hls/:sessionId/:asset', (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId || '').trim();
    const asset = String(req.params.asset || '').trim();
    if (!/^[a-f0-9]{16}$/i.test(sessionId) || !/^[a-zA-Z0-9_.-]{1,64}$/.test(asset)) {
      res.status(400).json({ error: 'Invalid HLS session or asset.' });
      return;
    }

    const sess = hlsTranscoder.getSession(sessionId);
    if (!sess) {
      res.status(404).json({ error: 'HLS session expired or not found.' });
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

    if (asset === 'master.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(hlsTranscoder.buildMasterPlaylist(sess, `/api/hls/${sess.id}`));
      return;
    }

    const subPlMatch = /^sub_(\d+)\.m3u8$/i.exec(asset);
    if (subPlMatch) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(hlsTranscoder.buildSubtitlePlaylist(sess, Number(subPlMatch[1]), `/api/hls/${sess.id}`));
      return;
    }

    if (/^sub_(\d+)\.vtt$/i.test(asset)) {
      const subPath = path.join(sess.dir, asset);
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      if (!fs.existsSync(subPath)) {
        res.send('WEBVTT\n\n');
        return;
      }
      res.send(fs.readFileSync(subPath, 'utf8'));
      return;
    }

    const filePath = path.join(sess.dir, asset);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'HLS asset not ready.' });
      return;
    }

    if (asset.endsWith('.m3u8')) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(fs.readFileSync(filePath, 'utf8'));
      return;
    }

    if (asset.endsWith('.ts')) {
      res.setHeader('Content-Type', 'video/mp2t');
    } else if (asset.endsWith('.m4s') || asset.endsWith('.mp4')) {
      res.setHeader('Content-Type', 'video/mp4');
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(filePath);
  });

  return app;
}

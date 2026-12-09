import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const TELEGRAM_BACKEND_URL = (process.env.TELEGRAM_BACKEND_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const TELEGRAM_SERVICE_KEY = (process.env.TELEGRAM_SERVICE_KEY || '').trim();

function tgHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (TELEGRAM_SERVICE_KEY) {
    headers['X-Service-Key'] = TELEGRAM_SERVICE_KEY;
  }
  return headers;
}

async function tgFetch(apiPath: string, init: RequestInit = {}): Promise<globalThis.Response> {
  const mergedHeaders = tgHeaders((init.headers as Record<string, string> | undefined) || {});
  return fetch(`${TELEGRAM_BACKEND_URL}${apiPath}`, {
    ...init,
    headers: mergedHeaders,
  });
}

async function tgKvGet<T>(key: string): Promise<{ found: boolean; data: T | null }> {
  const resp = await tgFetch(`/shared/kv/${encodeURIComponent(key)}`, {
    method: 'GET',
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(text || `Telegram KV GET failed (${resp.status})`);
  }
  return (await resp.json()) as { found: boolean; data: T | null };
}

async function tgKvPut(key: string, data: unknown): Promise<void> {
  const resp = await tgFetch(`/shared/kv/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data }),
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(text || `Telegram KV PUT failed (${resp.status})`);
  }
}

function isValidEmailFormat(email: unknown): email is string {
  return (
    typeof email === 'string' &&
    email.trim().length >= 3 &&
    email.trim().length <= 160 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
  );
}

// Ephemeral fallback signing key when SESSION_SECRET is unset (kept strictly in server memory)
const SESSION_SIGNING_KEY = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_COOKIE_NAME = 'sv_admin_session';
const USER_COOKIE_NAME = 'sv_user_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const USER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// First-run claimed admin hash (used only when process.env.ADMIN_SECRET is unset/empty)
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

// Rate limiter for admin auth endpoints: max 5 attempts per 15 minutes per IP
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
    sameSite: secure ? 'none' : 'lax',
    ...(secure ? { partitioned: true } : {}),
    path: '/',
    maxAge: SESSION_TTL_MS,
  });
}

function clearAdminSessionCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  res.clearCookie(ADMIN_COOKIE_NAME, {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    ...(secure ? { partitioned: true } : {}),
    path: '/',
  });
}

function createSignedUserToken(uid: string): string {
  const payload = JSON.stringify({
    role: 'user',
    uid,
    exp: Date.now() + USER_SESSION_TTL_MS,
    nonce: crypto.randomBytes(10).toString('hex'),
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SIGNING_KEY).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function decodeSignedUserToken(token: string | undefined): { uid: string } | null {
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
      exp?: number;
    };
    if (parsed.role === 'user' && typeof parsed.uid === 'string' && typeof parsed.exp === 'number' && parsed.exp > Date.now()) {
      return { uid: parsed.uid };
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
    sameSite: secure ? 'none' : 'lax',
    ...(secure ? { partitioned: true } : {}),
    path: '/',
    maxAge: USER_SESSION_TTL_MS,
  });
}

function clearUserSessionCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  res.clearCookie(USER_COOKIE_NAME, {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    ...(secure ? { partitioned: true } : {}),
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

function isTelegramStreamPath(rawUrl: string): boolean {
  return /^\/api\/tg\/stream\/\d+(?:\?.*)?$/.test(rawUrl.trim());
}

function validateStreamUrlSafety(rawUrl: string): { valid: boolean; reason?: string } {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length < 8 || rawUrl.length > 1000) {
    return { valid: false, reason: 'Stream URL must be between 8 and 1000 characters.' };
  }
  const trimmed = rawUrl.trim();
  if (isTelegramStreamPath(trimmed)) {
    return { valid: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, reason: 'Stream URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Stream URL must start with http:// or https://.' };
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
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (version === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
    if (normalized.startsWith('fe80') || normalized.startsWith('ff')) return true; // Link-local / multicast
    return false;
  }
  return true;
}

async function resolveAndVerifyPublicUrl(rawUrl: string): Promise<{ ok: boolean; url?: URL; reason?: string }> {
  const basic = validateStreamUrlSafety(rawUrl);
  if (!basic.valid) return { ok: false, reason: basic.reason };
  const parsed = new URL(rawUrl.trim());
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
  return /^(https?:\/\/.+|data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$|\/src\/assets\/images\/.+|\/uploads\/.+|\/api\/tg\/stream\/\d+)$/.test(
    trimmed,
  );
}

// High-throughput server-cached catalog store + SSE real-time broadcast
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

interface ServerContentItem {
  id: string;
  title: string;
  type: 'movie' | 'series';
  year: number;
  imdb: number;
  duration: string;
  genre: string[];
  language: string;
  industry: string;
  description: string;
  thumbnailUrl: string;
  streamUrl: string;
  seasons?: ServerSeriesSeason[];
  featured: boolean;
  views: number;
  weeklyViews: number;
  dailyViews: number;
  lastViewedAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  createdBy: string;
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

function validateServerContentPayload(body: unknown): {
  error?: string;
  data?: Omit<ServerContentItem, 'id' | 'views' | 'weeklyViews' | 'dailyViews' | 'lastViewedAtMs' | 'createdAtMs' | 'updatedAtMs' | 'createdBy'>;
} {
  if (!body || typeof body !== 'object') {
    return { error: 'Invalid request body.' };
  }
  const b = body as Record<string, unknown>;
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (title.length < 1 || title.length > 160) {
    return { error: 'Title must be between 1 and 160 characters.' };
  }
  const type = b.type === 'series' ? 'series' : b.type === 'movie' ? 'movie' : null;
  if (!type) {
    return { error: 'Type must be movie or series.' };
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
  if (language.length < 1 || language.length > 40) {
    return { error: 'Language must be between 1 and 40 characters.' };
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
  if (!isValidThumbnailUrl(b.thumbnailUrl)) {
    return { error: 'Provide a valid thumbnail image URL or upload an image.' };
  }
  const streamUrl = typeof b.streamUrl === 'string' ? b.streamUrl.trim() : '';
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
        const epStreamUrl = typeof rawEp.streamUrl === 'string' ? rawEp.streamUrl.trim() : '';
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
      description,
      thumbnailUrl: b.thumbnailUrl.trim(),
      streamUrl,
      ...(seasons ? { seasons } : {}),
      featured: Boolean(b.featured),
    },
  };
}

class CatalogStore {
  private readonly dataFile: string;
  private items: ServerContentItem[] = [];
  private version = 1;
  private etag = '"v1-empty"';
  private flushTimer: NodeJS.Timeout | null = null;
  private tgSyncTimer: NodeJS.Timeout | null = null;
  private viewBroadcastTimer: NodeJS.Timeout | null = null;
  private readonly sseClients = new Set<Response>();
  public telegramSynced = false;
  public lastTelegramError: string | null = null;

  constructor(dataDir: string) {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    this.dataFile = path.resolve(dataDir, 'catalog.json');
    this.loadFromDisk();
    this.recomputeEtag();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.dataFile)) return;
      const raw = fs.readFileSync(this.dataFile, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.items = (parsed as ServerContentItem[]).map((item) => ({
          ...item,
          industry: item.industry?.trim() || inferIndustryFromLanguage(item.language),
        }));
      }
    } catch {
      this.items = [];
    }
  }

  private flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      const tmpFile = `${this.dataFile}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(this.items), 'utf8');
      fs.renameSync(tmpFile, this.dataFile);
    } catch {
      // Non-fatal disk write error
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushNow();
    }, 1500);
  }

  public async syncFromTelegram(): Promise<boolean> {
    try {
      const res = await tgKvGet<ServerContentItem[]>('streamvault_catalog');
      if (res.found && Array.isArray(res.data)) {
        const mergedMap = new Map<string, ServerContentItem>();
        for (const item of res.data) {
          mergedMap.set(item.id, {
            ...item,
            industry: item.industry?.trim() || inferIndustryFromLanguage(item.language),
          });
        }
        // Keep any newer local-only items and push back if local had unsynced items
        let hadUnsynced = false;
        for (const localItem of this.items) {
          const existing = mergedMap.get(localItem.id);
          if (!existing || localItem.updatedAtMs > existing.updatedAtMs) {
            mergedMap.set(localItem.id, localItem);
            hadUnsynced = true;
          }
        }
        this.items = Array.from(mergedMap.values()).sort((a, b) => b.createdAtMs - a.createdAtMs);
        this.version += 1;
        this.recomputeEtag();
        this.flushNow();
        this.broadcast();
        if (hadUnsynced) {
          await tgKvPut('streamvault_catalog', this.items);
        }
      } else if (this.items.length > 0) {
        await tgKvPut('streamvault_catalog', this.items);
      }
      this.telegramSynced = true;
      this.lastTelegramError = null;
      return true;
    } catch (err) {
      this.telegramSynced = false;
      this.lastTelegramError = err instanceof Error ? err.message : 'Telegram sync failed';
      return false;
    }
  }

  public async pushToTelegramNow(): Promise<boolean> {
    if (this.tgSyncTimer) {
      clearTimeout(this.tgSyncTimer);
      this.tgSyncTimer = null;
    }
    try {
      await tgKvPut('streamvault_catalog', this.items);
      this.telegramSynced = true;
      this.lastTelegramError = null;
      return true;
    } catch (err) {
      this.telegramSynced = false;
      this.lastTelegramError = err instanceof Error ? err.message : 'Telegram save failed';
      return false;
    }
  }

  private scheduleTelegramPush(delayMs = 20000): void {
    if (this.tgSyncTimer) return;
    this.tgSyncTimer = setTimeout(() => {
      this.tgSyncTimer = null;
      void this.pushToTelegramNow();
    }, delayMs);
  }

  private recomputeEtag(): void {
    const hash = crypto
      .createHash('sha1')
      .update(`${this.version}:${this.items.length}:${this.items[0]?.updatedAtMs ?? 0}`)
      .digest('hex')
      .slice(0, 12);
    this.etag = `W/"v${this.version}-${hash}"`;
  }

  private broadcast(): void {
    const payload = `event: catalog\ndata: ${JSON.stringify({
      version: this.version,
      items: this.items,
    })}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private scheduleViewBroadcast(): void {
    if (this.viewBroadcastTimer) return;
    this.viewBroadcastTimer = setTimeout(() => {
      this.viewBroadcastTimer = null;
      this.broadcast();
    }, 3000);
  }

  public addSseClient(res: Response): void {
    this.sseClients.add(res);
    res.write(
      `event: catalog\ndata: ${JSON.stringify({
        version: this.version,
        items: this.items,
      })}\n\n`,
    );
  }

  public removeSseClient(res: Response): void {
    this.sseClients.delete(res);
  }

  public getSnapshot(): { version: number; etag: string; items: ServerContentItem[] } {
    return { version: this.version, etag: this.etag, items: this.items };
  }

  public getById(id: string): ServerContentItem | null {
    return this.items.find((item) => item.id === id) ?? null;
  }

  public async create(
    payload: NonNullable<ReturnType<typeof validateServerContentPayload>['data']>,
    createdBy: string,
  ): Promise<{ item: ServerContentItem; persistedToCloud: boolean }> {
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
    };
    this.items = [item, ...this.items];
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    const persistedToCloud = await this.pushToTelegramNow();
    return { item, persistedToCloud };
  }

  public async update(
    id: string,
    payload: NonNullable<ReturnType<typeof validateServerContentPayload>['data']>,
  ): Promise<{ item: ServerContentItem; persistedToCloud: boolean } | null> {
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
    return { item: updated, persistedToCloud };
  }

  public async toggleFeatured(id: string): Promise<ServerContentItem | null> {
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
    void this.pushToTelegramNow();
    return updated;
  }

  public async remove(id: string): Promise<boolean> {
    const next = this.items.filter((i) => i.id !== id);
    if (next.length === this.items.length) return false;
    this.items = next;
    this.version += 1;
    this.recomputeEtag();
    this.flushNow();
    this.broadcast();
    await this.pushToTelegramNow();
    return true;
  }

  public recordView(id: string): boolean {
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
    };
    this.version += 1;
    this.recomputeEtag();
    this.scheduleFlush();
    this.scheduleViewBroadcast();
    this.scheduleTelegramPush(30000);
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
  watchHistory: ServerWatchProgress[];
  createdAtMs: number;
  updatedAtMs: number;
}

class UserStore {
  private readonly dataFile: string;
  private users: StoredUserRecord[] = [];
  private syncTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    this.dataFile = path.resolve(dataDir, 'users.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.dataFile)) return;
      const raw = fs.readFileSync(this.dataFile, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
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
      fs.writeFileSync(tmp, JSON.stringify(this.users), 'utf8');
      fs.renameSync(tmp, this.dataFile);
    } catch {
      // Non-fatal
    }
  }

  private scheduleTelegramPush(delayMs = 3000): void {
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void tgKvPut('streamvault_users', this.users).catch(() => undefined);
    }, delayMs);
  }

  public async syncFromTelegram(): Promise<boolean> {
    try {
      const res = await tgKvGet<StoredUserRecord[]>('streamvault_users');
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
          await tgKvPut('streamvault_users', this.users);
        }
      } else if (this.users.length > 0) {
        await tgKvPut('streamvault_users', this.users);
      }
      return true;
    } catch {
      return false;
    }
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
        createdAtMs: user.createdAtMs,
        updatedAtMs: user.updatedAtMs,
      },
      watchHistory: user.watchHistory,
    };
  }

  public async register(name: string, email: string, password: string): Promise<StoredUserRecord> {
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
      watchHistory: [],
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.users.push(record);
    this.flushNow();
    void tgKvPut('streamvault_users', this.users).catch(() => undefined);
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

  public toggleWatchlist(uid: string, contentId: string): string[] | null {
    const user = this.findByUid(uid);
    if (!user) return null;
    const exists = user.watchlist.includes(contentId);
    user.watchlist = exists
      ? user.watchlist.filter((id) => id !== contentId)
      : [contentId, ...user.watchlist].slice(0, 50);
    user.updatedAtMs = Date.now();
    this.flushNow();
    this.scheduleTelegramPush(1500);
    return user.watchlist;
  }

  public saveWatchProgress(uid: string, entry: ServerWatchProgress): ServerWatchProgress[] | null {
    const user = this.findByUid(uid);
    if (!user) return null;
    const next = [
      entry,
      ...user.watchHistory.filter((h) => h.contentId !== entry.contentId),
    ].slice(0, 30);
    user.watchHistory = next;
    user.updatedAtMs = Date.now();
    this.flushNow();
    this.scheduleTelegramPush(5000);
    return user.watchHistory;
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  const uploadsDir = path.resolve(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  app.use('/uploads', express.static(uploadsDir, { dotfiles: 'deny', index: false }));

  const dataDir = path.resolve(process.cwd(), 'data');
  const catalogStore = new CatalogStore(dataDir);
  const userStore = new UserStore(dataDir);

  const syncAllFromTelegram = async () => {
    if (!isEnvSecretConfigured() && !claimedAdminSecret) {
      try {
        const admRes = await tgKvGet<ClaimedAdminSecret>('streamvault_admin_config');
        if (admRes.found && admRes.data?.salt && admRes.data?.hashHex) {
          claimedAdminSecret = admRes.data;
        }
      } catch {
        // Ignore until Telegram backend is linked
      }
    }
    await catalogStore.syncFromTelegram();
    await userStore.syncFromTelegram();
  };

  void syncAllFromTelegram();

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, telegramBackendUrl: TELEGRAM_BACKEND_URL });
  });

  // ── User Authentication & Watchlist/History (Telegram-backed) ───────────────
  function getRequestUser(req: Request): StoredUserRecord | null {
    const cookies = parseCookies(req.headers.cookie);
    const decoded = decodeSignedUserToken(cookies[USER_COOKIE_NAME]);
    if (!decoded) return null;
    return userStore.findByUid(decoded.uid);
  }

  app.get('/api/auth/me', (req: Request, res: Response) => {
    const user = getRequestUser(req);
    if (!user) {
      res.json({ user: null, profile: null, watchHistory: [] });
      return;
    }
    res.json(userStore.sanitizePublic(user));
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
      const token = createSignedUserToken(record.uid);
      setUserSessionCookie(req, res, token);
      res.status(201).json(userStore.sanitizePublic(record));
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Registration failed.' });
    }
  });

  app.post('/api/auth/login', verifyCsrfOrigin, (req: Request, res: Response) => {
    const { email, password } = req.body as { email?: unknown; password?: unknown };
    if (!isValidEmailFormat(email) || typeof password !== 'string') {
      res.status(400).json({ error: 'Invalid email or password.' });
      return;
    }
    const record = userStore.verifyLogin(email, password);
    if (!record) {
      res.status(401).json({ error: 'Incorrect email or password.' });
      return;
    }
    const token = createSignedUserToken(record.uid);
    setUserSessionCookie(req, res, token);
    res.json(userStore.sanitizePublic(record));
  });

  app.post('/api/auth/logout', verifyCsrfOrigin, (req: Request, res: Response) => {
    clearUserSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/auth/watchlist', verifyCsrfOrigin, (req: Request, res: Response) => {
    const user = getRequestUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    const { contentId } = req.body as { contentId?: unknown };
    if (typeof contentId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(contentId)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const watchlist = userStore.toggleWatchlist(user.uid, contentId);
    res.json({ ok: true, watchlist: watchlist ?? [] });
  });

  app.post('/api/auth/history', verifyCsrfOrigin, (req: Request, res: Response) => {
    const user = getRequestUser(req);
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
    const watchHistory = userStore.saveWatchProgress(user.uid, entry);
    res.json({ ok: true, watchHistory: watchHistory ?? [] });
  });

  // High-throughput public catalog feed with ETag + short cache headers
  app.get('/api/catalog', (req: Request, res: Response) => {
    const snap = catalogStore.getSnapshot();
    res.setHeader('ETag', snap.etag);
    res.setHeader('Cache-Control', 'public, max-age=5, stale-while-revalidate=30');
    if (req.headers['if-none-match'] === snap.etag) {
      res.status(304).end();
      return;
    }
    res.json({ version: snap.version, items: snap.items });
  });

  // Real-time catalog broadcast stream (pushes admin uploads instantly to all connected viewers)
  app.get('/api/catalog/stream', (req: Request, res: Response) => {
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
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      catalogStore.removeSseClient(res);
    });
  });

  // Admin auth status
  app.get('/api/admin/status', (req: Request, res: Response) => {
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

  app.post('/api/admin/setup', verifyCsrfOrigin, checkAdminRateLimit, (req: Request, res: Response) => {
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
    void tgKvPut('streamvault_admin_config', claimedAdminSecret).catch(() => undefined);

    const token = createSignedAdminToken(email);
    setAdminSessionCookie(req, res, token);
    res.json({ ok: true, token });
  });

  app.post('/api/admin/login', verifyCsrfOrigin, checkAdminRateLimit, (req: Request, res: Response) => {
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

  app.get('/api/admin/stats', requireAdminSession, (_req: Request, res: Response) => {
    res.json({
      totalUsersCount: userStore.count(),
      catalogCount: catalogStore.getSnapshot().items.length,
      telegramSynced: catalogStore.telegramSynced,
      lastTelegramError: catalogStore.lastTelegramError,
    });
  });

  // ── Telegram Backend Management & Media Upload Routes (Admin) ───────────────
  app.get('/api/admin/tg/status', requireAdminSession, async (_req: Request, res: Response) => {
    try {
      const resp = await tgFetch('/shared/status', { signal: AbortSignal.timeout(8000) });
      const data = (await resp.json()) as Record<string, unknown>;
      res.status(resp.status).json({
        ...data,
        backendReachable: true,
        telegramBackendUrl: TELEGRAM_BACKEND_URL,
        catalogSynced: catalogStore.telegramSynced,
        lastTelegramError: catalogStore.lastTelegramError,
        totalUsersCount: userStore.count(),
      });
    } catch (err) {
      res.json({
        backendReachable: false,
        configured: false,
        connected: false,
        telegramBackendUrl: TELEGRAM_BACKEND_URL,
        catalogSynced: false,
        lastTelegramError: err instanceof Error ? err.message : 'Telegram backend unreachable',
        totalUsersCount: userStore.count(),
      });
    }
  });

  app.post('/api/admin/tg/auth/send-code', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const resp = await tgFetch('/shared/auth/send-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      });
      const data = await resp.json();
      res.status(resp.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Telegram backend unreachable' });
    }
  });

  app.post('/api/admin/tg/auth/verify-code', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const resp = await tgFetch('/shared/auth/verify-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      });
      const data = (await resp.json()) as { success?: boolean; needs_password?: boolean };
      if (resp.ok && data.success && !data.needs_password) {
        void syncAllFromTelegram();
      }
      res.status(resp.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Telegram backend unreachable' });
    }
  });

  app.post('/api/admin/tg/auth/verify-2fa', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const resp = await tgFetch('/shared/auth/verify-2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      });
      const data = (await resp.json()) as { success?: boolean };
      if (resp.ok && data.success) {
        void syncAllFromTelegram();
      }
      res.status(resp.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Telegram backend unreachable' });
    }
  });

  app.post('/api/admin/tg/auth/set-session', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const resp = await tgFetch('/shared/auth/set-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      });
      const data = await resp.json();
      if (resp.ok) {
        void syncAllFromTelegram();
      }
      res.status(resp.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Telegram backend unreachable' });
    }
  });

  app.get('/api/admin/tg/dialogs', requireAdminSession, async (_req: Request, res: Response) => {
    try {
      const resp = await tgFetch('/shared/dialogs', { signal: AbortSignal.timeout(15000) });
      const data = await resp.json();
      res.status(resp.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Telegram backend unreachable' });
    }
  });

  app.post('/api/admin/tg/target', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const resp = await tgFetch('/shared/config/target', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      });
      const data = await resp.json();
      if (resp.ok) {
        await catalogStore.pushToTelegramNow();
        await userStore.syncFromTelegram();
      }
      res.status(resp.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Telegram backend unreachable' });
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

  // Chunked video upload proxy -> Telegram backend (supports up to 2GB+ files)
  app.post('/api/admin/tg/upload/init', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { filename, totalSize, totalChunks, mimeType } = req.body as {
        filename?: string;
        totalSize?: number;
        totalChunks?: number;
        mimeType?: string;
      };
      const form = new FormData();
      form.append('filename', String(filename || 'video.mp4'));
      form.append('total_size', String(Number(totalSize) || 0));
      form.append('total_chunks', String(Number(totalChunks) || 1));
      form.append('mime_type', String(mimeType || 'video/mp4'));
      const resp = await tgFetch('/shared/upload/init', { method: 'POST', body: form });
      const data = await resp.json();
      res.status(resp.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Upload init failed' });
    }
  });

  app.post(
    '/api/admin/tg/upload/chunk',
    verifyCsrfOrigin,
    requireAdminSession,
    express.raw({ type: 'application/octet-stream', limit: '8mb' }),
    async (req: Request, res: Response) => {
      try {
        const uploadId = String(req.query.upload_id || '');
        const chunkIndex = String(req.query.chunk_index || '0');
        const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
        if (!uploadId || bodyBuf.length === 0) {
          res.status(400).json({ error: 'Missing upload_id or chunk bytes.' });
          return;
        }
        const form = new FormData();
        form.append('upload_id', uploadId);
        form.append('chunk_index', chunkIndex);
        form.append('chunk_data', new Blob([new Uint8Array(bodyBuf)]), `chunk_${chunkIndex}.bin`);
        const resp = await tgFetch('/shared/upload/chunk', { method: 'POST', body: form });
        const data = await resp.json();
        res.status(resp.status).json(data);
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Upload chunk failed' });
      }
    },
  );

  app.post('/api/admin/tg/upload/finalize', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    try {
      const { uploadId, caption } = req.body as { uploadId?: string; caption?: string };
      const form = new FormData();
      form.append('upload_id', String(uploadId || ''));
      form.append('caption', String(caption || ''));
      const resp = await tgFetch('/shared/upload/finalize', { method: 'POST', body: form });
      const data = (await resp.json()) as { status?: string; message_id?: number; detail?: string };
      if (!resp.ok) {
        res.status(resp.status).json({ error: data.detail || 'Finalize failed' });
        return;
      }
      res.json({
        ...data,
        streamUrl: data.message_id ? `/api/tg/stream/${data.message_id}` : undefined,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Upload finalize failed' });
    }
  });

  // Public Telegram media stream proxy (supports Range seeking & VLC)
  const handleTelegramMediaStream = async (req: Request, res: Response) => {
    const messageId = req.params.messageId;
    if (!messageId || !/^\d{1,20}$/.test(messageId)) {
      res.status(400).json({ error: 'Invalid Telegram message ID.' });
      return;
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const forwardHeaders: Record<string, string> = {};
      if (typeof req.headers.range === 'string') {
        forwardHeaders.Range = req.headers.range;
      }
      const upstream = await tgFetch(`/shared/media/stream/${encodeURIComponent(messageId)}`, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: forwardHeaders,
        signal: controller.signal,
      });

      res.status(upstream.status);
      const copyHeaders = [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'content-disposition',
        'cache-control',
      ];
      for (const h of copyHeaders) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream);
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.destroy();
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (!controller.signal.aborted && !res.headersSent) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Unable to stream media from Telegram backend.',
        });
      }
    }
  };
  app.get('/api/tg/stream/:messageId', handleTelegramMediaStream);
  app.head('/api/tg/stream/:messageId', handleTelegramMediaStream);

  // Admin Content CRUD (persists to Telegram & broadcasts via SSE to all connected users)
  app.post('/api/admin/contents', verifyCsrfOrigin, requireAdminSession, async (req: AuthenticatedRequest, res: Response) => {
    const validated = validateServerContentPayload(req.body);
    if (validated.error || !validated.data) {
      res.status(400).json({ error: validated.error || 'Invalid content payload.' });
      return;
    }
    const result = await catalogStore.create(validated.data, req.adminEmail || 'admin');
    res.status(201).json(result);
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
    const result = await catalogStore.update(id, validated.data);
    if (!result) {
      res.status(404).json({ error: 'Title not found.' });
      return;
    }
    res.json(result);
  });

  app.patch('/api/admin/contents/:id/featured', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const item = await catalogStore.toggleFeatured(id);
    if (!item) {
      res.status(404).json({ error: 'Title not found.' });
      return;
    }
    res.json({ item });
  });

  app.delete('/api/admin/contents/:id', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    const removed = await catalogStore.remove(id);
    if (!removed) {
      res.status(404).json({ error: 'Title not found.' });
      return;
    }
    res.json({ ok: true });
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

  app.post('/api/admin/upload-thumbnail', verifyCsrfOrigin, requireAdminSession, async (req: Request, res: Response) => {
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

    // Try uploading thumbnail directly to Telegram backend first
    try {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(buffer)], { type: mime }), fileName);
      form.append('caption', `SV_THUMB:${fileName}`);
      const tgResp = await tgFetch('/shared/media/upload', {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(15000),
      });
      if (tgResp.ok) {
        const tgData = (await tgResp.json()) as { message_id?: number };
        if (tgData.message_id) {
          res.json({ thumbnailUrl: `/api/tg/stream/${tgData.message_id}`, storedIn: 'telegram' });
          return;
        }
      }
    } catch {
      // Fall back to local disk upload if Telegram isn't linked yet
    }

    const targetPath = path.resolve(uploadsDir, fileName);
    if (!targetPath.startsWith(uploadsDir + path.sep)) {
      res.status(400).json({ error: 'Invalid file destination.' });
      return;
    }

    fs.writeFileSync(targetPath, buffer);
    res.json({ thumbnailUrl: `/uploads/${fileName}`, storedIn: 'local' });
  });

  // Scalable O(1) view counter with debounced persistence + throttled broadcast
  app.post('/api/view/:id', (req: Request, res: Response) => {
    const id = req.params.id;
    if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      res.status(400).json({ error: 'Invalid content ID.' });
      return;
    }
    catalogStore.recordView(id);
    res.json({ ok: true, id });
  });

  const streamProbeCache = new Map<
    string,
    { payload: Record<string, unknown>; expiresAt: number }
  >();

  async function resolveContentStreamUrl(contentId: string, episodeId?: string): Promise<string | null> {
    const cleanEp = episodeId && /^[a-zA-Z0-9_-]{1,128}$/.test(episodeId) ? episodeId : undefined;
    const fromStore = catalogStore.getById(contentId);
    if (!fromStore) return null;
    if (cleanEp && fromStore.seasons) {
      for (const s of fromStore.seasons) {
        const found = s.episodes.find((e) => e.id === cleanEp);
        if (found?.streamUrl) return found.streamUrl;
      }
    }
    return fromStore.streamUrl || null;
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

    if (isHls) {
      return { finalUrl, kind: 'hls', contentType };
    }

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

  // Probe stream URL safely on the server to extract/resolve direct MP4/HLS streams for both in-browser playback and VLC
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
    const epSuffix = epId ? `?ep=${encodeURIComponent(epId)}` : '';

    const streamUrl = await resolveContentStreamUrl(id, epId);
    if (!streamUrl) {
      res.status(404).json({ error: 'Stream not found.' });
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

    if (isTelegramStreamPath(streamUrl)) {
      sendProbeResult({
        kind: 'video',
        directUrl: streamUrl,
        proxyUrl: streamUrl,
      });
      return;
    }

    const knownEmbed = detectKnownEmbedUrl(streamUrl);
    if (knownEmbed) {
      sendProbeResult({ kind: 'embed', embedUrl: knownEmbed, directUrl: streamUrl });
      return;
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
        headers: { Range: 'bytes=0-16383' },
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
        res.json({
          kind: 'hls',
          directUrl: finalUrl,
          proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}`,
        });
        return;
      }

      if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
        const text = await readHtmlBody(response);
        let extractedMedia = extractDirectMediaFromHtml(text, finalUrl);

        // If no direct media in outer HTML, inspect 1 nested iframe page safely
        if (!extractedMedia) {
          const nestedIframe = extractNestedIframeFromHtml(text, finalUrl);
          if (nestedIframe) {
            const nestedEmbed = detectKnownEmbedUrl(nestedIframe);
            if (nestedEmbed) {
              res.json({ kind: 'embed', embedUrl: nestedEmbed, directUrl: nestedIframe });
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
          // Resolve any 302 redirect (e.g. fastbytes.xyz -> CDN .mp4) so browser & VLC get the true direct stream URL
          let resolvedUrl = extractedMedia;
          let resolvedKind: 'hls' | 'video' = /\.m3u8(\?.*)?$/i.test(extractedMedia) ? 'hls' : 'video';
          try {
            const resolved = await resolveFinalMediaUrl(extractedMedia);
            if (resolved.kind !== 'html') {
              resolvedUrl = resolved.finalUrl;
              resolvedKind = resolved.kind;
            }
          } catch {
            // Keep extractedMedia if redirect probe fails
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

        const blocksIframe =
          xFrame.includes('deny') ||
          xFrame.includes('sameorigin') ||
          /frame-ancestors\s+'none'|frame-ancestors\s+'self'/i.test(csp);

        if (!blocksIframe && finalUrl.startsWith('https://')) {
          sendProbeResult({ kind: 'embed', embedUrl: finalUrl, directUrl: finalUrl }, 60_000);
          return;
        }

        res.json({ kind: 'webpage', pageUrl: finalUrl, directUrl: finalUrl });
        return;
      }

      // Read first chunk briefly to detect extensionless M3U8 playlists
      let firstChunk = '';
      if (response.body) {
        const reader = response.body.getReader();
        const { value } = await reader.read();
        if (value) {
          firstChunk = new TextDecoder().decode(value.slice(0, 256));
        }
        await reader.cancel().catch(() => undefined);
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
      });
    } catch {
      res.json({
        kind: 'video',
        directUrl: streamUrl,
        proxyUrl: `/api/stream-proxy/${encodeURIComponent(id)}${epSuffix}`,
      });
    }
  });

  // SSRF-safe HTTP Range & HLS manifest stream proxy (clamps open-ended Range chunks to stay under Cloud Run 32MB limit)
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
      targetUrl = await resolveContentStreamUrl(id, epId);
    }

    if (!targetUrl) {
      res.status(404).json({ error: 'Stream not found.' });
      return;
    }

    if (isTelegramStreamPath(targetUrl)) {
      const msgMatch = /^\/api\/tg\/stream\/(\d+)/.exec(targetUrl.trim());
      if (msgMatch) {
        req.params.messageId = msgMatch[1];
        await handleTelegramMediaStream(req, res);
        return;
      }
    }

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    try {
      const forwardHeaders: Record<string, string> = {};
      const MAX_PROXY_CHUNK_BYTES = 12 * 1024 * 1024; // 12 MB keeps responses well below Cloud Run's 32 MB limit
      if (typeof req.headers.range === 'string') {
        const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(req.headers.range.trim());
        if (rangeMatch) {
          const start = Number(rangeMatch[1]);
          const rawEnd = rangeMatch[2] ? Number(rangeMatch[2]) : null;
          if (Number.isFinite(start)) {
            const cappedEnd =
              rawEnd !== null && Number.isFinite(rawEnd) && rawEnd >= start
                ? Math.min(rawEnd, start + MAX_PROXY_CHUNK_BYTES - 1)
                : start + MAX_PROXY_CHUNK_BYTES - 1;
            forwardHeaders.Range = `bytes=${start}-${cappedEnd}`;
          }
        }
      }

      const { response, finalUrl } = await fetchWithSafeRedirects(targetUrl, {
        method: 'GET',
        headers: forwardHeaders,
        signal: controller.signal,
      });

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

      // Forward video/audio binary headers cleanly
      res.status(response.status);
      let outType = response.headers.get('content-type') || 'video/mp4';
      if (outType.includes('application/octet-stream')) {
        if (/\.webm(\?.*)?$/i.test(finalUrl)) outType = 'video/webm';
        else if (/\.mkv(\?.*)?$/i.test(finalUrl)) outType = 'video/x-matroska';
        else if (/\.ts(\?.*)?$/i.test(finalUrl)) outType = 'video/mp2t';
        else outType = 'video/mp4';
      }
      res.setHeader('Content-Type', outType);

      const contentLength = response.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = response.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      res.setHeader('Accept-Ranges', response.headers.get('accept-ranges') || 'bytes');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cache-Control', 'private, max-age=300');

      if (!response.body) {
        res.end();
        return;
      }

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

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`StreamVault server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start StreamVault server:', err);
  process.exit(1);
});

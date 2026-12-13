import crypto from 'node:crypto';
import {
  inferLanguageFromUrl,
  inferPrintTypeFromTextOrUrl,
  inferQualityFromTextOrUrl,
  type PrintType,
  type StreamQuality,
} from './communityMetadata.js';

export interface ParsedTorrentInfo {
  infoHash: string;
  magnetUri: string;
  name: string;
  videoFileName: string;
  sizeBytes?: number;
  trackers: string[];
  title: string;
  year?: number;
  language?: string | null;
  quality?: StreamQuality | null;
  printType?: PrintType | 'unknown';
  printLabel?: string | null;
}

const VIDEO_EXT_RE = /\.(mkv|mp4|webm|avi|mov|m4v|ts|m2ts)$/i;

function base32ToHex(base32: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32.toUpperCase()) {
    const val = alphabet.indexOf(ch);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex.slice(0, 40).toLowerCase();
}

export function extractReleaseDetailsFromName(
  rawName: string,
  sizeBytes?: number,
): {
  title: string;
  year?: number;
  language?: string | null;
  quality?: StreamQuality | null;
  printType?: PrintType | 'unknown';
  printLabel?: string | null;
  sizeBytes?: number;
} {
  let cleaned = rawName.trim();
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw string
  }

  const quality = inferQualityFromTextOrUrl(cleaned);
  const printInfo = inferPrintTypeFromTextOrUrl(cleaned);
  const language = inferLanguageFromUrl(cleaned);

  // Extract size from name if xl= bytes wasn't supplied
  let resolvedSize = sizeBytes;
  if (!resolvedSize) {
    const sm = /(\d+(?:\.\d+)?)\s*(gb|mb|tb)\b/i.exec(cleaned);
    if (sm) {
      const n = Number(sm[1]);
      const u = sm[2].toLowerCase();
      if (Number.isFinite(n) && n > 0) {
        resolvedSize = u === 'tb' ? Math.round(n * 1e12) : u === 'gb' ? Math.round(n * 1e9) : Math.round(n * 1e6);
      }
    }
  }

  // Strip common tracker/site prefixes (e.g. "www.1TamilMV.de - ", "[TamilRockers] ")
  let work = cleaned
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/^(\s*(?:www\.)?[a-z0-9-]+\.[a-z]{2,8}\s*[-–|:]+\s*)/i, '')
    .replace(/^(\s*\[[^\]]{2,40}\]\s*[-–|:]?\s*)/, '')
    .trim();

  // Locate release year e.g. "(2026)" or ".2026." or " 2026 "
  let year: number | undefined;
  const parenYear = /\((19\d{2}|20\d{2})\)/.exec(work);
  const bareYear = /(?:^|[\s._\-[])(19\d{2}|20\d{2})(?=[\s._\-\]]|$)/.exec(work);
  const yearMatch = parenYear || bareYear;
  if (yearMatch) {
    year = Number(yearMatch[1]);
    work = work.slice(0, yearMatch.index).trim();
  } else {
    // Strip trailing tech/codec tags if no explicit year
    work = work
      .replace(
        /\b(tamil|telugu|hindi|malayalam|kannada|english|multi|dual|hdrip|web-?dl|webrip|bluray|dvdrip|2160p|1080p|720p|480p|360p|x264|x265|hevc|avc|aac|dd\+?|esub)\b.*$/i,
        '',
      )
      .trim();
  }

  work = work.replace(/[-–_:]+$/, '').trim();
  // Preserve compact initialisms like "O.M" or "R.R.R", replace dot-separators otherwise
  if (work.includes('.') && !work.includes(' ') && !/^[A-Za-z](\.[A-Za-z]){1,4}$/.test(work)) {
    work = work.replace(/\.+/g, ' ').trim();
  }
  work = work.replace(/_+/g, ' ').replace(/\s{2,}/g, ' ').trim();

  return {
    title: work || cleaned.slice(0, 80),
    year,
    language,
    quality,
    printType: printInfo.printType,
    printLabel: printInfo.label,
    sizeBytes: resolvedSize,
  };
}

export function parseMagnetUri(rawMagnet: string): ParsedTorrentInfo | null {
  const trimmed = rawMagnet.trim();
  if (!/^magnet:\?/i.test(trimmed)) return null;

  let query = '';
  try {
    const idx = trimmed.indexOf('?');
    query = idx >= 0 ? trimmed.slice(idx + 1) : '';
  } catch {
    return null;
  }

  const params = new URLSearchParams(query);
  const xts = params.getAll('xt');
  let infoHash = '';
  for (const xt of xts) {
    const m = /^urn:btih:([a-fA-F0-9]{40}|[A-Z2-7]{32})$/i.exec(xt.trim());
    if (m) {
      infoHash = m[1].length === 32 ? base32ToHex(m[1]) : m[1].toLowerCase();
      break;
    }
  }
  if (!infoHash) return null;

  const dn = (params.get('dn') || '').trim() || `Torrent-${infoHash.slice(0, 8)}`;
  const xlNum = Number(params.get('xl') || '');
  const sizeBytes = Number.isFinite(xlNum) && xlNum > 0 ? xlNum : undefined;
  const trackers = params.getAll('tr').filter(Boolean).slice(0, 15);
  const meta = extractReleaseDetailsFromName(dn, sizeBytes);

  return {
    infoHash,
    magnetUri: trimmed,
    name: dn,
    videoFileName: dn,
    sizeBytes: meta.sizeBytes,
    trackers,
    title: meta.title,
    year: meta.year,
    language: meta.language,
    quality: meta.quality,
    printType: meta.printType,
    printLabel: meta.printLabel,
  };
}

interface BencodeDecodeResult {
  value: unknown;
  next: number;
  infoStart?: number;
  infoEnd?: number;
}

function decodeBencodeAt(
  buf: Buffer,
  offset: number,
  depth = 0,
): BencodeDecodeResult {
  if (depth > 32 || offset >= buf.length) {
    throw new Error('Malformed bencode payload');
  }
  const ch = buf[offset];
  // Integer: i<num>e
  if (ch === 0x69) {
    const end = buf.indexOf(0x65, offset + 1);
    if (end === -1) throw new Error('Invalid bencode integer');
    const num = Number(buf.subarray(offset + 1, end).toString('ascii'));
    return { value: num, next: end + 1 };
  }
  // List: l...e
  if (ch === 0x6c) {
    const arr: unknown[] = [];
    let pos = offset + 1;
    while (pos < buf.length && buf[pos] !== 0x65) {
      const item = decodeBencodeAt(buf, pos, depth + 1);
      arr.push(item.value);
      pos = item.next;
    }
    if (pos >= buf.length || buf[pos] !== 0x65) throw new Error('Unterminated bencode list');
    return { value: arr, next: pos + 1 };
  }
  // Dict: d...e
  if (ch === 0x64) {
    const obj: Record<string, unknown> = {};
    let pos = offset + 1;
    let infoStart: number | undefined;
    let infoEnd: number | undefined;
    while (pos < buf.length && buf[pos] !== 0x65) {
      const keyRes = decodeBencodeAt(buf, pos, depth + 1);
      const keyStr = Buffer.isBuffer(keyRes.value)
        ? keyRes.value.toString('utf8')
        : String(keyRes.value);
      const valStart = keyRes.next;
      const valRes = decodeBencodeAt(buf, valStart, depth + 1);
      if (depth === 0 && keyStr === 'info') {
        infoStart = valStart;
        infoEnd = valRes.next;
      }
      if (valRes.infoStart !== undefined) infoStart = valRes.infoStart;
      if (valRes.infoEnd !== undefined) infoEnd = valRes.infoEnd;
      obj[keyStr] = valRes.value;
      pos = valRes.next;
    }
    if (pos >= buf.length || buf[pos] !== 0x65) throw new Error('Unterminated bencode dict');
    return { value: obj, next: pos + 1, infoStart, infoEnd };
  }
  // Byte string: <len>:<bytes>
  if (ch >= 0x30 && ch <= 0x39) {
    const colon = buf.indexOf(0x3a, offset);
    if (colon === -1) throw new Error('Invalid bencode string length');
    const len = Number(buf.subarray(offset, colon).toString('ascii'));
    if (!Number.isInteger(len) || len < 0 || colon + 1 + len > buf.length) {
      throw new Error('Bencode string out of bounds');
    }
    return {
      value: buf.subarray(colon + 1, colon + 1 + len),
      next: colon + 1 + len,
    };
  }
  throw new Error('Invalid bencode token');
}

function asUtf8(v: unknown): string {
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  return typeof v === 'string' ? v : '';
}

export function parseTorrentBuffer(buf: Buffer): ParsedTorrentInfo {
  if (!Buffer.isBuffer(buf) || buf.length < 16 || buf[0] !== 0x64) {
    throw new Error('File is not a valid .torrent binary.');
  }
  const decoded = decodeBencodeAt(buf, 0, 0);
  if (decoded.infoStart === undefined || decoded.infoEnd === undefined) {
    throw new Error('Missing torrent info dictionary.');
  }
  const root = decoded.value as Record<string, unknown>;
  const info = root.info as Record<string, unknown> | undefined;
  if (!info || typeof info !== 'object') {
    throw new Error('Missing torrent metadata.');
  }

  const infoHash = crypto
    .createHash('sha1')
    .update(buf.subarray(decoded.infoStart, decoded.infoEnd))
    .digest('hex')
    .toLowerCase();

  const rootName = asUtf8(info['name.utf-8']) || asUtf8(info.name) || `Torrent-${infoHash.slice(0, 8)}`;

  let totalBytes = typeof info.length === 'number' ? info.length : 0;
  let largestVideoName = rootName;
  let largestVideoSize = 0;

  if (Array.isArray(info.files)) {
    totalBytes = 0;
    for (const rawFile of info.files) {
      if (!rawFile || typeof rawFile !== 'object') continue;
      const f = rawFile as { length?: unknown; path?: unknown; 'path.utf-8'?: unknown };
      const fSize = typeof f.length === 'number' ? f.length : 0;
      totalBytes += fSize;
      const pathPartsRaw = Array.isArray(f['path.utf-8'])
        ? f['path.utf-8']
        : Array.isArray(f.path)
          ? f.path
          : [];
      const fileName = pathPartsRaw.map(asUtf8).filter(Boolean).join('/') || '';
      if (VIDEO_EXT_RE.test(fileName) && fSize >= largestVideoSize) {
        largestVideoSize = fSize;
        largestVideoName = fileName.split('/').pop() || fileName;
      }
    }
  }

  const trackers: string[] = [];
  const primaryAnnounce = asUtf8(root.announce);
  if (primaryAnnounce) trackers.push(primaryAnnounce);
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (!Array.isArray(tier)) continue;
      for (const tr of tier) {
        const s = asUtf8(tr);
        if (s && !trackers.includes(s)) trackers.push(s);
        if (trackers.length >= 12) break;
      }
      if (trackers.length >= 12) break;
    }
  }

  const trParams = trackers.map((tr) => `&tr=${encodeURIComponent(tr)}`).join('');
  const xlParam = totalBytes > 0 ? `&xl=${totalBytes}` : '';
  const magnetUri = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(rootName)}${xlParam}${trParams}`;

  const bestNameForMeta =
    largestVideoName && largestVideoName !== rootName ? `${rootName} ${largestVideoName}` : rootName;
  const meta = extractReleaseDetailsFromName(bestNameForMeta, totalBytes || undefined);

  return {
    infoHash,
    magnetUri,
    name: rootName,
    videoFileName: largestVideoName || rootName,
    sizeBytes: meta.sizeBytes,
    trackers,
    title: meta.title,
    year: meta.year,
    language: meta.language,
    quality: meta.quality,
    printType: meta.printType,
    printLabel: meta.printLabel,
  };
}

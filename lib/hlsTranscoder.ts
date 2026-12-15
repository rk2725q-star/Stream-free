import { ChildProcess, execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export interface ProbedAudioTrack {
  streamIndex: number;
  audioPos: number;
  codec: string;
  channels: number;
  language: string;
  label: string;
  isDefault: boolean;
}

export interface ProbedSubtitleTrack {
  streamIndex: number;
  subPos: number;
  codec: string;
  language: string;
  label: string;
  isText: boolean;
}

export interface MediaProbeSummary {
  durationSec: number;
  formatName: string;
  videoCodec: string;
  pixFmt: string;
  width: number;
  height: number;
  videoBitrate: number;
  audioTracks: ProbedAudioTrack[];
  subtitleTracks: ProbedSubtitleTrack[];
  ffmpegAvailable: boolean;
}

export interface MediaBinaries {
  ffmpegPath: string | null;
  ffprobePath: string | null;
}

const TEXT_SUBTITLE_CODECS = new Set([
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text',
  'ttml',
]);

const LANGUAGE_NAME_MAP: Record<string, { iso2: string; name: string }> = {
  tam: { iso2: 'ta', name: 'Tamil' },
  ta: { iso2: 'ta', name: 'Tamil' },
  tamil: { iso2: 'ta', name: 'Tamil' },
  tel: { iso2: 'te', name: 'Telugu' },
  te: { iso2: 'te', name: 'Telugu' },
  telugu: { iso2: 'te', name: 'Telugu' },
  hin: { iso2: 'hi', name: 'Hindi' },
  hi: { iso2: 'hi', name: 'Hindi' },
  hindi: { iso2: 'hi', name: 'Hindi' },
  mal: { iso2: 'ml', name: 'Malayalam' },
  ml: { iso2: 'ml', name: 'Malayalam' },
  malayalam: { iso2: 'ml', name: 'Malayalam' },
  kan: { iso2: 'kn', name: 'Kannada' },
  kn: { iso2: 'kn', name: 'Kannada' },
  kannada: { iso2: 'kn', name: 'Kannada' },
  eng: { iso2: 'en', name: 'English' },
  en: { iso2: 'en', name: 'English' },
  english: { iso2: 'en', name: 'English' },
  mar: { iso2: 'mr', name: 'Marathi' },
  mr: { iso2: 'mr', name: 'Marathi' },
  ben: { iso2: 'bn', name: 'Bengali' },
  bn: { iso2: 'bn', name: 'Bengali' },
  pan: { iso2: 'pa', name: 'Punjabi' },
  pa: { iso2: 'pa', name: 'Punjabi' },
  kor: { iso2: 'ko', name: 'Korean' },
  ko: { iso2: 'ko', name: 'Korean' },
  jpn: { iso2: 'ja', name: 'Japanese' },
  ja: { iso2: 'ja', name: 'Japanese' },
  spa: { iso2: 'es', name: 'Spanish' },
  es: { iso2: 'es', name: 'Spanish' },
  fre: { iso2: 'fr', name: 'French' },
  fra: { iso2: 'fr', name: 'French' },
  fr: { iso2: 'fr', name: 'French' },
  ger: { iso2: 'de', name: 'German' },
  deu: { iso2: 'de', name: 'German' },
  de: { iso2: 'de', name: 'German' },
  ita: { iso2: 'it', name: 'Italian' },
  it: { iso2: 'it', name: 'Italian' },
  rus: { iso2: 'ru', name: 'Russian' },
  ru: { iso2: 'ru', name: 'Russian' },
  ara: { iso2: 'ar', name: 'Arabic' },
  ar: { iso2: 'ar', name: 'Arabic' },
  chi: { iso2: 'zh', name: 'Chinese' },
  zho: { iso2: 'zh', name: 'Chinese' },
  zh: { iso2: 'zh', name: 'Chinese' },
  und: { iso2: 'und', name: 'Original' },
};

function formatLanguageMeta(rawLang?: string, rawTitle?: string, fallbackIdx = 0): { iso2: string; name: string } {
  const key = (rawLang || '').trim().toLowerCase();
  const mapped = LANGUAGE_NAME_MAP[key];
  const titleClean = (rawTitle || '').trim();
  if (mapped && mapped.iso2 !== 'und') {
    return {
      iso2: mapped.iso2,
      name: titleClean && !titleClean.toLowerCase().includes(mapped.name.toLowerCase()) ? `${mapped.name} (${titleClean})` : mapped.name,
    };
  }
  if (titleClean) {
    return { iso2: key && key.length >= 2 ? key.slice(0, 2) : 'und', name: titleClean };
  }
  return { iso2: 'und', name: `Track ${fallbackIdx + 1}` };
}

function formatAudioCodecShort(codec: string, channels: number): string {
  const c = (codec || '').toLowerCase();
  let codecLabel = c.toUpperCase();
  if (c === 'eac3') codecLabel = 'DD+';
  else if (c === 'ac3') codecLabel = 'DD';
  else if (c === 'dts' || c === 'dca') codecLabel = 'DTS';
  else if (c === 'truehd') codecLabel = 'TrueHD';
  else if (c === 'aac') codecLabel = 'AAC';
  else if (c === 'opus') codecLabel = 'Opus';
  else if (c === 'vorbis') codecLabel = 'Vorbis';
  else if (c === 'flac') codecLabel = 'FLAC';
  else if (c === 'mp3') codecLabel = 'MP3';

  const chLabel = channels === 6 ? '5.1' : channels === 8 ? '7.1' : channels === 2 ? '2.0' : channels > 0 ? `${channels}ch` : '';
  return [codecLabel, chLabel].filter(Boolean).join(' ');
}

function escapePlaylistAttr(val: string): string {
  return String(val || '').replace(/["\r\n]/g, '');
}

let cachedBins: { checkedAt: number; bins: MediaBinaries } | null = null;

function findExecutableInDir(rootDir: string, exeName: string, maxDepth = 4): string | null {
  if (!rootDir || !fs.existsSync(rootDir) || maxDepth < 0) return null;
  const direct = path.join(rootDir, exeName);
  if (fs.existsSync(direct)) return direct;
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory()) {
        const hit = findExecutableInDir(path.join(rootDir, ent.name), exeName, maxDepth - 1);
        if (hit) return hit;
      }
    }
  } catch {
    // Ignore permission errors
  }
  return null;
}

function resolveBinary(envKey: string, binNames: string[], optionalPkg?: string): string | null {
  const fromEnv = (process.env[envKey] || '').trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const pathEnv = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEnv) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const winCandidates = [
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      'C:\\ffmpeg\\bin',
      'C:\\Program Files\\ffmpeg\\bin',
    ];
    for (const dir of winCandidates) {
      for (const name of binNames) {
        const candidate = path.join(dir, name);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    const wingetPkgDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(wingetPkgDir)) {
      try {
        for (const entry of fs.readdirSync(wingetPkgDir)) {
          if (/ffmpeg/i.test(entry)) {
            for (const name of binNames) {
              const found = findExecutableInDir(path.join(wingetPkgDir, entry), name, 3);
              if (found) return found;
            }
          }
        }
      } catch {
        // Ignore
      }
    }
  } else {
    for (const dir of ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
      for (const name of binNames) {
        const candidate = path.join(dir, name);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }

  if (optionalPkg) {
    try {
      const mod = require(optionalPkg) as string | { path?: string };
      const binPath = typeof mod === 'string' ? mod : mod?.path;
      if (binPath && fs.existsSync(binPath)) return binPath;
    } catch {
      // Optional package not installed
    }
  }

  return null;
}

export function getMediaBinaries(forceRefresh = false): MediaBinaries {
  const now = Date.now();
  if (!forceRefresh && cachedBins) {
    // Re-check periodically only when binaries weren't found yet
    if ((cachedBins.bins.ffmpegPath && cachedBins.bins.ffprobePath) || now - cachedBins.checkedAt < 10_000) {
      return cachedBins.bins;
    }
  }
  const exeSuffix = process.platform === 'win32' ? '.exe' : '';
  const ffmpegPath = resolveBinary('FFMPEG_PATH', [`ffmpeg${exeSuffix}`], 'ffmpeg-static');
  let ffprobePath = resolveBinary('FFPROBE_PATH', [`ffprobe${exeSuffix}`], 'ffprobe-static');
  if (!ffprobePath && ffmpegPath) {
    const sibling = path.join(path.dirname(ffmpegPath), `ffprobe${exeSuffix}`);
    if (fs.existsSync(sibling)) ffprobePath = sibling;
  }

  const bins = { ffmpegPath, ffprobePath };
  cachedBins = { checkedAt: now, bins };
  return bins;
}

const probeCache = new Map<string, { expiresAt: number; summary: MediaProbeSummary }>();

export async function probeMediaUrl(inputUrl: string, cacheKey?: string): Promise<MediaProbeSummary> {
  const effectiveKey = cacheKey || inputUrl;
  const cached = probeCache.get(effectiveKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.summary;
  }

  const { ffmpegPath, ffprobePath } = getMediaBinaries();
  if (!ffmpegPath || !ffprobePath) {
    throw new Error('FFmpeg / FFprobe binaries are not installed on this server runtime.');
  }

  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      '-analyzeduration',
      '2500000',
      '-probesize',
      '3000000',
      inputUrl,
    ],
    { timeout: 25_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
  );

  const raw = JSON.parse(stdout || '{}') as {
    format?: { duration?: string; format_name?: string; bit_rate?: string };
    streams?: Array<{
      index: number;
      codec_type?: string;
      codec_name?: string;
      pix_fmt?: string;
      width?: number;
      height?: number;
      bit_rate?: string;
      channels?: number;
      disposition?: { default?: number };
      tags?: { language?: string; title?: string };
    }>;
  };

  const streams = Array.isArray(raw.streams) ? raw.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video' && s.codec_name !== 'mjpeg' && s.codec_name !== 'png') ||
    streams.find((s) => s.codec_type === 'video');

  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const subtitleStreams = streams.filter((s) => s.codec_type === 'subtitle');

  const audioTracks: ProbedAudioTrack[] = audioStreams.map((s, idx) => {
    const langMeta = formatLanguageMeta(s.tags?.language, s.tags?.title, idx);
    const codec = (s.codec_name || 'aac').toLowerCase();
    const channels = Number(s.channels || 2);
    const codecTag = formatAudioCodecShort(codec, channels);
    return {
      streamIndex: s.index,
      audioPos: idx,
      codec,
      channels,
      language: langMeta.iso2,
      label: codecTag ? `${langMeta.name} (${codecTag})` : langMeta.name,
      isDefault: Boolean(s.disposition?.default) || idx === 0,
    };
  });

  const subtitleTracks: ProbedSubtitleTrack[] = subtitleStreams
    .map((s, idx) => {
      const codec = (s.codec_name || '').toLowerCase();
      const langMeta = formatLanguageMeta(s.tags?.language, s.tags?.title, idx);
      return {
        streamIndex: s.index,
        subPos: idx,
        codec,
        language: langMeta.iso2,
        label: langMeta.name === `Track ${idx + 1}` ? `Subtitle ${idx + 1}` : langMeta.name,
        isText: TEXT_SUBTITLE_CODECS.has(codec),
      };
    })
    .filter((s) => s.isText);

  const durationSec = Number(raw.format?.duration || 0) || 0;
  const summary: MediaProbeSummary = {
    durationSec,
    formatName: String(raw.format?.format_name || ''),
    videoCodec: String(videoStream?.codec_name || 'h264').toLowerCase(),
    pixFmt: String(videoStream?.pix_fmt || '').toLowerCase(),
    width: Number(videoStream?.width || 0),
    height: Number(videoStream?.height || 0),
    videoBitrate: Number(videoStream?.bit_rate || raw.format?.bit_rate || 0) || 0,
    audioTracks,
    subtitleTracks,
    ffmpegAvailable: true,
  };

  if (probeCache.size > 100) probeCache.clear();
  probeCache.set(effectiveKey, { expiresAt: Date.now() + 10 * 60_000, summary });
  return summary;
}

export interface HlsSession {
  id: string;
  sourceKey: string;
  inputUrl: string;
  dir: string;
  probe: MediaProbeSummary;
  useFmp4: boolean;
  copyVideo: boolean;
  seekSec: number;
  lastAccessMs: number;
  proc: ChildProcess | null;
  exited: boolean;
  exitError: string | null;
  stderrTail: string;
}

export class HlsTranscodeManager {
  private readonly sessions = new Map<string, HlsSession>();
  private readonly sessionRoot = path.join(os.tmpdir(), 'sv_hls_sessions');
  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  constructor() {
    fs.mkdirSync(this.sessionRoot, { recursive: true });
    this.cleanupTimer = setInterval(() => this.pruneIdleSessions(), 60_000);
    this.cleanupTimer.unref?.();
  }

  public disposeAll(): void {
    clearInterval(this.cleanupTimer);
    for (const id of Array.from(this.sessions.keys())) {
      this.destroySession(id);
    }
  }

  private pruneIdleSessions(): void {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [id, sess] of this.sessions.entries()) {
      if (sess.lastAccessMs < cutoff) {
        this.destroySession(id);
      }
    }
  }

  public destroySession(sessionId: string): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    this.sessions.delete(sessionId);
    if (sess.proc && !sess.proc.killed) {
      try {
        sess.proc.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
    try {
      fs.rmSync(sess.dir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  }

  public getSession(sessionId: string): HlsSession | null {
    const sess = this.sessions.get(sessionId) || null;
    if (sess) sess.lastAccessMs = Date.now();
    return sess;
  }

  public async startOrGetSession(opts: {
    sourceKey: string;
    inputUrl: string;
    allowHevc?: boolean;
    seekSec?: number;
  }): Promise<HlsSession> {
    const { ffmpegPath } = getMediaBinaries();
    if (!ffmpegPath) {
      throw new Error('FFmpeg binary is not installed on this server runtime.');
    }

    const seekSec = Math.max(0, Math.floor(Number(opts.seekSec || 0)));
    const probe = await probeMediaUrl(opts.inputUrl, opts.sourceKey);
    const allowHevc = Boolean(opts.allowHevc);

    // Copy 8-bit H.264 / 8-bit HEVC cleanly; transcode 10/12-bit & legacy codecs to universal 8-bit H.264 yuv420p
    const canCopyH264 = probe.videoCodec === 'h264' && !/10|12/i.test(probe.pixFmt || '');
    const canCopyHevc = probe.videoCodec === 'hevc' && allowHevc && !/10|12/i.test(probe.pixFmt || '');
    const copyVideo = canCopyH264 || canCopyHevc;
    const useFmp4 = canCopyHevc;

    const sessionId = crypto
      .createHash('sha1')
      .update(`${opts.sourceKey}|${useFmp4 ? 'fmp4' : 'ts'}|${copyVideo ? 'copy' : 'h264'}|${seekSec}`)
      .digest('hex')
      .slice(0, 16);

    const existing = this.sessions.get(sessionId);
    if (existing && (!existing.exited || existing.exitError === null)) {
      existing.lastAccessMs = Date.now();
      return existing;
    }
    if (existing) {
      this.destroySession(sessionId);
    }

    const dir = path.join(this.sessionRoot, sessionId);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });

    const audioList = probe.audioTracks.slice(0, 6);
    const subList = probe.subtitleTracks.slice(0, 4);

    const args: string[] = [
      '-hide_banner',
      '-loglevel',
      'warning',
      '-y',
      '-threads',
      '0',
      '-fflags',
      '+genpts+discardcorrupt',
      '-analyzeduration',
      '1500000',
      '-probesize',
      '2500000',
    ];

    if (/^https?:\/\//i.test(opts.inputUrl)) {
      args.push(
        '-seekable',
        '1',
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '2',
        '-rw_timeout',
        '20000000',
      );
    }

    if (seekSec > 0) {
      args.push('-ss', String(seekSec));
    }

    args.push('-i', opts.inputUrl);

    // Single-audio files mux video + AAC directly into one stream (100% compatible across all mobile browsers);
    // multi-audio files split audio tracks into separate #EXT-X-MEDIA renditions for live language switching.
    const muxSingleAudio = audioList.length === 1;
    const varMapParts: string[] = [];
    let outAudioIdx = 0;

    for (const aud of audioList) {
      args.push(
        '-map',
        `0:${aud.streamIndex}`,
        `-c:a:${outAudioIdx}`,
        'aac',
        `-profile:a:${outAudioIdx}`,
        'aac_low',
        `-ar:a:${outAudioIdx}`,
        '48000',
        `-ac:a:${outAudioIdx}`,
        '2',
        `-b:a:${outAudioIdx}`,
        '192k',
      );
      if (!muxSingleAudio) {
        varMapParts.push(`a:${outAudioIdx},agroup:aud`);
      }
      outAudioIdx += 1;
    }

    // Video stream mapping
    args.push('-map', '0:v:0');
    if (copyVideo) {
      args.push('-c:v:0', 'copy');
      if (canCopyHevc) {
        args.push('-tag:v:0', 'hvc1');
      }
    } else {
      args.push(
        '-c:v:0',
        'libx264',
        '-preset',
        'veryfast',
        '-tune',
        'zerolatency',
        '-crf',
        '22',
        '-pix_fmt',
        'yuv420p',
      );
    }

    if (muxSingleAudio) {
      varMapParts.push('v:0,a:0');
    } else if (audioList.length > 1) {
      varMapParts.push('v:0,agroup:aud');
    } else {
      varMapParts.push('v:0');
    }

    args.push(
      '-avoid_negative_ts',
      'make_zero',
      '-max_muxing_queue_size',
      '8192',
      '-f',
      'hls',
      '-hls_time',
      '2',
      '-hls_list_size',
      '0',
      '-hls_playlist_type',
      'event',
      '-hls_flags',
      'independent_segments',
      '-var_stream_map',
      varMapParts.join(' '),
    );

    if (useFmp4) {
      args.push(
        '-hls_segment_type',
        'fmp4',
        '-hls_fmp4_init_filename',
        'init_%v.mp4',
        '-hls_segment_filename',
        path.join(dir, 'seg_%v_%05d.m4s'),
      );
    } else {
      args.push('-hls_segment_filename', path.join(dir, 'seg_%v_%05d.ts'));
    }

    args.push(path.join(dir, 'stream_%v.m3u8'));

    // Extract embedded text subtitles simultaneously into standalone WebVTT files
    subList.forEach((sub, idx) => {
      args.push('-map', `0:${sub.streamIndex}`, '-c:s', 'webvtt', '-f', 'webvtt', path.join(dir, `sub_${idx}.vtt`));
    });

    const proc = spawn(ffmpegPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });

    const sess: HlsSession = {
      id: sessionId,
      sourceKey: opts.sourceKey,
      inputUrl: opts.inputUrl,
      dir,
      probe,
      useFmp4,
      copyVideo,
      seekSec,
      lastAccessMs: Date.now(),
      proc,
      exited: false,
      exitError: null,
      stderrTail: '',
    };

    proc.stderr?.on('data', (chunk: Buffer) => {
      const txt = chunk.toString('utf8');
      sess.stderrTail = (sess.stderrTail + txt).slice(-2000);
    });
    proc.on('exit', (code) => {
      sess.exited = true;
      sess.proc = null;
      if (code !== 0 && code !== null) {
        sess.exitError = sess.stderrTail || `FFmpeg exited with code ${code}`;
      }
    });
    proc.on('error', (err) => {
      sess.exited = true;
      sess.proc = null;
      sess.exitError = err.message;
    });

    this.sessions.set(sessionId, sess);
    await this.waitForFirstSegment(sess);
    return sess;
  }

  private async waitForFirstSegment(sess: HlsSession, timeoutMs = 15_000): Promise<void> {
    const audioCount = sess.probe.audioTracks.slice(0, 6).length;
    const videoVarIndex = audioCount === 1 ? 0 : audioCount;
    const videoPlaylist = path.join(sess.dir, `stream_${videoVarIndex}.m3u8`);
    const ext = sess.useFmp4 ? 'm4s' : 'ts';
    const firstSeg = path.join(sess.dir, `seg_${videoVarIndex}_00000.${ext}`);

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let audioPlaylistsReady = true;
      if (audioCount > 1) {
        for (let a = 0; a < audioCount; a += 1) {
          if (!fs.existsSync(path.join(sess.dir, `stream_${a}.m3u8`))) {
            audioPlaylistsReady = false;
            break;
          }
        }
      }
      if (audioPlaylistsReady && fs.existsSync(videoPlaylist) && fs.existsSync(firstSeg)) {
        // Ensure at least a partial chunk has hit disk
        const st = fs.statSync(firstSeg);
        if (st.size > 0) return;
      }
      if (sess.exited && sess.exitError) {
        throw new Error(sess.exitError);
      }
      if (sess.exited && fs.existsSync(videoPlaylist)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    if (!fs.existsSync(videoPlaylist)) {
      throw new Error(sess.stderrTail || 'Timed out waiting for FFmpeg HLS stream initialization.');
    }
  }

  public buildMasterPlaylist(sess: HlsSession, baseApiPath: string): string {
    const base = baseApiPath.replace(/\/+$/, '');
    const audioList = sess.probe.audioTracks.slice(0, 6);
    const subList = sess.probe.subtitleTracks.slice(0, 4);
    const muxSingleAudio = audioList.length === 1;
    const videoVarIndex = muxSingleAudio ? 0 : audioList.length;

    const lines: string[] = ['#EXTM3U', sess.useFmp4 ? '#EXT-X-VERSION:7' : '#EXT-X-VERSION:4'];

    if (!muxSingleAudio) {
      audioList.forEach((aud, idx) => {
        const def = idx === 0 ? 'YES' : 'NO';
        lines.push(
          `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="${escapePlaylistAttr(aud.label)}",LANGUAGE="${escapePlaylistAttr(aud.language)}",CHANNELS="2",DEFAULT=${def},AUTOSELECT=YES,URI="${base}/stream_${idx}.m3u8"`,
        );
      });
    }

    subList.forEach((sub, idx) => {
      lines.push(
        `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${escapePlaylistAttr(sub.label)}",LANGUAGE="${escapePlaylistAttr(sub.language)}",DEFAULT=NO,AUTOSELECT=YES,URI="${base}/sub_${idx}.m3u8"`,
      );
    });

    const videoCodecAttr = sess.probe.videoCodec === 'hevc' && sess.copyVideo ? 'hvc1.1.6.L93.B0' : 'avc1.640028';
    const codecs = audioList.length > 0 ? `${videoCodecAttr},mp4a.40.2` : videoCodecAttr;
    const bw = Math.max(1_500_000, sess.probe.videoBitrate || 4_000_000);
    const resPart =
      sess.probe.width > 0 && sess.probe.height > 0 ? `,RESOLUTION=${sess.probe.width}x${sess.probe.height}` : '';
    const audPart = !muxSingleAudio && audioList.length > 1 ? ',AUDIO="aud"' : '';
    const subPart = subList.length > 0 ? ',SUBTITLES="subs"' : '';

    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw},CODECS="${codecs}"${resPart}${audPart}${subPart}`);
    lines.push(`${base}/stream_${videoVarIndex}.m3u8`);

    return lines.join('\n') + '\n';
  }

  public buildSubtitlePlaylist(sess: HlsSession, subIdx: number, baseApiPath: string): string {
    const base = baseApiPath.replace(/\/+$/, '');
    const dur = Math.max(10, Math.ceil(sess.probe.durationSec || 7200));
    const lines = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:' + dur,
      '#EXT-X-VERSION:3',
      '#EXT-X-MEDIA-SEQUENCE:0',
      `#EXTINF:${dur}.000,`,
      `${base}/sub_${subIdx}.vtt`,
    ];
    if (sess.exited) {
      lines.push('#EXT-X-ENDLIST');
    }
    return lines.join('\n') + '\n';
  }
}

export const hlsTranscoder = new HlsTranscodeManager();

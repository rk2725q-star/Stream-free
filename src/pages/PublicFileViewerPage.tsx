import React, { useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Infinity as InfinityIcon,
  ShieldCheck,
  Tv,
} from 'lucide-react';
import type { PermanentFileRecord } from './FileSharePage';
import { UniversalMediaPlayer } from '../components/UniversalMediaPlayer';
import { buildVlcLaunchUri, usePlayback } from '../context/PlaybackContext';

interface PublicFileViewerPageProps {
  code: string;
  onNavigate: (path: string) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
}

function detectPreviewKind(mimeType: string, fileName: string): 'video' | 'audio' | 'image' | 'pdf' | 'other' {
  const mime = (mimeType || '').toLowerCase();
  const ext = (fileName || '').toLowerCase();
  if (mime.startsWith('video/') || /\.(mp4|webm|m4v|mov|mkv|avi|ts)$/.test(ext)) return 'video';
  if (mime.startsWith('audio/') || /\.(mp3|m4a|aac|wav|ogg|flac|opus)$/.test(ext)) return 'audio';
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|bmp)$/.test(ext)) return 'image';
  if (mime === 'application/pdf' || /\.pdf$/.test(ext)) return 'pdf';
  return 'other';
}

function isBrowserFriendlyVideo(mimeType: string, fileName: string): boolean {
  const ext = (fileName || '').toLowerCase();
  if (/\.(mkv|avi|ts|flv|wmv)$/.test(ext)) return false;
  const mime = (mimeType || '').toLowerCase();
  return mime.includes('mp4') || mime.includes('webm') || /\.(mp4|webm|m4v)$/.test(ext);
}

export function PublicFileViewerPage({ code, onNavigate }: PublicFileViewerPageProps) {
  const { openExternalPlayerUrl } = usePlayback();
  const [record, setRecord] = useState<PermanentFileRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setErrorMsg('');
      try {
        const res = await fetch(`/api/files/meta/${encodeURIComponent(code)}`, { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok || !data.link) {
          throw new Error(data?.error || 'Permanent file link not found');
        }
        if (!cancelled) setRecord(data.link);
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : 'Unable to load file');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    if (code) {
      void load();
      } else {
        setErrorMsg('Missing file code');
        setLoading(false);
      }
      return () => {
        cancelled = true;
      };
    }, [code]);

  useEffect(() => {
    if (!record || record.torrentStatus !== 'downloading') return;
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch(`/api/files/meta/${encodeURIComponent(code)}`, { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.ok && data.link) {
          setRecord(data.link);
        }
      } catch {
        // Ignore transient poll error
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [code, record]);

  const copyText = async (text: string, key: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      toast.success(`${label} copied`);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      toast.error('Clipboard copy failed');
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#09090b] text-white pt-28 px-4 flex items-center justify-center">
        <div className="text-sm text-zinc-400">Loading permanent file stream...</div>
      </div>
    );
  }

  if (errorMsg || !record) {
    return (
      <div className="min-h-screen bg-[#09090b] text-white pt-28 px-4 flex items-center justify-center">
        <div className="max-w-md w-full rounded-2xl border border-white/10 bg-zinc-950 p-6 text-center space-y-4">
          <AlertCircle className="w-10 h-10 text-red-500 mx-auto" />
          <h1 className="text-lg font-semibold">File Link Unavailable</h1>
          <p className="text-sm text-zinc-400">{errorMsg || 'This file link could not be found.'}</p>
          <button
            type="button"
            onClick={() => onNavigate('/file-links')}
            className="inline-flex items-center gap-2 rounded-lg bg-[#E50914] hover:bg-red-700 px-4 py-2 text-sm font-semibold text-white transition"
          >
            <ArrowLeft className="w-4 h-4" />
            Go to File Links
          </button>
        </div>
      </div>
    );
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const extMatch = (record.fileName || '').match(/\.[a-zA-Z0-9]{1,8}$/);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.bin';
  const cleanSlug =
    (record.fileName || 'file')
      .replace(/\.[a-zA-Z0-9]{1,8}$/, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'file';
  const streamPath = `/api/files/stream/${encodeURIComponent(record.code)}/${cleanSlug}${ext}`;
  const streamUrl = `${origin}${streamPath}`;
  const downloadUrl = `${streamUrl}?download=1`;
  const playlistUrl = `${origin}/api/files/playlist/${encodeURIComponent(record.code)}.m3u`;
  const shareUrl = `${origin}/f/${encodeURIComponent(record.code)}`;
  const streamNoScheme = streamUrl.replace(/^https?:\/\//i, '');
  const streamScheme = streamUrl.startsWith('https://') ? 'https' : 'http';
  const vlcLaunch = streamUrl
    ? buildVlcLaunchUri(streamUrl, record.fileName)
    : { uri: '', altUri: '', chooserUri: '', systemPlayerUri: '' };
  const vlcUri = vlcLaunch.uri || `vlc://${streamUrl}`;
  const androidIntentUri =
    vlcLaunch.systemPlayerUri ||
    vlcLaunch.chooserUri ||
    `intent://${streamNoScheme}#Intent;scheme=${streamScheme};action=android.intent.action.VIEW;type=video/mp4;end`;

  const previewKind = detectPreviewKind(record.mimeType, record.fileName);
  const browserVideoOk = isBrowserFriendlyVideo(record.mimeType, record.fileName);

  return (
    <div className="min-h-screen bg-[#09090b] text-white pt-24 pb-20 px-4 sm:px-6 lg:px-8 overflow-x-hidden">
      <div className="w-full max-w-4xl mx-auto space-y-6 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => onNavigate('/file-links')}
            className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-white transition"
          >
            <ArrowLeft className="w-4 h-4" />
            All File Links
          </button>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
            <InfinityIcon className="w-3.5 h-3.5" />
            Never Expires • HTTP 206 Seekable
          </div>
        </div>

        {/* File Info & Preview Card */}
        <div className="rounded-2xl border border-white/10 bg-zinc-950 overflow-hidden shadow-2xl w-full min-w-0">
          <div className="p-4 sm:p-6 border-b border-white/10 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 min-w-0">
            <div className="space-y-1.5 min-w-0 flex-1">
              <h1 className="text-lg sm:text-2xl font-bold text-white wrap-anywhere">{record.fileName}</h1>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
                <span>{formatBytes(record.sizeBytes)}</span>
                <span>{record.mimeType || 'application/octet-stream'}</span>
                <span>Code: {record.code}</span>
              </div>
            </div>
            <div className="inline-flex items-center gap-1.5 self-start rounded-lg border border-white/10 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 shrink-0">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              Permanent Public URL
            </div>
          </div>

          {/* Media / File Preview Surface */}
          <div className="bg-black">
            {record.torrentStatus === 'downloading' ? (
              <div className="p-8 text-center space-y-3 bg-zinc-950">
                <p className="text-sm font-semibold text-amber-300">
                  Buffering Torrent Stream in Cloud Engine...{' '}
                  {typeof record.torrentProgress === 'number' ? `${Math.round(record.torrentProgress * 100)}%` : ''}
                </p>
                <p className="text-xs text-zinc-400">
                  This page automatically starts playback &amp; enables direct download as soon as the initial video pieces are ready.
                </p>
              </div>
            ) : (
              previewKind === 'video' && (
                <UniversalMediaPlayer
                  fileCode={record.code}
                  fileName={record.fileName}
                  fallbackStreamPath={streamPath}
                  isBrowserFriendlyDirect={browserVideoOk}
                  initialAudioTracks={record.audioTracks}
                  sourceKind={record.sourceKind}
                  torrentStatus={record.torrentStatus}
                  vlcUri={vlcUri}
                  playlistUrl={playlistUrl}
                  tvIntentUri={androidIntentUri}
                  onOpenExternalPlayer={() =>
                    openExternalPlayerUrl(streamUrl, record.fileName, {
                      proxyUrl: playlistUrl,
                    })
                  }
                />
              )
            )}

            {previewKind === 'audio' && (
              <div className="p-8 bg-zinc-950">
                <audio src={streamPath} controls className="w-full" />
              </div>
            )}

            {previewKind === 'image' && (
              <div className="p-4 flex justify-center bg-zinc-950">
                <img
                  src={streamPath}
                  alt={record.fileName}
                  className="max-h-[65vh] rounded-lg object-contain"
                />
              </div>
            )}

            {previewKind === 'pdf' && (
              <iframe
                src={streamPath}
                title={record.fileName}
                className="w-full h-[65vh] bg-white"
              />
            )}

            {previewKind === 'other' && (
              <div className="p-10 text-center space-y-2 bg-zinc-950">
                <FileText className="w-10 h-10 text-zinc-500 mx-auto" />
                <p className="text-sm text-zinc-300">Direct download &amp; VLC network stream ready</p>
                <p className="text-xs text-zinc-500">
                  Browser inline preview isn&apos;t available for this binary format. Use Download File below.
                </p>
              </div>
            )}
          </div>

          {/* Primary Action Bar */}
          <div className="p-5 sm:p-6 bg-zinc-950 border-t border-white/10 space-y-4">
            <div className="flex flex-wrap gap-3">
              <a
                href={downloadUrl}
                className="inline-flex items-center gap-2 rounded-lg bg-[#E50914] hover:bg-red-700 px-4 py-2.5 text-sm font-semibold text-white transition"
              >
                <Download className="w-4 h-4" />
                Download File ({formatBytes(record.sizeBytes)})
              </a>

              <button
                type="button"
                onClick={() =>
                  openExternalPlayerUrl(streamUrl, record.fileName, {
                    proxyUrl: playlistUrl,
                  })
                }
                className="inline-flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 px-4 py-2.5 text-sm font-semibold text-amber-200 transition cursor-pointer"
              >
                <Tv className="w-4 h-4 text-amber-400" />
                Play in Video Player
              </button>

              <a
                href={vlcUri}
                className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-zinc-900 hover:bg-zinc-800 px-4 py-2.5 text-sm font-medium text-white transition"
              >
                <ExternalLink className="w-4 h-4 text-zinc-300" />
                Open in VLC
              </a>

              <a
                href={playlistUrl}
                className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-zinc-900 hover:bg-zinc-800 px-4 py-2.5 text-sm font-medium text-zinc-200 transition"
              >
                <ExternalLink className="w-4 h-4" />
                Download .m3u Playlist (Laptop / TV)
              </a>
            </div>

            {/* Copyable Permanent Links */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 w-full min-w-0">
              <div className="rounded-xl border border-white/10 bg-zinc-900/70 p-3 space-y-1.5 w-full min-w-0 overflow-hidden">
                <div className="text-[11px] font-medium text-zinc-400 uppercase tracking-wider">
                  Public Share Page URL
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <code className="min-w-0 flex-1 text-xs text-zinc-200 truncate">{shareUrl}</code>
                  <button
                    type="button"
                    onClick={() => copyText(shareUrl, 'share', 'Public Share URL')}
                    className="inline-flex items-center gap-1 rounded bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1 text-xs text-white shrink-0"
                  >
                    {copiedKey === 'share' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    Copy
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-white/10 bg-zinc-900/70 p-3 space-y-1.5 w-full min-w-0 overflow-hidden">
                <div className="text-[11px] font-medium text-zinc-400 uppercase tracking-wider">
                  Direct VLC / HTTP 206 Stream URL
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <code className="min-w-0 flex-1 text-xs text-zinc-200 truncate">{streamUrl}</code>
                  <button
                    type="button"
                    onClick={() => copyText(streamUrl, 'stream', 'Direct VLC Stream URL')}
                    className="inline-flex items-center gap-1 rounded bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1 text-xs text-white shrink-0"
                  >
                    {copiedKey === 'stream' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    Copy
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

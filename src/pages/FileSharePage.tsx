import React, { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Archive,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Film,
  Image as ImageIcon,
  Infinity as InfinityIcon,
  Link2,
  Music,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Tv,
  Upload,
} from 'lucide-react';
import { usePlayback } from '../context/PlaybackContext';

import type { StreamAudioTrack } from '../types/streamvault';

export interface PermanentFileRecord {
  id: string;
  code: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sourceKind: string;
  torrentStatus?: 'ready' | 'downloading' | 'unconfigured';
  torrentProgress?: number;
  audioTracks?: StreamAudioTrack[];
  downloadsCount: number;
  createdAtMs: number;
  tgChatId?: string;
  tgMessageId?: number;
}

interface FileSharePageProps {
  onNavigate: (path: string) => void;
}

const CHUNK_SIZE_BYTES = 3 * 1024 * 1024; // 3 MB chunks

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

function formatRelativeDate(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return '';
  }
}

function getFileIcon(mimeType: string, fileName: string) {
  const lower = `${mimeType} ${fileName}`.toLowerCase();
  if (lower.includes('video') || /\.(mp4|mkv|webm|mov|avi|m4v|ts)(\s|$)/.test(lower)) {
    return <Film className="w-5 h-5 text-red-400" />;
  }
  if (lower.includes('audio') || /\.(mp3|m4a|aac|wav|ogg|flac|opus)(\s|$)/.test(lower)) {
    return <Music className="w-5 h-5 text-amber-400" />;
  }
  if (lower.includes('image') || /\.(png|jpe?g|gif|webp|svg|bmp)(\s|$)/.test(lower)) {
    return <ImageIcon className="w-5 h-5 text-emerald-400" />;
  }
  if (lower.includes('pdf') || /\.(pdf|txt|md|json|csv|docx?)(\s|$)/.test(lower)) {
    return <FileText className="w-5 h-5 text-sky-400" />;
  }
  return <Archive className="w-5 h-5 text-zinc-300" />;
}

function isMediaFile(mimeType: string, fileName: string): boolean {
  const lower = `${mimeType} ${fileName}`.toLowerCase();
  return (
    lower.includes('video') ||
    lower.includes('audio') ||
    /\.(mp4|mkv|webm|mov|avi|m4v|ts|mp3|m4a|aac|wav|ogg|flac|opus)$/.test(fileName.toLowerCase())
  );
}

export function FileSharePage({ onNavigate }: FileSharePageProps) {
  const { openExternalPlayerUrl } = usePlayback();
  const [activeTab, setActiveTab] = useState<'upload' | 'url'>('upload');
  const [links, setLinks] = useState<PermanentFileRecord[]>([]);
  const [loadingList, setLoadingList] = useState(true);

  // Tab 1: Upload state
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [customFileName, setCustomFileName] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadStage, setUploadStage] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Tab 2: URL archive state
  const [sourceUrl, setSourceUrl] = useState('');
  const [urlFileName, setUrlFileName] = useState('');
  const [importingUrl, setImportingUrl] = useState(false);

  // Latest created record highlight
  const [latestLink, setLatestLink] = useState<PermanentFileRecord | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const fetchLinks = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await fetch('/api/files/list', { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data?.ok && Array.isArray(data.links)) {
        setLinks(data.links);
      }
    } catch {
      toast.error('Failed to load saved file links');
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    void fetchLinks();
  }, [fetchLinks]);

  const copyText = useCallback(async (text: string, key: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      toast.success(`${label} copied`);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      toast.error('Clipboard copy failed');
    }
  }, []);

  const handleFilePick = (file: File | null) => {
    if (!file) return;
    setSelectedFile(file);
    setCustomFileName(file.name);
    setUploadProgress(0);
    setUploadStage('');
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile || uploading) return;

    const finalName = (customFileName || selectedFile.name).trim() || 'file.bin';
    const uploadId = `u_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const totalChunks = Math.max(1, Math.ceil(selectedFile.size / CHUNK_SIZE_BYTES));

    setUploading(true);
    setUploadProgress(0);
    setUploadStage('Uploading chunks...');

    try {
      for (let i = 0; i < totalChunks; i += 1) {
        const start = i * CHUNK_SIZE_BYTES;
        const end = Math.min(selectedFile.size, start + CHUNK_SIZE_BYTES);
        const slice = selectedFile.slice(start, end);

        setUploadStage(`Uploading chunk ${i + 1} of ${totalChunks}...`);
        const chunkRes = await fetch(`/api/files/chunk/${encodeURIComponent(uploadId)}/${i}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: slice,
        });
        if (!chunkRes.ok) {
          const err = await chunkRes.json().catch(() => ({}));
          throw new Error(err?.error || `Chunk ${i + 1} upload failed (${chunkRes.status})`);
        }
        setUploadProgress(Math.round(((i + 1) / totalChunks) * 85));
      }

      setUploadStage('Finalizing permanent link...');
      const createRes = await fetch('/api/files/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uploadId,
          fileName: finalName,
          mimeType: selectedFile.type || 'application/octet-stream',
        }),
      });
      const createData = await createRes.json().catch(() => ({}));
      if (!createRes.ok || !createData?.ok || !createData.link) {
        throw new Error(createData?.error || `Failed to create permanent link (${createRes.status})`);
      }

      setUploadProgress(100);
      setUploadStage('Saved permanently!');
      setLatestLink(createData.link);
      setLinks((prev) => [createData.link, ...prev.filter((item) => item.id !== createData.link.id)]);
      setSelectedFile(null);
      setCustomFileName('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      toast.success('Permanent link created — never expires!');
      await fetchLinks();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed';
      toast.error(msg);
      setUploadStage('');
    } finally {
      setUploading(false);
    }
  };

  const handleImportUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    let cleaned = sourceUrl.trim();
    if (/^(?:t\.me|telegram\.me)\//i.test(cleaned)) {
      cleaned = `https://${cleaned}`;
    }
    if (!cleaned || importingUrl) return;

    setImportingUrl(true);
    try {
      const res = await fetch('/api/files/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceUrl: cleaned,
          fileName: urlFileName.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok || !data.link) {
        throw new Error(data?.error || `Failed to archive URL (${res.status})`);
      }
      setLatestLink(data.link);
      setLinks((prev) => [data.link, ...prev.filter((item) => item.id !== data.link.id)]);
      setSourceUrl('');
      setUrlFileName('');
      toast.success('Archived permanently to StreamVault!');
      await fetchLinks();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'URL import failed';
      toast.error(msg);
    } finally {
      setImportingUrl(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (deletingId) return;
    setDeletingId(id);
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || 'Delete failed');
      }
      if (Array.isArray(data.links)) {
        setLinks(data.links);
      } else {
        setLinks((prev) => prev.filter((item) => item.id !== id));
      }
      if (latestLink?.id === id) setLatestLink(null);
      toast.success('File link deleted');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setDeletingId(null);
    }
  };

  const buildUrls = (rec: PermanentFileRecord) => {
    const extMatch = (rec.fileName || '').match(/\.[a-zA-Z0-9]{1,8}$/);
    const ext = extMatch ? extMatch[0].toLowerCase() : '.bin';
    const cleanBase =
      (rec.fileName || 'file')
        .replace(/\.[a-zA-Z0-9]{1,8}$/, '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64) || 'file';
    const sharePath = `/f/${encodeURIComponent(rec.code)}`;
    const streamPath = `/api/files/stream/${encodeURIComponent(rec.code)}/${cleanBase}${ext}`;
    const downloadPath = `${streamPath}?download=1`;
    const playlistPath = `/api/files/playlist/${encodeURIComponent(rec.code)}.m3u`;
    return {
      sharePath,
      shareUrl: `${origin}${sharePath}`,
      streamUrl: `${origin}${streamPath}`,
      downloadUrl: `${origin}${downloadPath}`,
      playlistUrl: `${origin}${playlistPath}`,
    };
  };

  return (
    <div className="min-h-screen bg-[#09090b] text-white pt-24 pb-20 px-4 sm:px-6 lg:px-8 overflow-x-hidden">
      <div className="w-full max-w-5xl mx-auto space-y-8 min-w-0">
        {/* Hero Header */}
        <div className="rounded-2xl border border-white/10 bg-zinc-950/90 p-4 sm:p-8 shadow-2xl w-full min-w-0 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-4 min-w-0">
            <div className="space-y-2 max-w-2xl min-w-0">
              <div className="inline-flex items-center gap-2 rounded-full border border-red-500/30 bg-red-500/10 px-3 py-1 text-xs font-medium text-red-400">
                <InfinityIcon className="w-3.5 h-3.5" />
                Permanent Telegram-Backed Public File Links
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
                Permanent File-to-Link & VLC Streaming
              </h1>
              <p className="text-sm text-zinc-400 leading-relaxed max-w-[68ch]">
                Upload any file format or archive an expiring 24-hour Telegram bot URL or{' '}
                <code className="text-zinc-200 bg-white/5 px-1.5 py-0.5 rounded">t.me</code> post into a permanent
                public URL with HTTP 206 seeking for Browser playback, VLC streaming, and direct download.
              </p>
            </div>
            <div className="flex items-center gap-2 rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-300">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>Links Never Expire</span>
            </div>
          </div>

          {/* Mode Tabs */}
          <div className="mt-6 flex flex-wrap gap-2 border-b border-white/10 pb-4">
            <button
              type="button"
              onClick={() => setActiveTab('upload')}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition ${
                activeTab === 'upload'
                  ? 'bg-[#E50914] text-white shadow-lg shadow-red-600/20'
                  : 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800 border border-white/10'
              }`}
            >
              <Upload className="w-4 h-4" />
              Upload Any File
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('url')}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition ${
                activeTab === 'url'
                  ? 'bg-[#E50914] text-white shadow-lg shadow-red-600/20'
                  : 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800 border border-white/10'
              }`}
            >
              <Link2 className="w-4 h-4" />
              Magnet / .torrent / Telegram / URL
            </button>
          </div>

          {/* Tab 1: Upload Any File */}
          {activeTab === 'upload' && (
            <form onSubmit={handleUploadSubmit} className="mt-6 space-y-5">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) handleFilePick(dropped);
                }}
                onClick={() => fileInputRef.current?.click()}
                className="cursor-pointer rounded-xl border-2 border-dashed border-white/15 bg-zinc-900/60 hover:border-red-500/50 hover:bg-zinc-900 transition p-8 text-center"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => handleFilePick(e.target.files?.[0] || null)}
                />
                <Upload className="w-9 h-9 mx-auto text-red-500 mb-3" />
                {selectedFile ? (
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-white wrap-break-word">{selectedFile.name}</p>
                    <p className="text-xs text-zinc-400">
                      {formatBytes(selectedFile.size)} • {selectedFile.type || 'application/octet-stream'}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-zinc-200">
                      Click to select or drag &amp; drop any file
                    </p>
                    <p className="text-xs text-zinc-500">
                      Supports .mp4, .mkv, .avi, .mp3, .pdf, .zip, .apk, and any binary format
                    </p>
                  </div>
                )}
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                    Public Filename (with extension for VLC &amp; MIME detection)
                  </label>
                  <input
                    type="text"
                    value={customFileName}
                    onChange={(e) => setCustomFileName(e.target.value)}
                    placeholder="example-movie-1080p.mkv"
                    className="w-full rounded-lg border border-white/10 bg-zinc-900 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-red-500 focus:outline-none"
                  />
                </div>
                <div className="flex items-end">
                  <button
                    type="submit"
                    disabled={!selectedFile || uploading}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-[#E50914] hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed px-5 py-2.5 text-sm font-semibold text-white transition"
                  >
                    <Upload className="w-4 h-4" />
                    {uploading ? uploadStage || 'Uploading...' : 'Create Permanent Link'}
                  </button>
                </div>
              </div>

              {uploading && (
                <div className="space-y-1.5">
                  <div className="flex justify-between text-xs text-zinc-400">
                    <span>{uploadStage}</span>
                    <span>{uploadProgress}%</span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-zinc-800 overflow-hidden">
                    <div
                      className="h-full bg-[#E50914] transition-all duration-200"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                </div>
              )}
            </form>
          )}

          {/* Tab 2: Archive Expiring URL / t.me Post */}
          {activeTab === 'url' && (
            <form onSubmit={handleImportUrl} className="mt-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Paste <code className="text-zinc-200">magnet:?</code> link, <code className="text-zinc-200">.torrent</code> URL, Telegram <code className="text-zinc-200">t.me/c/...</code> Copy Link, or 24h Temp Link
                </label>
                <input
                  type="text"
                  required
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                  placeholder="magnet:?xt=urn:btih:... or https://...torrent or https://t.me/c/2480226145/123"
                  className="w-full rounded-lg border border-white/10 bg-zinc-900 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-red-500 focus:outline-none"
                />
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                    Optional Filename Override
                  </label>
                  <input
                    type="text"
                    value={urlFileName}
                    onChange={(e) => setUrlFileName(e.target.value)}
                    placeholder="Leave blank to auto-detect from URL/headers"
                    className="w-full rounded-lg border border-white/10 bg-zinc-900 px-3.5 py-2.5 text-sm text-white placeholder-zinc-500 focus:border-red-500 focus:outline-none"
                  />
                </div>
                <div className="flex items-end">
                  <button
                    type="submit"
                    disabled={!sourceUrl.trim() || importingUrl}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-[#E50914] hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed px-5 py-2.5 text-sm font-semibold text-white transition"
                  >
                    <Link2 className="w-4 h-4" />
                    {importingUrl ? 'Archiving Forever...' : 'Convert to Non-Expiring Link'}
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-white/10 bg-zinc-900/50 p-3.5 text-xs text-zinc-400 leading-relaxed min-w-0 overflow-hidden wrap-break-word">
                Tip: Paste any <code className="text-zinc-200">magnet:?xt=...</code> link, <code className="text-zinc-200">.torrent</code> URL, or upload a <code className="text-zinc-200">.torrent</code> file in Tab 1 (uses StreamVault&apos;s built-in BitTorrent engine with zero Admin setup), OR paste a Telegram <code className="text-zinc-200 break-all">https://t.me/c/2480226145/123</code> Copy Link to get a lifetime public <code className="text-zinc-200">/f/&lt;code&gt;</code> Browser/VLC stream &amp; download URL.
              </div>
            </form>
          )}
        </div>

        {/* Highlight Banner for Newly Created Link */}
        {latestLink && (() => {
          const urls = buildUrls(latestLink);
          return (
            <div className="rounded-2xl border border-emerald-500/30 bg-emerald-950/20 p-4 sm:p-5 space-y-3 w-full min-w-0 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 text-emerald-300 text-sm font-semibold min-w-0">
                  <ShieldCheck className="w-4 h-4 shrink-0" />
                  <span>Permanent Link Ready — Never Expires</span>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate(urls.sharePath)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#E50914] hover:bg-red-700 px-3.5 py-1.5 text-xs font-semibold text-white transition shrink-0"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open Public Page
                </button>
              </div>
              <p className="text-sm font-medium text-white wrap-anywhere min-w-0">{latestLink.fileName}</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs w-full min-w-0">
                <button
                  type="button"
                  onClick={() => copyText(urls.shareUrl, `new-share-${latestLink.id}`, 'Share URL')}
                  className="w-full min-w-0 overflow-hidden flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-zinc-900/90 px-3 py-2 text-left hover:border-white/25 transition"
                >
                  <span className="min-w-0 flex-1 truncate text-zinc-300">{urls.shareUrl}</span>
                  <Copy className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
                </button>
                <button
                  type="button"
                  onClick={() => copyText(urls.streamUrl, `new-stream-${latestLink.id}`, 'VLC Stream URL')}
                  className="w-full min-w-0 overflow-hidden flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-zinc-900/90 px-3 py-2 text-left hover:border-white/25 transition"
                >
                  <span className="min-w-0 flex-1 truncate text-zinc-300">{urls.streamUrl}</span>
                  <Tv className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
                </button>
              </div>
            </div>
          );
        })()}

        {/* Saved Links List */}
        <div className="rounded-2xl border border-white/10 bg-zinc-950/90 p-4 sm:p-6 space-y-4 w-full min-w-0 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 min-w-0">
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold text-white">Permanent File Links ({links.length})</h2>
              <p className="text-xs text-zinc-400">
                Direct HTTP 206 byte-range streaming for Browser, VLC (Desktop / Mobile / Android TV), and downloads
              </p>
            </div>
            <button
              type="button"
              onClick={() => void fetchLinks()}
              disabled={loadingList}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-900 hover:bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-300 transition shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          {loadingList && links.length === 0 ? (
            <div className="py-12 text-center text-sm text-zinc-500">Loading permanent file links...</div>
          ) : links.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 py-12 text-center text-sm text-zinc-500">
              No permanent file links yet. Upload a file or archive a Telegram link above.
            </div>
          ) : (
            <div className="space-y-3 w-full min-w-0">
              {links.map((item) => {
                const urls = buildUrls(item);
                const media = isMediaFile(item.mimeType, item.fileName);
                return (
                  <div
                    key={item.id}
                    className="rounded-xl border border-white/10 bg-zinc-900/70 p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between w-full min-w-0 overflow-hidden"
                  >
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <div className="rounded-lg border border-white/10 bg-zinc-950 p-2.5 shrink-0">
                        {getFileIcon(item.mimeType, item.fileName)}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <h3 className="text-sm font-semibold text-white wrap-anywhere min-w-0">{item.fileName}</h3>
                          <span className="rounded bg-emerald-500/15 border border-emerald-500/25 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300 shrink-0">
                            Never Expires
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
                          <span>{formatBytes(item.sizeBytes)}</span>
                          <span>Code: {item.code}</span>
                          <span>Source: {item.sourceKind}</span>
                          {item.createdAtMs > 0 && <span>{formatRelativeDate(item.createdAtMs)}</span>}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 min-w-0 sm:shrink-0">
                      <button
                        type="button"
                        onClick={() => onNavigate(urls.sharePath)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[#E50914] hover:bg-red-700 px-3 py-1.5 text-xs font-semibold text-white transition"
                      >
                        <Play className="w-3.5 h-3.5" />
                        {media ? 'Open Player' : 'Open File'}
                      </button>

                      {media && (
                        <button
                          type="button"
                          onClick={() =>
                            openExternalPlayerUrl(urls.streamUrl, item.fileName, {
                              proxyUrl: urls.playlistUrl,
                            })
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/15 hover:bg-amber-500/25 px-3 py-1.5 text-xs font-semibold text-amber-200 transition cursor-pointer"
                        >
                          <ExternalLink className="w-3.5 h-3.5 text-amber-400" />
                          Video Player
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => copyText(urls.streamUrl, `vlc-${item.id}`, 'VLC Stream URL')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 transition"
                      >
                        {copiedId === `vlc-${item.id}` ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        Copy VLC URL
                      </button>

                      <a
                        href={urls.playlistUrl}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 transition"
                      >
                        <Tv className="w-3.5 h-3.5" />
                        .m3u
                      </a>

                      <a
                        href={urls.downloadUrl}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-800 hover:bg-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 transition"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Download
                      </a>

                      <button
                        type="button"
                        disabled={deletingId === item.id}
                        onClick={() => void handleDelete(item.id)}
                        title="Delete permanent link"
                        className="inline-flex items-center justify-center rounded-lg border border-red-500/20 bg-red-500/10 hover:bg-red-500/20 disabled:opacity-50 p-1.5 text-red-400 transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

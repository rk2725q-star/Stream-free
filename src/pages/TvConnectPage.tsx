import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Delete,
  ExternalLink,
  Loader2,
  MonitorPlay,
  Play,
  Sparkles,
  Tv,
} from 'lucide-react';
import { toast } from 'sonner';
import { MediaThumbnail } from '../components/MediaThumbnail';
import { useCatalog } from '../context/CatalogContext';
import {
  buildServerPlaylistUrl,
  buildVlcLaunchUri,
  detectVlcPlatform,
  downloadVlcPlaylistFile,
} from '../context/PlaybackContext';
import {
  buildUniqueTvCodeMap,
  formatTvCodeDisplay,
  normalizeTvCodeInput,
} from '../lib/tvCode';
import type { ContentItem, SeriesEpisode } from '../types/streamvault';

interface TvConnectPageProps {
  queryString?: string;
  onNavigate: (path: string) => void;
}

interface ResolvedTvPayload {
  code: string;
  watchPath: string;
  shortStreamUrl: string;
  directUrl: string;
  proxyUrl: string;
  isMagnet?: boolean;
  item: {
    id: string;
    title: string;
    type: 'movie' | 'series';
    year: number;
    language: string;
    quality?: string;
    duration: string;
    thumbnailUrl: string;
  };
  episode?: {
    id: string;
    episodeNumber: number;
    title: string;
    duration: string;
  } | null;
}

const KEYPAD_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');

export function TvConnectPage({ queryString = '', onNavigate }: TvConnectPageProps) {
  const { items } = useCatalog();
  const initialCode = useMemo(() => {
    const p = new URLSearchParams(queryString);
    return normalizeTvCodeInput(p.get('code') || '');
  }, [queryString]);
  const initialNotFound = useMemo(
    () => new URLSearchParams(queryString).get('notfound') === '1',
    [queryString],
  );

  const [codeInput, setCodeInput] = useState(initialCode);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState(
    initialNotFound && initialCode
      ? `No title found for TV code "${formatTvCodeDisplay(initialCode)}". Check the 8-character code and try again.`
      : '',
  );
  const [resolved, setResolved] = useState<ResolvedTvPayload | null>(null);
  const [copiedKey, setCopiedKey] = useState('');
  const [showRemoteKeypad, setShowRemoteKeypad] = useState(false);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const platform = detectVlcPlatform();

  const lookupCode = useCallback(async (raw: string, silent = false) => {
    const clean = normalizeTvCodeInput(raw);
    if (clean.length < 5) {
      if (!silent) setErrorMsg('Enter the movie code (e.g. fall12c).');
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await fetch(`/api/tv/resolve/${encodeURIComponent(clean)}`);
      const data = (await res.json()) as ResolvedTvPayload & { error?: string };
      if (!res.ok) {
        setResolved(null);
        if (!silent) {
          setErrorMsg(data.error || `No title matched code "${formatTvCodeDisplay(clean)}".`);
        }
        return;
      }
      setResolved(data);
    } catch {
      if (!silent) {
        setErrorMsg('Unable to reach StreamVault server right now. Check connection and retry.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialCode.length >= 5) {
      void lookupCode(initialCode);
    }
  }, [initialCode, lookupCode]);

  useEffect(() => {
    const clean = normalizeTvCodeInput(codeInput);
    if (clean.length < 5) return;
    const timer = window.setTimeout(() => {
      void lookupCode(clean, true);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [codeInput, lookupCode]);

  const handleCodeChange = (nextRaw: string) => {
    const cleaned = (nextRaw || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    setCodeInput(cleaned);
    setErrorMsg('');
  };

  const quickCatalogCards = useMemo(() => {
    const codeMap = buildUniqueTvCodeMap(items);
    return items.slice(0, 12).map((item: ContentItem) => {
      const firstEp: SeriesEpisode | undefined =
        item.type === 'series' ? item.seasons?.[0]?.episodes?.[0] : undefined;
      const key = firstEp ? `${item.id}::${firstEp.id}` : item.id;
      const code = codeMap.get(key) || '';
      return { item, episode: firstEp, code };
    });
  }, [items]);

  const copyValue = async (key: string, value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      toast.success(`${label} copied`);
      window.setTimeout(() => setCopiedKey(''), 1800);
    } catch {
      toast.error('Unable to copy');
    }
  };

  const resolvedVlcInfo = useMemo(() => {
    if (!resolved) return null;
    const titleLabel = resolved.episode
      ? `${resolved.item.title} · Ep ${resolved.episode.episodeNumber}`
      : resolved.item.title;
    return buildVlcLaunchUri(resolved.directUrl, titleLabel);
  }, [resolved]);

  return (
    <main className="min-h-screen pt-20 pb-20 px-4 sm:px-6 lg:px-10">
      <div className="max-w-4xl mx-auto space-y-8">
        <header className="space-y-2 text-center sm:text-left">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-xs font-medium text-amber-300">
            <Tv className="w-3.5 h-3.5" />
            Smart TV, Android TV &amp; Laptop Quick Stream
          </div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-white tracking-tight">
            Play on TV Using Just Your Movie Code
          </h1>
          <p className="text-sm text-zinc-400 max-w-2xl">
            Bookmark this <code className="text-white font-mono">/tv</code> page once on your TV Browser — after that, only type the short movie code (e.g.{' '}
            <code className="text-amber-300 font-mono">fall12c</code>) or tap any movie card below with your TV remote. No website links to type!
          </p>
        </header>

        {/* Code Entry Card */}
        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 sm:p-7 space-y-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void lookupCode(codeInput);
            }}
            className="flex flex-col sm:flex-row gap-3"
          >
            <input
              type="text"
              value={codeInput}
              maxLength={9}
              onChange={(e) => handleCodeChange(e.target.value)}
              placeholder="Enter movie code (e.g. fall12c)"
              aria-label="TV movie code"
              className="flex-1 min-w-0 px-4 py-3.5 rounded-xl bg-zinc-950 border border-zinc-700 focus:border-[#E50914] text-center sm:text-left font-mono text-xl sm:text-2xl font-bold tracking-[0.18em] text-white placeholder:text-sm placeholder:tracking-normal placeholder:font-sans placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
            />
            <button
              type="submit"
              disabled={loading || codeInput.trim().length < 5}
              className="min-h-13 px-6 py-3 rounded-xl bg-[#E50914] hover:bg-[#c80812] disabled:opacity-50 text-white text-sm sm:text-base font-semibold inline-flex items-center justify-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4 fill-white" />}
              Load Movie
            </button>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <button
              type="button"
              onClick={() => setShowRemoteKeypad((v) => !v)}
              className="px-3 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 font-medium cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              {showRemoteKeypad ? 'Hide TV Remote Keypad' : 'Show On-Screen TV Remote Keypad'}
            </button>
            <span className="text-zinc-400">
              Both lowercase &amp; uppercase match automatically (e.g.{' '}
              <code className="text-zinc-200 font-mono">fall12c</code> = <code className="text-zinc-200 font-mono">Fall12c</code>).
            </span>
          </div>

          {showRemoteKeypad && (
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 space-y-2.5">
              <div className="grid grid-cols-6 sm:grid-cols-9 gap-1.5">
                {KEYPAD_CHARS.map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => handleCodeChange(`${codeInput}${ch}`)}
                    className="min-h-10 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-sm font-mono font-semibold text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    {ch}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleCodeChange(codeInput.slice(0, -1))}
                  className="px-3.5 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Delete className="w-3.5 h-3.5" />
                  Backspace
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCodeInput('');
                    setResolved(null);
                    setErrorMsg('');
                  }}
                  className="px-3.5 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-zinc-400 hover:text-white cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </div>
          )}

          {errorMsg && (
            <p className="rounded-xl border border-red-500/35 bg-red-950/30 px-4 py-3 text-xs sm:text-sm text-red-200">
              {errorMsg}
            </p>
          )}
        </section>

        {/* Resolved Movie / Episode Action Card */}
        {resolved && (
          <section className="rounded-2xl border border-emerald-500/35 bg-zinc-900/70 p-5 sm:p-6 space-y-5">
            <div className="flex flex-col sm:flex-row gap-4 items-start">
              <div className="w-full sm:w-52 aspect-video rounded-xl overflow-hidden border border-zinc-800 bg-zinc-950 shrink-0">
                <MediaThumbnail
                  src={resolved.item.thumbnailUrl}
                  alt={resolved.item.title}
                  title={resolved.item.title}
                  year={resolved.item.year}
                  mediaType={resolved.item.type}
                  language={resolved.item.language}
                />
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 font-mono text-xs font-bold tracking-wider text-emerald-300">
                    {formatTvCodeDisplay(resolved.code)}
                  </span>
                  {resolved.item.quality && (
                    <span className="px-2 py-0.5 rounded bg-zinc-950 border border-zinc-700 text-[11px] font-semibold text-amber-300">
                      {resolved.item.quality}
                    </span>
                  )}
                  <span className="text-xs text-zinc-400">
                    {resolved.item.year} · {resolved.item.language}
                  </span>
                </div>
                <h2 className="font-display text-xl sm:text-2xl font-bold text-white">
                  {resolved.item.title}
                  {resolved.episode ? ` · Ep ${resolved.episode.episodeNumber}` : ''}
                </h2>
                <p className="text-xs text-zinc-400">
                  Short VLC Stream URL:{' '}
                  <code className="text-zinc-200 font-mono break-all">{resolved.shortStreamUrl}</code>
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <button
                type="button"
                onClick={() => onNavigate(`${resolved.watchPath}&play=browser`)}
                className="min-h-13 px-4 py-3 rounded-xl bg-[#E50914] hover:bg-[#c80812] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <MonitorPlay className="w-4 h-4" />
                Play Fullscreen in Browser
              </button>

              {platform === 'desktop' ? (
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      downloadVlcPlaylistFile(
                        resolved.directUrl,
                        resolved.item.title,
                        resolved.item.id,
                        resolved.episode?.id,
                        false,
                        'xspf',
                      );
                      toast.success('VLC (.xspf) playlist ready — open with VLC Player!');
                    }}
                    className="min-h-13 px-4 py-3 rounded-xl bg-zinc-950 hover:bg-zinc-800 border border-zinc-700 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    <ExternalLink className="w-4 h-4 text-amber-400" />
                    Open in Laptop VLC (.xspf)
                  </button>
                  <a
                    href={`intent://${resolved.directUrl.replace(/^https?:\/\//i, '')}#Intent;scheme=${resolved.directUrl.startsWith('http://') ? 'http' : 'https'};action=android.intent.action.VIEW;type=video/*;package=org.videolan.vlc;end`}
                    className="px-3 py-1.5 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-[11px] text-amber-300 text-center font-medium"
                  >
                    On Android TV? Launch TV VLC directly
                  </a>
                </div>
              ) : (
                resolvedVlcInfo && (
                  <a
                    href={resolvedVlcInfo.uri}
                    className="min-h-13 px-4 py-3 rounded-xl bg-zinc-950 hover:bg-zinc-800 border border-zinc-700 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    <ExternalLink className="w-4 h-4 text-amber-400" />
                    Open in TV / Phone VLC
                  </a>
                )
              )}

              <button
                type="button"
                onClick={() => void copyValue('short', resolved.shortStreamUrl, 'Short VLC URL')}
                className="min-h-13 px-4 py-3 rounded-xl bg-zinc-950 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-sm font-medium inline-flex items-center justify-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                {copiedKey === 'short' ? (
                  <Check className="w-4 h-4 text-emerald-400" />
                ) : (
                  <Copy className="w-4 h-4" />
                )}
                Copy Short VLC URL
              </button>
            </div>

            {buildServerPlaylistUrl(resolved.item.id, resolved.episode?.id) && (
              <p className="text-[11px] text-zinc-400">
                Tip for TV / PC VLC: Open VLC → <strong className="text-zinc-200">Stream / Ctrl+N</strong> → paste{' '}
                <code className="text-amber-300 font-mono">{resolved.shortStreamUrl}</code> directly (no long CDN links needed).
              </p>
            )}
          </section>
        )}

        {/* Quick Catalog TV Codes Reference */}
        {quickCatalogCards.length > 0 && (
          <section className="space-y-3">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-400" />
              <h2 className="font-display text-base font-semibold text-white">
                Movie Codes (Just Tap or Type the Short Code on TV)
              </h2>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {quickCatalogCards.map(({ item, episode, code }) => (
                <button
                  key={`${item.id}-${episode?.id || 'main'}`}
                  type="button"
                  onClick={() => {
                    setCodeInput(code);
                    void lookupCode(code);
                  }}
                  className="text-left rounded-xl border border-zinc-800 bg-zinc-900/40 hover:bg-zinc-900 hover:border-zinc-700 p-3 flex items-center justify-between gap-3 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white truncate">{item.title}</p>
                    <p className="text-[11px] text-zinc-400 truncate">
                      {item.year} · {item.language}
                    </p>
                  </div>
                  <span className="shrink-0 px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-700 font-mono text-xs font-bold tracking-wider text-amber-300">
                    {formatTvCodeDisplay(code)}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

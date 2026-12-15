import type { HlsConfig } from 'hls.js';

export function isConstrainedTvBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (
    /(JioSphere|JioBrowser|Tizen|Web0S|WebOS|SMART-TV|SmartTV|BRAVIA|AFT|Android TV|GoogleTV|MIBOX|SHIELD|Viera|NetCast|CrKey|Hisense|TCL)/i.test(
      ua,
    )
  ) {
    return true;
  }
  const mem = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
  return typeof mem === 'number' && mem > 0 && mem <= 2;
}

export function isMobileOrConstrainedDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (isConstrainedTvBrowser()) return true;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  const mem = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
  return typeof mem === 'number' && mem > 0 && mem <= 4;
}

/**
 * Prevents "Aw, Snap!" OOM crashes on Smart TV / JioSphere / 2 GB Android boxes
 * by keeping MSE SourceBuffer memory well below Chromium renderer limits.
 */
export function getSafeHlsConfig(): Partial<HlsConfig> {
  if (isConstrainedTvBrowser()) {
    return {
      enableWorker: false,
      lowLatencyMode: false,
      maxBufferLength: 20,
      maxMaxBufferLength: 40,
      maxBufferSize: 28 * 1000 * 1000,
      backBufferLength: 12,
      fragLoadingTimeOut: 45_000,
      fragLoadingMaxRetry: 8,
      manifestLoadingTimeOut: 30_000,
      startLevel: -1,
    };
  }
  if (isMobileOrConstrainedDevice()) {
    return {
      enableWorker: true,
      lowLatencyMode: false,
      maxBufferLength: 45,
      maxMaxBufferLength: 90,
      maxBufferSize: 80 * 1000 * 1000,
      backBufferLength: 30,
      fragLoadingTimeOut: 45_000,
      fragLoadingMaxRetry: 8,
      manifestLoadingTimeOut: 30_000,
      startLevel: -1,
    };
  }
  return {
    enableWorker: true,
    lowLatencyMode: false,
    maxBufferLength: 90,
    maxMaxBufferLength: 180,
    maxBufferSize: 180 * 1000 * 1000,
    backBufferLength: 60,
    fragLoadingTimeOut: 45_000,
    fragLoadingMaxRetry: 8,
    manifestLoadingTimeOut: 30_000,
    startLevel: -1,
  };
}

export function canBrowserPlayAudioCodec(codecOrLabel?: string): boolean {
  const c = (codecOrLabel || '').toLowerCase().trim();
  if (!c || c === 'audio') return true;
  if (/(aac|mp4a|opus|vorbis|flac|mp3|mpeg|pcm|alac)/i.test(c)) {
    return true;
  }
  if (typeof document !== 'undefined') {
    const audio = document.createElement('audio');
    if (/(eac3|ec-3|dd\+)/i.test(c)) {
      const m = audio.canPlayType('audio/mp4; codecs="ec-3"');
      if (m === 'probably' || m === 'maybe') return true;
      if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported?.('audio/mp4; codecs="ec-3"')) {
        return true;
      }
      return false;
    }
    if (/(ac3|ac-3|\bdd\b)/i.test(c)) {
      const m = audio.canPlayType('audio/mp4; codecs="ac-3"');
      if (m === 'probably' || m === 'maybe') return true;
      if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported?.('audio/mp4; codecs="ac-3"')) {
        return true;
      }
      return false;
    }
  }
  return !/(dts|dca|truehd|mlp)/i.test(c);
}

export function appendTrackQueryParam(url: string, trackNumber: number | null): string {
  const clean = url.trim();
  if (!clean) return clean;
  const parsed = new URL(clean, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
  if (trackNumber !== null) {
    parsed.searchParams.set('track', String(trackNumber));
  } else {
    parsed.searchParams.delete('track');
  }
  return clean.startsWith('http://') || clean.startsWith('https://')
    ? parsed.toString()
    : `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

// Shared fullscreen & hardware landscape orientation helpers.
// Calling documentElement.requestFullscreen synchronously inside click handlers
// preserves browser user-gesture activation even across SPA route transitions.

let orientationLockInFlight: Promise<void> | null = null;

function getOrientationApi(): {
  lock?: (orientation: string) => Promise<void>;
  unlock?: () => void;
} | null {
  if (typeof screen === 'undefined') return null;
  return (screen.orientation as unknown as {
    lock?: (orientation: string) => Promise<void>;
    unlock?: () => void;
  }) ?? null;
}

export function lockLandscapeOrientationOnce(): Promise<void> {
  if (orientationLockInFlight) return orientationLockInFlight;

  const orientation = getOrientationApi();
  if (!orientation?.lock) return Promise.resolve();

  orientationLockInFlight = (async () => {
    try {
      await orientation.lock!('landscape');
    } catch {
      try {
        await orientation.lock!('landscape-primary');
      } catch {
        // Fallback CSS stage handles devices/browsers that block orientation lock
      }
    } finally {
      orientationLockInFlight = null;
    }
  })();

  return orientationLockInFlight;
}

export function unlockOrientationSafe(): void {
  try {
    getOrientationApi()?.unlock?.();
  } catch {
    // Ignore unsupported browsers
  }
}

export async function enterBrowserFullscreenLandscape(): Promise<boolean> {
  if (typeof document === 'undefined') return false;

  const docEl = document.documentElement as HTMLElement & {
    requestFullscreen?: (options?: FullscreenOptions) => Promise<void>;
    webkitRequestFullscreen?: () => Promise<void> | void;
    msRequestFullscreen?: () => Promise<void> | void;
  };

  let fsActive = Boolean(document.fullscreenElement);

  if (!fsActive && docEl) {
    try {
      if (docEl.requestFullscreen) {
        await docEl
          .requestFullscreen({ navigationUI: 'hide' })
          .catch(() => docEl.requestFullscreen!());
        fsActive = Boolean(document.fullscreenElement);
      } else if (docEl.webkitRequestFullscreen) {
        await docEl.webkitRequestFullscreen();
        fsActive = true;
      } else if (docEl.msRequestFullscreen) {
        await docEl.msRequestFullscreen();
        fsActive = true;
      }
    } catch {
      // Continue with CSS landscape fallback
    }
  }

  await lockLandscapeOrientationOnce();
  return fsActive || Boolean(document.fullscreenElement);
}

export async function exitBrowserFullscreen(): Promise<void> {
  unlockOrientationSafe();
  if (typeof document === 'undefined') return;
  const doc = document as Document & {
    webkitExitFullscreen?: () => Promise<void> | void;
  };
  try {
    if (document.fullscreenElement && document.exitFullscreen) {
      await document.exitFullscreen();
    } else if (doc.webkitExitFullscreen) {
      await doc.webkitExitFullscreen();
    }
  } catch {
    // Ignore
  }
}

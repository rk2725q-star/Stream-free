import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { toast } from 'sonner';
import type {
  AuthUser,
  ContentItem,
  UserPrivateFileSystem,
  UserProfile,
  WatchProgress,
} from '../types/streamvault';

export type UserFileManagerAction =
  | { action: 'create_folder'; name: string; parentId: string | null }
  | { action: 'rename'; kind: 'folder' | 'file'; id: string; name: string }
  | {
      action: 'move' | 'copy';
      items: Array<{ kind: 'folder' | 'file'; id: string }>;
      targetFolderId: string | null;
    }
  | { action: 'delete'; items: Array<{ kind: 'folder' | 'file'; id: string }> }
  | { action: 'auto_organize' };

interface AuthContextValue {
  authReady: boolean;
  user: AuthUser | null;
  profile: UserProfile | null;
  watchHistory: WatchProgress[];
  privateStorageItems: ContentItem[];
  authModalOpen: boolean;
  authModalTab: 'user' | 'admin';
  setAuthModalOpen: (open: boolean) => void;
  openAuthModal: (tab?: 'user' | 'admin') => void;
  signInWithEmail: (email: string, password: string) => Promise<void>;
  signUpWithEmail: (name: string, email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  toggleWatchlist: (contentId: string) => Promise<void>;
  toggleStorageItem: (contentId: string) => Promise<void>;
  applyStorageItemIds: (
    storageItemIds: string[],
    fileSystem?: UserPrivateFileSystem,
    privateItem?: ContentItem,
  ) => void;
  removePrivateStorageItem: (contentId: string) => void;
  syncPrivateStorageItem: (item: ContentItem) => void;
  mutateUserFiles: (payload: UserFileManagerAction) => Promise<UserPrivateFileSystem>;
  saveWatchProgress: (content: ContentItem, position: number, durationSec: number) => Promise<void>;
  getLocalProgress: (contentId: string) => number;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface AuthMePayload {
  user: AuthUser | null;
  profile: UserProfile | null;
  watchHistory: WatchProgress[];
  privateStorageItems?: ContentItem[];
}

const AUTH_CACHE_KEY = 'sv_auth_display_cache';

function readCachedAuthSnapshot(): AuthMePayload | null {
  try {
    const raw = window.localStorage.getItem(AUTH_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthMePayload;
    if (parsed && parsed.user && parsed.user.uid) return parsed;
  } catch {
    // Ignore storage read errors
  }
  return null;
}

function writeCachedAuthSnapshot(payload: AuthMePayload | null): void {
  try {
    if (!payload || !payload.user) {
      window.localStorage.removeItem(AUTH_CACHE_KEY);
      return;
    }
    window.localStorage.setItem(
      AUTH_CACHE_KEY,
      JSON.stringify({
        user: payload.user,
        profile: payload.profile,
        watchHistory: [],
      }),
    );
  } catch {
    // Ignore storage write errors
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const initialCached = typeof window !== 'undefined' ? readCachedAuthSnapshot() : null;
  const [authReady, setAuthReady] = useState(Boolean(initialCached?.user));
  const [user, setUser] = useState<AuthUser | null>(initialCached?.user ?? null);
  const [profile, setProfile] = useState<UserProfile | null>(initialCached?.profile ?? null);
  const [watchHistory, setWatchHistory] = useState<WatchProgress[]>([]);
  const [privateStorageItems, setPrivateStorageItems] = useState<ContentItem[]>([]);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalTab, setAuthModalTab] = useState<'user' | 'admin'>('user');

  const openAuthModal = useCallback((tab: 'user' | 'admin' = 'user') => {
    setAuthModalTab(tab);
    setAuthModalOpen(true);
  }, []);

  const applyAuthPayload = useCallback((data: AuthMePayload) => {
    setUser(data.user ?? null);
    setProfile(data.profile ?? null);
    setWatchHistory(Array.isArray(data.watchHistory) ? data.watchHistory : []);
    if (Array.isArray(data.privateStorageItems)) {
      setPrivateStorageItems(data.privateStorageItems);
    } else if (!data.user) {
      setPrivateStorageItems([]);
    }
    writeCachedAuthSnapshot(data.user ? data : null);
  }, []);

  useEffect(() => {
    let active = true;
    const loadSession = async () => {
      try {
        const res = await fetch('/api/auth/me', {
          credentials: 'include',
          cache: 'no-store',
        });
        if (res.ok && active) {
          const data = (await res.json()) as AuthMePayload;
          applyAuthPayload(data);
        }
      } catch {
        // Non-fatal; keep existing session state on transient network blips
      } finally {
        if (active) setAuthReady(true);
      }
    };
    void loadSession();
    return () => {
      active = false;
    };
  }, [applyAuthPayload]);

  const signInWithEmail = useCallback(
    async (email: string, password: string) => {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const data = (await res.json()) as AuthMePayload & { error?: string };
      if (!res.ok || !data.user) {
        throw new Error(data.error || 'Incorrect email or password.');
      }
      applyAuthPayload(data);
      setAuthModalOpen(false);
      toast.success('Welcome back to StreamVault');
    },
    [applyAuthPayload],
  );

  const signUpWithEmail = useCallback(
    async (name: string, email: string, password: string) => {
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ name: name.trim(), email: email.trim(), password }),
      });
      const data = (await res.json()) as AuthMePayload & { error?: string };
      if (!res.ok || !data.user) {
        throw new Error(data.error || 'Failed to create account.');
      }
      applyAuthPayload(data);
      setAuthModalOpen(false);
      toast.success('Account created & synced!');
    },
    [applyAuthPayload],
  );

  const logout = useCallback(async () => {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'StreamVault' },
    }).catch(() => undefined);
    writeCachedAuthSnapshot(null);
    setUser(null);
    setProfile(null);
    setWatchHistory([]);
    setPrivateStorageItems([]);
    toast.success('Signed out');
  }, []);

  const toggleWatchlist = useCallback(
    async (contentId: string) => {
      if (!user) {
        setAuthModalOpen(true);
        toast.info('Sign in to save titles to My List');
        return;
      }

      const currentList = profile?.watchlist ?? [];
      const exists = currentList.includes(contentId);

      const res = await fetch('/api/auth/watchlist', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ contentId }),
      });
      if (!res.ok) {
        toast.error('Unable to update My List.');
        return;
      }
      const data = (await res.json()) as { watchlist?: string[] };
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              watchlist: Array.isArray(data.watchlist) ? data.watchlist : prev.watchlist,
              updatedAtMs: Date.now(),
            }
          : prev,
      );
      toast.success(exists ? 'Removed from My List' : 'Added to My List');
    },
    [profile?.watchlist, user],
  );

  const applyStorageItemIds = useCallback(
    (
      storageItemIds: string[],
      fileSystem?: UserPrivateFileSystem,
      privateItem?: ContentItem,
    ) => {
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              storageItemIds,
              ...(fileSystem ? { fileSystem } : {}),
              updatedAtMs: Date.now(),
            }
          : prev,
      );
      if (privateItem && (privateItem.privateOnly || privateItem.printType === 'HQ')) {
        setPrivateStorageItems((prev) => [
          privateItem,
          ...prev.filter((i) => i.id !== privateItem.id),
        ]);
      }
    },
    [],
  );

  const removePrivateStorageItem = useCallback((contentId: string) => {
    setPrivateStorageItems((prev) => prev.filter((i) => i.id !== contentId));
  }, []);

  const syncPrivateStorageItem = useCallback((item: ContentItem) => {
    if (item.privateOnly || item.printType === 'HQ') {
      setPrivateStorageItems((prev) => [item, ...prev.filter((i) => i.id !== item.id)]);
    } else {
      setPrivateStorageItems((prev) => prev.filter((i) => i.id !== item.id));
    }
  }, []);

  const toggleStorageItem = useCallback(
    async (contentId: string) => {
      if (!user) {
        setAuthModalOpen(true);
        toast.info('Sign in to save titles to your 15 PB My Storage');
        return;
      }

      const currentIds = profile?.storageItemIds ?? [];
      const exists = currentIds.includes(contentId);

      const res = await fetch('/api/user/storage/toggle', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ contentId }),
      });
      if (!res.ok) {
        toast.error('Unable to update My Cloud Storage.');
        return;
      }
      const data = (await res.json()) as {
        storageItemIds?: string[];
        fileSystem?: UserPrivateFileSystem;
      };
      if (Array.isArray(data.storageItemIds)) {
        applyStorageItemIds(data.storageItemIds, data.fileSystem);
      }
      toast.success(exists ? 'Removed from My Storage' : 'Saved to 15 PB My Storage');
    },
    [applyStorageItemIds, profile?.storageItemIds, user],
  );

  const mutateUserFiles = useCallback(
    async (payload: UserFileManagerAction): Promise<UserPrivateFileSystem> => {
      if (!user) {
        setAuthModalOpen(true);
        throw new Error('Sign in required.');
      }
      const res = await fetch('/api/user/files', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        fileSystem?: UserPrivateFileSystem;
        storageItemIds?: string[];
        error?: string;
      };
      if (!res.ok || !data.fileSystem) {
        throw new Error(data.error || 'File manager action failed.');
      }
      applyStorageItemIds(
        Array.isArray(data.storageItemIds) ? data.storageItemIds : profile?.storageItemIds ?? [],
        data.fileSystem,
      );
      return data.fileSystem;
    },
    [applyStorageItemIds, profile?.storageItemIds, user],
  );

  const getLocalProgress = useCallback((contentId: string): number => {
    try {
      const raw = localStorage.getItem(`sv_progress_${contentId}`);
      if (!raw) return 0;
      const parsed = JSON.parse(raw) as { position?: number };
      return typeof parsed.position === 'number' && parsed.position > 5 ? parsed.position : 0;
    } catch {
      return 0;
    }
  }, []);

  const saveWatchProgress = useCallback(
    async (content: ContentItem, position: number, durationSec: number) => {
      try {
        localStorage.setItem(
          `sv_progress_${content.id}`,
          JSON.stringify({
            position: Math.floor(position),
            durationSec: Math.floor(durationSec),
            updatedAt: Date.now(),
          }),
        );
      } catch {
        // Ignore quota errors on localStorage
      }

      if (!user) return;
      try {
        const res = await fetch('/api/auth/history', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'StreamVault',
          },
          body: JSON.stringify({
            contentId: content.id,
            title: content.title.slice(0, 160),
            thumbnailUrl: content.thumbnailUrl.slice(0, 1000),
            position: Math.max(0, Math.floor(position)),
            durationSec: Math.max(0, Math.floor(durationSec)),
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { watchHistory?: WatchProgress[] };
          if (Array.isArray(data.watchHistory)) {
            setWatchHistory(data.watchHistory);
          }
        }
      } catch {
        // Non-fatal background progress sync
      }
    },
    [user],
  );

  return (
    <AuthContext.Provider
      value={{
        authReady,
        user,
        profile,
        watchHistory,
        privateStorageItems,
        authModalOpen,
        authModalTab,
        setAuthModalOpen,
        openAuthModal,
        signInWithEmail,
        signUpWithEmail,
        logout,
        toggleWatchlist,
        toggleStorageItem,
        applyStorageItemIds,
        removePrivateStorageItem,
        syncPrivateStorageItem,
        mutateUserFiles,
        saveWatchProgress,
        getLocalProgress,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

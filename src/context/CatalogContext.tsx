import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from 'sonner';
import { getAdminRequestHeaders } from '../lib/adminSession';
import { organizeCatalog } from '../lib/catalogOrganizer';
import { inferIndustryFromLanguage, validateContentInput, validateUserPublishInput } from '../lib/validation';
import type {
  AutoMetadataSuggestion,
  ContentFormInput,
  ContentItem,
  ContentType,
  OrganizedCatalog,
  TelegramStorageStatus,
  UserPublishInput,
  UserPublishResponse,
} from '../types/streamvault';

interface CatalogContextValue {
  items: ContentItem[];
  organized: OrganizedCatalog;
  loading: boolean;
  ensureCatalogLoaded: () => void;
  totalUsersCount: number;
  telegramStatus: TelegramStorageStatus | null;
  refreshAdminStats: () => Promise<void>;
  refreshTelegramStatus: () => Promise<void>;
  syncCatalogToTelegram: () => Promise<boolean>;
  recordPlayView: (item: ContentItem) => Promise<void>;
  createContent: (input: ContentFormInput) => Promise<{ id: string; persistedToCloud: boolean }>;
  updateContent: (id: string, input: ContentFormInput) => Promise<{ persistedToCloud: boolean }>;
  deleteContent: (id: string) => Promise<void>;
  bulkDeleteContent: (options: {
    ids?: string[];
    deleteAll?: boolean;
  }) => Promise<{ deletedCount: number; persistedToCloud: boolean }>;
  toggleFeatured: (item: ContentItem) => Promise<void>;
  fetchAutoMetadata: (
    title: string,
    year: number,
    type: ContentType,
    streamUrl?: string,
    language?: string,
  ) => Promise<AutoMetadataSuggestion>;
  publishUserContent: (input: UserPublishInput) => Promise<UserPublishResponse>;
  updateUserUpload: (
    id: string,
    input: UserPublishInput,
  ) => Promise<{ item: ContentItem; persistedToCloud: boolean; message: string }>;
  deleteUserUpload: (id: string) => Promise<void>;
}

const CatalogContext = createContext<CatalogContextValue | null>(null);
const CATALOG_CACHE_KEY = 'sv_catalog_cache_v1';

function readCachedCatalog(): ContentItem[] {
  try {
    const raw = sessionStorage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ContentItem[]) : [];
  } catch {
    return [];
  }
}

function writeCachedCatalog(items: ContentItem[]): void {
  try {
    sessionStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage limits
  }
}

function isStandaloneShareRoute(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.pathname.startsWith('/f/');
}

export function CatalogProvider({ children }: { children: React.ReactNode }) {
  const [catalogActivated, setCatalogActivated] = useState<boolean>(() => !isStandaloneShareRoute());
  const [serverItems, setServerItems] = useState<ContentItem[]>(() =>
    isStandaloneShareRoute() ? [] : readCachedCatalog(),
  );
  const [loading, setLoading] = useState(() =>
    isStandaloneShareRoute() ? false : readCachedCatalog().length === 0,
  );
  const ensureCatalogLoaded = useCallback(() => {
    setCatalogActivated(true);
  }, []);
  const [totalUsersCount, setTotalUsersCount] = useState(0);
  const [telegramStatus, setTelegramStatus] = useState<TelegramStorageStatus | null>(null);
  const recentWritesRef = useRef<Map<string, { item: ContentItem; at: number }>>(new Map());
  const recentDeletesRef = useRef<Map<string, number>>(new Map());

  const reconcileWithRecentWrites = useCallback((remoteItems: ContentItem[]): ContentItem[] => {
    const now = Date.now();
    const map = new Map<string, ContentItem>();
    for (const item of remoteItems) {
      const deletedAt = recentDeletesRef.current.get(item.id);
      if (deletedAt && now - deletedAt < 20_000 && deletedAt >= item.updatedAtMs) {
        continue;
      }
      if (deletedAt && now - deletedAt >= 20_000) {
        recentDeletesRef.current.delete(item.id);
      }
      map.set(item.id, item);
    }
    for (const [id, entry] of recentWritesRef.current.entries()) {
      if (now - entry.at >= 90_000) {
        recentWritesRef.current.delete(id);
        continue;
      }
      const existing = map.get(id);
      if (!existing || entry.item.updatedAtMs > existing.updatedAtMs) {
        map.set(id, entry.item);
      }
    }
    return Array.from(map.values());
  }, []);

  // Fetch public catalog cleanly & let Edge CDN prevent concurrent MTProto collisions
  useEffect(() => {
    if (!catalogActivated) return;
    let active = true;
    let inFlight = false;
    let lastFetchedAt = 0;

    const loadCatalog = async (force = false) => {
      if (inFlight) return;
      if (!force && Date.now() - lastFetchedAt < 15_000) return;
      inFlight = true;
      try {
        let needsFresh = false;
        try {
          const lastPub = Number(localStorage.getItem('sv_last_publish_at') || '0');
          if (lastPub > 0 && Date.now() - lastPub < 60_000) {
            needsFresh = true;
          }
        } catch {
          // Ignore storage error
        }
        const res = await fetch(needsFresh ? '/api/catalog?fresh=1' : '/api/catalog');
        if (res.ok) {
          lastFetchedAt = Date.now();
          const data = (await res.json()) as { items?: ContentItem[]; synced?: boolean };
          if (active && Array.isArray(data.items)) {
            setServerItems((prev) => {
              // Never wipe non-empty catalog with an unsynced empty response
              if (data.synced === false && data.items!.length === 0 && prev.length > 0) {
                return prev;
              }
              const merged = reconcileWithRecentWrites(data.items!);
              writeCachedCatalog(merged);
              return merged;
            });
          }
        }
      } catch {
        // Keep current catalog intact on transient network failure
      } finally {
        inFlight = false;
        if (active) setLoading(false);
      }
    };

    void loadCatalog(true);

    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadCatalog(true);
      }
    }, 45000);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void loadCatalog(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [catalogActivated, reconcileWithRecentWrites]);

  const items = useMemo(() => {
    return [...serverItems]
      .map((item) => ({
        ...item,
        industry: item.industry?.trim() || inferIndustryFromLanguage(item.language),
      }))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }, [serverItems]);

  const organized = useMemo(() => organizeCatalog(items), [items]);

  const refreshTelegramStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/tg/status', {
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      if (res.ok) {
        const data = (await res.json()) as TelegramStorageStatus;
        setTelegramStatus(data);
        if (typeof data.totalUsersCount === 'number') {
          setTotalUsersCount(data.totalUsersCount);
        }
      }
    } catch {
      // Non-admin or server offline
    }
  }, []);

  const refreshAdminStats = useCallback(async () => {
    try {
      const [statsRes, catRes] = await Promise.all([
        fetch('/api/admin/stats', {
          credentials: 'include',
          headers: getAdminRequestHeaders(),
        }),
        fetch('/api/catalog?fresh=1', { cache: 'no-store' }),
      ]);
      if (statsRes.ok) {
        const data = (await statsRes.json()) as { totalUsersCount?: number };
        if (typeof data.totalUsersCount === 'number') {
          setTotalUsersCount(data.totalUsersCount);
        }
      }
      if (catRes.ok) {
        const catData = (await catRes.json()) as { items?: ContentItem[]; synced?: boolean };
        if (Array.isArray(catData.items) && (catData.synced !== false || catData.items.length > 0)) {
          const merged = reconcileWithRecentWrites(catData.items);
          setServerItems(merged);
          writeCachedCatalog(merged);
        }
      }
    } catch {
      // Non-admin context
    }
    await refreshTelegramStatus();
  }, [reconcileWithRecentWrites, refreshTelegramStatus]);

  const syncCatalogToTelegram = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/admin/tg/sync', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      await refreshTelegramStatus();
      return res.ok;
    } catch {
      return false;
    }
  }, [refreshTelegramStatus]);

  const recordPlayView = useCallback(async (item: ContentItem) => {
    try {
      await fetch(`/api/view/${encodeURIComponent(item.id)}`, { method: 'POST' });
    } catch {
      // Non-blocking
    }
  }, []);

  const createContent = useCallback(
    async (input: ContentFormInput): Promise<{ id: string; persistedToCloud: boolean }> => {
      const validationError = validateContentInput(input);
      if (validationError) throw new Error(validationError);

      const res = await fetch('/api/admin/contents', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify(input),
      });

      const data = (await res.json()) as {
        item?: ContentItem;
        persistedToCloud?: boolean;
        error?: string;
      };
      if (!res.ok || !data.item) {
        throw new Error(data.error || 'Failed to publish title.');
      }

      const createdItem = data.item;
      recentDeletesRef.current.delete(createdItem.id);
      recentWritesRef.current.set(createdItem.id, { item: createdItem, at: Date.now() });
      setServerItems((prev) => {
        const next = [createdItem, ...prev.filter((i) => i.id !== createdItem.id)];
        writeCachedCatalog(next);
        return next;
      });
      return { id: createdItem.id, persistedToCloud: Boolean(data.persistedToCloud) };
    },
    [],
  );

  const updateContent = useCallback(
    async (id: string, input: ContentFormInput): Promise<{ persistedToCloud: boolean }> => {
      const validationError = validateContentInput(input);
      if (validationError) throw new Error(validationError);

      const res = await fetch(`/api/admin/contents/${encodeURIComponent(id)}`, {
        method: 'PUT',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify(input),
      });

      const data = (await res.json()) as {
        item?: ContentItem;
        persistedToCloud?: boolean;
        error?: string;
      };
      if (!res.ok || !data.item) {
        throw new Error(data.error || 'Failed to update title.');
      }

      recentDeletesRef.current.delete(id);
      recentWritesRef.current.set(id, { item: data.item, at: Date.now() });
      setServerItems((prev) => {
        const next = prev.map((i) => (i.id === id ? data.item! : i));
        writeCachedCatalog(next);
        return next;
      });
      return { persistedToCloud: Boolean(data.persistedToCloud) };
    },
    [],
  );

  const deleteContent = useCallback(async (id: string): Promise<void> => {
    const res = await fetch(`/api/admin/contents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: getAdminRequestHeaders(),
    });
    if (!res.ok && res.status !== 404) {
      const data = (await res.json()) as { error?: string };
      throw new Error(data.error || 'Failed to delete title.');
    }
    recentWritesRef.current.delete(id);
    recentDeletesRef.current.set(id, Date.now());
    setServerItems((prev) => {
      const next = prev.filter((i) => i.id !== id);
      writeCachedCatalog(next);
      return next;
    });
  }, []);

  const bulkDeleteContent = useCallback(
    async (options: {
      ids?: string[];
      deleteAll?: boolean;
    }): Promise<{ deletedCount: number; persistedToCloud: boolean }> => {
      const res = await fetch('/api/admin/contents/bulk-delete', {
        method: 'POST',
        credentials: 'include',
        headers: getAdminRequestHeaders(),
        body: JSON.stringify(options),
      });
      const data = (await res.json()) as {
        deletedCount?: number;
        deletedIds?: string[];
        persistedToCloud?: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to delete selected titles.');
      }

      const now = Date.now();
      const deletedList = Array.isArray(data.deletedIds)
        ? data.deletedIds
        : options.ids ?? [];
      const removedSet = new Set(deletedList);

      for (const id of deletedList) {
        recentWritesRef.current.delete(id);
        recentDeletesRef.current.set(id, now);
      }

      if (options.deleteAll) {
        setServerItems((prev) => {
          for (const item of prev) {
            recentWritesRef.current.delete(item.id);
            recentDeletesRef.current.set(item.id, now);
          }
          return [];
        });
        writeCachedCatalog([]);
      } else {
        setServerItems((prev) => {
          const next = prev.filter((i) => !removedSet.has(i.id));
          writeCachedCatalog(next);
          return next;
        });
      }

      return {
        deletedCount: data.deletedCount ?? deletedList.length,
        persistedToCloud: Boolean(data.persistedToCloud),
      };
    },
    [],
  );

  const toggleFeatured = useCallback(async (item: ContentItem): Promise<void> => {
    const nextFeatured = !item.featured;
    const res = await fetch(`/api/admin/contents/${encodeURIComponent(item.id)}/featured`, {
      method: 'PATCH',
      credentials: 'include',
      headers: getAdminRequestHeaders(),
    });
    const data = (await res.json()) as { item?: ContentItem; error?: string };
    if (!res.ok || !data.item) {
      throw new Error(data.error || 'Failed to toggle featured state.');
    }
    recentWritesRef.current.set(item.id, { item: data.item, at: Date.now() });
    setServerItems((prev) => {
      const next = prev.map((i) => (i.id === item.id ? data.item! : i));
      writeCachedCatalog(next);
      return next;
    });

    toast.success(
      nextFeatured
        ? `${item.title} featured in Hero Banner`
        : `${item.title} removed from Hero Banner`,
    );
  }, []);

  const fetchAutoMetadata = useCallback(
    async (
      title: string,
      year: number,
      type: ContentType,
      streamUrl?: string,
      language?: string,
    ): Promise<AutoMetadataSuggestion> => {
      const res = await fetch('/api/user/auto-metadata', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify({ title: title.trim(), year, type, streamUrl, language }),
      });
      const data = (await res.json()) as { metadata?: AutoMetadataSuggestion; error?: string };
      if (!res.ok || !data.metadata) {
        throw new Error(data.error || 'Unable to auto-fetch movie details.');
      }
      return data.metadata;
    },
    [],
  );

  const publishUserContent = useCallback(
    async (input: UserPublishInput): Promise<UserPublishResponse> => {
      const err = validateUserPublishInput({
        title: input.title,
        type: input.type,
        year: input.year,
        streamUrl: input.streamUrl,
        seasons: input.seasons,
      });
      if (err) throw new Error(err);

      const res = await fetch('/api/user/publish', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify(input),
      });
      const data = (await res.json()) as Partial<UserPublishResponse> & { error?: string };
      if (!res.ok || !data.item || !data.status) {
        throw new Error(data.error || 'Failed to publish to your 15 PB Cloud Storage.');
      }

      const published = data.item;
      if (!published.privateOnly && published.printType !== 'HQ') {
        try {
          localStorage.setItem('sv_last_publish_at', String(Date.now()));
        } catch {
          // Ignore storage error
        }
        recentDeletesRef.current.delete(published.id);
        recentWritesRef.current.set(published.id, { item: published, at: Date.now() });
        setServerItems((prev) => {
          const next = [published, ...prev.filter((i) => i.id !== published.id)];
          writeCachedCatalog(next);
          return next;
        });
      }

      return {
        status: data.status,
        item: published,
        storageItemIds: Array.isArray(data.storageItemIds) ? data.storageItemIds : [published.id],
        ...(data.fileSystem ? { fileSystem: data.fileSystem } : {}),
        persistedToCloud: Boolean(data.persistedToCloud),
        message: data.message || 'Saved to 15 PB My Storage!',
      };
    },
    [],
  );

  const updateUserUpload = useCallback(
    async (
      id: string,
      input: UserPublishInput,
    ): Promise<{ item: ContentItem; persistedToCloud: boolean; message: string }> => {
      const err = validateUserPublishInput({
        title: input.title,
        type: input.type,
        year: input.year,
        streamUrl: input.streamUrl,
        seasons: input.seasons,
      });
      if (err) throw new Error(err);

      const res = await fetch(`/api/user/uploads/${encodeURIComponent(id)}`, {
        method: 'PUT',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'StreamVault',
        },
        body: JSON.stringify(input),
      });
      const data = (await res.json()) as {
        item?: ContentItem;
        persistedToCloud?: boolean;
        message?: string;
        error?: string;
      };
      if (!res.ok || !data.item) {
        throw new Error(data.error || 'Failed to update upload.');
      }

      const updated = data.item;
      if (updated.privateOnly || updated.printType === 'HQ') {
        recentWritesRef.current.delete(updated.id);
        setServerItems((prev) => {
          const next = prev.filter((i) => i.id !== updated.id);
          writeCachedCatalog(next);
          return next;
        });
      } else {
        try {
          localStorage.setItem('sv_last_publish_at', String(Date.now()));
        } catch {
          // Ignore storage error
        }
        recentDeletesRef.current.delete(updated.id);
        recentWritesRef.current.set(updated.id, { item: updated, at: Date.now() });
        setServerItems((prev) => {
          const exists = prev.some((i) => i.id === updated.id);
          const next = exists
            ? prev.map((i) => (i.id === updated.id ? updated : i))
            : [updated, ...prev];
          writeCachedCatalog(next);
          return next;
        });
      }

      return {
        item: updated,
        persistedToCloud: Boolean(data.persistedToCloud),
        message: data.message || `Updated "${updated.title}"!`,
      };
    },
    [],
  );

  const deleteUserUpload = useCallback(async (id: string): Promise<void> => {
    const res = await fetch(`/api/user/uploads/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: { 'X-Requested-With': 'StreamVault' },
    });
    if (!res.ok && res.status !== 404) {
      const data = (await res.json()) as { error?: string };
      throw new Error(data.error || 'Failed to delete upload.');
    }
    recentWritesRef.current.delete(id);
    recentDeletesRef.current.set(id, Date.now());
    setServerItems((prev) => {
      const next = prev.filter((i) => i.id !== id);
      writeCachedCatalog(next);
      return next;
    });
  }, []);

  return (
    <CatalogContext.Provider
      value={{
        items,
        organized,
        loading,
        ensureCatalogLoaded,
        totalUsersCount,
        telegramStatus,
        refreshAdminStats,
        refreshTelegramStatus,
        syncCatalogToTelegram,
        recordPlayView,
        createContent,
        updateContent,
        deleteContent,
        bulkDeleteContent,
        toggleFeatured,
        fetchAutoMetadata,
        publishUserContent,
        updateUserUpload,
        deleteUserUpload,
      }}
    >
      {children}
    </CatalogContext.Provider>
  );
}

export function useCatalog(): CatalogContextValue {
  const ctx = useContext(CatalogContext);
  if (!ctx) throw new Error('useCatalog must be used inside CatalogProvider');
  return ctx;
}

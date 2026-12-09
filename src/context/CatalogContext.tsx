import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { getAdminRequestHeaders } from '../lib/adminSession';
import { organizeCatalog } from '../lib/catalogOrganizer';
import { inferIndustryFromLanguage, validateContentInput } from '../lib/validation';
import type {
  ContentFormInput,
  ContentItem,
  OrganizedCatalog,
  TelegramStorageStatus,
} from '../types/streamvault';

interface CatalogContextValue {
  items: ContentItem[];
  organized: OrganizedCatalog;
  loading: boolean;
  totalUsersCount: number;
  telegramStatus: TelegramStorageStatus | null;
  refreshAdminStats: () => Promise<void>;
  refreshTelegramStatus: () => Promise<void>;
  syncCatalogToTelegram: () => Promise<boolean>;
  recordPlayView: (item: ContentItem) => Promise<void>;
  createContent: (input: ContentFormInput) => Promise<{ id: string; persistedToCloud: boolean }>;
  updateContent: (id: string, input: ContentFormInput) => Promise<{ persistedToCloud: boolean }>;
  deleteContent: (id: string) => Promise<void>;
  toggleFeatured: (item: ContentItem) => Promise<void>;
}

const CatalogContext = createContext<CatalogContextValue | null>(null);

export function CatalogProvider({ children }: { children: React.ReactNode }) {
  const [serverItems, setServerItems] = useState<ContentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalUsersCount, setTotalUsersCount] = useState(0);
  const [telegramStatus, setTelegramStatus] = useState<TelegramStorageStatus | null>(null);

  // Load edge-cached catalog & subscribe to live Server-Sent Events for instant Netflix-style updates across all viewers
  useEffect(() => {
    let active = true;

    const loadCatalog = async () => {
      try {
        const res = await fetch('/api/catalog');
        if (res.ok) {
          const data = (await res.json()) as { items?: ContentItem[] };
          if (active && Array.isArray(data.items)) {
            setServerItems(data.items);
          }
        }
      } catch {
        // Non-fatal; SSE or next poll will populate
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadCatalog();

    const pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadCatalog();
      }
    }, 30000);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void loadCatalog();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const eventSource = new EventSource('/api/catalog/stream');
    eventSource.addEventListener('catalog', (event: MessageEvent) => {
      try {
        const payload = JSON.parse(String(event.data)) as { items?: ContentItem[] };
        if (active && Array.isArray(payload.items)) {
          setServerItems(payload.items);
          setLoading(false);
        }
      } catch {
        // Ignore malformed frame
      }
    });

    return () => {
      active = false;
      window.clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      eventSource.close();
    };
  }, []);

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
      const res = await fetch('/api/admin/stats', {
        credentials: 'include',
        headers: getAdminRequestHeaders(),
      });
      if (res.ok) {
        const data = (await res.json()) as { totalUsersCount?: number };
        if (typeof data.totalUsersCount === 'number') {
          setTotalUsersCount(data.totalUsersCount);
        }
      }
    } catch {
      // Non-admin context
    }
    await refreshTelegramStatus();
  }, [refreshTelegramStatus]);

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
      setServerItems((prev) => [createdItem, ...prev.filter((i) => i.id !== createdItem.id)]);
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

      setServerItems((prev) => prev.map((i) => (i.id === id ? data.item! : i)));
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
    setServerItems((prev) => prev.filter((i) => i.id !== id));
  }, []);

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
    setServerItems((prev) => prev.map((i) => (i.id === item.id ? data.item! : i)));

    toast.success(
      nextFeatured
        ? `${item.title} featured in Hero Banner`
        : `${item.title} removed from Hero Banner`,
    );
  }, []);

  return (
    <CatalogContext.Provider
      value={{
        items,
        organized,
        loading,
        totalUsersCount,
        telegramStatus,
        refreshAdminStats,
        refreshTelegramStatus,
        syncCatalogToTelegram,
        recordPlayView,
        createContent,
        updateContent,
        deleteContent,
        toggleFeatured,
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

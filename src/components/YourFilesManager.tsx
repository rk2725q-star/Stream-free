import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckSquare,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  Folder,
  FolderInput,
  FolderPlus,
  Grid,
  List,
  Loader2,
  Lock,
  Pencil,
  Play,
  Search,
  Sparkles,
  Square,
  Star,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { useAuth, type UserFileManagerAction } from '../context/AuthContext';
import { usePlayback } from '../context/PlaybackContext';
import { summarizeSeriesDuration } from '../lib/validation';
import type {
  ContentItem,
  UserPrivateFileEntry,
  UserPrivateFileSystem,
  UserPrivateFolder,
} from '../types/streamvault';
import { MediaThumbnail } from './MediaThumbnail';

interface YourFilesManagerProps {
  items: ContentItem[];
  currentFolderId: string | null;
  onFolderChange: (folderId: string | null) => void;
  onPlayItem: (item: ContentItem) => void;
  onOpenWatchPage: (itemId: string) => void;
  currentUserUid?: string;
  onEditUpload?: (item: ContentItem) => void;
}

type NodeRef = { kind: 'folder' | 'file'; id: string };

export function YourFilesManager({
  items,
  currentFolderId,
  onFolderChange,
  onPlayItem,
  onOpenWatchPage,
  currentUserUid,
  onEditUpload,
}: YourFilesManagerProps) {
  const { profile, mutateUserFiles } = useAuth();
  const { downloadContent } = usePlayback();

  const fileSystem: UserPrivateFileSystem = useMemo(
    () => profile?.fileSystem ?? { folders: [], files: [] },
    [profile?.fileSystem],
  );

  const catalogMap = useMemo(() => {
    const map = new Map<string, ContentItem>();
    for (const item of items) map.set(item.id, item);
    return map;
  }, [items]);

  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  // Dialog states
  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renameTarget, setRenameTarget] = useState<{
    kind: 'folder' | 'file';
    id: string;
    currentName: string;
  } | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [transferModal, setTransferModal] = useState<{
    mode: 'move' | 'copy';
    refs: NodeRef[];
    label: string;
  } | null>(null);
  const [transferTargetId, setTransferTargetId] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    refs: NodeRef[];
    label: string;
    isFolder: boolean;
  } | null>(null);

  // Build breadcrumb path from root to currentFolderId
  const breadcrumbs = useMemo(() => {
    const chain: UserPrivateFolder[] = [];
    const seen = new Set<string>();
    let cursor = currentFolderId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const found = fileSystem.folders.find((f) => f.id === cursor);
      if (!found) break;
      chain.unshift(found);
      cursor = found.parentId;
    }
    return chain;
  }, [currentFolderId, fileSystem.folders]);

  const activeFolderExists =
    currentFolderId === null || fileSystem.folders.some((f) => f.id === currentFolderId);
  const safeFolderId = activeFolderExists ? currentFolderId : null;

  // Count nested items per folder for MX Player style sub-counts
  const folderStats = useMemo(() => {
    const map = new Map<string, { folders: number; files: number }>();
    for (const f of fileSystem.folders) {
      map.set(f.id, { folders: 0, files: 0 });
    }
    for (const f of fileSystem.folders) {
      if (f.parentId && map.has(f.parentId)) {
        map.get(f.parentId)!.folders += 1;
      }
    }
    for (const file of fileSystem.files) {
      if (file.folderId && map.has(file.folderId) && catalogMap.has(file.contentId)) {
        map.get(file.folderId)!.files += 1;
      }
    }
    return map;
  }, [catalogMap, fileSystem.files, fileSystem.folders]);

  // Visible folders & files in current directory (or search across all if searching)
  const { visibleFolders, visibleFiles } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const validFiles = fileSystem.files.filter((f) => catalogMap.has(f.contentId));

    if (q) {
      return {
        visibleFolders: fileSystem.folders
          .filter((f) => f.name.toLowerCase().includes(q))
          .sort((a, b) => a.name.localeCompare(b.name)),
        visibleFiles: validFiles.filter((f) => {
          const item = catalogMap.get(f.contentId)!;
          const display = (f.customName || item.title).toLowerCase();
          return (
            display.includes(q) ||
            item.language.toLowerCase().includes(q) ||
            String(item.year).includes(q)
          );
        }),
      };
    }

    return {
      visibleFolders: fileSystem.folders
        .filter((f) => f.parentId === safeFolderId)
        .sort((a, b) => a.name.localeCompare(b.name)),
      visibleFiles: validFiles.filter((f) => f.folderId === safeFolderId),
    };
  }, [catalogMap, fileSystem.files, fileSystem.folders, safeFolderId, searchQuery]);

  // Single-level drill-down folder navigation state for Move / Copy picker modal
  const excludedTransferIds = useMemo(() => {
    const blocked = new Set<string>();
    if (!transferModal || transferModal.mode !== 'move') return blocked;
    const queue = transferModal.refs
      .filter((r) => r.kind === 'folder')
      .map((r) => r.id);
    while (queue.length > 0) {
      const fid = queue.shift()!;
      if (blocked.has(fid)) continue;
      blocked.add(fid);
      for (const child of fileSystem.folders) {
        if (child.parentId === fid) queue.push(child.id);
      }
    }
    return blocked;
  }, [fileSystem.folders, transferModal]);

  const transferBreadcrumbs = useMemo(() => {
    const chain: UserPrivateFolder[] = [];
    const seen = new Set<string>();
    let cursor = transferTargetId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const found = fileSystem.folders.find((f) => f.id === cursor);
      if (!found) break;
      chain.unshift(found);
      cursor = found.parentId;
    }
    return chain;
  }, [fileSystem.folders, transferTargetId]);

  const transferChildFolders = useMemo(
    () =>
      fileSystem.folders
        .filter((f) => f.parentId === transferTargetId && !excludedTransferIds.has(f.id))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [excludedTransferIds, fileSystem.folders, transferTargetId],
  );

  const runAction = async (payload: UserFileManagerAction, successMessage: string) => {
    setBusy(true);
    try {
      await mutateUserFiles(payload);
      toast.success(successMessage);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to update Your Files.');
    } finally {
      setBusy(false);
    }
  };

  const toggleSelect = (kind: 'folder' | 'file', id: string) => {
    const key = `${kind}:${id}`;
    setSelectedKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const selectedRefs: NodeRef[] = useMemo(
    () =>
      selectedKeys.map((k) => {
        const [kind, id] = k.split(':') as ['folder' | 'file', string];
        return { kind, id };
      }),
    [selectedKeys],
  );

  const handleCreateFolderSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    await runAction(
      { action: 'create_folder', name: newFolderName.trim(), parentId: safeFolderId },
      `Folder "${newFolderName.trim()}" created`,
    );
    setNewFolderName('');
    setFolderModalOpen(false);
  };

  const handleRenameSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    await runAction(
      {
        action: 'rename',
        kind: renameTarget.kind,
        id: renameTarget.id,
        name: renameValue.trim(),
      },
      'Renamed in Your Files',
    );
    setRenameTarget(null);
    setRenameValue('');
  };

  const openTransfer = (mode: 'move' | 'copy', refs: NodeRef[], label: string) => {
    setTransferTargetId(safeFolderId);
    setTransferModal({ mode, refs, label });
  };

  const handleTransferConfirm = async () => {
    if (!transferModal) return;
    const targetName =
      transferTargetId === null
        ? 'Root'
        : fileSystem.folders.find((f) => f.id === transferTargetId)?.name || 'folder';
    await runAction(
      {
        action: transferModal.mode,
        items: transferModal.refs,
        targetFolderId: transferTargetId,
      },
      transferModal.mode === 'move'
        ? `Moved ${transferModal.label} to ${targetName}`
        : `Copied ${transferModal.label} to ${targetName}`,
    );
    setTransferModal(null);
    setSelectedKeys([]);
    setSelectMode(false);
  };

  const requestDeleteRefs = (refs: NodeRef[], label: string, isFolder = false) => {
    setDeleteConfirm({ refs, label, isFolder });
  };

  const confirmDeleteRefs = async () => {
    if (!deleteConfirm) return;
    const { refs, label } = deleteConfirm;
    await runAction(
      { action: 'delete', items: refs },
      `Removed ${label} from Your Files (public uploads stay intact)`,
    );
    setDeleteConfirm(null);
    setSelectedKeys([]);
    setSelectMode(false);
  };

  const resolveDisplayFile = (entry: UserPrivateFileEntry) => {
    const item = catalogMap.get(entry.contentId);
    if (!item) return null;
    return {
      entry,
      item,
      displayName: entry.customName || item.title,
    };
  };

  return (
    <section className="space-y-4">
      {/* Header & Privacy Indicator */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-zinc-800 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="font-display text-xl sm:text-2xl font-bold text-white">Your Files</h2>
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-zinc-900 border border-zinc-700 text-[11px] font-medium text-emerald-300">
              <Lock className="w-3 h-3" />
              Private Organizer · Only visible to you
            </span>
          </div>
          <p className="text-xs sm:text-sm text-zinc-400">
            MX-style private media manager: create folders, move, copy, or rename how you like without changing public uploads.
          </p>
        </div>

        {/* File Manager Toolbar */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setNewFolderName('');
              setFolderModalOpen(true);
            }}
            className="min-h-9 px-3 py-1.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            New Folder
          </button>

          <button
            type="button"
            disabled={busy || fileSystem.files.length === 0}
            onClick={() =>
              void runAction(
                { action: 'auto_organize' },
                'Auto-sorted unfiled titles into Movies & Web Series folders',
              )
            }
            className="min-h-9 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 border border-zinc-700 text-zinc-200 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Sparkles className="w-3.5 h-3.5 text-amber-400" />
            MX Auto-Sort
          </button>

          <button
            type="button"
            onClick={() => {
              setSelectMode((v) => !v);
              setSelectedKeys([]);
            }}
            className={`min-h-9 px-3 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer ${
              selectMode
                ? 'bg-zinc-100 border-zinc-100 text-zinc-950 font-semibold'
                : 'bg-zinc-900 hover:bg-zinc-800 border-zinc-700 text-zinc-200'
            }`}
          >
            <CheckSquare className="w-3.5 h-3.5" />
            {selectMode ? 'Cancel Select' : 'Select'}
          </button>

          <div className="inline-flex rounded-lg bg-zinc-900 border border-zinc-800 p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              aria-label="Grid view"
              className={`p-1.5 rounded-md cursor-pointer ${
                viewMode === 'grid' ? 'bg-zinc-100 text-zinc-950' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Grid className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('list')}
              aria-label="List view"
              className={`p-1.5 rounded-md cursor-pointer ${
                viewMode === 'list' ? 'bg-zinc-100 text-zinc-950' : 'text-zinc-400 hover:text-white'
              }`}
            >
              <List className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Breadcrumb Path + Folder Search */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar text-xs sm:text-sm py-1">
          {safeFolderId !== null && (
            <button
              type="button"
              onClick={() => {
                const parent = breadcrumbs[breadcrumbs.length - 1]?.parentId ?? null;
                onFolderChange(parent);
              }}
              aria-label="Go up one folder"
              className="p-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-zinc-300 hover:text-white cursor-pointer shrink-0 mr-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              onFolderChange(null);
            }}
            className={`px-2 py-1 rounded-md font-medium whitespace-nowrap cursor-pointer ${
              safeFolderId === null && !searchQuery
                ? 'bg-zinc-800 text-white'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            Your Files
          </button>
          {breadcrumbs.map((crumb, idx) => (
            <React.Fragment key={crumb.id}>
              <ChevronRight className="w-3.5 h-3.5 text-zinc-600 shrink-0" />
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  onFolderChange(crumb.id);
                }}
                className={`px-2 py-1 rounded-md font-medium whitespace-nowrap cursor-pointer ${
                  idx === breadcrumbs.length - 1
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                {crumb.name}
              </button>
            </React.Fragment>
          ))}
        </div>

        <div className="relative sm:w-64">
          <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search folders & files..."
            className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-zinc-600"
          />
        </div>
      </div>

      {/* Multi-Select Bulk Action Bar */}
      {selectMode && selectedRefs.length > 0 && (
        <div className="rounded-xl border border-zinc-700 bg-zinc-900/95 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-white">
            {selectedRefs.length} {selectedRefs.length === 1 ? 'item' : 'items'} selected
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => openTransfer('move', selectedRefs, `${selectedRefs.length} items`)}
              className="min-h-8 px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <FolderInput className="w-3.5 h-3.5" />
              Move
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => openTransfer('copy', selectedRefs, `${selectedRefs.length} items`)}
              className="min-h-8 px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              Copy
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                requestDeleteRefs(
                  selectedRefs,
                  `${selectedRefs.length} ${selectedRefs.length === 1 ? 'item' : 'items'}`,
                  selectedRefs.some((r) => r.kind === 'folder'),
                )
              }
              className="min-h-8 px-3 py-1 rounded-lg bg-red-950/70 hover:bg-red-900/80 border border-red-800 text-xs font-medium text-red-200 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Remove
            </button>
          </div>
        </div>
      )}

      {/* Empty Folder State */}
      {visibleFolders.length === 0 && visibleFiles.length === 0 ? (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-10 text-center space-y-2.5">
          <Folder className="w-9 h-9 text-amber-400/70 mx-auto" />
          <p className="text-sm sm:text-base font-medium text-zinc-200">
            {searchQuery
              ? `No folders or files matching "${searchQuery}"`
              : safeFolderId
                ? 'This folder is empty'
                : 'Your private cloud organizer is ready'}
          </p>
          <p className="text-xs text-zinc-400 max-w-md mx-auto">
            Upload a movie/series above, create folders, or move/copy saved titles here to organize your personal 15 PB library.
          </p>
        </div>
      ) : viewMode === 'grid' ? (
        <div className="space-y-5">
          {/* Folders Grid */}
          {visibleFolders.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3.5">
              {visibleFolders.map((folder) => {
                const stats = folderStats.get(folder.id) ?? { folders: 0, files: 0 };
                const isSelected = selectedKeys.includes(`folder:${folder.id}`);
                const countParts: string[] = [];
                if (stats.folders > 0) countParts.push(`${stats.folders} folders`);
                countParts.push(`${stats.files} ${stats.files === 1 ? 'file' : 'files'}`);
                return (
                  <div
                    key={folder.id}
                    className={`rounded-xl border p-3.5 bg-zinc-900/60 transition-colors space-y-3 ${
                      isSelected ? 'border-[#E50914]' : 'border-zinc-800 hover:border-zinc-700'
                    }`}
                  >
                    <div
                      onClick={() =>
                        selectMode
                          ? toggleSelect('folder', folder.id)
                          : (setSearchQuery(''), onFolderChange(folder.id))
                      }
                      className="flex items-center gap-3 cursor-pointer"
                    >
                      {selectMode && (
                        <span className="text-zinc-300 shrink-0">
                          {isSelected ? (
                            <CheckSquare className="w-4 h-4 text-[#E50914]" />
                          ) : (
                            <Square className="w-4 h-4" />
                          )}
                        </span>
                      )}
                      <div className="w-10 h-10 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0">
                        <Folder className="w-5 h-5 text-amber-400 fill-amber-400/20" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-white truncate">{folder.name}</p>
                        <p className="text-[11px] text-zinc-400">{countParts.join(' · ')}</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 pt-2 border-t border-zinc-800/80 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          setRenameTarget({ kind: 'folder', id: folder.id, currentName: folder.name });
                          setRenameValue(folder.name);
                        }}
                        className="px-2 py-1 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Edit3 className="w-3 h-3" />
                        Rename
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          openTransfer('move', [{ kind: 'folder', id: folder.id }], `"${folder.name}"`)
                        }
                        className="px-2 py-1 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <FolderInput className="w-3 h-3" />
                        Move
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          openTransfer('copy', [{ kind: 'folder', id: folder.id }], `"${folder.name}"`)
                        }
                        className="px-2 py-1 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                        Copy
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          requestDeleteRefs(
                            [{ kind: 'folder', id: folder.id }],
                            `folder "${folder.name}"`,
                            true,
                          )
                        }
                        aria-label={`Delete folder ${folder.name}`}
                        className="ml-auto px-2 py-1 rounded bg-zinc-950 hover:bg-red-950/70 border border-zinc-800 text-zinc-400 hover:text-red-300 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Files Grid */}
          {visibleFiles.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {visibleFiles.map((entry) => {
                const resolved = resolveDisplayFile(entry);
                if (!resolved) return null;
                const { item, displayName } = resolved;
                const isSeries = item.type === 'series';
                const runtimeLabel = isSeries ? summarizeSeriesDuration(item.seasons) : item.duration;
                const isSelected = selectedKeys.includes(`file:${entry.id}`);
                return (
                  <article
                    key={entry.id}
                    className={`rounded-2xl border bg-zinc-900/50 overflow-hidden flex flex-col group ${
                      isSelected ? 'border-[#E50914]' : 'border-zinc-800'
                    }`}
                  >
                    <div
                      onClick={() =>
                        selectMode ? toggleSelect('file', entry.id) : onPlayItem(item)
                      }
                      className="relative aspect-video bg-zinc-950 cursor-pointer overflow-hidden"
                    >
                      <MediaThumbnail
                        src={item.thumbnailUrl}
                        alt={displayName}
                        title={displayName}
                        year={item.year}
                        mediaType={item.type}
                        language={item.language}
                      />
                      {selectMode && (
                        <div className="absolute top-2.5 right-2.5 p-1 rounded-md bg-black/75 text-white">
                          {isSelected ? (
                            <CheckSquare className="w-4 h-4 text-[#E50914]" />
                          ) : (
                            <Square className="w-4 h-4" />
                          )}
                        </div>
                      )}
                      <div className="absolute inset-0 bg-black/45 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                        <div className="w-11 h-11 rounded-full bg-[#E50914] text-white flex items-center justify-center shadow-xl">
                          <Play className="w-5 h-5 fill-white ml-0.5" />
                        </div>
                      </div>
                    </div>

                    <div className="p-3.5 flex-1 flex flex-col justify-between gap-2.5">
                      <div className="space-y-0.5">
                        <h3
                          onClick={() => onOpenWatchPage(item.id)}
                          className="text-sm font-semibold text-white truncate cursor-pointer hover:text-zinc-200"
                        >
                          {displayName}
                        </h3>
                        <p className="text-xs text-zinc-400 flex items-center gap-1.5 truncate">
                          <span className={isSeries ? 'text-amber-400 font-semibold' : 'text-zinc-300'}>
                            {isSeries ? 'Series' : 'Movie'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular">{item.year}</span>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-0.5 text-amber-400 font-mono-tabular">
                            <Star className="w-3 h-3 fill-amber-400" />
                            {item.imdb.toFixed(1)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">{runtimeLabel}</span>
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-zinc-800/80 text-[11px]">
                        <button
                          type="button"
                          onClick={() => onPlayItem(item)}
                          className="px-2.5 py-1 rounded bg-[#E50914] hover:bg-[#c80812] text-white font-semibold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Play className="w-3 h-3 fill-white" />
                          Play
                        </button>
                        {!/\.m3u8(\?|$)|youtube\.com|youtu\.be|vimeo\.com/i.test(item.streamUrl) && (
                          <button
                            type="button"
                            onClick={() => void downloadContent(item)}
                            title={`Download ${displayName}`}
                            aria-label={`Download ${displayName}`}
                            className="px-2 py-1 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-emerald-400 inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Download className="w-3 h-3" />
                          </button>
                        )}
                        {currentUserUid && item.uploadedByUid === currentUserUid && onEditUpload && (
                          <button
                            type="button"
                            onClick={() => onEditUpload(item)}
                            title={`Edit "${item.title}" details, URL & seasons`}
                            className="px-2 py-1 rounded bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-sky-200 font-medium inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Pencil className="w-3 h-3" />
                            Edit
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setRenameTarget({ kind: 'file', id: entry.id, currentName: displayName });
                            setRenameValue(displayName);
                          }}
                          className="px-2 py-1 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Edit3 className="w-3 h-3" />
                          Rename
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            openTransfer('move', [{ kind: 'file', id: entry.id }], `"${displayName}"`)
                          }
                          className="px-2 py-1 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                        >
                          <FolderInput className="w-3 h-3" />
                          Move
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            openTransfer('copy', [{ kind: 'file', id: entry.id }], `"${displayName}"`)
                          }
                          className="px-2 py-1 rounded bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          Copy
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            requestDeleteRefs([{ kind: 'file', id: entry.id }], `"${displayName}"`)
                          }
                          aria-label={`Remove ${displayName} from Your Files`}
                          className="ml-auto px-2 py-1 rounded bg-zinc-950 hover:bg-red-950/70 border border-zinc-800 text-zinc-400 hover:text-red-300 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* MX Player Style Compact List View */
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/40 divide-y divide-zinc-800/80 overflow-hidden">
          {visibleFolders.map((folder) => {
            const stats = folderStats.get(folder.id) ?? { folders: 0, files: 0 };
            const isSelected = selectedKeys.includes(`folder:${folder.id}`);
            return (
              <div
                key={folder.id}
                className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-zinc-900/80 transition-colors"
              >
                <div
                  onClick={() =>
                    selectMode
                      ? toggleSelect('folder', folder.id)
                      : (setSearchQuery(''), onFolderChange(folder.id))
                  }
                  className="flex items-center gap-3 min-w-0 flex-1 cursor-pointer"
                >
                  {selectMode && (
                    <span className="text-zinc-300">
                      {isSelected ? (
                        <CheckSquare className="w-4 h-4 text-[#E50914]" />
                      ) : (
                        <Square className="w-4 h-4" />
                      )}
                    </span>
                  )}
                  <Folder className="w-5 h-5 text-amber-400 fill-amber-400/20 shrink-0" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white truncate">{folder.name}</p>
                    <p className="text-xs text-zinc-400">
                      {stats.folders > 0 ? `${stats.folders} folders · ` : ''}
                      {stats.files} {stats.files === 1 ? 'file' : 'files'}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setRenameTarget({ kind: 'folder', id: folder.id, currentName: folder.name });
                      setRenameValue(folder.name);
                    }}
                    aria-label="Rename folder"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openTransfer('move', [{ kind: 'folder', id: folder.id }], `"${folder.name}"`)
                    }
                    aria-label="Move folder"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <FolderInput className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openTransfer('copy', [{ kind: 'folder', id: folder.id }], `"${folder.name}"`)
                    }
                    aria-label="Copy folder"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      requestDeleteRefs(
                        [{ kind: 'folder', id: folder.id }],
                        `folder "${folder.name}"`,
                        true,
                      )
                    }
                    aria-label="Delete folder"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-400 hover:text-red-300 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}

          {visibleFiles.map((entry) => {
            const resolved = resolveDisplayFile(entry);
            if (!resolved) return null;
            const { item, displayName } = resolved;
            const isSeries = item.type === 'series';
            const isSelected = selectedKeys.includes(`file:${entry.id}`);
            return (
              <div
                key={entry.id}
                className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-zinc-900/80 transition-colors"
              >
                <div
                  onClick={() => (selectMode ? toggleSelect('file', entry.id) : onPlayItem(item))}
                  className="flex items-center gap-3 min-w-0 flex-1 cursor-pointer"
                >
                  {selectMode && (
                    <span className="text-zinc-300">
                      {isSelected ? (
                        <CheckSquare className="w-4 h-4 text-[#E50914]" />
                      ) : (
                        <Square className="w-4 h-4" />
                      )}
                    </span>
                  )}
                  <div className="w-20 aspect-video rounded-md overflow-hidden border border-zinc-800 bg-zinc-950 shrink-0">
                    <MediaThumbnail
                      src={item.thumbnailUrl}
                      alt={displayName}
                      title={displayName}
                      year={item.year}
                      mediaType={item.type}
                      language={item.language}
                      variant="compact"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white truncate">{displayName}</p>
                    <p className="text-xs text-zinc-400 truncate">
                      {isSeries ? 'Series' : 'Movie'} · {item.year} · {item.language}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => onPlayItem(item)}
                    aria-label={`Play ${displayName}`}
                    className="p-1.5 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5 fill-white" />
                  </button>
                  {currentUserUid && item.uploadedByUid === currentUserUid && onEditUpload && (
                    <button
                      type="button"
                      onClick={() => onEditUpload(item)}
                      aria-label={`Edit upload ${item.title}`}
                      title="Edit upload details, URL & seasons"
                      className="p-1.5 rounded-lg bg-sky-500/15 border border-sky-500/40 text-sky-300 hover:text-white cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setRenameTarget({ kind: 'file', id: entry.id, currentName: displayName });
                      setRenameValue(displayName);
                    }}
                    aria-label="Rename"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openTransfer('move', [{ kind: 'file', id: entry.id }], `"${displayName}"`)
                    }
                    aria-label="Move"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <FolderInput className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      openTransfer('copy', [{ kind: 'file', id: entry.id }], `"${displayName}"`)
                    }
                    aria-label="Copy"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-300 hover:text-white cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      requestDeleteRefs([{ kind: 'file', id: entry.id }], `"${displayName}"`)
                    }
                    aria-label="Remove"
                    className="p-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-400 hover:text-red-300 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create Folder Modal */}
      {folderModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setFolderModalOpen(false)}
        >
          <form
            onSubmit={handleCreateFolderSubmit}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4 shadow-2xl"
          >
            <h3 className="font-display text-base font-bold text-white">Create New Folder</h3>
            <input
              type="text"
              autoFocus
              required
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder="e.g. Tamil Movies, Favorites, Action"
              className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-sm text-white focus:outline-none focus:border-zinc-500"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setFolderModalOpen(false)}
                className="px-4 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-medium text-zinc-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Rename Modal */}
      {renameTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setRenameTarget(null)}
        >
          <form
            onSubmit={handleRenameSubmit}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4 shadow-2xl"
          >
            <div>
              <h3 className="font-display text-base font-bold text-white">
                Rename {renameTarget.kind === 'folder' ? 'Folder' : 'File Label'}
              </h3>
              {renameTarget.kind === 'file' && (
                <p className="text-[11px] text-zinc-400 mt-0.5">
                  Private to Your Files — does not change the public site title.
                </p>
              )}
            </div>
            <input
              type="text"
              autoFocus
              required
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-lg bg-zinc-900 border border-zinc-700 text-sm text-white focus:outline-none focus:border-zinc-500"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="px-4 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-medium text-zinc-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Save Name
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Move / Copy Drill-Down Destination Folder Picker Modal */}
      {transferModal && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setTransferModal(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-3.5 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-display text-base font-bold text-white truncate">
                  {transferModal.mode === 'move' ? 'Move' : 'Copy'} {transferModal.label}
                </h3>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Tap a folder to open subfolders, then tap &ldquo;
                  {transferModal.mode === 'move' ? 'Move Here' : 'Copy Here'}&rdquo;
                </p>
              </div>
              {transferTargetId !== null && (
                <button
                  type="button"
                  onClick={() => {
                    const parent =
                      fileSystem.folders.find((f) => f.id === transferTargetId)?.parentId ?? null;
                    setTransferTargetId(parent);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-[11px] font-medium text-zinc-300 hover:text-white inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <ArrowLeft className="w-3 h-3" />
                  Back
                </button>
              )}
            </div>

            {/* Drill-down Breadcrumb Bar */}
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar py-1 px-2.5 rounded-lg bg-zinc-900/80 border border-zinc-800/80 text-xs">
              <button
                type="button"
                onClick={() => setTransferTargetId(null)}
                className={`px-1.5 py-0.5 rounded font-medium whitespace-nowrap cursor-pointer ${
                  transferTargetId === null ? 'bg-[#E50914]/25 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                Your Files (Root)
              </button>
              {transferBreadcrumbs.map((crumb, idx) => (
                <React.Fragment key={crumb.id}>
                  <ChevronRight className="w-3 h-3 text-zinc-600 shrink-0" />
                  <button
                    type="button"
                    onClick={() => setTransferTargetId(crumb.id)}
                    className={`px-1.5 py-0.5 rounded font-medium whitespace-nowrap cursor-pointer ${
                      idx === transferBreadcrumbs.length - 1
                        ? 'bg-[#E50914]/25 text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {crumb.name}
                  </button>
                </React.Fragment>
              ))}
            </div>

            {/* Only Immediate Subfolders of Active Level */}
            <div className="max-h-60 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900/40 divide-y divide-zinc-800/70">
              {transferChildFolders.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-zinc-500">
                  No subfolders inside{' '}
                  <span className="text-zinc-300 font-medium">
                    {transferBreadcrumbs[transferBreadcrumbs.length - 1]?.name || 'Root'}
                  </span>
                  . Tap &ldquo;{transferModal.mode === 'move' ? 'Move Here' : 'Copy Here'}&rdquo; below to place here.
                </div>
              ) : (
                transferChildFolders.map((folder) => {
                  const subCount = (folderStats.get(folder.id)?.folders || 0);
                  const fileCount = (folderStats.get(folder.id)?.files || 0);
                  return (
                    <button
                      key={folder.id}
                      type="button"
                      onClick={() => setTransferTargetId(folder.id)}
                      className="w-full px-3.5 py-2.5 text-left text-xs flex items-center justify-between gap-2 text-zinc-200 hover:bg-zinc-900 cursor-pointer transition-colors"
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Folder className="w-4 h-4 text-amber-400 shrink-0" />
                        <span className="font-medium truncate">{folder.name}</span>
                      </span>
                      <span className="flex items-center gap-1.5 text-[11px] text-zinc-500 shrink-0">
                        {subCount > 0 && <span>{subCount} sub</span>}
                        {fileCount > 0 && <span>{fileCount} files</span>}
                        <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[11px] text-zinc-400 truncate">
                Destination:{' '}
                <strong className="text-zinc-200">
                  {transferBreadcrumbs.length > 0
                    ? transferBreadcrumbs.map((c) => c.name).join(' / ')
                    : 'Your Files (Root)'}
                </strong>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setTransferModal(null)}
                  className="px-3.5 py-2 rounded-lg bg-zinc-900 border border-zinc-800 text-xs font-medium text-zinc-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleTransferConfirm()}
                  className="px-4 py-2 rounded-lg bg-[#E50914] hover:bg-[#c80812] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {transferModal.mode === 'move' ? 'Move Here' : 'Copy Here'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal (Folder / File / Multi-select) */}
      {deleteConfirm && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !busy && setDeleteConfirm(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-4 shadow-2xl"
          >
            <div className="space-y-1.5">
              <h3 className="font-display text-base font-bold text-white flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-red-400 shrink-0" />
                Delete {deleteConfirm.label}?
              </h3>
              <p className="text-xs text-zinc-400 leading-relaxed">
                {deleteConfirm.isFolder
                  ? 'This removes the folder and its file links inside Your Files. Your public uploads on StreamVault stay safe.'
                  : 'This removes the file entry from Your Files. Your public upload on StreamVault stays safe unless deleted from Public Uploads.'}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setDeleteConfirm(null)}
                className="min-h-9.5 px-4 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-zinc-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void confirmDeleteRefs()}
                className="min-h-9.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-60 text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

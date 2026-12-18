import crypto from 'node:crypto';

export interface UserPrivateFolder {
  id: string;
  name: string;
  parentId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface UserPrivateFileEntry {
  id: string;
  contentId: string;
  folderId: string | null;
  customName?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface UserPrivateFileSystem {
  folders: UserPrivateFolder[];
  files: UserPrivateFileEntry[];
}

export interface FileNodeRef {
  kind: 'folder' | 'file';
  id: string;
}

const MAX_FOLDERS = 300;
const MAX_FILES = 1500;

function makeId(prefix: 'fld' | 'fil'): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function ensureUserFileSystem(
  rawFs: UserPrivateFileSystem | undefined,
  storageItemIds: string[] = [],
): UserPrivateFileSystem {
  const folders: UserPrivateFolder[] = Array.isArray(rawFs?.folders)
    ? rawFs.folders
        .filter((f) => f && typeof f.id === 'string' && typeof f.name === 'string')
        .map((f) => ({
          id: f.id,
          name: f.name.trim().slice(0, 80) || 'Folder',
          parentId: typeof f.parentId === 'string' ? f.parentId : null,
          createdAtMs: Number(f.createdAtMs) || Date.now(),
          updatedAtMs: Number(f.updatedAtMs) || Date.now(),
        }))
    : [];

  const folderIds = new Set(folders.map((f) => f.id));
  for (const f of folders) {
    if (f.parentId && !folderIds.has(f.parentId)) {
      f.parentId = null;
    }
  }

  const files: UserPrivateFileEntry[] = Array.isArray(rawFs?.files)
    ? rawFs.files
        .filter((e) => e && typeof e.id === 'string' && typeof e.contentId === 'string')
        .map((e) => ({
          id: e.id,
          contentId: e.contentId,
          folderId: typeof e.folderId === 'string' && folderIds.has(e.folderId) ? e.folderId : null,
          ...(typeof e.customName === 'string' && e.customName.trim()
            ? { customName: e.customName.trim().slice(0, 160) }
            : {}),
          createdAtMs: Number(e.createdAtMs) || Date.now(),
          updatedAtMs: Number(e.updatedAtMs) || Date.now(),
        }))
    : [];

  const existingContentIds = new Set(files.map((f) => f.contentId));
  const now = Date.now();
  for (const contentId of storageItemIds) {
    if (contentId && !existingContentIds.has(contentId) && files.length < MAX_FILES) {
      files.push({
        id: makeId('fil'),
        contentId,
        folderId: null,
        createdAtMs: now,
        updatedAtMs: now,
      });
      existingContentIds.add(contentId);
    }
  }

  return { folders, files };
}

export function deriveStorageItemIds(fs: UserPrivateFileSystem): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of fs.files) {
    if (!seen.has(entry.contentId)) {
      seen.add(entry.contentId);
      out.push(entry.contentId);
    }
  }
  return out.slice(0, 500);
}

export function addContentToPrivateFiles(
  fs: UserPrivateFileSystem,
  contentId: string,
  folderId: string | null = null,
): UserPrivateFileSystem {
  const next = ensureUserFileSystem(fs);
  if (next.files.some((f) => f.contentId === contentId)) {
    return next;
  }
  const validFolder = folderId && next.folders.some((f) => f.id === folderId) ? folderId : null;
  const now = Date.now();
  next.files.unshift({
    id: makeId('fil'),
    contentId,
    folderId: validFolder,
    createdAtMs: now,
    updatedAtMs: now,
  });
  return next;
}

export function removeContentFromPrivateFiles(
  fs: UserPrivateFileSystem,
  contentId: string,
): UserPrivateFileSystem {
  const next = ensureUserFileSystem(fs);
  return {
    folders: next.folders,
    files: next.files.filter((f) => f.contentId !== contentId),
  };
}

export function createPrivateFolder(
  fs: UserPrivateFileSystem,
  rawName: string,
  parentId: string | null = null,
): { fs: UserPrivateFileSystem; folder: UserPrivateFolder } {
  const next = ensureUserFileSystem(fs);
  if (next.folders.length >= MAX_FOLDERS) {
    throw new Error(`Maximum ${MAX_FOLDERS} folders allowed in Your Files.`);
  }
  const name = rawName.trim().slice(0, 80);
  if (!name) {
    throw new Error('Folder name is required.');
  }
  const cleanParent =
    parentId && next.folders.some((f) => f.id === parentId) ? parentId : null;
  const duplicate = next.folders.some(
    (f) => f.parentId === cleanParent && f.name.toLowerCase() === name.toLowerCase(),
  );
  if (duplicate) {
    throw new Error(`Folder "${name}" already exists in this location.`);
  }
  const now = Date.now();
  const folder: UserPrivateFolder = {
    id: makeId('fld'),
    name,
    parentId: cleanParent,
    createdAtMs: now,
    updatedAtMs: now,
  };
  next.folders.push(folder);
  return { fs: next, folder };
}

export function renamePrivateNode(
  fs: UserPrivateFileSystem,
  ref: FileNodeRef,
  rawName: string,
): UserPrivateFileSystem {
  const next = ensureUserFileSystem(fs);
  const name = rawName.trim().slice(0, 160);
  if (!name) {
    throw new Error('Name cannot be empty.');
  }

  if (ref.kind === 'folder') {
    const target = next.folders.find((f) => f.id === ref.id);
    if (!target) throw new Error('Folder not found.');
    const trimmedFolderName = name.slice(0, 80);
    const conflict = next.folders.some(
      (f) =>
        f.id !== target.id &&
        f.parentId === target.parentId &&
        f.name.toLowerCase() === trimmedFolderName.toLowerCase(),
    );
    if (conflict) {
      throw new Error(`Folder "${trimmedFolderName}" already exists here.`);
    }
    target.name = trimmedFolderName;
    target.updatedAtMs = Date.now();
    return next;
  }

  const file = next.files.find((f) => f.id === ref.id);
  if (!file) throw new Error('File not found in Your Files.');
  file.customName = name;
  file.updatedAtMs = Date.now();
  return next;
}

function isFolderDescendant(
  folders: UserPrivateFolder[],
  ancestorId: string,
  candidateId: string | null,
): boolean {
  let cursor = candidateId;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor === ancestorId) return true;
    if (visited.has(cursor)) return false;
    visited.add(cursor);
    const parent = folders.find((f) => f.id === cursor)?.parentId ?? null;
    cursor = parent;
  }
  return false;
}

export function movePrivateNodes(
  fs: UserPrivateFileSystem,
  refs: FileNodeRef[],
  targetFolderId: string | null,
): UserPrivateFileSystem {
  const next = ensureUserFileSystem(fs);
  const destId =
    targetFolderId && next.folders.some((f) => f.id === targetFolderId) ? targetFolderId : null;
  if (targetFolderId && !destId) {
    throw new Error('Destination folder does not exist.');
  }

  const now = Date.now();
  for (const ref of refs) {
    if (ref.kind === 'folder') {
      const folder = next.folders.find((f) => f.id === ref.id);
      if (!folder) continue;
      if (isFolderDescendant(next.folders, folder.id, destId)) {
        throw new Error(`Cannot move "${folder.name}" into itself or its own subfolder.`);
      }
      const conflict = next.folders.some(
        (f) =>
          f.id !== folder.id &&
          f.parentId === destId &&
          f.name.toLowerCase() === folder.name.toLowerCase(),
      );
      if (conflict) {
        throw new Error(`A folder named "${folder.name}" already exists in the destination.`);
      }
      folder.parentId = destId;
      folder.updatedAtMs = now;
    } else {
      const file = next.files.find((f) => f.id === ref.id);
      if (!file) continue;
      file.folderId = destId;
      file.updatedAtMs = now;
    }
  }
  return next;
}

function buildCopyFolderName(
  folders: UserPrivateFolder[],
  baseName: string,
  destParentId: string | null,
): string {
  const siblings = new Set(
    folders.filter((f) => f.parentId === destParentId).map((f) => f.name.toLowerCase()),
  );
  if (!siblings.has(baseName.toLowerCase())) return baseName;
  let candidate = `${baseName} (Copy)`.slice(0, 80);
  let idx = 2;
  while (siblings.has(candidate.toLowerCase())) {
    candidate = `${baseName} (Copy ${idx})`.slice(0, 80);
    idx += 1;
  }
  return candidate;
}

export function copyPrivateNodes(
  fs: UserPrivateFileSystem,
  refs: FileNodeRef[],
  targetFolderId: string | null,
  resolveOriginalTitle?: (contentId: string) => string,
): UserPrivateFileSystem {
  const next = ensureUserFileSystem(fs);
  const destId =
    targetFolderId && next.folders.some((f) => f.id === targetFolderId) ? targetFolderId : null;
  if (targetFolderId && !destId) {
    throw new Error('Destination folder does not exist.');
  }

  const now = Date.now();
  const cloneFolderTree = (srcFolderId: string, destParentId: string | null, depth = 0) => {
    if (depth > 10 || next.folders.length >= MAX_FOLDERS || next.files.length >= MAX_FILES) {
      return;
    }
    const srcFolder = fs.folders.find((f) => f.id === srcFolderId);
    if (!srcFolder) return;
    const newFolder: UserPrivateFolder = {
      id: makeId('fld'),
      name: buildCopyFolderName(next.folders, srcFolder.name, destParentId),
      parentId: destParentId,
      createdAtMs: now,
      updatedAtMs: now,
    };
    next.folders.push(newFolder);

    for (const file of fs.files.filter((f) => f.folderId === srcFolderId)) {
      if (next.files.length >= MAX_FILES) break;
      next.files.unshift({
        id: makeId('fil'),
        contentId: file.contentId,
        folderId: newFolder.id,
        ...(file.customName ? { customName: file.customName } : {}),
        createdAtMs: now,
        updatedAtMs: now,
      });
    }

    for (const child of fs.folders.filter((f) => f.parentId === srcFolderId)) {
      cloneFolderTree(child.id, newFolder.id, depth + 1);
    }
  };

  for (const ref of refs) {
    if (ref.kind === 'folder') {
      const folder = fs.folders.find((f) => f.id === ref.id);
      if (!folder) continue;
      if (isFolderDescendant(fs.folders, folder.id, destId)) {
        throw new Error(`Cannot copy "${folder.name}" into itself or its own subfolder.`);
      }
      cloneFolderTree(folder.id, destId, 0);
    } else {
      if (next.files.length >= MAX_FILES) {
        throw new Error(`Maximum ${MAX_FILES} files limit reached.`);
      }
      const srcFile = fs.files.find((f) => f.id === ref.id);
      if (!srcFile) continue;
      const sameDestDuplicate = next.files.some(
        (f) => f.folderId === destId && f.contentId === srcFile.contentId,
      );
      const baseTitle =
        srcFile.customName || resolveOriginalTitle?.(srcFile.contentId) || '';
      const copiedName =
        sameDestDuplicate && baseTitle ? `${baseTitle} (Copy)`.slice(0, 160) : srcFile.customName;

      next.files.unshift({
        id: makeId('fil'),
        contentId: srcFile.contentId,
        folderId: destId,
        ...(copiedName ? { customName: copiedName } : {}),
        createdAtMs: now,
        updatedAtMs: now,
      });
    }
  }

  return next;
}

export function deletePrivateNodes(
  fs: UserPrivateFileSystem,
  refs: FileNodeRef[],
): UserPrivateFileSystem {
  const next = ensureUserFileSystem(fs);
  const removedFolderIds = new Set<string>();

  const collectSubtree = (folderId: string) => {
    if (removedFolderIds.has(folderId)) return;
    removedFolderIds.add(folderId);
    for (const child of next.folders) {
      if (child.parentId === folderId) {
        collectSubtree(child.id);
      }
    }
  };

  const removedFileIds = new Set<string>();
  for (const ref of refs) {
    if (ref.kind === 'folder') {
      collectSubtree(ref.id);
    } else {
      removedFileIds.add(ref.id);
    }
  }

  return {
    folders: next.folders.filter((f) => !removedFolderIds.has(f.id)),
    files: next.files.filter(
      (f) => !removedFileIds.has(f.id) && (!f.folderId || !removedFolderIds.has(f.folderId)),
    ),
  };
}

export function autoOrganizeMxFolders(
  fs: UserPrivateFileSystem,
  contentTypeLookup: (contentId: string) => 'movie' | 'series' | 'live' | undefined,
): UserPrivateFileSystem {
  const next = ensureUserFileSystem(fs);
  const ensureRootFolder = (name: string): string => {
    const existing = next.folders.find(
      (f) => f.parentId === null && f.name.toLowerCase() === name.toLowerCase(),
    );
    if (existing) return existing.id;
    const now = Date.now();
    const created: UserPrivateFolder = {
      id: makeId('fld'),
      name,
      parentId: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
    next.folders.push(created);
    return created.id;
  };

  const unfiled = next.files.filter((f) => f.folderId === null);
  if (unfiled.length === 0) return next;

  const hasMovies = unfiled.some((f) => {
    const k = contentTypeLookup(f.contentId);
    return k !== 'series' && k !== 'live';
  });
  const hasSeries = unfiled.some((f) => contentTypeLookup(f.contentId) === 'series');
  const hasLive = unfiled.some((f) => contentTypeLookup(f.contentId) === 'live');
  const moviesFolderId = hasMovies ? ensureRootFolder('Movies') : null;
  const seriesFolderId = hasSeries ? ensureRootFolder('Web Series') : null;
  const liveFolderId = hasLive ? ensureRootFolder('Live TV') : null;
  const now = Date.now();

  for (const file of unfiled) {
    const kind = contentTypeLookup(file.contentId);
    const dest =
      kind === 'series' ? seriesFolderId : kind === 'live' ? liveFolderId : moviesFolderId;
    if (dest) {
      file.folderId = dest;
      file.updatedAtMs = now;
    }
  }
  return next;
}

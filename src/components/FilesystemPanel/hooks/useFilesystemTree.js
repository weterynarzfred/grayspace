import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPathRemapper, isPathInsideRoot, isSamePath } from "../../../utils/pathWatch";
import { onFilesystemOperationFinished } from "../operations/filesystemOperationQueue";
import { getPathName } from "./filesystemEntryOperationUtils";
import useFilesystemDirectoryWatcher from "./useFilesystemDirectoryWatcher";

function flattenEntries({
  rootEntries,
  expandedByPath,
  directoryEntriesByPath,
  loadingPaths,
  rootPath,
  showHidden,
}) {
  const rows = [];

  function walk(entries, depth, parentPath) {
    entries.forEach((entry) => {
      // Root entries come already filtered by the backend; children are listed in full.
      if (!showHidden && entry?.is_hidden) return;
      const isDirectory = Boolean(entry?.is_dir);
      const entryPath = typeof entry?.path === "string" ? entry.path : "";
      const isExpanded = isDirectory && expandedByPath[entryPath] === true;
      const cachedChildren = directoryEntriesByPath[entryPath] ?? [];
      const isLoadingChildren = isExpanded && loadingPaths[entryPath] === true;

      rows.push({
        entry,
        depth,
        parentPath,
        isExpanded,
        isLoadingChildren,
      });

      if (isExpanded && cachedChildren.length > 0) {
        walk(cachedChildren, depth + 1, entryPath);
      }
    });
  }

  walk(rootEntries, 0, rootPath);
  return rows;
}

function buildExpandedByPath(expandedPaths, rootPath) {
  const nextExpandedByPath = {};
  if (!Array.isArray(expandedPaths)) return nextExpandedByPath;
  expandedPaths.forEach((path) => {
    if (typeof path !== "string" || !path) return;
    if (!isPathInsideRoot(path, rootPath)) return;
    nextExpandedByPath[path] = true;
  });
  return nextExpandedByPath;
}

function prunePathMapByRoot(pathMap, rootPath) {
  const nextPathMap = {};
  let hasPruned = false;
  Object.entries(pathMap).forEach(([path, value]) => {
    if (!isPathInsideRoot(path, rootPath)) {
      hasPruned = true;
      return;
    }
    nextPathMap[path] = value;
  });
  return hasPruned ? nextPathMap : pathMap;
}

// `remap` comes from createPathRemapper. The same map when no key moved.
function remapPathMap(pathMap, remap) {
  let hasChanges = false;
  const nextPathMap = {};

  Object.entries(pathMap).forEach(([path, value]) => {
    const remappedPath = remap(path);
    if (remappedPath !== path) hasChanges = true;
    nextPathMap[remappedPath] = value;
  });

  return hasChanges ? nextPathMap : pathMap;
}

function remapDirectoryEntries(directoryEntriesByPath, remap) {
  let hasAnyChanges = false;
  const nextDirectoryEntriesByPath = {};

  Object.entries(directoryEntriesByPath).forEach(([directoryPath, entries]) => {
    const remappedDirectoryPath = remap(directoryPath);
    if (remappedDirectoryPath !== directoryPath) hasAnyChanges = true;

    let hasEntryChanges = false;
    const remappedEntries = entries.map((entry) => {
      const remappedEntryPath = remap(entry.path);
      if (remappedEntryPath === entry.path) return entry;
      hasEntryChanges = true;
      // A renamed entry takes its new name; one inside a renamed folder keeps its own.
      return {
        ...entry,
        name: getPathName(remappedEntryPath),
        path: remappedEntryPath,
      };
    });

    if (hasEntryChanges) hasAnyChanges = true;
    nextDirectoryEntriesByPath[remappedDirectoryPath] = hasEntryChanges
      ? remappedEntries
      : entries;
  });

  return hasAnyChanges ? nextDirectoryEntriesByPath : directoryEntriesByPath;
}

export default function useFilesystemTree({
  tabId = "",
  currentPath = "",
  rootEntries = [],
  initialExpandedPaths = [],
  onExpandedPathsChange = undefined,
  sortKey = "name",
  sortDescending = false,
  showHidden = true,
}) {
  const [expandedByPath, setExpandedByPath] = useState(() => (
    buildExpandedByPath(initialExpandedPaths, currentPath)
  ));
  const [directoryEntriesByPath, setDirectoryEntriesByPath] = useState({});
  const [loadingByPath, setLoadingByPath] = useState({});
  const lastRootPathRef = useRef(currentPath);
  const directoryEntriesByPathRef = useRef(directoryEntriesByPath);
  directoryEntriesByPathRef.current = directoryEntriesByPath;
  const listedSortRef = useRef({ sortKey, sortDescending });

  useEffect(() => {
    if (lastRootPathRef.current === currentPath) return;
    lastRootPathRef.current = currentPath;
    setExpandedByPath((prev) => prunePathMapByRoot(prev, currentPath));
    setDirectoryEntriesByPath((prev) => prunePathMapByRoot(prev, currentPath));
    setLoadingByPath((prev) => prunePathMapByRoot(prev, currentPath));
  }, [currentPath]);

  const ensureDirectoryEntriesLoaded = useCallback(async (directoryPath) => {
    if (!directoryPath) return;
    if (directoryEntriesByPath[directoryPath] || loadingByPath[directoryPath]) return;

    setLoadingByPath((prev) => ({
      ...prev,
      [directoryPath]: true,
    }));

    try {
      const loadedEntries = await invoke("list_directory", { path: directoryPath, sortKey, sortDescending });
      setDirectoryEntriesByPath((prev) => ({
        ...prev,
        [directoryPath]: loadedEntries,
      }));
    } catch {
      setDirectoryEntriesByPath((prev) => ({
        ...prev,
        [directoryPath]: [],
      }));
    } finally {
      setLoadingByPath((prev) => {
        if (!prev[directoryPath]) return prev;
        const next = { ...prev };
        delete next[directoryPath];
        return next;
      });
    }
  }, [directoryEntriesByPath, loadingByPath, sortDescending, sortKey]);

  // Re-fetches a cached folder in place, so its rows stay on screen instead of "Loading...". A
  // folder dropped from the cache meanwhile (root change, rename) stays dropped. The sort comes
  // from the ref: a caller may hold a closure from before a sort change (see expandDirectory).
  const relistDirectory = useCallback(async (directoryPath) => {
    const listedEntries = await invoke("list_directory", { path: directoryPath, ...listedSortRef.current })
      .catch(() => []);
    setDirectoryEntriesByPath((prev) => (
      prev[directoryPath] ? { ...prev, [directoryPath]: listedEntries } : prev
    ));
  }, []);

  useEffect(() => {
    const listedSort = listedSortRef.current;
    if (listedSort.sortKey === sortKey && listedSort.sortDescending === sortDescending) return;
    listedSortRef.current = { sortKey, sortDescending };
    Object.keys(directoryEntriesByPathRef.current).forEach(relistDirectory);
  }, [relistDirectory, sortDescending, sortKey]);

  const toggleDirectoryExpanded = useCallback((directoryPath) => {
    if (!directoryPath) return;

    const isOpening = expandedByPath[directoryPath] !== true;
    setExpandedByPath((prev) => {
      if (prev[directoryPath] !== true) return { ...prev, [directoryPath]: true };
      const next = { ...prev };
      delete next[directoryPath];
      return next;
    });
    // A closed folder isn't watched, so its cached listing may be out of date. Uncached folders
    // load through the effect below.
    if (isOpening && directoryEntriesByPath[directoryPath]) relistDirectory(directoryPath);
  }, [directoryEntriesByPath, expandedByPath, relistDirectory]);
  // Opens the folder something was just created in, also when the user opened it during the
  // create, but not once it is outside the current folder. The caller's closure predates the
  // create, hence the refs. A cached listing does too, so it is fetched again.
  const expandDirectory = useCallback((directoryPath) => {
    if (!isPathInsideRoot(directoryPath, lastRootPathRef.current)) return;
    setExpandedByPath((prev) => (prev[directoryPath] ? prev : { ...prev, [directoryPath]: true }));
    if (directoryEntriesByPathRef.current[directoryPath]) relistDirectory(directoryPath);
  }, [relistDirectory]);
  // Moves the opened folders and the cached listings, with their entries' paths and names, to
  // where renames took them. `remap` comes from createPathRemapper. A listing still loading
  // finishes under its old path, so a moved folder is no longer marked as loading and the load
  // effect lists it again under its new path.
  const remapCachedPaths = useCallback((remap) => {
    setExpandedByPath(prev => remapPathMap(prev, remap));
    setDirectoryEntriesByPath(prev => remapDirectoryEntries(prev, remap));
    setLoadingByPath((prev) => {
      const movedPaths = Object.keys(prev).filter((path) => remap(path) !== path);
      if (movedPaths.length === 0) return prev;
      const next = { ...prev };
      movedPaths.forEach((path) => delete next[path]);
      return next;
    });
  }, []);
  // Compared exactly, so a case-only rename moves the cache too.
  const remapRenamedPath = useCallback((sourcePath, destinationPath) => {
    if (sourcePath === destinationPath) return;
    remapCachedPaths(createPathRemapper([{ sourcePath, destinationPath }]));
  }, [remapCachedPaths]);
  // Every pane of the tab follows the renames of the tab's operations (undo and redo) here, then
  // lists again the changed folders it holds. Watcher events can't be relied on for that: the
  // watcher starts over on the new paths and drops the refreshes it had pending.
  useEffect(() => onFilesystemOperationFinished((operation) => {
    if (operation.tabId !== tabId) return;
    const remap = createPathRemapper(operation.renamedSteps);
    if (operation.renamedSteps.length > 0) remapCachedPaths(remap);
    Object.keys(directoryEntriesByPathRef.current)
      .map(remap)
      .filter((directoryPath) => operation.changedFolders.some((folder) => isSamePath(folder, directoryPath)))
      .forEach(relistDirectory);
  }), [relistDirectory, remapCachedPaths, tabId]);

  const expandedDirectoryPaths = useMemo(() => (
    Object.keys(expandedByPath).filter((path) => expandedByPath[path] === true)
  ), [expandedByPath]);

  useEffect(() => {
    expandedDirectoryPaths.forEach((directoryPath) => {
      if (directoryEntriesByPath[directoryPath] || loadingByPath[directoryPath]) return;
      ensureDirectoryEntriesLoaded(directoryPath);
    });
  }, [
    directoryEntriesByPath,
    ensureDirectoryEntriesLoaded,
    expandedDirectoryPaths,
    loadingByPath,
  ]);

  useEffect(() => {
    onExpandedPathsChange?.(expandedDirectoryPaths);
  }, [expandedDirectoryPaths, onExpandedPathsChange]);

  const refreshExpandedDirectory = useCallback(async (watchedPath) => {
    if (!watchedPath || expandedByPath[watchedPath] !== true) return;

    const refreshedEntries = await invoke("list_directory", { path: watchedPath, sortKey, sortDescending });
    setDirectoryEntriesByPath((prev) => ({
      ...prev,
      [watchedPath]: refreshedEntries,
    }));
  }, [expandedByPath, sortDescending, sortKey]);

  useFilesystemDirectoryWatcher({
    watchPaths: expandedDirectoryPaths,
    onDirectoryChange: refreshExpandedDirectory,
  });

  const treeRows = useMemo(() => flattenEntries({
    rootEntries,
    expandedByPath,
    directoryEntriesByPath,
    loadingPaths: loadingByPath,
    rootPath: currentPath,
    showHidden,
  }), [currentPath, directoryEntriesByPath, expandedByPath, loadingByPath, rootEntries, showHidden]);

  return {
    treeRows,
    expandedDirectoryPaths,
    toggleDirectoryExpanded,
    expandDirectory,
    remapRenamedPath,
  };
}

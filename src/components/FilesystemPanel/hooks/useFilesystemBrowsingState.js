import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { getParentDirectoryPath, isSamePath } from "../../../utils/pathWatch";
import useFilesystemDirectoryWatcher from "./useFilesystemDirectoryWatcher";
import useFilesystemSearch from "./useFilesystemSearch";
import {
  DIRECTORY_PAGE_SIZE,
  listDirectoryPage,
  MAX_REFRESH_ENTRY_COUNT,
} from "./filesystemPagingApi";
import { getNavigationErrorMessage } from "./filesystemNavigationUtils";

function mergeEntryPages(existingEntries, pageEntries) {
  if (!Array.isArray(pageEntries) || pageEntries.length === 0) return existingEntries;
  const seenPaths = new Set(existingEntries.map((entry) => entry.path));
  const mergedEntries = [...existingEntries];

  pageEntries.forEach((entry) => {
    const entryPath = typeof entry?.path === "string" ? entry.path : "";
    if (!entryPath || seenPaths.has(entryPath)) return;
    seenPaths.add(entryPath);
    mergedEntries.push(entry);
  });

  return mergedEntries;
}

const MAX_BROWSING_HISTORY_ITEMS = 100;

function isSameListing(left, right) {
  return left.sortKey === right.sortKey
    && left.sortDescending === right.sortDescending
    && left.filter === right.filter
    && left.showHidden === right.showHidden;
}

function resolveDriveFromPath(path, fallbackDrive = "") {
  const normalizedPath = typeof path === "string" ? path.trim() : "";
  if (!normalizedPath) return fallbackDrive;

  const windowsDriveMatch = normalizedPath.match(/^([A-Za-z]:)(?:[\\/]|$)/);
  if (windowsDriveMatch) return `${windowsDriveMatch[1]}\\`;
  if (normalizedPath.startsWith("/")) return "/";
  return fallbackDrive;
}

function normalizeBrowsingLocation(location, fallbackDrive = "") {
  const currentPath = typeof location?.currentPath === "string" ? location.currentPath : "";
  const rawDrive = typeof location?.currentDrive === "string" ? location.currentDrive : "";
  return {
    currentDrive: resolveDriveFromPath(currentPath, rawDrive || fallbackDrive || ""),
    currentPath,
  };
}

function areBrowsingLocationsEqual(leftLocation, rightLocation) {
  return leftLocation.currentDrive === rightLocation.currentDrive
    && leftLocation.currentPath === rightLocation.currentPath;
}

export default function useFilesystemBrowsingState({
  initialCurrentDrive = "",
  initialCurrentPath = "",
  clearSelection,
  keepSelectionWhere,
  sortKey = "name",
  sortDescending = false,
  searchOptions = undefined,
  showHidden = true,
}) {
  const initialLocation = normalizeBrowsingLocation({
    currentDrive: initialCurrentDrive,
    currentPath: initialCurrentPath,
  });
  const [drives, setDrives] = useState([]);
  const [currentDrive, setCurrentDrive] = useState(initialLocation.currentDrive);
  const [currentPath, setCurrentPath] = useState(initialLocation.currentPath);
  const [entries, setEntries] = useState([]);
  const [isLoadingDrives, setIsLoadingDrives] = useState(true);
  const [isLoadingEntries, setIsLoadingEntries] = useState(false);
  const [isLoadingMoreEntries, setIsLoadingMoreEntries] = useState(false);
  const [hasMoreEntries, setHasMoreEntries] = useState(false);
  const [totalEntriesCount, setTotalEntriesCount] = useState(0);
  const [hasLoadedCurrentPath, setHasLoadedCurrentPath] = useState(initialLocation.currentPath === "");
  // Every navigation lists its folder, even the one already on screen, so going there again retries a
  // folder that failed to load.
  const [loadRequestKey, setLoadRequestKey] = useState(0);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const currentPathRef = useRef(initialLocation.currentPath);
  // The folder whose first page is on its way.
  const loadingPathRef = useRef("");
  const entriesRef = useRef([]);
  const loadMoreInFlightRef = useRef(false);
  const historyStackRef = useRef([initialLocation]);
  const historyIndexRef = useRef(0);
  // Sort, filter and hidden-entry visibility wanted now vs. the ones behind the entries on screen.
  // Each listing, a navigation's or a refresh's, stores its own copy in `listedOptionsRef`, so slower
  // responses from an older listing can be recognised and dropped: two listings started in one render
  // would otherwise share that render's object and pass for each other.
  const listingOptionsRef = useRef({ sortKey, sortDescending, filter, showHidden });
  const listedOptionsRef = useRef(listingOptionsRef.current);
  const {
    searchQuery,
    setSearchQuery: setSearchQueryState,
    isSearchActive,
    searchResults,
    searchStatus,
    searchError,
    refreshSearchResults,
  } = useFilesystemSearch({ rootPath: currentPath, sortKey, sortDescending, searchOptions, showHidden });
  const isSearchActiveRef = useRef(isSearchActive);
  const searchedPathRef = useRef("");

  currentPathRef.current = currentPath;
  entriesRef.current = entries;
  listingOptionsRef.current = { sortKey, sortDescending, filter, showHidden };
  isSearchActiveRef.current = isSearchActive;

  // The listing only speaks for the listed folder's own entries: a selection inside an opened
  // subfolder stays.
  const applyLoadedEntries = useCallback((nextEntries, listedPath) => {
    // Set now, not at the next render: until then, the last render's effects and scroll handler can still
    // ask for a page, and would take its offset from the rows replaced.
    entriesRef.current = nextEntries;
    setEntries(nextEntries);
    const listedEntryPathSet = new Set(nextEntries.map((entry) => entry.path));
    keepSelectionWhere((path) => (
      listedEntryPathSet.has(path) || !isSamePath(getParentDirectoryPath(path), listedPath)
    ));
  }, [keepSelectionWhere]);

  const updateHistoryAvailability = useCallback(() => {
    const currentIndex = historyIndexRef.current;
    const historyLength = historyStackRef.current.length;
    const nextCanGoBack = currentIndex > 0;
    const nextCanGoForward = currentIndex < historyLength - 1;
    setCanGoBack(previous => (previous === nextCanGoBack ? previous : nextCanGoBack));
    setCanGoForward(previous => (previous === nextCanGoForward ? previous : nextCanGoForward));
  }, []);

  const pushLocationToHistory = useCallback((nextLocation) => {
    const normalizedLocation = normalizeBrowsingLocation(nextLocation);
    const currentHistory = historyStackRef.current;
    const currentIndex = historyIndexRef.current;
    const currentLocation = currentHistory[currentIndex] ?? {
      currentDrive: "",
      currentPath: "",
    };
    if (areBrowsingLocationsEqual(currentLocation, normalizedLocation)) {
      return normalizedLocation;
    }

    const nextHistory = [
      ...currentHistory.slice(0, currentIndex + 1),
      normalizedLocation,
    ];
    if (nextHistory.length > MAX_BROWSING_HISTORY_ITEMS) {
      nextHistory.splice(0, nextHistory.length - MAX_BROWSING_HISTORY_ITEMS);
    }
    historyStackRef.current = nextHistory;
    historyIndexRef.current = nextHistory.length - 1;
    updateHistoryAvailability();
    return normalizedLocation;
  }, [updateHistoryAvailability]);

  const applyBrowsingLocation = useCallback((nextLocation, options = {}) => {
    const { recordHistory = true } = options;
    const normalizedLocation = recordHistory
      ? pushLocationToHistory(nextLocation)
      : normalizeBrowsingLocation(nextLocation);

    setCurrentDrive(normalizedLocation.currentDrive);
    setCurrentPath(normalizedLocation.currentPath);
    // Dropped with the path, not once the new listing arrives: hidden behind the loading message, or shown
    // under the error of a listing that fails, the entries would take keys and commands (Delete, Enter, New)
    // as the new folder's.
    setEntries([]);
    setHasMoreEntries(false);
    setTotalEntriesCount(0);
    // A listing of this folder still on its way will do: a new one would wait behind it, then replace it
    // (the second click of a double-click on a crumb, clicks while a slow folder lists).
    if (normalizedLocation.currentPath !== loadingPathRef.current) setLoadRequestKey((current) => current + 1);
    setFilter("");
    setSearchQueryState("");
    clearSelection();
    setError("");
    return normalizedLocation;
  }, [clearSelection, pushLocationToHistory, setSearchQueryState]);

  const setSearchQuery = useCallback((nextQuery) => {
    setSearchQueryState(nextQuery);
    clearSelection();
  }, [clearSelection, setSearchQueryState]);

  const loadEntriesUpToCount = useCallback(async (pathToLoad, targetCount, listingOptions, options = {}) => {
    const { refresh = false } = options;
    const normalizedPath = typeof pathToLoad === "string" ? pathToLoad : "";
    if (!normalizedPath) {
      return {
        entries: [],
        hasMore: false,
        totalCount: 0,
      };
    }

    const normalizedTargetCount = Math.max(1, targetCount ?? DIRECTORY_PAGE_SIZE);
    const mergedEntries = [];
    let hasMore = false;
    let totalCount = 0;
    let offset = 0;

    while (mergedEntries.length < normalizedTargetCount) {
      const pageLimit = Math.min(DIRECTORY_PAGE_SIZE, normalizedTargetCount - mergedEntries.length);
      const page = await listDirectoryPage(normalizedPath, offset, pageLimit, {
        ...listingOptions,
        refresh: refresh && offset === 0,
      });
      const pageEntries = page.entries;
      if (pageEntries.length === 0) {
        hasMore = false;
        break;
      }

      mergedEntries.push(...pageEntries);
      offset += pageEntries.length;
      hasMore = page.hasMore;
      totalCount = Math.max(totalCount, page.totalCount);
      if (!hasMore) break;
    }

    return {
      entries: mergedEntries,
      hasMore,
      totalCount: Math.max(totalCount, mergedEntries.length),
    };
  }, []);

  // `reread: false` only re-sorts / re-filters the backend's cached listing.
  const refreshEntriesForPath = useCallback(async (pathToRefresh, { reread = true } = {}) => {
    const normalizedPath = typeof pathToRefresh === "string" ? pathToRefresh : "";
    if (!normalizedPath) return;
    if (isSearchActiveRef.current) {
      await refreshSearchResults();
      return;
    }

    const listingOptions = { ...listingOptionsRef.current };
    if (normalizedPath === currentPathRef.current) listedOptionsRef.current = listingOptions;
    const targetCount = Math.max(
      DIRECTORY_PAGE_SIZE,
      Math.min(entriesRef.current.length || DIRECTORY_PAGE_SIZE, MAX_REFRESH_ENTRY_COUNT),
    );

    try {
      const refreshedPage = await loadEntriesUpToCount(normalizedPath, targetCount, listingOptions, {
        refresh: reread,
      });
      if (currentPathRef.current !== normalizedPath || listedOptionsRef.current !== listingOptions) return;
      applyLoadedEntries(refreshedPage.entries, normalizedPath);
      // The folder lists again, so an earlier error about it (a drive that wasn't ready, a page that failed)
      // no longer applies. A failed watch's goes too: the pane has one error slot.
      setError("");
      setHasMoreEntries(refreshedPage.hasMore);
      setTotalEntriesCount(refreshedPage.totalCount);
    } catch (refreshError) {
      // A newer listing of the folder, started since, speaks for it now. Set, this error would stay over a
      // navigation's rows: a navigation clears the error when it starts, and this failure lands after that.
      if (currentPathRef.current !== normalizedPath || listedOptionsRef.current !== listingOptions) return;
      setError(getNavigationErrorMessage(refreshError, "Failed to refresh folder."));
      // The listing ends at the rows it has until the folder is listed again. The backend keeps no copy of a
      // folder it failed to read, so the next page would come from a fresh read, which needn't continue these
      // rows: the folder may have changed since they were read, and a failed re-sort or re-filter leaves them
      // sorted or filtered the old way. Pages would skip rows, and one holding only rows already on screen
      // would be asked for again and again.
      setHasMoreEntries(false);
      setTotalEntriesCount(entriesRef.current.length);
    }
    // Reached only when this refresh's result was taken. A page asked for while the refresh was on its way
    // starts where the rows on screen then ended: after a success, the rows on screen may end sooner (a
    // refresh lists again only as many rows as were on screen when it started, at most
    // MAX_REFRESH_ENTRY_COUNT), and after a failure, the page comes from a fresh read. A new object marks the
    // listing the page continues as replaced, so it's dropped when it lands.
    listedOptionsRef.current = { ...listingOptions };
  }, [applyLoadedEntries, loadEntriesUpToCount, refreshSearchResults]);

  const handleWatcherError = useCallback((watchError, watchedPath) => {
    if (currentPathRef.current !== watchedPath) return;
    setError(getNavigationErrorMessage(watchError, "Failed to refresh folder."));
  }, []);

  const clearBrowsingState = useCallback((options = {}) => {
    applyBrowsingLocation({
      currentDrive: "",
      currentPath: "",
    }, options);
    setIsLoadingMoreEntries(false);
  }, [applyBrowsingLocation]);

  useEffect(() => {
    async function loadDrives() {
      try {
        const availableDrives = await invoke("list_drives");
        setDrives(availableDrives);
      } catch (loadError) {
        setError(getNavigationErrorMessage(loadError, "Failed to load drives."));
      } finally {
        setIsLoadingDrives(false);
      }
    }

    loadDrives();
  }, []);

  useEffect(() => {
    if (!currentPath) {
      setHasLoadedCurrentPath(true);
      setEntries([]);
      setHasMoreEntries(false);
      setTotalEntriesCount(0);
      setIsLoadingMoreEntries(false);
      clearSelection();
      setIsLoadingEntries(false);
      return;
    }

    let cancelled = false;

    async function loadDirectory() {
      loadingPathRef.current = currentPath;
      setHasLoadedCurrentPath(false);
      setIsLoadingEntries(true);
      setIsLoadingMoreEntries(false);
      setError("");
      // Dropped here too: a navigation made after an await renders a moment later, and a listing still on
      // its way, of the folder left or of this one navigated to again, can land in between and bring
      // entries back.
      setEntries([]);
      setHasMoreEntries(false);
      setTotalEntriesCount(0);

      try {
        listedOptionsRef.current = { ...listingOptionsRef.current };
        const firstPage = await listDirectoryPage(currentPath, 0, DIRECTORY_PAGE_SIZE, {
          ...listedOptionsRef.current,
          refresh: true,
        });
        if (!cancelled) {
          applyLoadedEntries(firstPage.entries, currentPath);
          setHasMoreEntries(firstPage.hasMore);
          setTotalEntriesCount(firstPage.totalCount);
        }
      } catch (loadError) {
        if (!cancelled) {
          setError(getNavigationErrorMessage(loadError, "Failed to load folder contents."));
          setHasMoreEntries(false);
          setTotalEntriesCount(0);
        }
      } finally {
        if (!cancelled) {
          loadingPathRef.current = "";
          setIsLoadingEntries(false);
          setHasLoadedCurrentPath(true);
        }
      }
    }

    loadDirectory();
    return () => {
      cancelled = true;
      loadingPathRef.current = "";
    };
  }, [applyLoadedEntries, clearSelection, currentPath, loadRequestKey]);

  // Re-sorting and re-filtering keep the current entries on screen until the new ones arrive.
  useEffect(() => {
    if (isSearchActiveRef.current) return;
    if (isSameListing(listedOptionsRef.current, listingOptionsRef.current)) return;
    refreshEntriesForPath(currentPathRef.current, { reread: false });
  }, [filter, refreshEntriesForPath, showHidden, sortDescending, sortKey]);

  // New search options or hidden-file visibility rerun the search from an empty list, like a new
  // query does, so the selection goes too instead of keeping entries that may no longer be listed.
  useEffect(() => {
    if (isSearchActiveRef.current) clearSelection();
  }, [clearSelection, searchOptions, showHidden]);

  // Leaving search in the same folder re-lists it: files may have changed, sort may differ.
  useEffect(() => {
    if (isSearchActive) {
      searchedPathRef.current = currentPathRef.current;
      return;
    }
    const searchedPath = searchedPathRef.current;
    searchedPathRef.current = "";
    if (searchedPath && searchedPath === currentPathRef.current) refreshEntriesForPath(searchedPath);
  }, [isSearchActive, refreshEntriesForPath]);

  useFilesystemDirectoryWatcher({
    currentPath,
    onDirectoryChange: refreshEntriesForPath,
    onWatcherError: handleWatcherError,
  });

  const loadMoreEntries = useCallback(async () => {
    const pathToLoad = currentPathRef.current;
    if (
      !pathToLoad
      // The commit that applies a navigation can still hold entries of a listing that landed before it
      // rendered, and the load effect has already started the new listing: paging on would mix the two.
      || loadingPathRef.current
      || isLoadingEntries
      || isLoadingMoreEntries
      || !hasMoreEntries
      || loadMoreInFlightRef.current
    ) {
      return;
    }

    const offset = entriesRef.current.length;
    const listedOptions = listedOptionsRef.current;
    loadMoreInFlightRef.current = true;
    setIsLoadingMoreEntries(true);

    try {
      const nextPage = await listDirectoryPage(
        pathToLoad,
        offset,
        DIRECTORY_PAGE_SIZE,
        listedOptions,
      );
      if (currentPathRef.current !== pathToLoad || listedOptionsRef.current !== listedOptions) return;

      let mergedEntries = [];
      setEntries((previousEntries) => {
        mergedEntries = mergeEntryPages(previousEntries, nextPage.entries);
        return mergedEntries;
      });
      setHasMoreEntries(nextPage.hasMore);
      setTotalEntriesCount(Math.max(nextPage.totalCount, mergedEntries.length));
    } catch (loadError) {
      // A page of a listing since replaced says nothing about the rows on screen.
      if (currentPathRef.current !== pathToLoad || listedOptionsRef.current !== listedOptions) return;
      setError(getNavigationErrorMessage(loadError, "Failed to load more entries."));
      // The listing ends at the rows it has until the folder is listed again. Left open, it would have the
      // panel ask for the same page as soon as this renders, and again, while the view sits at the end.
      setHasMoreEntries(false);
      setTotalEntriesCount(entriesRef.current.length);
    } finally {
      loadMoreInFlightRef.current = false;
      if (currentPathRef.current === pathToLoad) setIsLoadingMoreEntries(false);
    }
  }, [hasMoreEntries, isLoadingEntries, isLoadingMoreEntries]);

  const navigateToPath = useCallback((path) => {
    const nextPath = typeof path === "string" ? path : "";
    if (!nextPath) {
      clearBrowsingState();
      return;
    }

    applyBrowsingLocation({
      currentDrive,
      currentPath: nextPath,
    });
  }, [applyBrowsingLocation, clearBrowsingState, currentDrive]);

  const selectDrive = useCallback((path) => {
    const nextDrive = typeof path === "string" ? path : "";
    applyBrowsingLocation({
      currentDrive: nextDrive,
      currentPath: nextDrive,
    });
  }, [applyBrowsingLocation]);

  const goUp = useCallback(async () => {
    if (!currentPath) return;
    if (currentPath === currentDrive) {
      clearBrowsingState();
      return;
    }

    try {
      const parent = await invoke("parent_path", { path: currentPath });
      if (
        typeof parent !== "string"
        || !currentDrive
        || !parent.toLowerCase().startsWith(currentDrive.toLowerCase())
      ) {
        clearBrowsingState();
        return;
      }

      applyBrowsingLocation({
        currentDrive,
        currentPath: parent,
      });
    } catch (loadError) {
      setError(getNavigationErrorMessage(loadError, "Failed to navigate to parent folder."));
    }
  }, [applyBrowsingLocation, clearBrowsingState, currentDrive, currentPath]);

  const goBack = useCallback(() => {
    if (historyIndexRef.current <= 0) return false;

    const nextIndex = historyIndexRef.current - 1;
    historyIndexRef.current = nextIndex;
    const nextLocation = historyStackRef.current[nextIndex] ?? {
      currentDrive: "",
      currentPath: "",
    };
    applyBrowsingLocation(nextLocation, { recordHistory: false });
    updateHistoryAvailability();
    return true;
  }, [applyBrowsingLocation, updateHistoryAvailability]);

  const goForward = useCallback(() => {
    if (historyIndexRef.current >= historyStackRef.current.length - 1) return false;

    const nextIndex = historyIndexRef.current + 1;
    historyIndexRef.current = nextIndex;
    const nextLocation = historyStackRef.current[nextIndex] ?? {
      currentDrive: "",
      currentPath: "",
    };
    applyBrowsingLocation(nextLocation, { recordHistory: false });
    updateHistoryAvailability();
    return true;
  }, [applyBrowsingLocation, updateHistoryAvailability]);

  return {
    drives,
    currentDrive,
    currentPath,
    currentPathRef,
    entries: isSearchActive ? searchResults : entries,
    isLoadingDrives,
    isLoadingEntries: isLoadingEntries && !isSearchActive,
    isLoadingMoreEntries,
    hasMoreEntries: hasMoreEntries && !isSearchActive,
    totalEntriesCount: isSearchActive ? searchResults.length : totalEntriesCount,
    hasLoadedCurrentPath,
    error,
    canGoBack,
    canGoForward,
    filter,
    setFilter,
    searchQuery,
    setSearchQuery,
    isSearchActive,
    searchStatus,
    searchError,
    setError,
    navigateToPath,
    selectDrive,
    goUp,
    goBack,
    goForward,
    refreshEntriesForPath,
    loadMoreEntries,
  };
}

import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef } from "react";
import { isPathInsideRoot, isSamePath } from "../../../utils/pathWatch";

function normalizeDriveLetterPath(path) {
  if (typeof path !== "string") return "";
  const trimmedPath = path.trim();
  if (!trimmedPath) return "";

  return trimmedPath
    .replace(/^(\\\\[?.]\\\\)([a-z]):/i, (_fullMatch, prefix, driveLetter) => (
      `${prefix}${driveLetter.toUpperCase()}:`
    ))
    .replace(/^([a-z]):/, (_fullMatch, driveLetter) => `${driveLetter.toUpperCase()}:`);
}

// The folder a typed path names, read as Windows reads it, relative to the folder on screen.
async function resolveTypedPath(path, currentPath) {
  if (typeof path !== "string" || !path.trim()) return "";
  return normalizeDriveLetterPath(await invoke("filesystem_resolve_typed_path", { path, base: currentPath }));
}

// Leaving the tab's workspace from its primary Filesystem pane clears the workspace
// context, so that asks first.
export default function useWorkspaceExitNavigation({
  tabId,
  currentPath,
  isPrimaryFilesystemPane,
  tabWorkspaceRoot,
  openConfirm,
  navigateToPath,
  onOpenFolderInCurrentTab,
}) {
  // Resolving a typed path can wait on a network drive. A path still resolving when another is typed, the pane
  // moves or it closes is dropped, so it can't open over what the user did meanwhile.
  const openRequestRef = useRef(0);
  useEffect(() => () => {
    openRequestRef.current += 1;
  }, [currentPath]);

  const navigateWithExitConfirm = useCallback(async (nextPath) => {
    const staysInWorkspace = !isPrimaryFilesystemPane
      || !tabWorkspaceRoot
      || isPathInsideRoot(nextPath, tabWorkspaceRoot);
    if (!staysInWorkspace) {
      const shouldLeaveWorkspace = await openConfirm({
        title: "Leave workspace?",
        message: "This will clear workspace context for this tab.",
        tone: "warning",
        confirmLabel: "Leave workspace",
        cancelLabel: "Stay",
      });
      if (!shouldLeaveWorkspace) return;
    }
    navigateToPath(nextPath);
  }, [isPrimaryFilesystemPane, navigateToPath, openConfirm, tabWorkspaceRoot]);

  // Typed and recent folders. With `options.fallbackPath`, the fallback opens when the
  // path itself can't be.
  const openFolderPath = useCallback(async (nextPath, options = {}) => {
    const request = ++openRequestRef.current;
    // "" once the request is dropped.
    const resolveForRequest = async (path) => {
      const resolvedPath = await resolveTypedPath(path, currentPath);
      return request === openRequestRef.current ? resolvedPath : "";
    };
    const normalizedPath = await resolveForRequest(nextPath);
    if (!normalizedPath) return;
    // Resolved only once it is the folder to open, as it may be on a drive that is slow to answer.
    const fallbackPath = normalizeDriveLetterPath(options?.fallbackPath);
    const hasFallbackPath = Boolean(fallbackPath) && !isSamePath(fallbackPath, normalizedPath);

    if (typeof onOpenFolderInCurrentTab === "function") {
      if (!hasFallbackPath) {
        await onOpenFolderInCurrentTab(tabId, normalizedPath);
        return;
      }
      const openedPrimary = await onOpenFolderInCurrentTab(tabId, normalizedPath, {
        suppressNotFoundNotification: true,
      });
      if (openedPrimary !== false) return;
      const resolvedFallbackPath = await resolveForRequest(fallbackPath);
      if (!resolvedFallbackPath) return;
      await onOpenFolderInCurrentTab(tabId, resolvedFallbackPath, {
        suppressNotFoundNotification: false,
      });
      return;
    }

    const destinationPath = hasFallbackPath ? await resolveForRequest(fallbackPath) : normalizedPath;
    if (destinationPath) await navigateWithExitConfirm(destinationPath);
  }, [currentPath, navigateWithExitConfirm, onOpenFolderInCurrentTab, tabId]);

  return { navigateWithExitConfirm, openFolderPath };
}

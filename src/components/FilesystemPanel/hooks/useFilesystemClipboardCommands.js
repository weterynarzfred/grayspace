import { useCallback } from "react";
import {
  clearFilesystemClipboard,
  readFilesystemClipboard,
  writeFilesystemClipboard,
} from "../filesystemClipboardApi";
import {
  clearFilesystemClipboardState,
  getFilesystemClipboardState,
  setFilesystemClipboardState,
} from "../filesystemClipboardStore";
import { uniqueNonEmptyPaths } from "../../../utils/pathSelection";
import { getParentDirectoryPath } from "../../../utils/pathWatch";

// Right-clicked folder (a panel target names one for the empty space of a folder opened in the
// foldable grid), else the first selected folder, else the selected file's folder.
export function resolvePasteDestination(commandContext, selectedPaths, entryByPath, currentPath) {
  if (
    commandContext?.source === "context-menu"
    && (
      (commandContext?.targetType === "folder" && commandContext?.targetScope === "tree-entry")
      || commandContext?.targetType === "panel"
    )
    && commandContext?.targetPath
  ) {
    return commandContext.targetPath;
  }

  const selectedFolderPath = selectedPaths.find((path) => entryByPath[path]?.is_dir === true);
  if (selectedFolderPath) return selectedFolderPath;

  const selectedFilePath = selectedPaths.find((path) => entryByPath[path]?.is_dir === false);
  if (selectedFilePath) return getParentDirectoryPath(selectedFilePath) || currentPath;

  return currentPath;
}

// Copy and cut go to the Windows clipboard and to grayspace's own copy of it; paste reads
// the Windows clipboard first, so files copied in Explorer paste here too.
export default function useFilesystemClipboardCommands({
  isEnabled,
  currentPath,
  entryByPath,
  resolveSelectedPaths,
  copyEntries,
  moveEntries,
}) {
  const copySelection = useCallback((mode, commandContext = {}) => {
    if (!isEnabled) return false;
    const selectedPaths = resolveSelectedPaths(commandContext);
    if (selectedPaths.length === 0) return false;

    setFilesystemClipboardState(mode, selectedPaths);
    writeFilesystemClipboard(selectedPaths, mode);
    return true;
  }, [isEnabled, resolveSelectedPaths]);

  const pasteEntries = useCallback(async (commandContext = {}) => {
    if (!isEnabled) return false;

    const systemClipboardState = await readFilesystemClipboard();
    const localClipboardState = getFilesystemClipboardState();
    const clipboardMode = systemClipboardState.mode || localClipboardState.mode;
    const clipboardPaths = uniqueNonEmptyPaths(
      systemClipboardState.paths.length > 0 ? systemClipboardState.paths : localClipboardState.paths,
    );
    if (!clipboardMode || clipboardPaths.length === 0) return false;

    const destinationDir = resolvePasteDestination(
      commandContext,
      resolveSelectedPaths(commandContext),
      entryByPath,
      currentPath,
    );

    // Both may wait their turn in the tab's queue; paste doesn't wait for them.
    if (clipboardMode === "copy") {
      copyEntries(clipboardPaths, destinationDir);
      return true;
    }

    // With nothing to move there, the cut stays for a paste elsewhere.
    if (!moveEntries(clipboardPaths, destinationDir)) return false;

    // Cleared once the move is queued, so a second paste can't queue the same move again.
    clearFilesystemClipboardState();
    await clearFilesystemClipboard();
    return true;
  }, [copyEntries, currentPath, entryByPath, isEnabled, moveEntries, resolveSelectedPaths]);

  return { copySelection, pasteEntries };
}

import { invoke } from "@tauri-apps/api/core";
import { getParentDirectoryPath } from "../../../utils/pathWatch";
import { resolveDestinationPath } from "../hooks/filesystemEntryOperationUtils";
import { getNavigationErrorMessage } from "../hooks/filesystemNavigationUtils";
import { getPaneHistory, pushMoveHistoryEntry } from "./filesystemOperationHistory";
import { setOperationProgress } from "./filesystemOperationQueue";
import { resolveConflicts } from "./transferConflicts";

// Runners of queued operations, called as `run(operation)` by the queue. They hold no pane
// callbacks, since the pane may have remounted by the time they finish: on the queue's finish
// event, panes drop operation.removedPaths from their selection, and those showing one of
// operation.changedFolders list it again.

// Without focus: a toast that arrives while the user types a rename would blur the rename box,
// which commits on blur.
export function notifyOperationFailure(pushNotification, title, error, fallbackMessage) {
  pushNotification?.({
    title,
    message: getNavigationErrorMessage(error, fallbackMessage),
    tone: "error",
    takeFocus: false,
  });
}

export function getOperationOutcome(operation, error) {
  if (error) return "failed";
  return operation.cancelRequested ? "cancelled" : "done";
}

const MAX_LISTED_ERRORS = 3;

// The errors of a batch's failed items in one message, each told once: a destination that is gone
// fails every item alike.
export function listErrors(errors) {
  const distinctErrors = [...new Set(errors)];
  const listedErrors = distinctErrors.slice(0, MAX_LISTED_ERRORS);
  const unlistedCount = distinctErrors.length - listedErrors.length;
  return `${listedErrors.join(" · ")}${unlistedCount > 0 ? ` · and ${unlistedCount} more` : ""}`;
}

// Tells at the end of a move or copy why items failed. Of several items the title counts those not
// done, also what a Cancel left, as for a bulk rename.
function notifyFailedItems(pushNotification, errors, { singleTitle, doneWord, doneCount, itemCount, fallbackMessage }) {
  notifyOperationFailure(
    pushNotification,
    itemCount === 1 ? singleTitle : `${itemCount - doneCount} of ${itemCount} items not ${doneWord}`,
    listErrors(errors),
    fallbackMessage,
  );
}

// What a move fails with when Cancel stopped it (the backend's TRANSFER_CANCELLED_ERROR).
const CANCELLED_ERROR = "The transfer was cancelled.";

// Whether an item's error ends its whole batch: after a Replace that could not finish, another new
// item could stay under a staging name (.grayspace-12), and after a folder that met a full disk
// (112; the error names an item inside it), each folder would be copied part way and removed again.
// A file that doesn't fit leaves nothing, and others may fit: FAT32 gives the same error for any
// file of 4 GB or more. Copies end by the same rule in the backend (ends_batch).
function endsBatch(error, sourcePath) {
  return error.includes(".grayspace-") || (error.includes(`'${sourcePath}\\`) && error.endsWith("(os error 112)"));
}

// Resolves with what moved, for the history, the folders whose listing changed, and the errors of
// the items that failed. A merge into an existing folder lists the items it moved inside it (also
// when it stopped part way) and the source folders it removed: undo recreates those before moving
// the items back, and redo removes them again after, both within the same operation. A failed item
// doesn't hold back the ones after it, unless its error `endsBatch`, which then comes first, or in
// undo and redo (`stopAtError`), whose entry splits where they stopped.
export async function runMovePairs(
  operation,
  movePairs,
  { conflictPolicy = "fail", stopAtError = false, recreateFolders = [], removeEmptyFolders = [] } = {},
) {
  const movedSourcePaths = [];
  const movedItems = [];
  const removedFolders = [];
  const changedFolders = new Set();
  const errors = [];

  const movePair = async (pair) => {
    const moveResult = await invoke("move_path", {
      source: pair.sourcePath,
      destinationDir: pair.destinationDir,
      targetName: pair.targetName,
      jobId: operation.id,
      conflictPolicy,
    });
    if (moveResult.merge) {
      // One by one: spreading a record of 100k+ items into push() overflows the call stack.
      for (const item of moveResult.merge.movedItems) movedItems.push(item);
      for (const folder of moveResult.merge.removedFolders) removedFolders.push(folder);
    } else {
      movedItems.push({
        sourcePath: pair.sourcePath,
        destinationPath: resolveDestinationPath(pair.sourcePath, pair.destinationDir, moveResult.destination),
      });
    }
    changedFolders.add(getParentDirectoryPath(pair.sourcePath)).add(pair.destinationDir);
    // A merge that stopped part way reports what it moved until then, recorded above.
    if (moveResult.error) throw moveResult.error;
    movedSourcePaths.push(pair.sourcePath);
  };

  setOperationProgress(operation, {
    kind: "move",
    itemsDone: 0,
    itemsTotal: movePairs.length,
    bytesDone: 0,
    bytesTotal: 0,
  });
  try {
    if (recreateFolders.length > 0) {
      await invoke("recreate_folders", { paths: recreateFolders });
      for (const folder of recreateFolders) changedFolders.add(getParentDirectoryPath(folder));
    }
    for (const [index, pair] of movePairs.entries()) {
      if (operation.cancelRequested) break;
      try {
        await movePair(pair);
      } catch (moveError) {
        if (stopAtError || moveError === CANCELLED_ERROR || endsBatch(moveError, pair.sourcePath)) throw moveError;
        errors.push(moveError);
      }
      // Each move call reports the bytes of its own item, so they start over.
      setOperationProgress(operation, { itemsDone: index + 1, bytesDone: 0, bytesTotal: 0 });
    }
    if (removeEmptyFolders.length > 0) {
      await invoke("remove_empty_folders", { paths: removeEmptyFolders });
      for (const folder of removeEmptyFolders) changedFolders.add(getParentDirectoryPath(folder));
    }
  } catch (error) {
    // First, as the message names only a few and this one tells why the rest didn't move.
    if (error !== CANCELLED_ERROR) errors.unshift(error);
  }

  return { movedSourcePaths, movedItems, removedFolders, changedFolders: [...changedFolders], errors };
}

export async function runMove(operation, { sourcePaths, destinationDir, openChoice, pushNotification }) {
  const resolved = await resolveConflicts(sourcePaths, destinationDir, openChoice, operation, { isCopy: false });
  if (!resolved) return "cancelled";

  // The move starts now: a rename made while its question was open came before it, one made while
  // it moves comes after it.
  const undoAtStart = getPaneHistory(operation.paneKey).undo;
  const movePairs = resolved.sourcePaths.map((sourcePath) => ({ sourcePath, destinationDir }));
  const moved = await runMovePairs(operation, movePairs, { conflictPolicy: resolved.conflictPolicy });
  operation.removedPaths = moved.movedSourcePaths;
  operation.changedFolders = moved.changedFolders;
  // What moved can be undone, also beside items that failed or that a cancel left.
  pushMoveHistoryEntry(operation.paneKey, moved, undoAtStart);
  if (moved.errors.length > 0) {
    notifyFailedItems(pushNotification, moved.errors, {
      singleTitle: "Move failed",
      doneWord: "moved",
      doneCount: moved.movedSourcePaths.length,
      itemCount: movePairs.length,
      fallbackMessage: "Failed to move item.",
    });
  }
  return getOperationOutcome(operation, moved.errors[0]);
}

const MAX_LISTED_LINK_NAMES = 3;

// Links the copy can't follow and leaves out: picked ones and ones inside the copied folders that
// lead nowhere or to a folder that can't be listed through them (like Documents\My Music), and ones
// inside that lead back into what is copied. A picked one is named by its name, one inside by its
// path from the copied item on (Photos\Old, not just Old): a bare name can't tell apart two links of
// one name.
function notifyLeftOutLinks(pushNotification, leftOutLinks, sourcePaths) {
  if (leftOutLinks.length === 0) return;
  // The backend spells each from its source as given, and a path from outside, like a paste from
  // another app, may use forward slashes or end in a separator.
  const normalized = (path) => path.replaceAll("/", "\\").replace(/\\+$/, "");
  const sources = sourcePaths.map(normalized);
  const nameInCopy = (linkPath) => {
    const path = normalized(linkPath);
    const source = sources.find((sourcePath) => path === sourcePath || path.startsWith(`${sourcePath}\\`));
    return path.slice(source.lastIndexOf("\\") + 1);
  };
  const names = leftOutLinks.slice(0, MAX_LISTED_LINK_NAMES).map(nameInCopy);
  const remainingCount = leftOutLinks.length - names.length;
  pushNotification?.({
    title: `Left out ${leftOutLinks.length} ${leftOutLinks.length === 1 ? "link" : "links"}`,
    message: `${names.join(", ")}${remainingCount > 0 ? ` and ${remainingCount} more` : ""} can't be followed.`,
    tone: "warning",
    takeFocus: false,
  });
}

// A copy, or an import of items dropped from Explorer, in one backend call, which goes on past the
// items that fail. Copies record no history.
export async function runCopy(operation, {
  sourcePaths,
  destinationDir,
  openChoice,
  pushNotification,
  errorTitle = "Copy failed",
  doneWord = "copied",
  fallbackMessage = "Failed to copy item.",
}) {
  const resolved = await resolveConflicts(sourcePaths, destinationDir, openChoice, operation, { isCopy: true });
  if (!resolved) return "cancelled";
  if (resolved.sourcePaths.length === 0) return "done";

  setOperationProgress(operation, {
    kind: "copy",
    itemsDone: 0,
    itemsTotal: resolved.sourcePaths.length,
    bytesDone: 0,
    bytesTotal: 0,
  });
  // Also when items fail or a cancel stops it part way: what was copied by then stays.
  operation.changedFolders = [destinationDir];
  const copied = await invoke("import_paths", {
    paths: resolved.sourcePaths,
    destinationDir,
    jobId: operation.id,
    conflictPolicy: resolved.conflictPolicy,
  }).catch((error) => ({ copiedPaths: [], leftOutLinks: [], errors: [error] }));
  notifyLeftOutLinks(pushNotification, copied.leftOutLinks, resolved.sourcePaths);
  if (copied.errors.length > 0) {
    notifyFailedItems(pushNotification, copied.errors, {
      singleTitle: errorTitle,
      doneWord,
      doneCount: copied.copiedPaths.length,
      itemCount: resolved.sourcePaths.length,
      fallbackMessage,
    });
  }
  // A Cancel that came too late to stop the backend still holds back what waits behind the copy.
  return getOperationOutcome(operation, copied.errors[0]);
}

// To the Recycle Bin. The backend skips paths that are already gone. No progress or Cancel yet.
export async function runDelete(operation, { paths, pushNotification }) {
  // Also when it fails: some may have gone by then.
  operation.changedFolders = [...new Set(paths.map(getParentDirectoryPath))];
  try {
    await invoke("delete_paths", { paths });
  } catch (deleteError) {
    notifyOperationFailure(pushNotification, "Delete failed", deleteError, "Failed to delete item.");
    return "failed";
  }
  operation.removedPaths = paths;
  return "done";
}

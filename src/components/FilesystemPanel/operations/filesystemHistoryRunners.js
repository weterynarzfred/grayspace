import { getParentDirectoryPath } from "../../../utils/pathWatch";
import { getPathName } from "../hooks/filesystemEntryOperationUtils";
import { addUndoEntry, getPaneHistory, replaceHistoryEntry } from "./filesystemOperationHistory";
import { getOperationOutcome, notifyOperationFailure, runMovePairs } from "./filesystemOperationRunners";
import { runRenameGroups } from "./filesystemRenameRunners";

// Undo and redo of the pane's newest entry, run as operations of its tab. They start only while
// nothing else runs in the tab, so the only other change to the pane's history meanwhile is an
// immediate rename, which stays on top: undo replaces its own entry by identity, and redo puts
// the redone entry below such renames.
// A rename entry replays the steps it recorded; undo runs the inverse of each, last first. A
// replay stops at the first group that fails, and a cancel skips the rest, so the groups done are
// the first ones sent: the entry splits there, as a move entry does.

export async function runUndo(operation, pushNotification) {
  const history = getPaneHistory(operation.paneKey);
  const entry = history.undo.at(-1);

  if (entry.kind === "rename") {
    const { groups } = entry;
    const inverseGroups = groups.toReversed().map((steps) => steps.toReversed().map((step) => ({
      path: step.destinationPath,
      newName: getPathName(step.sourcePath),
    })));
    const { outcomes, doneGroups } = await runRenameGroups(operation, inverseGroups, { replay: true });
    const notUndone = groups.slice(0, groups.length - doneGroups.length);
    const undone = groups.slice(groups.length - doneGroups.length);
    const stillToUndo = notUndone.length > 0 ? [{ ...entry, groups: notUndone }] : [];
    if (undone.length > 0) history.redo.push({ ...entry, groups: undone });
    history.undo = replaceHistoryEntry(history.undo, entry, stillToUndo);
    const error = outcomes.find((outcome) => outcome.status === "failed")?.error;
    if (error) notifyOperationFailure(pushNotification, "Undo failed", error, "Failed to undo rename.");
    return getOperationOutcome(operation, error);
  }

  const { items } = entry;
  const undoPairs = items.toReversed().map((item) => ({
    sourcePath: item.destinationPath,
    destinationDir: getParentDirectoryPath(item.sourcePath),
    // Back under its own name, which Keep both may have changed.
    targetName: getPathName(item.sourcePath),
  }));
  const { movedItems, changedFolders, errors: [error] } = await runMovePairs(operation, undoPairs, {
    stopAtError: true,
    // A merge removed the source folders it emptied; the items go back into them.
    recreateFolders: entry.removedFolders,
  });
  operation.changedFolders = changedFolders;
  // A cancel or error part way leaves the items it did not move back on the undo stack. Both
  // parts keep the removed folders: recreating one that is there does nothing, and redo
  // removes only empty ones.
  const notUndone = items.slice(0, items.length - movedItems.length);
  const undone = items.slice(items.length - movedItems.length);
  const stillToUndo = [];
  if (notUndone.length > 0) stillToUndo.push({ ...entry, items: notUndone });
  if (undone.length > 0) history.redo.push({ ...entry, items: undone });
  // A merge that only removed folders has no items: it is undone once they are back.
  if (items.length === 0 && error) stillToUndo.push(entry);
  if (items.length === 0 && !error) history.redo.push(entry);
  history.undo = replaceHistoryEntry(history.undo, entry, stillToUndo);

  if (error) notifyOperationFailure(pushNotification, "Undo failed", error, "Failed to undo move.");
  return getOperationOutcome(operation, error);
}

export async function runRedo(operation, pushNotification) {
  const history = getPaneHistory(operation.paneKey);
  const entry = history.redo.at(-1);
  const undoAtStart = history.undo;

  if (entry.kind === "rename") {
    const { groups } = entry;
    const forwardGroups = groups.map((steps) => steps.map((step) => ({
      path: step.sourcePath,
      newName: getPathName(step.destinationPath),
    })));
    const { outcomes, doneGroups } = await runRenameGroups(operation, forwardGroups, { replay: true });
    const redone = groups.slice(0, doneGroups.length);
    const notRedone = groups.slice(doneGroups.length);
    const stillToRedo = notRedone.length > 0 ? [{ ...entry, groups: notRedone }] : [];
    if (redone.length > 0) addUndoEntry(history, { ...entry, groups: redone }, undoAtStart);
    history.redo = replaceHistoryEntry(history.redo, entry, stillToRedo);
    const error = outcomes.find((outcome) => outcome.status === "failed")?.error;
    if (error) notifyOperationFailure(pushNotification, "Redo failed", error, "Failed to redo rename.");
    return getOperationOutcome(operation, error);
  }

  const { items } = entry;
  const redoPairs = items.map((item) => ({
    sourcePath: item.sourcePath,
    destinationDir: getParentDirectoryPath(item.destinationPath),
    targetName: getPathName(item.destinationPath),
  }));
  const { movedItems, changedFolders, errors: [error] } = await runMovePairs(operation, redoPairs, {
    stopAtError: true,
    // As the merge did, leaves no emptied source folders behind.
    removeEmptyFolders: entry.removedFolders,
  });
  operation.changedFolders = changedFolders;
  // Split as in undo: the items a cancel or error left stay on the redo stack.
  const redone = items.slice(0, movedItems.length);
  const notRedone = items.slice(movedItems.length);
  const stillToRedo = [];
  if (notRedone.length > 0) stillToRedo.push({ ...entry, items: notRedone });
  if (redone.length > 0) addUndoEntry(history, { ...entry, items: redone }, undoAtStart);
  if (items.length === 0 && error) stillToRedo.push(entry);
  if (items.length === 0 && !error) addUndoEntry(history, entry, undoAtStart);
  history.redo = replaceHistoryEntry(history.redo, entry, stillToRedo);

  if (error) notifyOperationFailure(pushNotification, "Redo failed", error, "Failed to redo move.");
  return getOperationOutcome(operation, error);
}

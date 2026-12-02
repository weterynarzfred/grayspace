import { invoke } from "@tauri-apps/api/core";
import {
  createPartialPathRemapper,
  createPathRemapper,
  getParentDirectoryPath,
} from "../../../utils/pathWatch";
import { replacePathName } from "../hooks/filesystemEntryOperationUtils";
import { getNavigationErrorMessage } from "../hooks/filesystemNavigationUtils";
import {
  getPaneHistory,
  hasPaneHistory,
  pushRenameGroupsHistoryEntry,
} from "./filesystemOperationHistory";
import {
  enqueueFilesystemOperation,
  onFilesystemOperationFinished,
  setOperationProgress,
} from "./filesystemOperationQueue";
import { getOperationOutcome } from "./filesystemOperationRunners";
import { planRenameGroups } from "./renamePlan";

const MAX_LISTED_RENAME_ERRORS = 3;

// Runs groups of rename steps ({ path, newName }) through rename_groups: each group inside one
// folder, all or nothing. `replay` is set for undo and redo, which give back names the items had:
// the backend then skips the name check and stops at the first failed group. Resolves with each
// group's outcome and the steps of the groups that were done, as { sourcePath, destinationPath }.
export async function runRenameGroups(operation, groups, { replay }) {
  // Cancel stops between groups, so a single group gets no progress, no Cancel and no job.
  const jobId = groups.length > 1 ? operation.id : null;
  if (jobId) {
    setOperationProgress(operation, {
      kind: "rename",
      itemsDone: 0,
      itemsTotal: groups.length,
      bytesDone: 0,
      bytesTotal: 0,
    });
  }
  let outcomes;
  try {
    outcomes = await invoke("rename_groups", { groups, jobId, replay });
  } catch (renameError) {
    // Nothing ran, or the call itself failed part way: what it did is unknown, so nothing is
    // offered again.
    const error = getNavigationErrorMessage(renameError, "Failed to rename.");
    outcomes = groups.map(() => ({ status: "failed", error, canRetry: false }));
  }

  const doneGroups = groups
    .filter((_, index) => outcomes[index].status === "done")
    .map((steps) => steps.map((step) => ({
      sourcePath: step.path,
      destinationPath: replacePathName(step.path, step.newName),
    })));
  operation.renamedSteps = doneGroups.flat();
  // Each group's folder as it is now. A group's paths hold when it runs and it renames only inside
  // its folder, so just the groups after it can have moved that folder (an undo renames a folder
  // before what it holds). A failed group's folder is listed too: a rollback that failed leaves a
  // temporary item there.
  const remapFrom = createPartialPathRemapper(operation.renamedSteps);
  let doneStepCount = 0;
  const folders = groups.map((steps, index) => {
    if (outcomes[index].status === "done") doneStepCount += steps.length;
    return remapFrom(getParentDirectoryPath(steps[0].path), doneStepCount);
  });
  operation.changedFolders = [...new Set(folders)];
  return { outcomes, doneGroups };
}

// A bulk rename: the renames ({ path, newName }) the dialog checked, planned into groups and run.
// What was done is one undo entry; the renames of the groups that failed are offered again, unless
// the backend says another try can't work.
export async function runBulkRename(operation, { renames, openChoice, pushNotification }) {
  // The rename starts now: an inline rename made while it waited came before it, one made while it
  // runs comes after it.
  const undoAtStart = getPaneHistory(operation.paneKey).undo;
  const plannedGroups = planRenameGroups(renames);
  const { outcomes, doneGroups } = await runRenameGroups(
    operation,
    plannedGroups.map((group) => group.steps),
    { replay: false },
  );
  pushRenameGroupsHistoryEntry(operation.paneKey, doneGroups, undoAtStart);

  const failures = outcomes.flatMap((outcome, index) => (outcome.status === "failed"
    ? [{ error: outcome.error, canRetry: outcome.canRetry, renames: plannedGroups[index].renames }]
    : []));
  if (failures.length === 0) return getOperationOutcome(operation, null);
  // A Cancel may have skipped groups as well; they count as not renamed, but only the failed ones
  // are offered again.
  const notRenamedCount = plannedGroups
    .filter((_, index) => outcomes[index].status !== "done")
    .flatMap((group) => group.renames).length;
  offerRetry(operation, { failures, notRenamedCount, renameCount: renames.length, openChoice, pushNotification });
  return "failed";
}

// Asks without waiting for the answer, so the operation ends and its undo entry can be used
// meanwhile; nor does the question take the focus, as it may come up while the user does
// something else. Retry queues the failed renames that can run again at the end of the tab's
// queue, at the paths their items have when it starts. With none, the failures are only shown.
async function offerRetry(operation, { failures, notRenamedCount, renameCount, openChoice, pushNotification }) {
  const retryFailures = failures.filter((failure) => failure.canRetry);
  const retryRenames = retryFailures.flatMap((failure) => failure.renames);
  // Retry's reasons come first, so "and N more" hides one of them only when they don't all fit.
  // A failed call gives every group the same error.
  const orderedFailures = [...retryFailures, ...failures.filter((failure) => !failure.canRetry)];
  const errors = [...new Set(orderedFailures.map((failure) => failure.error))];
  const listedErrors = errors.slice(0, MAX_LISTED_RENAME_ERRORS);
  const unlistedCount = errors.length - listedErrors.length;
  const notice = {
    title: `${notRenamedCount} of ${renameCount} ${renameCount === 1 ? "item" : "items"} not renamed`,
    message: `${listedErrors.join(" · ")}${unlistedCount > 0 ? ` · and ${unlistedCount} more` : ""}`,
    tone: "error",
    takeFocus: false,
  };
  if (retryRenames.length === 0) {
    pushNotification?.(notice);
    return;
  }
  // Renames that finish later move the failed items too (its undo, a redo, another bulk rename),
  // so they are followed until the Retry starts. This operation's own finish comes after this
  // point, and its steps go first.
  const laterOperations = [];
  const stopFollowing = onFilesystemOperationFinished((finished) => {
    if (finished !== operation) laterOperations.push(finished);
  });
  const choice = await openChoice?.({ ...notice, choices: [{ id: "retry", label: "Retry" }], cancelLabel: "Close" });
  // Its tab may have closed meanwhile (the question can come up only after the close cancelled the
  // rename, or wait behind the close's confirm): a Retry would run unseen, with an undo entry
  // nobody can reach.
  if (choice !== "retry" || !hasPaneHistory(operation.paneKey)) {
    stopFollowing();
    return;
  }

  enqueueFilesystemOperation(operation.tabId, {
    label: operation.label,
    paneKey: operation.paneKey,
    run: (retry) => {
      stopFollowing();
      // In the batch a failed item kept its name, so only the folders holding it can have moved
      // there: matching the item's own path could pick another item whose name lowercases the
      // same (STRAẞE.txt for straße.txt). A later rename may have moved the item itself.
      const remapInBatch = createPathRemapper(operation.renamedSteps);
      const remapLater = createPathRemapper(laterOperations.flatMap((later) => later.renamedSteps));
      return runBulkRename(retry, {
        renames: retryRenames.map(({ path, newName }) => {
          const folder = getParentDirectoryPath(path);
          return { path: remapLater(`${remapInBatch(folder)}${path.slice(folder.length)}`), newName };
        }),
        openChoice,
        pushNotification,
      });
    },
  }).then(stopFollowing);
}

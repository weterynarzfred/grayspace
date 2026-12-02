import { invoke } from "@tauri-apps/api/core";
import { createPathRemapper } from "../../../utils/pathWatch";
import { runUndo } from "./filesystemHistoryRunners";
import {
  forgetPaneHistories,
  getPaneHistory,
  getPaneHistoryKey,
  pushRenameHistoryEntry,
} from "./filesystemOperationHistory";
import {
  cancelFilesystemOperation,
  enqueueFilesystemOperation,
  getTabOperations,
  onFilesystemOperationFinished,
  resetFilesystemOperationQueue,
  startFilesystemOperationNow,
} from "./filesystemOperationQueue";
import { runBulkRename } from "./filesystemRenameRunners";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const TAB_ID = "tab-1";
const PANE_KEY = getPaneHistoryKey(TAB_ID, "tab-1-left");
const DONE = { status: "done" };
const SKIPPED = { status: "skipped" };

// As rename_groups marks it, a group whose item is gone can't run again.
const failed = (error) => ({ status: "failed", error, canRetry: !error.endsWith(" no longer exists.") });

// Answers rename_groups with `answer(groups)`, the outcome of each group; by default every group
// is done.
function mockRenameGroups(answer = (groups) => groups.map(() => DONE)) {
  invoke.mockImplementation(async (command, payload) => {
    if (command === "rename_groups") return answer(payload.groups);
    if (command === "filesystem_transfer_cancel") return null;
    throw new Error(`Unhandled invoke: ${command}`);
  });
}

// A group fails with the error listed for the path of its first step, or is done.
const failPaths = (errorsByPath) => (groups) => groups.map(([firstStep]) => (
  errorsByPath[firstStep.path] ? failed(errorsByPath[firstStep.path]) : DONE
));

function renameGroupsPayloads() {
  return invoke.mock.calls.filter(([command]) => command === "rename_groups").map(([, payload]) => payload);
}

// Runs a bulk rename of `renames` as an operation of the tab; resolves with its outcome and its
// record.
async function bulkRename(renames, openChoice = vi.fn(), pushNotification = vi.fn()) {
  let operation;
  const outcome = await enqueueFilesystemOperation(TAB_ID, {
    label: `Renaming ${renames.length} items`,
    paneKey: PANE_KEY,
    run: (record) => {
      operation = record;
      return runBulkRename(record, { renames, openChoice, pushNotification });
    },
  });
  return { outcome, operation };
}

// Ctrl+Z in the pane: undoes its newest entry as an operation of the tab; resolves with the
// undo's record.
async function undo() {
  let operation;
  await startFilesystemOperationNow(TAB_ID, {
    label: "Undoing",
    paneKey: PANE_KEY,
    run: (record) => {
      operation = record;
      return runUndo(record, vi.fn());
    },
  });
  return operation;
}

describe("runBulkRename", () => {
  afterEach(() => {
    resetFilesystemOperationQueue();
    forgetPaneHistories(new Set());
  });

  it("sends the planned groups once, unreplayed, under the operation's job with rename progress set first; one group gets neither", async () => {
    const progressDuringCalls = [];
    mockRenameGroups((groups) => {
      progressDuringCalls.push(getTabOperations(TAB_ID).running.progress);
      return groups.map(() => DONE);
    });

    const { outcome, operation } = await bulkRename([
      { path: "C:\\Photos\\1.jpg", newName: "2.jpg" },
      { path: "C:\\Photos\\2.jpg", newName: "3.jpg" },
    ]);
    await bulkRename([{ path: "C:\\Photos\\a.jpg", newName: "b.jpg" }]);

    expect(outcome).toBe("done");
    expect(renameGroupsPayloads()).toEqual([
      {
        // 2.jpg makes way first.
        groups: [[{ path: "C:\\Photos\\2.jpg", newName: "3.jpg" }], [{ path: "C:\\Photos\\1.jpg", newName: "2.jpg" }]],
        jobId: operation.id,
        replay: false,
      },
      { groups: [[{ path: "C:\\Photos\\a.jpg", newName: "b.jpg" }]], jobId: null, replay: false },
    ]);
    // So the status line offers Cancel from the start; a single group can't stop part way.
    expect(progressDuringCalls).toEqual([
      { kind: "rename", itemsDone: 0, itemsTotal: 2, bytesDone: 0, bytesTotal: 0 },
      null,
    ]);
  });

  it("records the groups done as one undo entry, placed below an inline rename made while it ran", async () => {
    pushRenameHistoryEntry(PANE_KEY, "C:\\Users\\x.txt", "C:\\Users\\y.txt");
    const renameGate = Promise.withResolvers();
    mockRenameGroups(async () => {
      await renameGate.promise;
      return [DONE, failed("'1.jpg': Access is denied. (os error 5)")];
    });

    const renaming = bulkRename([
      { path: "C:\\Photos\\1.jpg", newName: "2.jpg" },
      { path: "C:\\Photos\\2.jpg", newName: "3.jpg" },
    ]);
    // F2 in the pane while the bulk rename runs.
    pushRenameHistoryEntry(PANE_KEY, "C:\\Users\\c.txt", "C:\\Users\\d.txt");
    renameGate.resolve();
    await renaming;

    expect(getPaneHistory(PANE_KEY).undo).toEqual([
      { kind: "rename", groups: [[{ sourcePath: "C:\\Users\\x.txt", destinationPath: "C:\\Users\\y.txt" }]] },
      { kind: "rename", groups: [[{ sourcePath: "C:\\Photos\\2.jpg", destinationPath: "C:\\Photos\\3.jpg" }]] },
      { kind: "rename", groups: [[{ sourcePath: "C:\\Users\\c.txt", destinationPath: "C:\\Users\\d.txt" }]] },
    ]);
  });

  it("tells the panes the renames done, in order, and lists every folder it sent a rename in, also a failed group's", async () => {
    mockRenameGroups(failPaths({ "C:\\P\\Docs\\x.txt": "'x.txt': Access is denied. (os error 5)" }));

    const { operation } = await bulkRename([
      { path: "C:\\P\\Photos\\a.jpg", newName: "b.jpg" },
      { path: "C:\\P\\Photos", newName: "Pictures" },
      { path: "C:\\P\\Docs\\x.txt", newName: "y.txt" },
    ]);

    expect(operation.renamedSteps).toEqual([
      { sourcePath: "C:\\P\\Photos\\a.jpg", destinationPath: "C:\\P\\Photos\\b.jpg" },
      { sourcePath: "C:\\P\\Photos", destinationPath: "C:\\P\\Pictures" },
    ]);
    expect(createPathRemapper(operation.renamedSteps)("C:\\P\\Photos\\a.jpg")).toBe("C:\\P\\Pictures\\b.jpg");
    // Photos as it is now, and Docs, where a rollback that failed would leave a temporary name.
    expect(operation.changedFolders).toEqual(["C:\\P\\Pictures", "C:\\P\\Docs", "C:\\P"]);
  });

  it("lists each folder where it ends up, also after an undo, which renames a folder before the items in it", async () => {
    mockRenameGroups();

    // Folders v1 and v2 renumbered to v2 and v3, and f.txt in v2 renamed.
    const { operation } = await bulkRename([
      { path: "C:\\X\\v1", newName: "v2" },
      { path: "C:\\X\\v2", newName: "v3" },
      { path: "C:\\X\\v2\\f.txt", newName: "g.txt" },
    ]);
    const undoOperation = await undo();

    expect(operation.changedFolders).toEqual(["C:\\X\\v3", "C:\\X"]);
    // The undo renames g.txt back last, inside v3 renamed back to v2; v1 holds nothing it renamed.
    expect(undoOperation.changedFolders).toEqual(["C:\\X", "C:\\X\\v2"]);
  });

  it("lists a failed group's folder where a later group renamed it", async () => {
    mockRenameGroups(failPaths({ "C:\\P\\Photos\\a.jpg": "'a.jpg': Access is denied. (os error 5)" }));

    const { operation } = await bulkRename([
      { path: "C:\\P\\Photos\\a.jpg", newName: "b.jpg" },
      { path: "C:\\P\\Photos", newName: "Pictures" },
    ]);

    expect(operation.changedFolders).toEqual(["C:\\P\\Pictures", "C:\\P"]);
  });

  it("asks once, without waiting or taking the focus, whether to retry the failed renames, naming at most 3 reasons", async () => {
    mockRenameGroups(failPaths({
      "C:\\Photos\\1.jpg": "'1.jpg': Access is denied. (os error 5)",
      "C:\\Photos\\2.jpg": "An item named 'x2.jpg' already exists in this folder.",
      "C:\\Photos\\3.jpg": "'3.jpg' no longer exists.",
      "C:\\Photos\\4.jpg": "'4.jpg' no longer exists.",
      "C:\\Photos\\5.jpg": "'5.jpg' no longer exists.",
    }));
    // Never answered: the operation ends anyway, so its undo entry can be used meanwhile.
    const openChoice = vi.fn(() => new Promise(() => {}));

    const { outcome } = await bulkRename(
      [1, 2, 3, 4, 5, 6].map((number) => ({ path: `C:\\Photos\\${number}.jpg`, newName: `x${number}.jpg` })),
      openChoice,
    );

    expect(outcome).toBe("failed");
    expect(openChoice).toHaveBeenCalledTimes(1);
    expect(openChoice).toHaveBeenCalledWith({
      title: "5 of 6 items not renamed",
      message: "'1.jpg': Access is denied. (os error 5) · An item named 'x2.jpg' already exists in this folder. · "
        + "'3.jpg' no longer exists. · and 2 more",
      tone: "error",
      choices: [{ id: "retry", label: "Retry" }],
      cancelLabel: "Close",
      takeFocus: false,
    });
    expect(getPaneHistory(PANE_KEY).undo).toEqual([
      { kind: "rename", groups: [[{ sourcePath: "C:\\Photos\\6.jpg", destinationPath: "C:\\Photos\\x6.jpg" }]] },
    ]);
  });

  it("only tells, without a question or the focus, when none of the failed renames can run again", async () => {
    mockRenameGroups(failPaths({
      "C:\\Photos\\1.jpg": "'1.jpg' no longer exists.",
      "C:\\Photos\\2.jpg": "'2.jpg' no longer exists.",
    }));
    const openChoice = vi.fn();
    const pushNotification = vi.fn();

    const { outcome } = await bulkRename(
      [1, 2, 3].map((number) => ({ path: `C:\\Photos\\${number}.jpg`, newName: `x${number}.jpg` })),
      openChoice,
      pushNotification,
    );

    expect(outcome).toBe("failed");
    expect(openChoice).not.toHaveBeenCalled();
    expect(pushNotification).toHaveBeenCalledWith({
      title: "2 of 3 items not renamed",
      message: "'1.jpg' no longer exists. · '2.jpg' no longer exists.",
      tone: "error",
      takeFocus: false,
    });
  });

  it("retries only the failed renames that can run again, and names their reasons first", async () => {
    const lockedError = "'a.jpg': The process cannot access the file because it is being used by another process. (os error 32)";
    mockRenameGroups(failPaths({ "C:\\Photos\\a.jpg": lockedError, "C:\\Photos\\b.jpg": "'b.jpg' no longer exists." }));
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const firstChoice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(firstChoice.promise).mockResolvedValue(null);
    const pushNotification = vi.fn();

    // b.jpg, gone, runs first.
    await bulkRename([
      { path: "C:\\Photos\\b.jpg", newName: "y.jpg" },
      { path: "C:\\Photos\\a.jpg", newName: "x.jpg" },
    ], openChoice, pushNotification);
    firstChoice.resolve("retry");
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(2));

    expect(renameGroupsPayloads()[0].groups.map(([step]) => step.path)).toEqual(["C:\\Photos\\b.jpg", "C:\\Photos\\a.jpg"]);
    expect(openChoice.mock.calls[0][0]).toMatchObject({
      title: "2 of 2 items not renamed",
      message: `${lockedError} · 'b.jpg' no longer exists.`,
      choices: [{ id: "retry", label: "Retry" }],
    });
    expect(pushNotification).not.toHaveBeenCalled();
    expect(renameGroupsPayloads()[1].groups).toEqual([[{ path: "C:\\Photos\\a.jpg", newName: "x.jpg" }]]);
  });

  it("only tells when the renames a Retry runs fail for good", async () => {
    const lockedError = "'a.jpg': The process cannot access the file because it is being used by another process. (os error 32)";
    let callCount = 0;
    mockRenameGroups((groups) => {
      callCount += 1;
      return groups.map(() => failed(callCount === 1 ? lockedError : "'a.jpg' no longer exists."));
    });
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const firstChoice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(firstChoice.promise);
    const pushNotification = vi.fn();

    await bulkRename([{ path: "C:\\Photos\\a.jpg", newName: "x.jpg" }], openChoice, pushNotification);
    firstChoice.resolve("retry");
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(2));

    expect(openChoice).toHaveBeenCalledOnce();
    expect(pushNotification).toHaveBeenCalledExactlyOnceWith({
      title: "1 of 1 item not renamed",
      message: "'a.jpg' no longer exists.",
      tone: "error",
      takeFocus: false,
    });
  });

  it("queues only the failed renames again on Retry, at the paths their items have now, and asks again when they fail", async () => {
    const lockedError = "'a.jpg': The process cannot access the file because it is being used by another process. (os error 32)";
    mockRenameGroups(failPaths({ "C:\\P\\Photos\\a.jpg": lockedError, "C:\\P\\Pictures\\a.jpg": lockedError }));
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const firstChoice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(firstChoice.promise).mockResolvedValue(null);

    const { outcome } = await bulkRename([
      { path: "C:\\P\\Photos\\a.jpg", newName: "b.jpg" },
      { path: "C:\\P\\Photos\\c.jpg", newName: "d.jpg" },
      { path: "C:\\P\\Photos", newName: "Pictures" },
    ], openChoice);
    firstChoice.resolve("retry");
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(2));

    expect(outcome).toBe("failed");
    expect(renameGroupsPayloads()[1]).toEqual({
      groups: [[{ path: "C:\\P\\Pictures\\a.jpg", newName: "b.jpg" }]],
      jobId: null,
      replay: false,
    });
    expect(finishedOperations[1]).toMatchObject({ tabId: TAB_ID, paneKey: PANE_KEY, label: "Renaming 3 items" });
    expect(openChoice).toHaveBeenLastCalledWith(expect.objectContaining({
      title: "1 of 1 item not renamed",
      message: lockedError,
    }));
  });

  it("retries a failed item at its own path, never at an item a done step renamed", async () => {
    // NTFS keeps 'STRAẞE.txt' and 'straße.txt' apart; lowercased, both are 'straße.txt'.
    const lockedError = "'stra\u00DFe.txt': The process cannot access the file because it is being used by another process. (os error 32)";
    mockRenameGroups(failPaths({ "C:\\F\\stra\u00DFe.txt": lockedError }));
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const firstChoice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(firstChoice.promise).mockResolvedValue(null);

    await bulkRename([
      { path: "C:\\F\\STRA\u1E9EE.txt", newName: "a.txt" },
      { path: "C:\\F\\stra\u00DFe.txt", newName: "b.txt" },
    ], openChoice);
    firstChoice.resolve("retry");
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(2));

    expect(renameGroupsPayloads()[1].groups).toEqual([[{ path: "C:\\F\\stra\u00DFe.txt", newName: "b.txt" }]]);
  });

  it("retries at the paths the failed items have when Retry runs, also after an undo of the batch", async () => {
    const lockedError = "'x.txt': The process cannot access the file because it is being used by another process. (os error 32)";
    mockRenameGroups(failPaths({ "C:\\P\\A\\x.txt": lockedError }));
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const firstChoice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(firstChoice.promise).mockResolvedValue(null);

    // Folders A and B swap names, and A\x.txt, locked, keeps its name.
    await bulkRename([
      { path: "C:\\P\\A", newName: "B" },
      { path: "C:\\P\\B", newName: "A" },
      { path: "C:\\P\\A\\x.txt", newName: "y.txt" },
    ], openChoice);
    // Ctrl+Z while the question is open swaps them back.
    await undo();
    firstChoice.resolve("retry");
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(3));

    expect(renameGroupsPayloads().at(-1).groups).toEqual([[{ path: "C:\\P\\A\\x.txt", newName: "y.txt" }]]);
  });

  it("follows a rename that finishes while the Retry waits in the queue", async () => {
    const lockedError = "'a.jpg': The process cannot access the file because it is being used by another process. (os error 32)";
    const folderRenameGate = Promise.withResolvers();
    mockRenameGroups(async (groups) => {
      if (groups[0][0].path === "C:\\P\\Photos") await folderRenameGate.promise;
      return failPaths({ "C:\\P\\Photos\\a.jpg": lockedError })(groups);
    });
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const firstChoice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(firstChoice.promise).mockResolvedValue(null);

    await bulkRename([{ path: "C:\\P\\Photos\\a.jpg", newName: "b.jpg" }], openChoice);
    // Another bulk rename runs when Retry is clicked, so the Retry waits behind it.
    const renamingFolder = bulkRename([{ path: "C:\\P\\Photos", newName: "Pictures" }]);
    firstChoice.resolve("retry");
    await vi.waitFor(() => expect(getTabOperations(TAB_ID).queued).toHaveLength(1));
    folderRenameGate.resolve();
    await renamingFolder;
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(3));

    expect(renameGroupsPayloads().at(-1).groups).toEqual([[{ path: "C:\\P\\Pictures\\a.jpg", newName: "b.jpg" }]]);
  });

  it("follows a failed item that a later rename moved itself, not the item that took its old name", async () => {
    mockRenameGroups();
    // An earlier bulk rename swapped x.txt and y.txt.
    await bulkRename([{ path: "C:\\F\\x.txt", newName: "y.txt" }, { path: "C:\\F\\y.txt", newName: "x.txt" }]);
    mockRenameGroups(failPaths({ "C:\\F\\x.txt": "An item named 'z.txt' already exists in this folder." }));
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const firstChoice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(firstChoice.promise).mockResolvedValue(null);

    await bulkRename([{ path: "C:\\F\\x.txt", newName: "z.txt" }], openChoice);
    // It renamed nothing, so Ctrl+Z undoes the swap before it: that item is y.txt again.
    await undo();
    firstChoice.resolve("retry");
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(3));

    expect(renameGroupsPayloads().at(-1).groups).toEqual([[{ path: "C:\\F\\y.txt", newName: "z.txt" }]]);
  });

  it("does not retry once the pane has left the window, as after its tab closed", async () => {
    mockRenameGroups(failPaths({ "C:\\Users\\a.txt": "'a.txt': Access is denied. (os error 5)" }));
    const choice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(choice.promise);

    await bulkRename([{ path: "C:\\Users\\a.txt", newName: "b.txt" }], openChoice);
    // The tab closes; App forgets its panes' histories.
    forgetPaneHistories(new Set());
    choice.resolve("retry");
    await new Promise((resolve) => setTimeout(resolve));

    expect(renameGroupsPayloads()).toHaveLength(1);
    expect(getTabOperations(TAB_ID)).toEqual({ running: null, queued: [], paused: false });
  });

  it("ends cancelled without a question when Cancel skips the groups not started, and keeps what was done for undo", async () => {
    mockRenameGroups(() => {
      // Cancel is clicked while the first group runs.
      cancelFilesystemOperation(TAB_ID, getTabOperations(TAB_ID).running.id);
      return [DONE, SKIPPED, SKIPPED];
    });
    const openChoice = vi.fn();

    const { outcome, operation } = await bulkRename(["a", "b", "c"].map((name) => ({
      path: `C:\\Users\\${name}.txt`,
      newName: `${name}2.txt`,
    })), openChoice);

    expect(outcome).toBe("cancelled");
    expect(invoke).toHaveBeenCalledWith("filesystem_transfer_cancel", { jobId: operation.id });
    expect(openChoice).not.toHaveBeenCalled();
    expect(getPaneHistory(PANE_KEY).undo).toEqual([
      { kind: "rename", groups: [[{ sourcePath: "C:\\Users\\a.txt", destinationPath: "C:\\Users\\a2.txt" }]] },
    ]);
  });

  it("counts the renames a Cancel skipped as not renamed, and Retry offers only the failed one", async () => {
    mockRenameGroups(() => {
      cancelFilesystemOperation(TAB_ID, getTabOperations(TAB_ID).running.id);
      return [failed("'a.txt': Access is denied. (os error 5)"), DONE, SKIPPED, SKIPPED];
    });
    const finishedOperations = [];
    onFilesystemOperationFinished((operation) => finishedOperations.push(operation));
    const choice = Promise.withResolvers();
    const openChoice = vi.fn().mockReturnValueOnce(choice.promise).mockResolvedValue(null);

    const { outcome } = await bulkRename(["a", "b", "c", "d"].map((name) => ({
      path: `C:\\Users\\${name}.txt`,
      newName: `${name}2.txt`,
    })), openChoice);
    choice.resolve("retry");
    await vi.waitFor(() => expect(finishedOperations).toHaveLength(2));

    expect(outcome).toBe("failed");
    expect(openChoice.mock.calls[0][0].title).toBe("3 of 4 items not renamed");
    expect(renameGroupsPayloads()[1].groups).toEqual([[{ path: "C:\\Users\\a.txt", newName: "a2.txt" }]]);
  });

  it("counts every rename as failed when the call itself fails, naming its error once, with nothing to retry", async () => {
    mockRenameGroups(() => {
      throw "Access is denied. (os error 5)";
    });
    const openChoice = vi.fn();
    const pushNotification = vi.fn();

    // A swap, one group of two renames, and a third rename.
    const { outcome, operation } = await bulkRename([
      { path: "C:\\Users\\a.txt", newName: "b.txt" },
      { path: "C:\\Users\\b.txt", newName: "a.txt" },
      { path: "C:\\Users\\c.txt", newName: "d.txt" },
    ], openChoice, pushNotification);

    expect(outcome).toBe("failed");
    // What a call that failed part way did is unknown.
    expect(openChoice).not.toHaveBeenCalled();
    expect(pushNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: "3 of 3 items not renamed",
      message: "Access is denied. (os error 5)",
    }));
    expect(operation.renamedSteps).toEqual([]);
    expect(getPaneHistory(PANE_KEY).undo).toEqual([]);
  });
});

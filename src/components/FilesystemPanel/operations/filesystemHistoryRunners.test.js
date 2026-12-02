import { invoke } from "@tauri-apps/api/core";
import { getPathName } from "../hooks/filesystemEntryOperationUtils";
import { runRedo, runUndo } from "./filesystemHistoryRunners";
import {
  forgetPaneHistories,
  getPaneHistory,
  getPaneHistoryKey,
  pushMoveHistoryEntry,
  pushRenameGroupsHistoryEntry,
  pushRenameHistoryEntry,
} from "./filesystemOperationHistory";
import {
  cancelFilesystemOperation,
  getTabOperations,
  onFilesystemOperationFinished,
  resetFilesystemOperationQueue,
  startFilesystemOperationNow,
} from "./filesystemOperationQueue";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const TAB_ID = "tab-1";
const PANE_KEY = getPaneHistoryKey(TAB_ID, "tab-1-left");

// Photos held a.jpg, b.jpg and c.jpg, which all merged into C:\Archive\Photos; the merge then
// removed the emptied Photos.
const MERGE_OF_THREE = {
  movedItems: ["a.jpg", "b.jpg", "c.jpg"].map((name) => ({
    sourcePath: `C:\\Users\\Photos\\${name}`,
    destinationPath: `C:\\Archive\\Photos\\${name}`,
  })),
  removedFolders: ["C:\\Users\\Photos"],
};

const lockedError = (path) => (
  `'${path}': The process cannot access the file because it is being used by another process. (os error 32)`
);

// What a bulk rename in C:\Photos did, group by group: 2.jpg -> 3.jpg and 1.jpg -> 2.jpg (a chain),
// a swap of a.jpg and b.jpg through a temporary name, and two names the rules refuse made valid.
const BULK_RENAME_GROUPS = [
  [{ sourcePath: "C:\\Photos\\2.jpg", destinationPath: "C:\\Photos\\3.jpg" }],
  [{ sourcePath: "C:\\Photos\\1.jpg", destinationPath: "C:\\Photos\\2.jpg" }],
  [
    { sourcePath: "C:\\Photos\\a.jpg", destinationPath: "C:\\Photos\\~grayspace-rename-1" },
    { sourcePath: "C:\\Photos\\b.jpg", destinationPath: "C:\\Photos\\a.jpg" },
    { sourcePath: "C:\\Photos\\~grayspace-rename-1", destinationPath: "C:\\Photos\\b.jpg" },
  ],
  [{ sourcePath: "C:\\Photos\\COM0.jpg", destinationPath: "C:\\Photos\\com.jpg" }],
  [{ sourcePath: "C:\\Photos\\Scan ", destinationPath: "C:\\Photos\\Scan" }],
];

// a.txt -> b.txt, c.txt -> d.txt and e.txt -> f.txt, one group each.
const THREE_RENAME_GROUPS = [["a.txt", "b.txt"], ["c.txt", "d.txt"], ["e.txt", "f.txt"]]
  .map(([name, newName]) => [{ sourcePath: `C:\\Users\\${name}`, destinationPath: `C:\\Users\\${newName}` }]);

// Runs `intercept` before answering a call: throwing there fails the call, and what it returns
// answers it. Otherwise rename_groups does every group.
function mockBackend(intercept = () => {}) {
  invoke.mockImplementation(async (command, payload) => {
    const answer = await intercept(command, payload);
    if (answer !== undefined) return answer;
    if (command === "move_path") return { destination: `${payload.destinationDir}\\${payload.targetName}`, merge: null };
    if (command === "rename_groups") return payload.groups.map(() => ({ status: "done" }));
    if (["recreate_folders", "remove_empty_folders", "filesystem_transfer_cancel"].includes(command)) return null;
    throw new Error(`Unhandled invoke: ${command}`);
  });
}

function renameGroupsPayloads() {
  return invoke.mock.calls.filter(([command]) => command === "rename_groups").map(([, payload]) => payload);
}

function historyCalls() {
  return invoke.mock.calls
    .filter(([command]) => ["move_path", "recreate_folders", "remove_empty_folders"].includes(command))
    .map(([command, payload]) => (command === "move_path"
      ? `move ${payload.source} -> ${payload.destinationDir}\\${payload.targetName}`
      : `${command} ${payload.paths.join(", ")}`));
}

// The names of each entry's items, or of the sources of a rename entry's steps, oldest entry first.
function historyNames() {
  const { undo, redo } = getPaneHistory(PANE_KEY);
  const namesOf = (entries) => entries.map((entry) => (entry.kind === "rename" ? entry.groups.flat() : entry.items)
    .map((item) => getPathName(item.sourcePath)));
  return { undo: namesOf(undo), redo: namesOf(redo) };
}

// The renamedSteps of each operation that finishes from now on.
function recordRenamedSteps() {
  const renamedSteps = [];
  onFilesystemOperationFinished((operation) => renamedSteps.push(operation.renamedSteps));
  return renamedSteps;
}

function undo(pushNotification = undefined) {
  return startFilesystemOperationNow(TAB_ID, {
    label: "Undoing",
    paneKey: PANE_KEY,
    run: (operation) => runUndo(operation, pushNotification),
  });
}

function redo(pushNotification = undefined) {
  return startFilesystemOperationNow(TAB_ID, {
    label: "Redoing",
    paneKey: PANE_KEY,
    run: (operation) => runRedo(operation, pushNotification),
  });
}

describe("filesystemHistoryRunners", () => {
  afterEach(() => {
    resetFilesystemOperationQueue();
    forgetPaneHistories(new Set());
  });

  it("undoes a move by moving the items back in reverse order under their own names, and redoes it", async () => {
    const movedItems = [
      // Keep both had given it another name.
      { sourcePath: "C:\\Users\\a.txt", destinationPath: "C:\\Archive\\a (2).txt" },
      { sourcePath: "C:\\Users\\b.txt", destinationPath: "C:\\Archive\\b.txt" },
    ];
    pushMoveHistoryEntry(PANE_KEY, { movedItems, removedFolders: [] });
    mockBackend();

    expect(await undo()).toBe("done");
    const afterUndo = getPaneHistory(PANE_KEY);
    expect(afterUndo.undo).toEqual([]);
    expect(afterUndo.redo).toEqual([{ kind: "move", items: movedItems, removedFolders: [] }]);
    expect(await redo()).toBe("done");

    expect(historyCalls()).toEqual([
      "move C:\\Archive\\b.txt -> C:\\Users\\b.txt",
      "move C:\\Archive\\a (2).txt -> C:\\Users\\a.txt",
      "move C:\\Users\\a.txt -> C:\\Archive\\a (2).txt",
      "move C:\\Users\\b.txt -> C:\\Archive\\b.txt",
    ]);
    expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
      jobId: expect.stringMatching(/^filesystem-transfer-/),
      conflictPolicy: "fail",
    }));
    expect(getPaneHistory(PANE_KEY)).toEqual({
      undo: [{ kind: "move", items: movedItems, removedFolders: [] }],
      redo: [],
    });
  });

  it("recreates the folders a merge removed before moving its items back and removes them after a redo, within the operation", async () => {
    pushMoveHistoryEntry(PANE_KEY, MERGE_OF_THREE);
    const runningDuringFolderChanges = [];
    mockBackend((command) => {
      if (command === "recreate_folders" || command === "remove_empty_folders") {
        runningDuringFolderChanges.push(getTabOperations(TAB_ID).running?.label);
      }
    });

    expect(await undo()).toBe("done");
    expect(await redo()).toBe("done");

    expect(historyCalls()).toEqual([
      "recreate_folders C:\\Users\\Photos",
      "move C:\\Archive\\Photos\\c.jpg -> C:\\Users\\Photos\\c.jpg",
      "move C:\\Archive\\Photos\\b.jpg -> C:\\Users\\Photos\\b.jpg",
      "move C:\\Archive\\Photos\\a.jpg -> C:\\Users\\Photos\\a.jpg",
      "move C:\\Users\\Photos\\a.jpg -> C:\\Archive\\Photos\\a.jpg",
      "move C:\\Users\\Photos\\b.jpg -> C:\\Archive\\Photos\\b.jpg",
      "move C:\\Users\\Photos\\c.jpg -> C:\\Archive\\Photos\\c.jpg",
      "remove_empty_folders C:\\Users\\Photos",
    ]);
    expect(runningDuringFolderChanges).toEqual(["Undoing", "Redoing"]);
  });

  it("splits the entry when an undo is cancelled part way, so redo and undo go on from there", async () => {
    pushMoveHistoryEntry(PANE_KEY, MERGE_OF_THREE);
    let cancelOnce = true;
    mockBackend((command) => {
      // Cancel is clicked while the undo moves c.jpg back.
      if (cancelOnce && command === "move_path") {
        cancelOnce = false;
        cancelFilesystemOperation(TAB_ID, getTabOperations(TAB_ID).running.id);
      }
    });

    expect(await undo()).toBe("cancelled");
    expect(historyNames()).toEqual({ undo: [["a.jpg", "b.jpg"]], redo: [["c.jpg"]] });
    expect(await redo()).toBe("done");
    expect(historyNames()).toEqual({ undo: [["a.jpg", "b.jpg"], ["c.jpg"]], redo: [] });

    expect(historyCalls()).toEqual([
      "recreate_folders C:\\Users\\Photos",
      "move C:\\Archive\\Photos\\c.jpg -> C:\\Users\\Photos\\c.jpg",
      // The redo takes only c.jpg, which the cancelled undo moved back.
      "move C:\\Users\\Photos\\c.jpg -> C:\\Archive\\Photos\\c.jpg",
      "remove_empty_folders C:\\Users\\Photos",
    ]);
    // Both parts keep the removed folders.
    expect(getPaneHistory(PANE_KEY).undo.map((entry) => entry.removedFolders))
      .toEqual([["C:\\Users\\Photos"], ["C:\\Users\\Photos"]]);
  });

  it("splits the entry when a redo fails part way, shows Redo failed, and a retry goes on from there", async () => {
    pushMoveHistoryEntry(PANE_KEY, MERGE_OF_THREE);
    mockBackend();
    await undo();
    invoke.mockClear();
    let lockedOnce = true;
    mockBackend((command, payload) => {
      if (lockedOnce && command === "move_path" && payload.source === "C:\\Users\\Photos\\b.jpg") {
        lockedOnce = false;
        throw lockedError(payload.source);
      }
    });
    const pushNotification = vi.fn();

    expect(await redo(pushNotification)).toBe("failed");
    expect(historyNames()).toEqual({ undo: [["a.jpg"]], redo: [["b.jpg", "c.jpg"]] });
    expect(await redo()).toBe("done");
    expect(historyNames()).toEqual({ undo: [["a.jpg"], ["b.jpg", "c.jpg"]], redo: [] });

    expect(pushNotification).toHaveBeenCalledWith({
      title: "Redo failed",
      message: lockedError("C:\\Users\\Photos\\b.jpg"),
      tone: "error",
      takeFocus: false,
    });
    expect(historyCalls()).toEqual([
      "move C:\\Users\\Photos\\a.jpg -> C:\\Archive\\Photos\\a.jpg",
      "move C:\\Users\\Photos\\b.jpg -> C:\\Archive\\Photos\\b.jpg",
      // The retry starts at b.jpg, where the failed redo stopped.
      "move C:\\Users\\Photos\\b.jpg -> C:\\Archive\\Photos\\b.jpg",
      "move C:\\Users\\Photos\\c.jpg -> C:\\Archive\\Photos\\c.jpg",
      "remove_empty_folders C:\\Users\\Photos",
    ]);
  });

  it("keeps the whole entry to undo when an undo fails at its first item", async () => {
    pushMoveHistoryEntry(PANE_KEY, MERGE_OF_THREE);
    mockBackend((command, payload) => {
      if (command === "move_path" && payload.source === "C:\\Archive\\Photos\\c.jpg") throw lockedError(payload.source);
    });
    const pushNotification = vi.fn();

    expect(await undo(pushNotification)).toBe("failed");

    expect(historyNames()).toEqual({ undo: [["a.jpg", "b.jpg", "c.jpg"]], redo: [] });
    expect(pushNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: "Undo failed",
      message: lockedError("C:\\Archive\\Photos\\c.jpg"),
      takeFocus: false,
    }));
  });

  it("undoes a merge that only removed folders once they are back, and keeps it when recreating them fails", async () => {
    pushMoveHistoryEntry(PANE_KEY, { movedItems: [], removedFolders: ["C:\\Users\\Photos\\2019", "C:\\Users\\Photos"] });
    let deniedOnce = true;
    mockBackend((command) => {
      if (deniedOnce && command === "recreate_folders") {
        deniedOnce = false;
        throw "Access is denied. (os error 5)";
      }
    });

    expect(await undo()).toBe("failed");
    expect(historyNames()).toEqual({ undo: [[]], redo: [] });
    expect(await undo()).toBe("done");
    expect(historyNames()).toEqual({ undo: [], redo: [[]] });
    expect(await redo()).toBe("done");
    expect(historyNames()).toEqual({ undo: [[]], redo: [] });

    expect(historyCalls()).toEqual([
      "recreate_folders C:\\Users\\Photos\\2019, C:\\Users\\Photos",
      "recreate_folders C:\\Users\\Photos\\2019, C:\\Users\\Photos",
      "remove_empty_folders C:\\Users\\Photos\\2019, C:\\Users\\Photos",
    ]);
  });

  it("undoes and redoes an inline rename as one replayed group, without job or progress, and keeps it when renaming back fails", async () => {
    pushRenameHistoryEntry(PANE_KEY, "C:\\Users\\todo.txt", "C:\\Users\\renamed.txt");
    const renameEntry = getPaneHistory(PANE_KEY).undo[0];
    let takenOnce = true;
    const progressDuringRenames = [];
    mockBackend((command) => {
      if (command !== "rename_groups") return undefined;
      progressDuringRenames.push(getTabOperations(TAB_ID).running.progress);
      if (!takenOnce) return undefined;
      takenOnce = false;
      return [{ status: "failed", error: "An item named 'todo.txt' already exists in this folder." }];
    });
    const pushNotification = vi.fn();

    expect(await undo(pushNotification)).toBe("failed");
    expect(getPaneHistory(PANE_KEY)).toEqual({ undo: [renameEntry], redo: [] });
    expect(await undo()).toBe("done");
    expect(getPaneHistory(PANE_KEY)).toEqual({ undo: [], redo: [renameEntry] });
    expect(await redo()).toBe("done");
    expect(getPaneHistory(PANE_KEY)).toEqual({ undo: [renameEntry], redo: [] });

    expect(pushNotification).toHaveBeenCalledWith({
      title: "Undo failed",
      message: "An item named 'todo.txt' already exists in this folder.",
      tone: "error",
      takeFocus: false,
    });
    const renameBack = { groups: [[{ path: "C:\\Users\\renamed.txt", newName: "todo.txt" }]], jobId: null, replay: true };
    expect(renameGroupsPayloads()).toEqual([
      renameBack,
      renameBack,
      { groups: [[{ path: "C:\\Users\\todo.txt", newName: "renamed.txt" }]], jobId: null, replay: true },
    ]);
    // So the pane shows no Cancel for it.
    expect(progressDuringRenames).toEqual([null, null, null]);
  });

  it("tells the panes which renames an undo and a redo did, so they follow the items", async () => {
    pushRenameHistoryEntry(PANE_KEY, "C:\\Users\\Photos", "C:\\Users\\Pictures");
    const renamedSteps = recordRenamedSteps();
    mockBackend();

    expect(await undo()).toBe("done");
    expect(await redo()).toBe("done");

    expect(renamedSteps).toEqual([
      [{ sourcePath: "C:\\Users\\Pictures", destinationPath: "C:\\Users\\Photos" }],
      [{ sourcePath: "C:\\Users\\Photos", destinationPath: "C:\\Users\\Pictures" }],
    ]);
  });

  it("undoes a bulk rename by replaying its groups backwards, each step inverted, under its job with progress, and redoes it", async () => {
    pushRenameGroupsHistoryEntry(PANE_KEY, BULK_RENAME_GROUPS);
    const renameEntry = getPaneHistory(PANE_KEY).undo[0];
    const renamedSteps = recordRenamedSteps();
    const seenDuringRenames = [];
    mockBackend((command, payload) => {
      if (command !== "rename_groups") return;
      const { id, progress } = getTabOperations(TAB_ID).running;
      seenDuringRenames.push({ isOwnJob: payload.jobId === id, progress });
    });

    expect(await undo()).toBe("done");
    expect(getPaneHistory(PANE_KEY)).toEqual({ undo: [], redo: [renameEntry] });
    expect(await redo()).toBe("done");
    expect(getPaneHistory(PANE_KEY)).toEqual({ undo: [renameEntry], redo: [] });

    const [undoCall, redoCall] = renameGroupsPayloads();
    expect(undoCall).toEqual({
      groups: [
        // Given back exactly, also the names the rules refuse: a replay skips the name check.
        [{ path: "C:\\Photos\\Scan", newName: "Scan " }],
        [{ path: "C:\\Photos\\com.jpg", newName: "COM0.jpg" }],
        [
          { path: "C:\\Photos\\b.jpg", newName: "~grayspace-rename-1" },
          { path: "C:\\Photos\\a.jpg", newName: "b.jpg" },
          { path: "C:\\Photos\\~grayspace-rename-1", newName: "a.jpg" },
        ],
        [{ path: "C:\\Photos\\2.jpg", newName: "1.jpg" }],
        [{ path: "C:\\Photos\\3.jpg", newName: "2.jpg" }],
      ],
      jobId: expect.stringMatching(/^filesystem-transfer-/),
      replay: true,
    });
    expect(redoCall).toEqual({
      groups: [
        [{ path: "C:\\Photos\\2.jpg", newName: "3.jpg" }],
        [{ path: "C:\\Photos\\1.jpg", newName: "2.jpg" }],
        [
          { path: "C:\\Photos\\a.jpg", newName: "~grayspace-rename-1" },
          { path: "C:\\Photos\\b.jpg", newName: "a.jpg" },
          { path: "C:\\Photos\\~grayspace-rename-1", newName: "b.jpg" },
        ],
        [{ path: "C:\\Photos\\COM0.jpg", newName: "com.jpg" }],
        [{ path: "C:\\Photos\\Scan ", newName: "Scan" }],
      ],
      jobId: expect.stringMatching(/^filesystem-transfer-/),
      replay: true,
    });
    // Cancel shows from the start: each group done is counted by the backend's progress events.
    const progress = { kind: "rename", itemsDone: 0, itemsTotal: 5, bytesDone: 0, bytesTotal: 0 };
    expect(seenDuringRenames).toEqual([{ isOwnJob: true, progress }, { isOwnJob: true, progress }]);
    expect(renamedSteps).toEqual([
      [
        { sourcePath: "C:\\Photos\\Scan", destinationPath: "C:\\Photos\\Scan " },
        { sourcePath: "C:\\Photos\\com.jpg", destinationPath: "C:\\Photos\\COM0.jpg" },
        { sourcePath: "C:\\Photos\\b.jpg", destinationPath: "C:\\Photos\\~grayspace-rename-1" },
        { sourcePath: "C:\\Photos\\a.jpg", destinationPath: "C:\\Photos\\b.jpg" },
        { sourcePath: "C:\\Photos\\~grayspace-rename-1", destinationPath: "C:\\Photos\\a.jpg" },
        { sourcePath: "C:\\Photos\\2.jpg", destinationPath: "C:\\Photos\\1.jpg" },
        { sourcePath: "C:\\Photos\\3.jpg", destinationPath: "C:\\Photos\\2.jpg" },
      ],
      BULK_RENAME_GROUPS.flat(),
    ]);
  });

  it("splits a rename entry where its undo failed: redo takes the groups undone, and the next undo retries the rest", async () => {
    pushRenameGroupsHistoryEntry(PANE_KEY, THREE_RENAME_GROUPS);
    const renamedSteps = recordRenamedSteps();
    let lockedOnce = true;
    mockBackend((command) => {
      if (command !== "rename_groups" || !lockedOnce) return undefined;
      lockedOnce = false;
      // A replay stops at the first group that fails.
      return [{ status: "done" }, { status: "failed", error: lockedError("d.txt") }, { status: "skipped" }];
    });
    const pushNotification = vi.fn();

    expect(await undo(pushNotification)).toBe("failed");
    expect(historyNames()).toEqual({ undo: [["a.txt", "c.txt"]], redo: [["e.txt"]] });
    expect(await undo()).toBe("done");
    expect(historyNames()).toEqual({ undo: [], redo: [["e.txt"], ["a.txt", "c.txt"]] });

    expect(pushNotification).toHaveBeenCalledWith({
      title: "Undo failed",
      message: lockedError("d.txt"),
      tone: "error",
      takeFocus: false,
    });
    expect(renameGroupsPayloads().map(({ groups }) => groups)).toEqual([
      [
        [{ path: "C:\\Users\\f.txt", newName: "e.txt" }],
        [{ path: "C:\\Users\\d.txt", newName: "c.txt" }],
        [{ path: "C:\\Users\\b.txt", newName: "a.txt" }],
      ],
      // The retry starts at d.txt, where the failed undo stopped.
      [
        [{ path: "C:\\Users\\d.txt", newName: "c.txt" }],
        [{ path: "C:\\Users\\b.txt", newName: "a.txt" }],
      ],
    ]);
    // Only what the failed undo did, so the panes follow just that item.
    expect(renamedSteps[0]).toEqual([{ sourcePath: "C:\\Users\\f.txt", destinationPath: "C:\\Users\\e.txt" }]);
  });

  it("splits a rename entry where its redo failed: undo takes the groups redone, and the next redo retries the rest", async () => {
    pushRenameGroupsHistoryEntry(PANE_KEY, THREE_RENAME_GROUPS);
    mockBackend();
    await undo();
    invoke.mockClear();
    let takenOnce = true;
    mockBackend((command) => {
      if (command !== "rename_groups" || !takenOnce) return undefined;
      takenOnce = false;
      return [
        { status: "done" },
        { status: "failed", error: "An item named 'd.txt' already exists in this folder." },
        { status: "skipped" },
      ];
    });
    const pushNotification = vi.fn();

    expect(await redo(pushNotification)).toBe("failed");
    expect(historyNames()).toEqual({ undo: [["a.txt"]], redo: [["c.txt", "e.txt"]] });
    expect(await redo()).toBe("done");
    expect(historyNames()).toEqual({ undo: [["a.txt"], ["c.txt", "e.txt"]], redo: [] });

    expect(pushNotification).toHaveBeenCalledWith({
      title: "Redo failed",
      message: "An item named 'd.txt' already exists in this folder.",
      tone: "error",
      takeFocus: false,
    });
    expect(renameGroupsPayloads()).toEqual([
      {
        groups: [
          [{ path: "C:\\Users\\a.txt", newName: "b.txt" }],
          [{ path: "C:\\Users\\c.txt", newName: "d.txt" }],
          [{ path: "C:\\Users\\e.txt", newName: "f.txt" }],
        ],
        jobId: expect.stringMatching(/^filesystem-transfer-/),
        replay: true,
      },
      // The retry starts at c.txt, where the failed redo stopped.
      {
        groups: [
          [{ path: "C:\\Users\\c.txt", newName: "d.txt" }],
          [{ path: "C:\\Users\\e.txt", newName: "f.txt" }],
        ],
        jobId: expect.stringMatching(/^filesystem-transfer-/),
        replay: true,
      },
    ]);
  });

  it("splits a rename entry where its undo was cancelled, without a notice", async () => {
    pushRenameGroupsHistoryEntry(PANE_KEY, THREE_RENAME_GROUPS);
    mockBackend((command) => {
      if (command !== "rename_groups") return undefined;
      // Cancel is clicked while the first group is renamed back: the backend skips the others.
      cancelFilesystemOperation(TAB_ID, getTabOperations(TAB_ID).running.id);
      return [{ status: "done" }, { status: "skipped" }, { status: "skipped" }];
    });
    const pushNotification = vi.fn();

    expect(await undo(pushNotification)).toBe("cancelled");

    expect(invoke).toHaveBeenCalledWith("filesystem_transfer_cancel", { jobId: renameGroupsPayloads()[0].jobId });
    expect(historyNames()).toEqual({ undo: [["a.txt", "c.txt"]], redo: [["e.txt"]] });
    expect(pushNotification).not.toHaveBeenCalled();
  });

  it("keeps the whole rename entry when the call itself fails, and shows its error", async () => {
    pushRenameGroupsHistoryEntry(PANE_KEY, THREE_RENAME_GROUPS);
    const renamedSteps = recordRenamedSteps();
    mockBackend((command) => {
      if (command === "rename_groups") throw "Access is denied. (os error 5)";
    });
    const pushNotification = vi.fn();

    expect(await undo(pushNotification)).toBe("failed");

    expect(historyNames()).toEqual({ undo: [["a.txt", "c.txt", "e.txt"]], redo: [] });
    expect(pushNotification).toHaveBeenCalledWith(expect.objectContaining({
      title: "Undo failed",
      message: "Access is denied. (os error 5)",
    }));
    expect(renamedSteps).toEqual([[]]);
  });

  it.each([
    ["move", "move_path", () => pushMoveHistoryEntry(PANE_KEY, {
      movedItems: [{ sourcePath: "C:\\Users\\a.txt", destinationPath: "C:\\Archive\\a.txt" }],
      removedFolders: [],
    })],
    ["rename", "rename_groups", () => pushRenameHistoryEntry(PANE_KEY, "C:\\Users\\a.txt", "C:\\Users\\a2.txt")],
    ["bulk rename", "rename_groups", () => pushRenameGroupsHistoryEntry(PANE_KEY, BULK_RENAME_GROUPS)],
  ])("puts a redone %s below a rename made while it runs, so the next undo undoes the rename", async (_kind, redoCommand, pushEntry) => {
    pushEntry();
    const entry = getPaneHistory(PANE_KEY).undo[0];
    mockBackend();
    await undo();
    const redoGate = Promise.withResolvers();
    mockBackend((command) => (command === redoCommand ? redoGate.promise : undefined));

    const redoing = redo();
    // F2 in the pane while the redo runs.
    pushRenameHistoryEntry(PANE_KEY, "C:\\Users\\b.txt", "C:\\Users\\c.txt");
    const rename = getPaneHistory(PANE_KEY).undo.at(-1);
    redoGate.resolve();

    expect(await redoing).toBe("done");
    expect(getPaneHistory(PANE_KEY).undo).toEqual([entry, rename]);
  });

  it("replaces its own entry when a rename lands on top while it runs, so the next undo undoes the rename", async () => {
    pushMoveHistoryEntry(PANE_KEY, {
      movedItems: [{ sourcePath: "C:\\Users\\a.txt", destinationPath: "C:\\Archive\\a.txt" }],
      removedFolders: [],
    });
    const moveEntry = getPaneHistory(PANE_KEY).undo[0];
    const moveGate = Promise.withResolvers();
    mockBackend((command) => (command === "move_path" ? moveGate.promise : undefined));

    const undoing = undo();
    // F2 in the pane while the item moves back.
    pushRenameHistoryEntry(PANE_KEY, "C:\\Users\\b.txt", "C:\\Users\\c.txt");
    moveGate.resolve();

    expect(await undoing).toBe("done");
    expect(historyNames()).toEqual({ undo: [["b.txt"]], redo: [["a.txt"]] });
    expect(getPaneHistory(PANE_KEY).redo).toEqual([moveEntry]);
    expect(await undo()).toBe("done");
    expect(invoke).toHaveBeenLastCalledWith("rename_groups", {
      groups: [[{ path: "C:\\Users\\c.txt", newName: "b.txt" }]],
      jobId: null,
      replay: true,
    });
  });
});

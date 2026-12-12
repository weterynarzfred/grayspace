import { invoke } from "@tauri-apps/api/core";
import { getPathName } from "../hooks/filesystemEntryOperationUtils";
import { forgetPaneHistories, getPaneHistory, getPaneHistoryKey } from "./filesystemOperationHistory";
import {
  cancelFilesystemOperation,
  enqueueFilesystemOperation,
  getTabOperations,
  resetFilesystemOperationQueue,
} from "./filesystemOperationQueue";
import { runCopy, runDelete, runMove } from "./filesystemOperationRunners";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

let emitProgress;

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_eventName, handler) => {
    emitProgress = (payload) => handler({ payload });
    return () => {};
  }),
}));

const TAB_ID = "tab-1";
const PANE_KEY = getPaneHistoryKey(TAB_ID, "tab-1-left");

const lockedError = (path) => (
  `'${path}': The process cannot access the file because it is being used by another process. (os error 32)`
);
const fullDiskError = (path) => `'${path}': There is not enough space on the disk. (os error 112)`;
const STAGED_ITEM_ERROR = "'D:\\Archive\\Music' went to the Recycle Bin, but 'D:\\Archive\\.grayspace-12'"
  + " could not be renamed to take its place: Access is denied. (os error 5)";

// Answers backend calls by command; any other command fails the call.
function mockBackend(handlers) {
  invoke.mockImplementation(async (command, payload) => {
    if (!handlers[command]) throw new Error(`Unhandled invoke: ${command}`);
    return handlers[command](payload);
  });
}

function movePlainly({ source, destinationDir }) {
  return { destination: `${destinationDir}\\${getPathName(source)}`, merge: null };
}

function cancelRunningOperation() {
  cancelFilesystemOperation(TAB_ID, getTabOperations(TAB_ID).running.id);
}

// Runs `runner` as an operation of the tab; resolves with its outcome and its record.
async function runAsOperation(runner, label = "Test operation") {
  let operation;
  const outcome = await enqueueFilesystemOperation(TAB_ID, {
    label,
    paneKey: PANE_KEY,
    run: (record) => {
      operation = record;
      return runner(record);
    },
  });
  return { outcome, operation };
}

function moveCalls() {
  return invoke.mock.calls
    .filter(([command]) => command === "move_path")
    .map(([, payload]) => `${payload.source} -> ${payload.destinationDir} (${payload.conflictPolicy})`);
}

describe("filesystemOperationRunners", () => {
  afterEach(() => {
    resetFilesystemOperationQueue();
    forgetPaneHistories(new Set());
  });

  describe("runMove", () => {
    it("moves each source under the operation's job id, records the move for undo and reports the moved sources", async () => {
      mockBackend({ filesystem_transfer_conflicts: () => [], move_path: movePlainly });

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt", "C:\\Users\\b.txt"],
        destinationDir: "C:\\Archive",
      }));

      expect(outcome).toBe("done");
      expect(invoke).toHaveBeenCalledWith("filesystem_transfer_conflicts", {
        sources: ["C:\\Users\\a.txt", "C:\\Users\\b.txt"],
        destinationDir: "C:\\Archive",
        isCopy: false,
      });
      expect(invoke).toHaveBeenCalledWith("move_path", {
        source: "C:\\Users\\a.txt",
        destinationDir: "C:\\Archive",
        targetName: undefined,
        jobId: operation.id,
        conflictPolicy: "fail",
      });
      expect(moveCalls()).toEqual([
        "C:\\Users\\a.txt -> C:\\Archive (fail)",
        "C:\\Users\\b.txt -> C:\\Archive (fail)",
      ]);
      expect(operation.removedPaths).toEqual(["C:\\Users\\a.txt", "C:\\Users\\b.txt"]);
      expect(getPaneHistory(PANE_KEY).undo).toEqual([{
        kind: "move",
        items: [
          { sourcePath: "C:\\Users\\a.txt", destinationPath: "C:\\Archive\\a.txt" },
          { sourcePath: "C:\\Users\\b.txt", destinationPath: "C:\\Archive\\b.txt" },
        ],
        removedFolders: [],
      }]);
    });

    it("reports progress per item, also past one that fails, starting the bytes over for each", async () => {
      const progressSeen = [];
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        move_path: (payload) => {
          progressSeen.push(getTabOperations(TAB_ID).running.progress);
          // A cross-drive move reports the bytes of its item.
          emitProgress({ jobId: payload.jobId, bytesDone: 50, bytesTotal: 100, itemsDone: 0, itemsTotal: 1 });
          progressSeen.push(getTabOperations(TAB_ID).running.progress);
          if (payload.source === "C:\\Users\\b.txt") throw lockedError(payload.source);
          return movePlainly(payload);
        },
      });

      await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt", "C:\\Users\\b.txt", "C:\\Users\\c.txt"],
        destinationDir: "D:\\Archive",
      }));

      expect(progressSeen).toEqual([0, 1, 2].flatMap((itemsDone) => [
        { kind: "move", itemsDone, itemsTotal: 3, bytesDone: 0, bytesTotal: 0 },
        { kind: "move", itemsDone, itemsTotal: 3, bytesDone: 50, bytesTotal: 100 },
      ]));
    });

    it("moves nothing and records nothing when the conflict question is cancelled", async () => {
      mockBackend({ filesystem_transfer_conflicts: () => [{ path: "C:\\Users\\a.txt", mergesFolders: false }] });
      const openChoice = vi.fn(async () => null);

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt"],
        destinationDir: "C:\\Archive",
        openChoice,
      }));

      expect(outcome).toBe("cancelled");
      expect(openChoice).toHaveBeenCalledTimes(1);
      expect(moveCalls()).toEqual([]);
      expect(operation.removedPaths).toEqual([]);
      expect(getPaneHistory(PANE_KEY).undo).toEqual([]);
    });

    it("checks the conflicts of an operation that waited only when it starts, and asks without taking focus", async () => {
      const copyGate = Promise.withResolvers();
      mockBackend({
        filesystem_transfer_conflicts: () => [{ path: "C:\\Users\\a.txt", mergesFolders: false }],
        move_path: movePlainly,
      });
      const openChoice = vi.fn(async () => "keep-both");
      enqueueFilesystemOperation(TAB_ID, { label: "Copying", paneKey: PANE_KEY, run: () => copyGate.promise });

      const moveFinished = enqueueFilesystemOperation(TAB_ID, {
        label: 'Moving "a.txt" to "Archive"',
        paneKey: PANE_KEY,
        run: (operation) => runMove(operation, {
          sourcePaths: ["C:\\Users\\a.txt"],
          destinationDir: "C:\\Archive",
          openChoice,
        }),
      });
      expect(invoke).not.toHaveBeenCalled();
      copyGate.resolve("done");

      expect(await moveFinished).toBe("done");
      expect(openChoice).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Moving "a.txt" to "Archive": Item already exists',
        takeFocus: false,
        dismissOnOutside: false,
      }));
      expect(moveCalls()).toEqual(["C:\\Users\\a.txt -> C:\\Archive (keep-both)"]);
    });

    it.each([
      ["an item that fails", lockedError],
      ["a file that does not fit on the disk", fullDiskError],
    ])("goes on past %s, keeps what moved for undo, and tells why at the end in a toast that leaves focus alone", async (_item, itemError) => {
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        move_path: (payload) => {
          if (payload.source === "C:\\Users\\b.txt") throw itemError(payload.source);
          return movePlainly(payload);
        },
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt", "C:\\Users\\b.txt", "C:\\Users\\c.txt"],
        destinationDir: "C:\\Archive",
        pushNotification,
      }));

      expect(outcome).toBe("failed");
      expect(moveCalls()).toEqual([
        "C:\\Users\\a.txt -> C:\\Archive (fail)",
        "C:\\Users\\b.txt -> C:\\Archive (fail)",
        "C:\\Users\\c.txt -> C:\\Archive (fail)",
      ]);
      expect(operation.removedPaths).toEqual(["C:\\Users\\a.txt", "C:\\Users\\c.txt"]);
      expect(getPaneHistory(PANE_KEY).undo[0].items).toEqual([
        { sourcePath: "C:\\Users\\a.txt", destinationPath: "C:\\Archive\\a.txt" },
        { sourcePath: "C:\\Users\\c.txt", destinationPath: "C:\\Archive\\c.txt" },
      ]);
      expect(pushNotification).toHaveBeenCalledExactlyOnceWith({
        title: "1 of 3 items not moved",
        message: itemError("C:\\Users\\b.txt"),
        tone: "error",
        takeFocus: false,
      });
    });

    it("goes on past a folder merge that fails part way, whose folder stays where it was", async () => {
      mockBackend({
        filesystem_transfer_conflicts: () => [{ path: "C:\\Users\\Photos", mergesFolders: true }],
        move_path: (payload) => (payload.source === "C:\\Users\\Photos"
          ? {
            destination: "C:\\Archive\\Photos",
            merge: {
              movedItems: [{ sourcePath: "C:\\Users\\Photos\\a.jpg", destinationPath: "C:\\Archive\\Photos\\a.jpg" }],
              removedFolders: [],
            },
            error: lockedError("C:\\Users\\Photos\\b.jpg"),
          }
          : movePlainly(payload)),
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\Photos", "C:\\Users\\notes.txt"],
        destinationDir: "C:\\Archive",
        openChoice: async () => "replace",
        pushNotification,
      }));

      expect(outcome).toBe("failed");
      // Photos still holds b.jpg, so it stays selected.
      expect(operation.removedPaths).toEqual(["C:\\Users\\notes.txt"]);
      expect(operation.changedFolders).toEqual(["C:\\Users", "C:\\Archive"]);
      expect(getPaneHistory(PANE_KEY).undo[0].items).toEqual([
        { sourcePath: "C:\\Users\\Photos\\a.jpg", destinationPath: "C:\\Archive\\Photos\\a.jpg" },
        { sourcePath: "C:\\Users\\notes.txt", destinationPath: "C:\\Archive\\notes.txt" },
      ]);
      expect(pushNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: "1 of 2 items not moved",
        message: lockedError("C:\\Users\\Photos\\b.jpg"),
      }));
    });

    it.each([
      ["a folder does not fit on the disk", fullDiskError("C:\\Users\\Music\\2.flac")],
      ["a Replace leaves its new item under a staging name", STAGED_ITEM_ERROR],
    ])("ends the batch when %s, and tells that first", async (_cause, endingError) => {
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        move_path: ({ source }) => {
          throw source === "C:\\Users\\Music" ? endingError : lockedError(source);
        },
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt", "C:\\Users\\Music", "C:\\Users\\Photos"],
        destinationDir: "D:\\Archive",
        pushNotification,
      }));

      expect(outcome).toBe("failed");
      expect(moveCalls()).toHaveLength(2);
      expect(operation.changedFolders).toEqual([]);
      expect(pushNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: "3 of 3 items not moved",
        message: `${endingError} · ${lockedError("C:\\Users\\a.txt")}`,
      }));
    });

    it.each([
      ["copied to another drive", () => {
        throw "The transfer was cancelled.";
      }],
      ["merged into a folder", () => ({
        destination: "D:\\Archive\\Photos",
        merge: {
          movedItems: [{ sourcePath: "C:\\Users\\Photos\\1.jpg", destinationPath: "D:\\Archive\\Photos\\1.jpg" }],
          removedFolders: [],
        },
        error: "The transfer was cancelled.",
      })],
    ])("still tells what failed before a Cancel, counting the folder it stopped while %s and what it left as not moved", async (_step, stopPhotos) => {
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        filesystem_transfer_cancel: () => null,
        move_path: (payload) => {
          if (payload.source === "C:\\Users\\a.txt") throw lockedError(payload.source);
          cancelRunningOperation();
          return stopPhotos();
        },
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt", "C:\\Users\\Photos", "C:\\Users\\c.txt"],
        destinationDir: "D:\\Archive",
        pushNotification,
      }));

      expect(outcome).toBe("failed");
      expect(moveCalls()).toHaveLength(2);
      expect(operation.removedPaths).toEqual([]);
      expect(pushNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: "3 of 3 items not moved",
        message: lockedError("C:\\Users\\a.txt"),
      }));
    });

    it("stops between items on Cancel and keeps what moved for undo, without a toast", async () => {
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        filesystem_transfer_cancel: () => null,
        move_path: (payload) => {
          cancelRunningOperation();
          return movePlainly(payload);
        },
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt", "C:\\Users\\b.txt"],
        destinationDir: "C:\\Archive",
        pushNotification,
      }));

      expect(outcome).toBe("cancelled");
      expect(moveCalls()).toEqual(["C:\\Users\\a.txt -> C:\\Archive (fail)"]);
      expect(operation.removedPaths).toEqual(["C:\\Users\\a.txt"]);
      expect(getPaneHistory(PANE_KEY).undo[0].items).toEqual([
        { sourcePath: "C:\\Users\\a.txt", destinationPath: "C:\\Archive\\a.txt" },
      ]);
      expect(pushNotification).not.toHaveBeenCalled();
    });

    it("treats a cross-drive move that Cancel stopped in the backend as cancelled, not failed", async () => {
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        filesystem_transfer_cancel: () => null,
        move_path: () => {
          cancelRunningOperation();
          throw "The transfer was cancelled.";
        },
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\a.txt"],
        destinationDir: "D:\\Archive",
        pushNotification,
      }));

      expect(outcome).toBe("cancelled");
      expect(invoke).toHaveBeenCalledWith("filesystem_transfer_cancel", { jobId: operation.id });
      expect(operation.removedPaths).toEqual([]);
      expect(getPaneHistory(PANE_KEY).undo).toEqual([]);
      expect(pushNotification).not.toHaveBeenCalled();
    });

    it("tells why an item failed also when Cancel came meanwhile", async () => {
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        filesystem_transfer_cancel: () => null,
        move_path: () => {
          cancelRunningOperation();
          throw STAGED_ITEM_ERROR;
        },
      });
      const pushNotification = vi.fn();

      const { outcome } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\Music"],
        destinationDir: "D:\\Archive",
        pushNotification,
      }));

      expect(outcome).toBe("failed");
      expect(pushNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: "Move failed",
        message: STAGED_ITEM_ERROR,
      }));
    });

    it("records each item a folder merge moved and the folders it removed", async () => {
      mockBackend({
        filesystem_transfer_conflicts: () => [{ path: "C:\\Users\\Photos", mergesFolders: true }],
        move_path: () => ({
          destination: "C:\\Archive\\Photos",
          merge: {
            movedItems: [{ sourcePath: "C:\\Users\\Photos\\new.jpg", destinationPath: "C:\\Archive\\Photos\\new.jpg" }],
            removedFolders: ["C:\\Users\\Photos"],
          },
        }),
      });

      const { outcome, operation } = await runAsOperation((record) => runMove(record, {
        sourcePaths: ["C:\\Users\\Photos"],
        destinationDir: "C:\\Archive",
        openChoice: async () => "replace",
      }));

      expect(outcome).toBe("done");
      expect(moveCalls()).toEqual(["C:\\Users\\Photos -> C:\\Archive (replace)"]);
      expect(operation.removedPaths).toEqual(["C:\\Users\\Photos"]);
      expect(getPaneHistory(PANE_KEY).undo).toEqual([{
        kind: "move",
        items: [{ sourcePath: "C:\\Users\\Photos\\new.jpg", destinationPath: "C:\\Archive\\Photos\\new.jpg" }],
        removedFolders: ["C:\\Users\\Photos"],
      }]);
    });
  });

  describe("runCopy", () => {
    // What the backend answers, when nothing else is said: no item copied, left out or failed.
    const importResult = (parts) => ({ copiedPaths: [], skippedPaths: [], leftOutLinks: [], errors: [], ...parts });

    it("copies in one backend call under the operation's job id, with progress, and records no history", async () => {
      let progressDuringCopy;
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        import_paths: () => {
          progressDuringCopy = getTabOperations(TAB_ID).running.progress;
          return importResult({ copiedPaths: ["C:\\Archive\\a.txt", "C:\\Archive\\b.txt"] });
        },
      });

      const { outcome, operation } = await runAsOperation((record) => runCopy(record, {
        sourcePaths: ["C:\\Users\\a.txt", "C:\\Users\\b.txt"],
        destinationDir: "C:\\Archive",
      }));

      expect(outcome).toBe("done");
      expect(invoke).toHaveBeenCalledWith("filesystem_transfer_conflicts", {
        sources: ["C:\\Users\\a.txt", "C:\\Users\\b.txt"],
        destinationDir: "C:\\Archive",
        isCopy: true,
      });
      expect(invoke.mock.calls.filter(([command]) => command === "import_paths")).toEqual([["import_paths", {
        paths: ["C:\\Users\\a.txt", "C:\\Users\\b.txt"],
        destinationDir: "C:\\Archive",
        jobId: operation.id,
        conflictPolicy: "fail",
      }]]);
      expect(progressDuringCopy).toEqual({ kind: "copy", itemsDone: 0, itemsTotal: 2, bytesDone: 0, bytesTotal: 0 });
      expect(operation.removedPaths).toEqual([]);
      expect(getPaneHistory(PANE_KEY).undo).toEqual([]);
    });

    it("copies nothing and is done when Skip leaves nothing to copy", async () => {
      mockBackend({ filesystem_transfer_conflicts: () => [{ path: "C:\\Users\\a.txt", mergesFolders: false }] });

      const { outcome } = await runAsOperation((record) => runCopy(record, {
        sourcePaths: ["C:\\Users\\a.txt"],
        destinationDir: "C:\\Archive",
        openChoice: async () => "skip",
      }));

      expect(outcome).toBe("done");
      expect(invoke).not.toHaveBeenCalledWith("import_paths", expect.anything());
    });

    it("shows the failure of a single item under Copy failed, or the title given for an import, without taking focus", async () => {
      const error = lockedError("D:\\Downloads\\clip.mp4");
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        import_paths: () => importResult({ errors: [error] }),
      });
      const pushNotification = vi.fn();
      const copyOptions = { sourcePaths: ["D:\\Downloads\\clip.mp4"], destinationDir: "C:\\Users", pushNotification };

      const copy = await runAsOperation((record) => runCopy(record, copyOptions));
      const importing = await runAsOperation((record) => runCopy(record, {
        ...copyOptions,
        errorTitle: "Import failed",
        doneWord: "imported",
        fallbackMessage: "Failed to import dropped items.",
      }));

      expect(copy.outcome).toBe("failed");
      expect(importing.outcome).toBe("failed");
      expect(pushNotification.mock.calls).toEqual([
        [{ title: "Copy failed", message: error, tone: "error", takeFocus: false }],
        [{ title: "Import failed", message: error, tone: "error", takeFocus: false }],
      ]);
    });

    it("counts the items of several that were not copied, and names each of at most 3 errors once", async () => {
      const sourcePaths = ["a", "b", "c", "d", "e"].map((name) => `C:\\Users\\${name}.txt`);
      const goneError = "The destination must be an existing folder.";
      const pushNotification = vi.fn();
      const copyFailing = async (answer) => {
        mockBackend({ filesystem_transfer_conflicts: () => [], import_paths: answer });
        const { outcome } = await runAsOperation((record) => runCopy(record, {
          sourcePaths,
          destinationDir: "C:\\Archive",
          pushNotification,
        }));
        return outcome;
      };

      const outcomes = [
        await copyFailing(() => importResult({
          copiedPaths: ["C:\\Archive\\e.txt"],
          errors: sourcePaths.slice(0, 4).map(lockedError),
        })),
        // The folder went away part way.
        await copyFailing(() => importResult({
          copiedPaths: ["C:\\Archive\\b.txt"],
          errors: [lockedError(sourcePaths[0]), goneError, goneError, goneError],
        })),
        // It was gone already, so the whole call fails.
        await copyFailing(() => {
          throw goneError;
        }),
      ];

      expect(outcomes).toEqual(["failed", "failed", "failed"]);
      expect(pushNotification.mock.calls.map(([{ title, message }]) => [title, message])).toEqual([
        ["4 of 5 items not copied", `${sourcePaths.slice(0, 3).map(lockedError).join(" · ")} · and 1 more`],
        ["4 of 5 items not copied", `${lockedError(sourcePaths[0])} · ${goneError}`],
        ["5 of 5 items not copied", goneError],
      ]);
    });

    it("names the links the copy left out in a warning that takes no focus, and is done", async () => {
      const leftOutLinks = ["My Music", "My Pictures", "My Videos", "Old"]
        .map((name) => `C:\\Users\\Documents\\${name}`);
      const pushNotification = vi.fn();
      const copyLeavingOut = async (links, sourcePaths = ["C:\\Users\\Documents"]) => {
        mockBackend({
          filesystem_transfer_conflicts: () => [],
          import_paths: () => importResult({ copiedPaths: ["D:\\Backup\\Documents"], leftOutLinks: links }),
        });
        const { outcome } = await runAsOperation((record) => runCopy(record, {
          sourcePaths,
          destinationDir: "D:\\Backup",
          pushNotification,
        }));
        return outcome;
      };

      const outcomes = [
        await copyLeavingOut(leftOutLinks.slice(0, 1)),
        await copyLeavingOut(leftOutLinks),
        await copyLeavingOut([]),
        // Named from the copied item on, links at one place in two copied items tell apart.
        await copyLeavingOut(
          ["D:\\Projects\\A\\build\\cache", "D:\\Projects\\B\\build\\cache"],
          ["D:\\Projects\\A", "D:\\Projects\\B"],
        ),
        // A pasted path may end in a separator or use forward slashes, which the backend keeps,
        // and a source whose name starts another's holds none of its links.
        await copyLeavingOut(
          ["C:\\Users\\Me\\Documents\\My Music", "D:\\Music Backup\\2024\\Old", "E:/Shared/Photos/Old"],
          ["C:\\Users\\Me\\Documents\\", "D:\\Music", "D:\\Music Backup\\2024", "E:/Shared/Photos/"],
        ),
        // A link the copy was given goes by its own name, however it was spelled.
        await copyLeavingOut(
          ["C:\\Users\\Me\\Old", "D:/Archive/Photos/"],
          ["C:\\Users\\Me\\Older", "C:\\Users\\Me\\Old", "D:/Archive/Photos/"],
        ),
      ];

      const leftOut = (count, names) => [{
        title: `Left out ${count} ${count === 1 ? "link" : "links"}`,
        message: `${names} can't be followed.`,
        tone: "warning",
        takeFocus: false,
      }];
      expect(outcomes).toEqual(["done", "done", "done", "done", "done", "done"]);
      expect(pushNotification.mock.calls).toEqual([
        leftOut(1, "Documents\\My Music"),
        leftOut(4, "Documents\\My Music, Documents\\My Pictures, Documents\\My Videos and 1 more"),
        leftOut(2, "A\\build\\cache, B\\build\\cache"),
        leftOut(3, "Documents\\My Music, 2024\\Old, Photos\\Old"),
        leftOut(2, "Old, Photos"),
      ]);
    });

    it("still names the links left out when items fail or a Cancel stops the copy, and then counts the picked ones as not copied", async () => {
      const error = lockedError("C:\\Users\\locked.txt");
      const pushNotification = vi.fn();
      const copyWith = async (errors, { cancel = false } = {}) => {
        mockBackend({
          filesystem_transfer_conflicts: () => [],
          filesystem_transfer_cancel: () => null,
          import_paths: () => {
            if (cancel) cancelRunningOperation();
            return importResult({
              copiedPaths: ["D:\\Backup\\Documents"],
              leftOutLinks: ["C:\\Users\\Documents\\Old", "C:\\Users\\Old"],
              errors,
            });
          },
        });
        const { outcome } = await runAsOperation((record) => runCopy(record, {
          sourcePaths: ["C:\\Users\\Documents", "C:\\Users\\Old", "C:\\Users\\locked.txt"],
          destinationDir: "D:\\Backup",
          pushNotification,
        }));
        return outcome;
      };

      // Naming the link it was given, the warning failed and showed its own error in place of the copy's.
      const outcomes = [
        await copyWith([error]),
        await copyWith([], { cancel: true }),
        // What failed before the Cancel is still told.
        await copyWith([error], { cancel: true }),
      ];

      const leftOut = [{
        title: "Left out 2 links",
        message: "Documents\\Old, Old can't be followed.",
        tone: "warning",
        takeFocus: false,
      }];
      const failed = [{ title: "2 of 3 items not copied", message: error, tone: "error", takeFocus: false }];
      expect(outcomes).toEqual(["failed", "cancelled", "failed"]);
      expect(pushNotification.mock.calls).toEqual([leftOut, failed, leftOut, leftOut, failed]);
    });

    it("is cancelled without a toast when Cancel stops the backend copy", async () => {
      mockBackend({
        filesystem_transfer_conflicts: () => [],
        filesystem_transfer_cancel: () => null,
        import_paths: () => {
          cancelRunningOperation();
          return importResult();
        },
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runCopy(record, {
        sourcePaths: ["C:\\Users\\a.txt"],
        destinationDir: "D:\\Archive",
        pushNotification,
      }));

      expect(outcome).toBe("cancelled");
      expect(invoke).toHaveBeenCalledWith("filesystem_transfer_cancel", { jobId: operation.id });
      expect(pushNotification).not.toHaveBeenCalled();
    });

    it("withdraws the open conflict question of a copy on Cancel, and copies nothing", async () => {
      mockBackend({
        filesystem_transfer_conflicts: () => [{ path: "C:\\Users\\a.txt", mergesFolders: false }],
        filesystem_transfer_cancel: () => null,
      });
      // Like notificationCenter's openChoice: a withdrawn question resolves with null.
      const openChoice = vi.fn(({ signal }) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve(null));
      }));

      const copying = runAsOperation((record) => runCopy(record, {
        sourcePaths: ["C:\\Users\\a.txt"],
        destinationDir: "C:\\Archive",
        openChoice,
      }));
      await vi.waitFor(() => expect(openChoice).toHaveBeenCalledTimes(1));
      // E.g. closing the tab, which waits for the copy to stop.
      cancelRunningOperation();

      expect((await copying).outcome).toBe("cancelled");
      expect(invoke).not.toHaveBeenCalledWith("import_paths", expect.anything());
    });
  });

  describe("runDelete", () => {
    it("sends the paths to the Recycle Bin and reports them removed", async () => {
      mockBackend({ delete_paths: () => null });

      const { outcome, operation } = await runAsOperation((record) => runDelete(record, {
        paths: ["C:\\Users\\a.txt", "C:\\Users\\Photos"],
      }));

      expect(outcome).toBe("done");
      expect(invoke).toHaveBeenCalledWith("delete_paths", { paths: ["C:\\Users\\a.txt", "C:\\Users\\Photos"] });
      expect(operation.removedPaths).toEqual(["C:\\Users\\a.txt", "C:\\Users\\Photos"]);
      expect(operation.progress).toBeNull();
    });

    it("shows a Delete failed toast that leaves focus alone and reports nothing removed", async () => {
      mockBackend({
        delete_paths: () => {
          throw "Access is denied. (os error 5)";
        },
      });
      const pushNotification = vi.fn();

      const { outcome, operation } = await runAsOperation((record) => runDelete(record, {
        paths: ["C:\\Users\\a.txt"],
        pushNotification,
      }));

      expect(outcome).toBe("failed");
      expect(operation.removedPaths).toEqual([]);
      expect(pushNotification).toHaveBeenCalledWith({
        title: "Delete failed",
        message: "Access is denied. (os error 5)",
        tone: "error",
        takeFocus: false,
      });
    });
  });
});

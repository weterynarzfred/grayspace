import path from "node:path";
import { Profiler } from "react";
import { act, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { cursorPosition } from "@tauri-apps/api/window";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import FilesystemPanel from "./FilesystemPanel";
import { clearFilesystemClipboardState } from "./filesystemClipboardStore";
import { forgetPaneHistories } from "./operations/filesystemOperationHistory";
import {
  getTabOperations,
  hasFilesystemOperations,
  resetFilesystemOperationQueue,
} from "./operations/filesystemOperationQueue";
import PanelsDndLayer from "../PanelsDndLayer";
import { APP_COMMAND_EVENT } from "../../commands/commandEvents";
import { COMMAND_IDS, getCommandsForTrigger, isCommandShortcutMatch } from "../../commands/commandRegistry";
import executeCommand from "../../commands/executeCommand";
import resolveContextMenuTarget from "../../context/resolveContextMenuTarget";
import { flushPromises, runInAct, runInAsyncAct } from "../../test/utils/actCallbacks";
import { advanceTimersBy } from "../../test/utils/timers";
import { getNameError } from "../../utils/windowsNames";

const { openConfirmMock, openChoiceMock, pushNotificationMock } = vi.hoisted(() => ({
  openConfirmMock: vi.fn(),
  openChoiceMock: vi.fn(),
  pushNotificationMock: vi.fn(),
}));

const dndCallbacks = {
  onDragStart: undefined,
  onDragOver: undefined,
  onDragEnd: undefined,
  onDragCancel: undefined,
};
let externalDropCallback;
let filesystemWatchCallback;
let filesystemSearchCallback;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../../notifications/notificationCenter", () => ({
  useNotificationCenter: () => ({
    openConfirm: openConfirmMock,
    openChoice: openChoiceMock,
    pushNotification: pushNotificationMock,
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName, handler) => {
    if (eventName === "filesystem-watch-event") filesystemWatchCallback = runInAsyncAct(handler);
    if (eventName === "filesystem-search-results") filesystemSearchCallback = runInAsyncAct(handler);
    return () => {
      filesystemWatchCallback = undefined;
    };
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  cursorPosition: vi.fn(async () => ({ x: 100, y: 100 })),
  getCurrentWindow: () => ({
    onDragDropEvent: vi.fn(async (handler) => {
      externalDropCallback = runInAsyncAct(handler);
      return () => {
        externalDropCallback = undefined;
      };
    }),
    innerPosition: vi.fn(async () => ({ x: 0, y: 0 })),
    innerSize: vi.fn(async () => ({ width: 500, height: 500 })),
  }),
}));

vi.mock("@dnd-kit/core", () => ({
  DndContext: ({ children, onDragStart, onDragOver, onDragEnd, onDragCancel }) => {
    dndCallbacks.onDragStart = runInAct(onDragStart);
    dndCallbacks.onDragOver = runInAct(onDragOver);
    dndCallbacks.onDragEnd = runInAsyncAct(onDragEnd);
    dndCallbacks.onDragCancel = runInAct(onDragCancel);
    return <>{children}</>;
  },
  DragOverlay: ({ children }) => <>{children}</>,
  PointerSensor: class { },
  pointerWithin: vi.fn(() => []),
  useSensor: vi.fn(() => ({})),
  useSensors: vi.fn((...sensors) => sensors),
  useDraggable: vi.fn(() => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    isDragging: false,
  })),
  useDroppable: vi.fn(() => ({
    isOver: false,
    setNodeRef: vi.fn(),
  })),
}));

function renderFilesystemPanel(props = {}) {
  return render(
    <PanelsDndLayer>
      <FilesystemPanel {...props} />
    </PanelsDndLayer>,
  );
}

// A folder link and a file link in C:\, and what the folder link leads to, over the listings of the
// test's own mock.
function mockLinkListings() {
  const linkListings = {
    "C:\\": [
      { name: "Linked", path: "C:\\Linked", is_dir: true, is_link: true },
      { name: "notes link.txt", path: "C:\\notes link.txt", is_dir: false, is_link: true },
    ],
    "C:\\Linked": [{ name: "inside.txt", path: "C:\\Linked\\inside.txt", is_dir: false, is_link: false }],
  };
  const baseInvoke = invoke.getMockImplementation();
  invoke.mockImplementation(async (command, payload) => {
    const entries = command === "list_directory_page" && linkListings[payload?.path];
    if (entries) return { entries, hasMore: false, totalCount: entries.length };
    return baseInvoke(command, payload);
  });
}

function renderFilesystemPanels(primaryProps = {}, secondaryProps = {}) {
  return render(
    <PanelsDndLayer>
      <FilesystemPanel
        tabId="tab-cross"
        paneId="pane-primary"
        {...primaryProps}
      />
      <FilesystemPanel
        tabId="tab-cross"
        paneId="pane-secondary"
        {...secondaryProps}
      />
    </PanelsDndLayer>,
  );
}

describe("FilesystemPanel", () => {
  // Paths that rename_groups can't rename, as if another program held them open.
  const lockedPaths = new Set();

  beforeEach(() => {
    lockedPaths.clear();
    clearFilesystemClipboardState();
    externalDropCallback = undefined;
    filesystemWatchCallback = undefined;
    dndCallbacks.onDragStart = undefined;
    dndCallbacks.onDragOver = undefined;
    dndCallbacks.onDragEnd = undefined;
    dndCallbacks.onDragCancel = undefined;
    cursorPosition.mockResolvedValue({ x: 100, y: 100 });
    useDroppable.mockImplementation(() => ({
      isOver: false,
      setNodeRef: vi.fn(),
    }));
    openConfirmMock.mockReset();
    openConfirmMock.mockResolvedValue(true);

    const directoryState = {
      "C:\\": [
        { name: "Users", path: "C:\\Users", is_dir: true },
        { name: "Temp", path: "C:\\Temp", is_dir: true },
        { name: "notes.txt", path: "C:\\notes.txt", is_dir: false },
        { name: "draft.md", path: "C:\\draft.md", is_dir: false },
        { name: ".grayspace", path: "C:\\.grayspace", is_dir: true },
      ],
      "C:\\Users": [
        { name: "Projects", path: "C:\\Users\\Projects", is_dir: true },
        { name: "todo.txt", path: "C:\\Users\\todo.txt", is_dir: false },
        { name: ".grayspace", path: "C:\\Users\\.grayspace", is_dir: true },
      ],
      "C:\\Users\\Projects": [],
      "C:\\Users\\.grayspace": [],
      "C:\\Temp": [],
    };

    const replaceDirectoryState = (nextDirectoryState) => {
      Object.keys(directoryState).forEach((key) => {
        delete directoryState[key];
      });
      Object.assign(directoryState, nextDirectoryState);
    };

    // As on Windows: names that differ only in case clash, except with the item itself.
    const isNameTaken = (sourcePath, name) => (directoryState[path.win32.dirname(sourcePath)] ?? []).some((entry) => (
      entry.path !== sourcePath && entry.name.toLowerCase() === name.toLowerCase()
    ));

    // Renames the item at `sourcePath`, and the paths of what it holds, in every listing.
    const renameInDirectoryState = (sourcePath, newName) => {
      const parentPath = path.win32.dirname(sourcePath);
      const sourceEntry = directoryState[parentPath].find((entry) => entry.path === sourcePath);
      const renamedPath = path.win32.join(parentPath, newName);
      const remapPath = (candidatePath) => {
        if (candidatePath === sourcePath) return renamedPath;
        if (sourceEntry.is_dir && candidatePath.startsWith(`${sourcePath}\\`))
          return `${renamedPath}${candidatePath.slice(sourcePath.length)}`;
        return candidatePath;
      };
      const nextDirectoryState = {};
      Object.entries(directoryState).forEach(([directoryPath, directoryEntries]) => {
        const remappedDirectoryPath = remapPath(directoryPath);
        nextDirectoryState[remappedDirectoryPath] = directoryEntries.map((entry) => {
          const remappedEntryPath = remapPath(entry.path);
          if (remappedEntryPath === entry.path) return entry;
          return {
            ...entry,
            name: entry.path === sourcePath ? newName : entry.name,
            path: remappedEntryPath,
          };
        });
      });
      replaceDirectoryState(nextDirectoryState);
      return renamedPath;
    };

    // Why rename_groups would fail a step, in its words, or "". A replay (undo, redo) gives back
    // names the item had, so it skips the name check.
    const getRenameStepError = (sourcePath, newName, replay) => {
      const name = path.win32.basename(sourcePath);
      const nameError = replay ? "" : getNameError(newName);
      if (nameError) return `'${name}': ${nameError}`;
      if (!directoryState[path.win32.dirname(sourcePath)]?.some((entry) => entry.path === sourcePath)) {
        return `'${name}' no longer exists.`;
      }
      if (lockedPaths.has(sourcePath)) {
        return `'${name}': The process cannot access the file because it is being used by another process. (os error 32)`;
      }
      if (isNameTaken(sourcePath, newName)) return `An item named '${newName}' already exists in this folder.`;
      return "";
    };

    // A group of rename_groups is all or nothing: the step that fails puts back the steps before it.
    // Resolves with that step's error, or "".
    const renameGroupInDirectoryState = (steps, replay) => {
      const stateBefore = { ...directoryState };
      for (const step of steps) {
        const error = getRenameStepError(step.path, step.newName, replay);
        if (error) {
          replaceDirectoryState(stateBefore);
          return error;
        }
        renameInDirectoryState(step.path, step.newName);
      }
      return "";
    };

    invoke.mockReset();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_drives")
        return [{ name: "C:", path: "C:\\" }];

      if (command === "list_directory_page") {
        const folderEntries = directoryState[payload?.path];
        if (!folderEntries)
          throw new Error(`Unhandled list_directory_page path: ${payload?.path}`);

        const filter = (payload?.filter ?? "").toLowerCase();
        const entries = folderEntries.filter((entry) => entry.name.toLowerCase().includes(filter));
        const offset = payload?.offset ?? 0;
        const limit = payload?.limit ?? entries.length;
        const pageEntries = entries.slice(offset, offset + limit).map((entry) => ({ ...entry }));
        return {
          entries: pageEntries,
          hasMore: offset + pageEntries.length < entries.length,
          totalCount: entries.length,
        };
      }

      if (command === "list_directory") {
        const entries = directoryState[payload?.path];
        if (!entries)
          throw new Error(`Unhandled list_directory path: ${payload?.path}`);
        return entries.map((entry) => ({ ...entry }));
      }

      // Every name in each folder, hidden ones too; none for a folder that can't be read.
      if (command === "list_folder_names")
        return payload.paths.map((folderPath) => (directoryState[folderPath] ?? []).map((entry) => entry.name));

      if (command === "filesystem_resolve_workspace_folders") {
        const paths = payload?.paths ?? [];
        const result = {};
        paths.forEach((workspacePath) => {
          const children = directoryState[workspacePath] ?? [];
          result[workspacePath] = children.some(
            entry => entry.is_dir && entry.name === ".grayspace",
          );
        });
        return result;
      }

      if (command === "parent_path") {
        if (payload?.path === "C:\\")
          return null;
        return path.win32.dirname(payload?.path ?? "");
      }

      if (command === "filesystem_resolve_typed_path")
        return payload.path;

      if (command === "open_path")
        return null;

      if (command === "workspace_open_workspace_folder_from_tab")
        return null;

      if (command === "workspace_open_folder_from_tab")
        return null;

      if (command === "move_path") {
        const source = payload?.source;
        const destinationDir = payload?.destinationDir;
        const sourceParent = path.win32.dirname(source ?? "");
        const sourceName = path.win32.basename(source ?? "");
        const sourceEntries = directoryState[sourceParent] ?? [];
        const sourceEntry = sourceEntries.find((entry) => entry.path === source);

        if (!sourceEntry)
          throw new Error(`Missing source entry for ${source}`);

        directoryState[sourceParent] = sourceEntries.filter((entry) => entry.path !== source);
        const destinationEntries = directoryState[destinationDir] ?? [];
        const destination = path.win32.join(destinationDir, sourceName);
        directoryState[destinationDir] = [
          ...destinationEntries,
          {
            ...sourceEntry,
            path: destination,
          },
        ];
        return { destination, merge: null };
      }

      if (command === "rename_path") {
        const sourcePath = payload?.path ?? "";
        const requestedName = String(payload?.newName ?? "").trim();
        const allowAdjustment = payload?.allowAdjustment !== false;
        const parentPath = path.win32.dirname(sourcePath);
        const sourceEntries = directoryState[parentPath] ?? [];
        const sourceEntry = sourceEntries.find((entry) => entry.path === sourcePath);

        if (!sourceEntry)
          throw new Error(`Missing source entry for ${sourcePath}`);

        let resolvedName = requestedName;
        const extensionIndex = requestedName.lastIndexOf(".");
        const baseName = extensionIndex > 0 ? requestedName.slice(0, extensionIndex) : requestedName;
        const extension = extensionIndex > 0 ? requestedName.slice(extensionIndex) : "";
        let suffixCounter = 1;

        while (isNameTaken(sourcePath, resolvedName)) {
          if (!allowAdjustment) {
            throw new Error(`An item named '${requestedName}' already exists in this folder.`);
          }
          resolvedName = `${baseName}.${String(suffixCounter).padStart(3, "0")}${extension}`;
          suffixCounter += 1;
        }

        return {
          path: renameInDirectoryState(sourcePath, resolvedName),
          name: resolvedName,
          requestedName,
          adjusted: resolvedName !== requestedName,
        };
      }

      // Never replaces an item; a replay stops at the first group that fails.
      if (command === "rename_groups") {
        let hasFailed = false;
        return payload.groups.map((steps) => {
          if (payload.replay && hasFailed) return { status: "skipped" };
          const error = renameGroupInDirectoryState(steps, payload.replay);
          hasFailed ||= Boolean(error);
          // As rename_groups marks it, a group whose item is gone can't run again.
          return error ? { status: "failed", error, canRetry: !error.endsWith(" no longer exists.") } : { status: "done" };
        });
      }

      if (command === "create_text_file" || command === "create_folder") {
        const parentDir = payload?.parentDir ?? "";
        const requestedName = String(payload?.name ?? "").trim();
        const parentEntries = directoryState[parentDir];
        if (!parentEntries) {
          throw new Error(`Unhandled create parent path: ${parentDir}`);
        }

        let resolvedName = requestedName;
        while (parentEntries.some(entry => entry.name === resolvedName)) {
          const extensionIndex = resolvedName.lastIndexOf(".");
          const baseName = extensionIndex > 0 ? resolvedName.slice(0, extensionIndex) : resolvedName;
          const extension = extensionIndex > 0 ? resolvedName.slice(extensionIndex) : "";
          const suffixMatch = baseName.match(/^(.*)\.(\d{3,})$/);
          if (suffixMatch) {
            const [, nameBase = "", counterValue = "0"] = suffixMatch;
            const width = counterValue.length;
            const nextCounter = String(Number(counterValue) + 1).padStart(width, "0");
            resolvedName = `${nameBase}.${nextCounter}${extension}`;
          } else {
            resolvedName = `${baseName}.001${extension}`;
          }
        }

        const createdPath = path.win32.join(parentDir, resolvedName);
        const isFolder = command === "create_folder";
        parentEntries.push({
          name: resolvedName,
          path: createdPath,
          is_dir: isFolder,
        });
        if (isFolder) directoryState[createdPath] = [];

        return {
          path: createdPath,
          name: resolvedName,
          requestedName,
          adjusted: resolvedName !== requestedName,
        };
      }

      if (command === "import_paths") {
        const destinationDir = payload?.destinationDir;
        const importPaths = payload?.paths ?? [];
        const destinationEntries = directoryState[destinationDir];
        if (!destinationEntries)
          throw new Error(`Unhandled import destination path: ${destinationDir}`);

        const copiedPaths = importPaths.map((sourcePath) => {
          const name = path.win32.basename(sourcePath);
          const copiedPath = path.win32.join(destinationDir, name);
          destinationEntries.push({ name, path: copiedPath, is_dir: false });
          return copiedPath;
        });
        return { copiedPaths, skippedPaths: [], leftOutLinks: [], errors: [] };
      }

      if (command === "delete_paths") {
        const deletePaths = payload?.paths ?? [];
        deletePaths.forEach((deletePath) => {
          const parentPath = path.win32.dirname(deletePath);
          const parentEntries = directoryState[parentPath] ?? [];
          const entryToDelete = parentEntries.find((entry) => entry.path === deletePath);

          directoryState[parentPath] = parentEntries.filter((entry) => entry.path !== deletePath);
          if (entryToDelete?.is_dir) {
            Object.keys(directoryState).forEach((directoryKey) => {
              if (directoryKey === deletePath || directoryKey.startsWith(`${deletePath}\\`))
                delete directoryState[directoryKey];
            });
          }
        });
        return null;
      }

      if (command === "start_external_drag")
        return null;

      if (command === "thumbnail_resolve_batch") {
        const items = payload?.request?.items ?? [];
        return {
          results: items.map((item, index) => ({
            sourcePath: item?.sourcePath ?? "",
            bucketPx: 64,
            key: `thumb-${index}`,
            status: "pending",
            thumbnailPath: null,
            mime: null,
            error: null,
          })),
        };
      }

      if (command === "filesystem_watch_start" || command === "filesystem_watch_stop")
        return null;

      if (command === "filesystem_search_start" || command === "filesystem_search_cancel")
        return null;

      if (command === "filesystem_transfer_conflicts")
        return [];

      throw new Error(`Unhandled invoke: ${command}`);
    });
  });

  // Most tests share tabId "", and the operation queue and the undo histories are module state. A
  // test that leaves an operation behind fails, and the queue is cleared for the next one anyway.
  afterEach(async () => {
    try {
      await waitFor(() => {
        expect(hasFilesystemOperations()).toBe(false);
      });
    } finally {
      resetFilesystemOperationQueue();
      forgetPaneHistories(new Set());
    }
  });

  it("loads and shows available drives", async () => {
    renderFilesystemPanel();

    expect(screen.getByText("Loading drives...")).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("C:")).toBeInTheDocument();
    });
  });

  it("navigates into a selected drive and lists entries", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    expect(await screen.findByText("Users")).toBeInTheDocument();
    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
  });

  it("marks .grayspace folders as config entries", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const configButton = await screen.findByRole("button", { name: /\.grayspace/i });
    expect(within(configButton).getByText("config")).toBeInTheDocument();
  });

  it("marks folders with direct .grayspace children using config style", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    await waitFor(() => {
      expect(usersButton.className).toMatch(/configEntry/);
    });
    expect(within(usersButton).queryByText("config")).not.toBeInTheDocument();
    expect(within(usersButton).getByText("Folder")).toBeInTheDocument();
  });

  it("marks workspace folders in breadcrumbs", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.doubleClick(usersButton);

    const workspaceCrumb = await screen.findByRole("button", { name: "Users" });
    expect(workspaceCrumb.className).toMatch(/workspaceCrumb/);
  });

  it("uses breadcrumbs to jump back to a parent path", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.doubleClick(usersButton);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Users/i })).toBeInTheDocument();
    });

    const rootCrumb = screen.getByRole("button", { name: "Drives" });
    fireEvent.click(rootCrumb);

    expect(await screen.findByText("Select a drive")).toBeInTheDocument();
    expect(screen.getByText("C:")).toBeInTheDocument();
  });

  it("submits breadcrumb path input through tab folder replacement callback", async () => {
    const handleOpenFolderInCurrentTab = vi.fn().mockResolvedValue(undefined);

    renderFilesystemPanel({
      tabId: "tab-breadcrumb-input",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const breadcrumbsNav = await screen.findByRole("navigation", { name: "Current path" });
    fireEvent.click(breadcrumbsNav);

    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    fireEvent.change(pathInput, { target: { value: "C:\\Users" } });
    fireEvent.submit(pathInput.closest("form"));

    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenCalledWith("tab-breadcrumb-input", "C:\\Users");
    });
  });

  it("opens the folder a typed path names, read relative to the folder on screen", async () => {
    const handleOpenFolderInCurrentTab = vi.fn().mockResolvedValue(undefined);
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => (
      command === "filesystem_resolve_typed_path" ? "C:\\Users\\alice" : baseInvoke(command, payload)
    ));
    renderFilesystemPanel({
      tabId: "tab-breadcrumb-relative",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\Users", scrollTop: 0 },
    });

    fireEvent.click(await screen.findByRole("navigation", { name: "Current path" }));
    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    fireEvent.change(pathInput, { target: { value: "./alice" } });
    fireEvent.submit(pathInput.closest("form"));

    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenCalledWith("tab-breadcrumb-relative", "C:\\Users\\alice");
    });
    expect(invoke).toHaveBeenCalledWith("filesystem_resolve_typed_path", { path: "./alice", base: "C:\\Users" });
  });

  it("suggests folders for a relative path from the folder on screen", async () => {
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => (
      command === "filesystem_resolve_typed_path" && payload.path === "." && payload.base === "C:\\Users"
        ? "C:\\Users"
        : baseInvoke(command, payload)
    ));
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\Users", scrollTop: 0 } });

    fireEvent.click(await screen.findByRole("navigation", { name: "Current path" }));
    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    act(() => pathInput.focus());
    fireEvent.change(pathInput, { target: { value: "./Pro" } });

    expect(await screen.findByRole("button", { name: /C:\\Users\\Projects/i })).toBeInTheDocument();
  });

  it("drops suggestions still being listed once the pane moves", async () => {
    let finishResolvingRoot;
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation((command, payload) => {
      if (command !== "filesystem_resolve_typed_path") return baseInvoke(command, payload);
      // The folder the suggestions for './Temp' come from is slow to answer.
      if (payload.path === "." && payload.base === "C:\\") {
        return new Promise((resolve) => {
          finishResolvingRoot = () => resolve("C:\\");
        });
      }
      return Promise.resolve(path.win32.resolve(payload.base, payload.path));
    });
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 } });

    await submitTypedPath("./Temp");
    await screen.findByRole("button", { name: "Temp" });
    finishResolvingRoot();
    await flushPromises();
    fireEvent.click(screen.getByRole("navigation", { name: "Current path" }));
    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    act(() => pathInput.focus());
    fireEvent.change(pathInput, { target: { value: "./" } });

    // Listed again from C:\Temp instead of shown from the listing of C:\.
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("filesystem_resolve_typed_path", { path: ".", base: "C:\\Temp" });
    });
    await flushPromises();
    expect(screen.queryByRole("button", { name: /C:\\Users/i })).not.toBeInTheDocument();
  });

  // Resolving the share waits for the returned function, as a slow network drive would.
  function mockSlowShareResolve() {
    let finishResolving;
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation((command, payload) => (
      command === "filesystem_resolve_typed_path" && payload.path === "\\\\nas\\share"
        ? new Promise((resolve) => {
          finishResolving = () => resolve(payload.path);
        })
        : baseInvoke(command, payload)
    ));
    return async () => {
      finishResolving();
      await flushPromises();
    };
  }

  async function submitTypedPath(typedPath) {
    fireEvent.click(await screen.findByRole("navigation", { name: "Current path" }));
    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    fireEvent.change(pathInput, { target: { value: typedPath } });
    fireEvent.submit(pathInput.closest("form"));
  }

  it("drops a typed path still resolving once another is typed", async () => {
    const finishResolvingShare = mockSlowShareResolve();
    const handleOpenFolderInCurrentTab = vi.fn().mockResolvedValue(undefined);
    renderFilesystemPanel({
      tabId: "tab-breadcrumb-retyped",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\Users", scrollTop: 0 },
    });

    await submitTypedPath("\\\\nas\\share");
    await submitTypedPath("C:\\Temp");
    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenCalledWith("tab-breadcrumb-retyped", "C:\\Temp");
    });
    await finishResolvingShare();

    expect(handleOpenFolderInCurrentTab).not.toHaveBeenCalledWith("tab-breadcrumb-retyped", "\\\\nas\\share");
  });

  it("drops a typed path still resolving once the pane moves", async () => {
    const finishResolvingShare = mockSlowShareResolve();
    const handleOpenFolderInCurrentTab = vi.fn().mockResolvedValue(undefined);
    renderFilesystemPanel({
      tabId: "tab-breadcrumb-moved",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\Users", scrollTop: 0 },
    });

    await submitTypedPath("\\\\nas\\share");
    fireEvent.click(await screen.findByRole("button", { name: "Drives" }));
    await screen.findByText("Select a drive");
    await finishResolvingShare();

    expect(handleOpenFolderInCurrentTab).not.toHaveBeenCalled();
  });

  it("normalizes lowercase drive letter when submitting breadcrumb path input", async () => {
    const handleOpenFolderInCurrentTab = vi.fn().mockResolvedValue(undefined);

    renderFilesystemPanel({
      tabId: "tab-breadcrumb-normalize-drive",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const breadcrumbsNav = await screen.findByRole("navigation", { name: "Current path" });
    fireEvent.click(breadcrumbsNav);

    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    fireEvent.change(pathInput, { target: { value: "c:\\users" } });
    fireEvent.submit(pathInput.closest("form"));

    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenCalledWith(
        "tab-breadcrumb-normalize-drive",
        "C:\\users",
      );
    });
  });

  it("falls back to the first breadcrumb suggestion when typed path open fails", async () => {
    const handleOpenFolderInCurrentTab = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    renderFilesystemPanel({
      tabId: "tab-breadcrumb-fallback",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
      recentFoldersEntries: [
        { path: "D:\\program-notes", openedAtMs: 1710892800000, isWorkspace: false },
        { path: "C:\\Users", openedAtMs: 1710806400000, isWorkspace: false },
      ],
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const breadcrumbsNav = await screen.findByRole("navigation", { name: "Current path" });
    fireEvent.click(breadcrumbsNav);

    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    fireEvent.change(pathInput, { target: { value: "C:\\Use" } });
    fireEvent.submit(pathInput.closest("form"));

    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenNthCalledWith(1, "tab-breadcrumb-fallback", "C:\\Use", {
        suppressNotFoundNotification: true,
      });
    });
    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenNthCalledWith(2, "tab-breadcrumb-fallback", "C:\\Users", {
        suppressNotFoundNotification: false,
      });
    });
  });

  it("leaves the fallback unresolved when the typed path opens", async () => {
    const handleOpenFolderInCurrentTab = vi.fn().mockResolvedValue(true);
    renderFilesystemPanel({
      tabId: "tab-breadcrumb-fallback-unneeded",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
      recentFoldersEntries: [{ path: "C:\\Users", openedAtMs: 1710806400000, isWorkspace: false }],
    });
    fireEvent.doubleClick(await screen.findByRole("button", { name: /C:\\/i }));

    await submitTypedPath("C:\\Use");

    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenCalledWith("tab-breadcrumb-fallback-unneeded", "C:\\Use", {
        suppressNotFoundNotification: true,
      });
    });
    expect(invoke).not.toHaveBeenCalledWith("filesystem_resolve_typed_path", expect.objectContaining({
      path: "C:\\Users",
    }));
  });

  it("normalizes lowercase drive letter for both typed and fallback breadcrumb paths", async () => {
    const handleOpenFolderInCurrentTab = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    renderFilesystemPanel({
      tabId: "tab-breadcrumb-fallback-normalize-drive",
      onOpenFolderInCurrentTab: handleOpenFolderInCurrentTab,
      recentFoldersEntries: [
        { path: "c:\\users", openedAtMs: 1710806400000, isWorkspace: false },
      ],
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const breadcrumbsNav = await screen.findByRole("navigation", { name: "Current path" });
    fireEvent.click(breadcrumbsNav);

    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    fireEvent.change(pathInput, { target: { value: "c:\\use" } });
    fireEvent.submit(pathInput.closest("form"));

    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenNthCalledWith(
        1,
        "tab-breadcrumb-fallback-normalize-drive",
        "C:\\use",
        { suppressNotFoundNotification: true },
      );
    });
    await waitFor(() => {
      expect(handleOpenFolderInCurrentTab).toHaveBeenNthCalledWith(
        2,
        "tab-breadcrumb-fallback-normalize-drive",
        "C:\\users",
        { suppressNotFoundNotification: false },
      );
    });
  });

  it("single click selects but does not open a drive", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.click(driveButton);

    expect(driveButton).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Select a drive")).toBeInTheDocument();
  });

  it("single click selects folders and files", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const folderButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.click(folderButton);
    expect(folderButton).toHaveAttribute("aria-selected", "true");

    const fileButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(fileButton);
    expect(fileButton).toHaveAttribute("aria-selected", "true");
    expect(folderButton).toHaveAttribute("aria-selected", "false");
  });

  it("expands a folder inline without changing root, then double click makes it root", async () => {
    const onCurrentPathChange = vi.fn();
    renderFilesystemPanel({ onCurrentPathChange });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Projects/i })).toBeInTheDocument();
    });
    expect(onCurrentPathChange).toHaveBeenLastCalledWith("C:\\");

    fireEvent.doubleClick(usersExpander);

    await waitFor(() => {
      expect(onCurrentPathChange).toHaveBeenLastCalledWith("C:\\");
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    });

    fireEvent.doubleClick(usersButton);

    await waitFor(() => {
      expect(onCurrentPathChange).toHaveBeenLastCalledWith("C:\\Users");
      expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });
  });

  it("refreshes expanded folder rows when that folder watcher emits a change", async () => {
    const directoryState = {
      "C:\\": [
        { name: "Users", path: "C:\\Users", is_dir: true },
      ],
      "C:\\Users": [
        { name: "todo.txt", path: "C:\\Users\\todo.txt", is_dir: false },
      ],
    };

    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_drives") return [{ name: "C:", path: "C:\\" }];
      if (command === "list_directory_page") {
        const entries = (directoryState[payload?.path] ?? []).map(entry => ({ ...entry }));
        const offset = payload?.offset ?? 0;
        const limit = payload?.limit ?? entries.length;
        const pageEntries = entries.slice(offset, offset + limit);
        return {
          entries: pageEntries,
          hasMore: offset + pageEntries.length < entries.length,
          totalCount: entries.length,
        };
      }
      if (command === "list_directory") return (directoryState[payload?.path] ?? []).map(entry => ({ ...entry }));
      if (command === "filesystem_resolve_workspace_folders") {
        const paths = payload?.paths ?? [];
        const result = {};
        paths.forEach((workspacePath) => {
          const children = directoryState[workspacePath] ?? [];
          result[workspacePath] = children.some(
            entry => entry.is_dir && entry.name === ".grayspace",
          );
        });
        return result;
      }
      if (command === "parent_path") {
        if (payload?.path === "C:\\") return null;
        return path.win32.dirname(payload?.path ?? "");
      }
      if (command === "filesystem_watch_start" || command === "filesystem_watch_stop") return null;
      if (command === "thumbnail_resolve_batch") return { results: [] };
      if (command === "filesystem_transfer_conflicts")
        return [];

      throw new Error(`Unhandled invoke: ${command}`);
    });

    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    directoryState["C:\\Users"].push({
      name: "later.txt",
      path: "C:\\Users\\later.txt",
      is_dir: false,
    });

    const usersWatchStartCall = invoke.mock.calls.find(([command, args]) => (
      command === "filesystem_watch_start" && args?.path === "C:\\Users"
    ));
    const usersWatchId = usersWatchStartCall?.[1]?.watchId;
    expect(typeof usersWatchId).toBe("string");

    vi.useFakeTimers();
    try {
      await filesystemWatchCallback?.({
        payload: {
          watchId: usersWatchId,
          changedPath: "C:\\Users\\later.txt",
        },
      });
      await advanceTimersBy(160);
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /later\.txt/i })).toBeInTheDocument();
    });
  });

  // Entries pushed into the returned array show up in later listings of C:\Users, like files
  // another program creates there.
  function mockLaterUsersEntries() {
    const laterEntries = [];
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => (
      command === "list_directory" && payload?.path === "C:\\Users"
        ? [...await baseInvoke(command, payload), ...laterEntries]
        : baseInvoke(command, payload)
    ));
    return laterEntries;
  }

  it("keeps refreshing opened folders when one persisted open folder can no longer be watched", async () => {
    const laterUsersEntries = mockLaterUsersEntries();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "filesystem_watch_start" && payload?.path === "C:\\Gone")
        throw new Error("The system cannot find the path specified.");
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
        expandedPaths: ["C:\\Gone", "C:\\Users"],
      },
    });
    await screen.findByRole("button", { name: /todo\.txt/i });

    let usersWatchId;
    await waitFor(() => {
      usersWatchId = invoke.mock.calls.find(([command, args]) => (
        command === "filesystem_watch_start" && args?.path === "C:\\Users"
      ))?.[1]?.watchId;
      expect(usersWatchId).toEqual(expect.any(String));
    });
    laterUsersEntries.push({ name: "later.txt", path: "C:\\Users\\later.txt", is_dir: false });

    vi.useFakeTimers();
    try {
      await filesystemWatchCallback?.({
        payload: {
          watchId: usersWatchId,
          changedPath: "C:\\Users\\later.txt",
        },
      });
      await advanceTimersBy(160);
    } finally {
      vi.useRealTimers();
    }

    expect(await screen.findByRole("button", { name: /later\.txt/i })).toBeInTheDocument();
  });

  it("lists a folder again when it is reopened, since it was not watched while closed", async () => {
    const laterUsersEntries = mockLaterUsersEntries();
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);
    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    fireEvent.click(usersExpander);
    await screen.findByRole("button", { name: /todo\.txt/i });
    fireEvent.click(usersExpander);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });

    laterUsersEntries.push({ name: "later.txt", path: "C:\\Users\\later.txt", is_dir: false });
    fireEvent.click(usersExpander);

    expect(await screen.findByRole("button", { name: /later\.txt/i })).toBeInTheDocument();
    const usersListings = invoke.mock.calls.filter(([command, args]) => (
      command === "list_directory" && args?.path === "C:\\Users"
    ));
    expect(usersListings).toHaveLength(2);
  });

  it("reports tab-level selection only for explicit entry clicks", async () => {
    const onTabSelectedFilesChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-1",
      paneId: "left",
      onTabSelectedFilesChange,
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const fileButton = await screen.findByRole("button", { name: /notes\.txt/i });
    expect(onTabSelectedFilesChange).not.toHaveBeenCalled();

    fireEvent.click(fileButton);
    expect(onTabSelectedFilesChange).toHaveBeenCalledWith({
      selectedPaths: ["C:\\notes.txt"],
      selectedEntryKinds: {
        "C:\\notes.txt": "file",
      },
      previewOpenMode: "ephemeral",
    });

    fireEvent.click(fileButton, { ctrlKey: true });
    expect(onTabSelectedFilesChange).toHaveBeenLastCalledWith({
      selectedPaths: [],
      selectedEntryKinds: {},
      previewOpenMode: "ephemeral",
    });
  });

  it("supports ctrl-click toggling for multi-selection", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const folderButton = await screen.findByRole("button", { name: /Users/i });
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(folderButton);
    fireEvent.click(notesButton, { ctrlKey: true });

    expect(folderButton).toHaveAttribute("aria-selected", "true");
    expect(notesButton).toHaveAttribute("aria-selected", "true");

    fireEvent.click(folderButton, { ctrlKey: true });

    expect(folderButton).toHaveAttribute("aria-selected", "false");
    expect(notesButton).toHaveAttribute("aria-selected", "true");
  });

  it("supports shift-click range selection", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const folderButton = await screen.findByRole("button", { name: /Users/i });
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    const draftButton = await screen.findByRole("button", { name: /draft\.md/i });

    fireEvent.click(folderButton);
    fireEvent.click(draftButton, { shiftKey: true });

    expect(folderButton).toHaveAttribute("aria-selected", "true");
    expect(notesButton).toHaveAttribute("aria-selected", "true");
    expect(draftButton).toHaveAttribute("aria-selected", "true");
  });

  it("cycles thumbnail sizes and requests the matching cached thumbnail size", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const sizeButton = screen.getByRole("button", {
      name: /Toggle icon and thumbnail size/i,
    });

    function getLatestThumbnailSizeHint() {
      const latestCall = [...invoke.mock.calls]
        .reverse()
        .find(([command]) => command === "thumbnail_resolve_batch");
      return latestCall?.[1]?.request?.items?.[0]?.sizeHintPx;
    }

    await waitFor(() => {
      expect(getLatestThumbnailSizeHint()).toBe(64);
    });

    // Rust caches 64 px thumbnails up to 64 px and 256 px ones above that.
    for (const [sizeLabel, cachedSizePx] of [
      ["32px", 64], ["48px", 64], ["64px", 64], ["96px", 256],
      ["128px", 256], ["192px", 256], ["256px", 256], ["22px", 64],
    ]) {
      fireEvent.click(sizeButton);
      expect(sizeButton).toHaveTextContent(sizeLabel);
      await waitFor(() => {
        expect(getLatestThumbnailSizeHint()).toBe(cachedSizePx);
      });
    }
  });

  it("persists thumbnail size in filesystem pane state", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-1",
      paneId: "left",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
      },
      onFilesystemStateChange,
    });

    await screen.findByRole("button", { name: /Users/i });
    const sizeButton = screen.getByRole("button", {
      name: /Toggle icon and thumbnail size/i,
    });
    fireEvent.click(sizeButton);

    await waitFor(() => {
      const latestState = onFilesystemStateChange.mock.calls.at(-1)?.[0];
      expect(latestState?.thumbnailSizePx).toBe(32);
    });
  });

  it("hydrates thumbnail size from persisted filesystem state", async () => {
    renderFilesystemPanel({
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
        thumbnailSizePx: 256,
      },
    });

    await screen.findByRole("button", { name: /Users/i });
    const sizeButton = screen.getByRole("button", {
      name: /Toggle icon and thumbnail size/i,
    });
    expect(sizeButton).toHaveTextContent("256px");

    await waitFor(() => {
      const latestThumbnailCall = [...invoke.mock.calls]
        .reverse()
        .find(([command]) => command === "thumbnail_resolve_batch");
      expect(latestThumbnailCall?.[1]?.request?.items?.[0]?.sizeHintPx).toBe(256);
    });
  });

  it("opens a file on double click", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const fileButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.doubleClick(fileButton);

    expect(invoke).toHaveBeenCalledWith("open_path", { path: "C:\\notes.txt" });
  });

  it("marks links, and opens a folder link in the pane under the link's own path", async () => {
    mockLinkListings();
    renderFilesystemPanel();

    fireEvent.doubleClick(await screen.findByRole("button", { name: /C:\\/i }));
    const folderLink = await screen.findByRole("button", { name: /Linked/i });
    const fileLink = screen.getByRole("button", { name: /notes link\.txt/i });
    expect(within(folderLink).getByText("Folder link")).toBeInTheDocument();
    expect(within(fileLink).getByText("File link")).toBeInTheDocument();
    expect([folderLink, fileLink].map((button) => button.querySelectorAll("[data-link-badge]").length)).toEqual([1, 1]);
    for (const [id, overlayText] of [
      ["entry:C:\\Linked", "LinkedFolder linkMove"],
      ["entry:C:\\notes link.txt", "notes link.txtFile linkMove"],
    ]) {
      dndCallbacks.onDragStart?.({ active: { id } });
      await waitFor(() => expect(screen.getByText("Move").parentElement).toHaveTextContent(overlayText));
      dndCallbacks.onDragCancel?.();
    }

    fireEvent.doubleClick(folderLink);

    expect(await screen.findByRole("button", { name: /inside\.txt/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Linked" })).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith("open_path", expect.anything());
  });

  it.each(["details", "grid", "foldable-grid"])("marks links in %s view too", async (viewType) => {
    mockLinkListings();
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType } });

    const folderLink = await screen.findByRole("button", { name: /Linked/i });
    const fileLink = screen.getByRole("button", { name: /notes link\.txt/i });
    expect([folderLink, fileLink].map((button) => button.querySelectorAll("[data-link-badge]").length)).toEqual([1, 1]);
  });

  it("keeps the listing on screen when a file can't be opened, and says why in a toast", async () => {
    const reason = "Windows could not open 'C:\\notes.txt': The system cannot find the file specified.";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "open_path") throw reason;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 } });

    fireEvent.doubleClick(await screen.findByRole("button", { name: /notes\.txt/i }));

    await waitFor(() => {
      expect(pushNotificationMock).toHaveBeenCalledWith({
        title: "Open failed",
        message: reason,
        tone: "error",
        takeFocus: false,
      });
    });
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /draft\.md/i })).toBeInTheDocument();
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it("opens workspace folders in a new tab when tabId is present", async () => {
    renderFilesystemPanel({ tabId: "tab-1" });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const workspaceFolderButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.doubleClick(workspaceFolderButton);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_workspace_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          workspaceRoot: "C:\\Users",
        },
      });
    });
    expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
  });

  it("opens non-workspace folders in a new tab on middle click", async () => {
    renderFilesystemPanel({ tabId: "tab-1" });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const tempFolderButton = await screen.findByRole("button", { name: /Temp/i });
    fireEvent.mouseDown(tempFolderButton, { button: 1 });
    fireEvent.mouseUp(tempFolderButton, { button: 1 });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          path: "C:\\Temp",
        },
      });
    });
    expect(screen.getByRole("button", { name: /Temp/i })).toBeInTheDocument();
  });

  it("opens breadcrumb folders in a new tab on middle click without the workspace-exit confirmation", async () => {
    renderFilesystemPanel({
      tabId: "tab-1",
      tabWorkspaceRoot: "C:\\Users",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\Users\\Projects",
        selectedPaths: [],
      },
    });

    const breadcrumbNav = await screen.findByRole("navigation", { name: "Current path" });
    const driveCrumb = within(breadcrumbNav).getByRole("button", { name: "C:" });
    fireEvent.mouseDown(driveCrumb, { button: 1 });
    fireEvent.mouseUp(driveCrumb, { button: 1 });

    // The fixture's C:\ holds a .grayspace folder, so it opens as a workspace.
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_workspace_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          workspaceRoot: "C:\\",
        },
      });
    });
    expect(openConfirmMock).not.toHaveBeenCalled();
    expect(within(breadcrumbNav).getByRole("button", { name: "Projects" })).toBeInTheDocument();
  });

  it("opens a non-workspace breadcrumb folder in a new tab on middle click", async () => {
    renderFilesystemPanel({
      tabId: "tab-1",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\Temp",
        selectedPaths: [],
      },
    });

    const breadcrumbNav = await screen.findByRole("navigation", { name: "Current path" });
    const tempCrumb = within(breadcrumbNav).getByRole("button", { name: "Temp" });
    fireEvent.mouseDown(tempCrumb, { button: 1 });
    fireEvent.mouseUp(tempCrumb, { button: 1 });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          path: "C:\\Temp",
        },
      });
    });
  });

  it("opens drives in a new tab on middle click", async () => {
    renderFilesystemPanel({ tabId: "tab-1" });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.mouseDown(driveButton, { button: 1 });
    fireEvent.mouseUp(driveButton, { button: 1 });

    // The fixture's C:\ holds a .grayspace folder, so it opens as a workspace.
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_workspace_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          workspaceRoot: "C:\\",
        },
      });
    });
    expect(screen.queryByRole("navigation", { name: "Current path" })).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith("list_directory_page", expect.objectContaining({ path: "C:\\" }));
  });

  it("keeps the drive list when a middle-clicked drive fails to open", async () => {
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_drives") return [{ name: "C:", path: "C:\\" }, { name: "E:", path: "E:\\" }];
      if (command === "workspace_open_folder_from_tab") throw "Folder does not exist.";
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({ tabId: "tab-1" });

    const removedDrive = await screen.findByRole("button", { name: /E:\\/i });
    fireEvent.mouseDown(removedDrive, { button: 1 });
    fireEvent.mouseUp(removedDrive, { button: 1 });

    expect(await screen.findByText("Folder does not exist.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /C:\\/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /E:\\/i })).toBeInTheDocument();
  });

  it("opens middle-clicked files as pinned preview entries", async () => {
    const onTabSelectedFilesChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-1",
      onTabSelectedFilesChange,
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const fileButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.mouseDown(fileButton, { button: 1 });
    fireEvent.mouseUp(fileButton, { button: 1 });

    expect(onTabSelectedFilesChange).toHaveBeenLastCalledWith({
      selectedPaths: ["C:\\notes.txt"],
      selectedEntryKinds: {
        "C:\\notes.txt": "file",
      },
      previewOpenMode: "pinned",
    });
    expect(invoke).not.toHaveBeenCalledWith("open_path", { path: "C:\\notes.txt" });
  });

  it("opens non-workspace folders in a new tab on ctrl+double click", async () => {
    renderFilesystemPanel({ tabId: "tab-1" });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const tempFolderButton = await screen.findByRole("button", { name: /Temp/i });
    fireEvent.doubleClick(tempFolderButton, { ctrlKey: true });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          path: "C:\\Temp",
        },
      });
    });
  });

  it("opens a folder in a new tab when it is inside a workspace and current tab is outside", async () => {
    renderFilesystemPanel({ tabId: "tab-1" });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    const nestedFolderButton = await screen.findByRole("button", { name: /Projects/i });
    fireEvent.doubleClick(nestedFolderButton);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          path: "C:\\Users\\Projects",
        },
      });
    });
  });

  it("opens folders in place when already inside the same workspace", async () => {
    renderFilesystemPanel({
      tabId: "tab-1",
      tabWorkspaceRoot: "C:\\Users",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\Users",
        selectedPaths: [],
      },
    });

    const nestedFolderButton = await screen.findByRole("button", { name: /Projects/i });
    fireEvent.doubleClick(nestedFolderButton);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });
    expect(invoke).not.toHaveBeenCalledWith("workspace_open_folder_from_tab", {
      payload: {
        tabId: "tab-1",
        path: "C:\\Users\\Projects",
      },
    });
  });

  it("moves an entry when dropped onto a folder", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "entry:C:\\Users" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
    });
  });

  it("copies an entry when ctrl is held while dropping", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    });

    dndCallbacks.onDragStart?.({
      active: { id: "entry:C:\\notes.txt" },
      activatorEvent: { ctrlKey: false },
    });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "entry:C:\\Users" },
      activatorEvent: { ctrlKey: true },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
        paths: ["C:\\notes.txt"],
        destinationDir: "C:\\Users",
      }));
    });

    expect(invoke).not.toHaveBeenCalledWith("move_path", expect.objectContaining({
      source: "C:\\notes.txt",
      destinationDir: "C:\\Users",
    }));
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
  });

  it("shows move/copy drag intent while dragging internally", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragStart).toBe("function");
      expect(typeof dndCallbacks.onDragCancel).toBe("function");
    });

    dndCallbacks.onDragStart?.({
      active: { id: "entry:C:\\notes.txt" },
      activatorEvent: { ctrlKey: false },
    });

    expect(await screen.findByText("Move")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Control", ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByText("Copy")).toBeInTheDocument();
    });

    fireEvent.keyUp(window, { key: "Control", ctrlKey: false });
    await waitFor(() => {
      expect(screen.getByText("Move")).toBeInTheDocument();
    });

    dndCallbacks.onDragCancel?.();
    await waitFor(() => {
      expect(screen.queryByText("Move")).not.toBeInTheDocument();
      expect(screen.queryByText("Copy")).not.toBeInTheDocument();
    });
  });

  it("moves an entry when dropped onto a file row inside an expanded folder", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "entry:C:\\Users\\todo.txt" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });
  });

  it("does not move an entry when dropped onto a file row in the same folder", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "entry:C:\\draft.md" },
    });

    expect(invoke).not.toHaveBeenCalledWith("move_path", expect.objectContaining({
      source: "C:\\notes.txt",
      destinationDir: "C:\\draft.md",
    }));
  });

  it("moves an entry into another panel current folder when dropped on panel target", async () => {
    renderFilesystemPanels(
      {
        filesystemState: {
          currentDrive: "C:\\",
          currentPath: "C:\\",
          selectedPaths: [],
        },
      },
      {
        filesystemState: {
          currentDrive: "C:\\",
          currentPath: "C:\\Users",
          selectedPaths: [],
        },
      },
    );

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    dndCallbacks.onDragStart?.({
      active: {
        id: "entry:C:\\notes.txt",
        data: {
          current: {
            sourcePath: "C:\\notes.txt",
            sourcePaneId: "pane-primary",
          },
        },
      },
    });
    await dndCallbacks.onDragEnd?.({
      active: {
        id: "entry:C:\\notes.txt",
        data: {
          current: {
            sourcePath: "C:\\notes.txt",
            sourcePaneId: "pane-primary",
          },
        },
      },
      over: { id: "panel:C:\\Users" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });
  });

  it("moves an expanded subfolder file to root when dropped on panel empty space", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\Users\\todo.txt" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\Users\\todo.txt" },
      over: { id: "panel:C:\\" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\Users\\todo.txt",
        destinationDir: "C:\\",
      }));
    });
  });

  it("highlights only the destination folder row while hovering a file inside it", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    const todoButton = await screen.findByRole("button", { name: /todo\.txt/i });
    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
    dndCallbacks.onDragOver?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "entry:C:\\Users\\todo.txt" },
    });

    await waitFor(() => {
      expect(usersButton.className).toMatch(/dropTarget/);
      expect(todoButton.className).not.toMatch(/dropTarget/);
    });
  });

  it("moves an entry when dropped onto a folder listed in another panel", async () => {
    renderFilesystemPanels(
      {
        filesystemState: {
          currentDrive: "C:\\",
          currentPath: "C:\\",
          selectedPaths: [],
        },
      },
      {
        filesystemState: {
          currentDrive: "C:\\",
          currentPath: "C:\\",
          selectedPaths: [],
        },
      },
    );

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
      expect(screen.getAllByRole("button", { name: /notes\.txt/i }).length).toBeGreaterThan(0);
    });

    dndCallbacks.onDragStart?.({
      active: {
        id: "entry:C:\\notes.txt",
        data: {
          current: {
            sourcePath: "C:\\notes.txt",
            sourcePaneId: "pane-primary",
          },
        },
      },
    });
    await dndCallbacks.onDragEnd?.({
      active: {
        id: "entry:C:\\notes.txt",
        data: {
          current: {
            sourcePath: "C:\\notes.txt",
            sourcePaneId: "pane-primary",
          },
        },
      },
      over: { id: "entry:C:\\Users" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });
  });

  it("moves all selected entries when dragging one selected item", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    const draftButton = await screen.findByRole("button", { name: /draft\.md/i });
    fireEvent.click(notesButton);
    fireEvent.click(draftButton, { ctrlKey: true });

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "entry:C:\\Users" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\draft.md",
        destinationDir: "C:\\Users",
      }));
    });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /draft\.md/i })).not.toBeInTheDocument();
    });
  });

  it("starts an external drag when the pointer leaves the app window", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
    });

    cursorPosition.mockResolvedValue({ x: 900, y: 900 });
    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("start_external_drag", {
        paths: ["C:\\notes.txt"],
        mode: "copy",
      });
    });
    cursorPosition.mockResolvedValue({ x: 100, y: 100 });

    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "entry:C:\\Users" },
    });

    expect(invoke).not.toHaveBeenCalledWith("move_path", expect.objectContaining({
      source: "C:\\notes.txt",
      destinationDir: "C:\\Users",
    }));
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
  });

  it("starts an external drag in copy mode even when Shift is held", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragStart).toBe("function");
    });

    cursorPosition.mockResolvedValue({ x: 900, y: 900 });
    dndCallbacks.onDragStart?.({
      active: { id: "entry:C:\\notes.txt" },
      activatorEvent: { shiftKey: true, ctrlKey: false },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("start_external_drag", {
        paths: ["C:\\notes.txt"],
        mode: "copy",
      });
    });
  });

  it("moves internal files when an external drag returns and drops back into the panel", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragStart).toBe("function");
      expect(typeof externalDropCallback).toBe("function");
    });

    cursorPosition.mockResolvedValue({ x: 900, y: 900 });
    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("start_external_drag", {
        paths: ["C:\\notes.txt"],
        mode: "copy",
      });
    });

    cursorPosition.mockResolvedValue({ x: 100, y: 100 });
    const panel = screen.getByLabelText("Filesystem panel");
    panel.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => usersButton);

    try {
      await externalDropCallback?.({
        payload: {
          type: "drop",
          paths: ["C:\\notes.txt"],
          position: { x: 100, y: 100 },
        },
      });
    } finally {
      document.elementFromPoint = originalElementFromPoint;
    }

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });
    expect(invoke).not.toHaveBeenCalledWith("import_paths", expect.objectContaining({
      paths: ["C:\\notes.txt"],
      destinationDir: "C:\\Users",
    }));
  });

  it("matches returned internal drags when drop paths use extended device prefixes", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragStart).toBe("function");
      expect(typeof externalDropCallback).toBe("function");
    });

    cursorPosition.mockResolvedValue({ x: 900, y: 900 });
    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("start_external_drag", {
        paths: ["C:\\notes.txt"],
        mode: "copy",
      });
    });

    cursorPosition.mockResolvedValue({ x: 100, y: 100 });
    const panel = screen.getByLabelText("Filesystem panel");
    panel.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => usersButton);

    try {
      await externalDropCallback?.({
        payload: {
          type: "drop",
          paths: ["\\\\?\\C:\\notes.txt"],
          position: { x: 100, y: 100 },
        },
      });
    } finally {
      document.elementFromPoint = originalElementFromPoint;
    }

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });
    expect(invoke).not.toHaveBeenCalledWith("import_paths", expect.objectContaining({
      paths: ["\\\\?\\C:\\notes.txt"],
      destinationDir: "C:\\Users",
    }));
  });

  it("does not react to drag-over after external drag has started", async () => {
    let mockOverId = null;
    useDroppable.mockImplementation(({ id }) => ({
      isOver: Boolean(mockOverId) && id === mockOverId,
      setNodeRef: vi.fn(),
    }));

    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragOver).toBe("function");
    });

    cursorPosition.mockResolvedValue({ x: 900, y: 900 });
    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("start_external_drag", {
        paths: ["C:\\notes.txt"],
        mode: "copy",
      });
    });
    cursorPosition.mockResolvedValue({ x: 100, y: 100 });

    mockOverId = "panel:C:\\";
    dndCallbacks.onDragOver?.({
      active: { id: "entry:C:\\notes.txt" },
      over: { id: "panel:C:\\" },
    });

    const panel = document.querySelector('section[aria-label="Filesystem panel"]');
    expect(panel?.className).not.toMatch(/panelDropTarget/);
  });

  it("does not move an entry when dropped onto itself", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\Users" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\Users" },
      over: { id: "entry:C:\\Users" },
    });

    expect(invoke).not.toHaveBeenCalledWith("move_path", expect.anything());
  });

  it("moves an entry when dropped onto the .. up target", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.doubleClick(usersButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\Users\\todo.txt" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\Users\\todo.txt" },
      over: { id: "up:C:\\" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\Users\\todo.txt",
        destinationDir: "C:\\",
      }));
    });
  });

  it("moves an entry when dropped onto a breadcrumb folder", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.doubleClick(usersButton);

    await waitFor(() => {
      expect(typeof dndCallbacks.onDragEnd).toBe("function");
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\Users\\todo.txt" } });
    await dndCallbacks.onDragEnd?.({
      active: { id: "entry:C:\\Users\\todo.txt" },
      over: { id: "breadcrumb:C:\\" },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\Users\\todo.txt",
        destinationDir: "C:\\",
      }));
    });
  });


  it("uses breadcrumb root to return to drive selection", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const drivesCrumb = await screen.findByRole("button", { name: "Drives" });
    fireEvent.click(drivesCrumb);

    expect(await screen.findByText("Select a drive")).toBeInTheDocument();
  });

  it("hydrates expanded folder paths from persisted filesystem state", async () => {
    renderFilesystemPanel({
      tabId: "tab-1",
      paneId: "left",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        selectedPaths: [],
        expandedPaths: ["C:\\Users"],
        scrollTop: 0,
      },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_directory", {
        path: "C:\\Users",
        sortKey: "name",
        sortDescending: false,
      });
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Projects/i })).toBeInTheDocument();
    });
  });

  it("hydrates filesystem state and restores scroll per pane", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-1",
      paneId: "left",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\Users",
        selectedPaths: [
          "C:\\Users\\Projects",
          "C:\\Users\\todo.txt",
        ],
        scrollTop: 37,
      },
      onFilesystemStateChange,
    });

    const todoButton = await screen.findByRole("button", { name: /todo\.txt/i });
    const projectsButton = await screen.findByRole("button", { name: /Projects/i });
    expect(todoButton).toHaveAttribute("aria-selected", "true");
    expect(projectsButton).toHaveAttribute("aria-selected", "true");

    const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
    expect(scrollContainer.scrollTop).toBe(37);
  });

  it("persists debounced scroll updates", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-2",
      paneId: "left",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
      },
      onFilesystemStateChange,
    });

    await screen.findByRole("button", { name: /Users/i });
    const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
    scrollContainer.scrollTop = 91;
    vi.useFakeTimers();
    try {
      fireEvent.scroll(scrollContainer);
      await advanceTimersBy(520);
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenCalledWith(
        expect.objectContaining({ scrollTop: 91 }),
      );
    });
  });

  it("persists rapid scroll updates and keeps the latest scroll position", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-2",
      paneId: "left",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
      },
      onFilesystemStateChange,
    });

    await screen.findByRole("button", { name: /Users/i });
    const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
    vi.useFakeTimers();
    try {
      scrollContainer.scrollTop = 41;
      fireEvent.scroll(scrollContainer);
      await advanceTimersBy(120);

      scrollContainer.scrollTop = 89;
      fireEvent.scroll(scrollContainer);
      await advanceTimersBy(120);

      scrollContainer.scrollTop = 133;
      fireEvent.scroll(scrollContainer);
      await advanceTimersBy(520);
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenCalledWith(
        expect.objectContaining({ scrollTop: 133 }),
      );
    });
    const latestPersistedState = onFilesystemStateChange.mock.calls.at(-1)?.[0];
    expect(latestPersistedState).toEqual(expect.objectContaining({ scrollTop: 133 }));
  });

  it("window-renders only visible entries in large folders", async () => {
    const makeEntryName = (index) => `file-${String(index).padStart(4, "0")}.txt`;
    const largeEntries = Array.from({ length: 500 }, (_, index) => {
      const name = makeEntryName(index);
      return {
        name,
        path: `C:\\${name}`,
        is_dir: false,
      };
    });

    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_drives") return [{ name: "C:", path: "C:\\" }];
      if (command === "list_directory_page" && payload?.path === "C:\\") {
        const offset = payload?.offset ?? 0;
        const limit = payload?.limit ?? largeEntries.length;
        const pageEntries = largeEntries.slice(offset, offset + limit);
        return {
          entries: pageEntries,
          hasMore: offset + pageEntries.length < largeEntries.length,
          totalCount: largeEntries.length,
        };
      }
      if (command === "list_directory" && payload?.path === "C:\\") return largeEntries;
      if (command === "parent_path" && payload?.path === "C:\\") return null;
      if (
        command === "filesystem_watch_start"
        || command === "filesystem_watch_stop"
        || command === "start_external_drag"
      ) {
        return null;
      }
      if (command === "filesystem_resolve_workspace_folders") {
        const paths = payload?.paths ?? [];
        const result = {};
        paths.forEach((workspacePath) => {
          result[workspacePath] = false;
        });
        return result;
      }
      if (command === "thumbnail_resolve_batch") {
        const items = payload?.request?.items ?? [];
        return {
          results: items.map((item, index) => ({
            sourcePath: item?.sourcePath ?? "",
            bucketPx: 64,
            key: `thumb-large-${index}`,
            status: "pending",
            thumbnailPath: null,
            mime: null,
            error: null,
          })),
        };
      }
      if (command === "filesystem_transfer_conflicts")
        return [];

      throw new Error(`Unhandled invoke: ${command}`);
    });

    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    expect(await screen.findByRole("button", { name: /file-0000\.txt/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /file-04\d\d\.txt/i })).not.toBeInTheDocument();

    const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
    scrollContainer.scrollTop = 7000;
    fireEvent.scroll(scrollContainer);

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /file-03\d\d\.txt/i }).length)
        .toBeGreaterThan(0);
    });
    expect(screen.getAllByRole("button", { name: /file-\d{4}\.txt/i }).length).toBeLessThan(450);
  });

  it("gives the scroll body its positioning class, so the list windows measure their rows from it", async () => {
    renderFilesystemPanel();
    await screen.findByRole("button", { name: /C:\\/i });

    // Test CSS modules resolve any class name: this checks the class is applied, not its rule.
    expect(screen.getByTestId("filesystem-panel-scroll-container").className).toMatch(/panelScrollBody/);
  });

  it.each([
    ["details view", { viewType: "details", currentPath: "C:\\" }, /notes\.txt/, true],
    ["the drive list in details view, which has no header", { viewType: "details", currentPath: "" }, /C:\\/, false],
    ["the folder tree", { viewType: "folder-tree", currentPath: "C:\\" }, /notes\.txt/, false],
  ])("gives the scroll body the scroll padding that ends below the sticky details header only where it shows: %s", async (_, viewState, shownName, isPadded) => {
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", scrollTop: 0, ...viewState } });
    await screen.findByRole("button", { name: shownName });

    // Test CSS modules resolve any class name: this checks the class is applied, not its rule.
    const { className } = screen.getByTestId("filesystem-panel-scroll-container");
    expect(className.includes("detailsPanelBody")).toBe(isPadded);
  });

  // C:\ holds `leadingEntries`, then `count` files, file-0000.txt on, all listed in its first page.
  function mockLongListing(count, leadingEntries = []) {
    const entries = [...leadingEntries, ...Array.from({ length: count }, (_, index) => {
      const name = `file-${String(index).padStart(4, "0")}.txt`;
      return { name, path: `C:\\${name}`, is_dir: false };
    })];
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => (
      command === "list_directory_page" && payload?.path === "C:\\"
        ? { entries, hasMore: false, totalCount: entries.length }
        : baseInvoke(command, payload)
    ));
  }

  // jsdom has no layout: the scroll body around `anchor` gets a view `viewHeightPx` tall, and
  // `anchor`, where the list's rows start, sits 40 px into it (below the breadcrumbs). Setting
  // scrollTop fires no scroll event in jsdom either, so the tests fire it, as a browser would.
  function layOutList(anchor, viewHeightPx) {
    const scrollContainer = anchor.closest("[data-testid='filesystem-panel-scroll-container']");
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: viewHeightPx });
    Object.defineProperty(anchor, "offsetTop", { configurable: true, value: 40 });
    Object.defineProperty(anchor, "offsetParent", { configurable: true, value: scrollContainer });
    return scrollContainer;
  }

  // jsdom has no scrollIntoView; this one records the entry and the options of each call.
  function recordScrollIntoView() {
    const calls = [];
    HTMLElement.prototype.scrollIntoView = function scrollIntoView(options) {
      calls.push([this.dataset.contextId, options]);
    };
    onTestFinished(() => {
      delete HTMLElement.prototype.scrollIntoView;
    });
    return calls;
  }

  it.each([
    ["folder-tree", "", 40],
    // The details body's scroll padding ends where the stuck header does (30 px down here; test
    // CSS modules carry no rules, so it is set inline), which keeps the first row below the header.
    ["details", "30px", 40 - 30],
  ])("scrolls to a row outside a long list's window when Up/Down loop around in %s view, and it renders selected", async (viewType, scrollPaddingTop, firstRowScrollTop) => {
    mockLongListing(300);
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType } });
    const firstRow = await screen.findByRole("button", { name: /file-0000\.txt/ });
    // 22 px rows, 10 of them in view.
    const scrollContainer = layOutList(document.querySelector("[class*='windowingAnchor']"), 10 * 22);
    scrollContainer.style.scrollPaddingTop = scrollPaddingTop;

    fireEvent.click(firstRow);
    fireEvent.keyDown(firstRow, { key: "ArrowUp" });
    // Row 299, below the view, has no element yet: its bottom comes to the view's bottom.
    expect(screen.queryByRole("button", { name: /file-0299\.txt/ })).not.toBeInTheDocument();
    expect(scrollContainer.scrollTop).toBe(40 + 300 * 22 - 10 * 22);
    fireEvent.scroll(scrollContainer);
    const lastRow = await screen.findByRole("button", { name: /file-0299\.txt/ });
    expect(getShownSelection()).toEqual(["C:\\file-0299.txt"]);

    fireEvent.keyDown(lastRow, { key: "ArrowDown" });
    // Row 0, now above the view: its top comes to the view's top.
    expect(screen.queryByRole("button", { name: /file-0000\.txt/ })).not.toBeInTheDocument();
    expect(scrollContainer.scrollTop).toBe(firstRowScrollTop);
    fireEvent.scroll(scrollContainer);
    await waitFor(() => {
      expect(getShownSelection()).toEqual(["C:\\file-0000.txt"]);
    });
  });

  it.each([
    ["", [], 400, "file-0001.txt", "file-0399.txt"],
    // Users, open with its 3 entries as the folder tree would show it: grid view shows only the
    // top level, so they take no cells (and no rows).
    [" past a folder opened in another view", [{ name: "Users", path: "C:\\Users", is_dir: true }], 399, "file-0000.txt", "file-0398.txt"],
  ])("scrolls grid view to a row of cells outside its window when Up/Down loop around%s, and the cell renders selected", async (_, leadingEntries, fileCount, firstName, lastName) => {
    // 200 px hold 2 columns of 72 px cells: the 400 cells are 200 rows of 62 px (22 px previews).
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function getClientWidth() {
      return this.style.getPropertyValue("--grid-cols") ? 200 : 264;
    });
    mockLongListing(fileCount, leadingEntries);
    renderFilesystemPanel({
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType: "grid", expandedPaths: ["C:\\Users"] },
    });
    const firstCell = await screen.findByRole("button", { name: firstName });
    const grid = document.querySelector("[style*='--grid-cols']");
    expect(grid.style.getPropertyValue("--grid-cols")).toBe("2");
    // The rows of cells are as tall as the window counts them.
    expect(grid.style.getPropertyValue("--grid-row-height")).toBe("62px");
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_directory", expect.objectContaining({ path: "C:\\Users" }));
    });
    await flushPromises();
    const scrollContainer = layOutList(grid.firstElementChild, 10 * 62);

    // From the first row's second cell, Up goes to the second cell of the last row (199), below
    // the view.
    fireEvent.click(firstCell);
    fireEvent.keyDown(firstCell, { key: "ArrowUp" });
    expect(screen.queryByRole("button", { name: lastName })).not.toBeInTheDocument();
    expect(scrollContainer.scrollTop).toBe(40 + 200 * 62 - 10 * 62);
    fireEvent.scroll(scrollContainer);
    const lastRowCell = await screen.findByRole("button", { name: lastName });
    expect(getShownSelection()).toEqual([`C:\\${lastName}`]);

    fireEvent.keyDown(lastRowCell, { key: "ArrowDown" });
    expect(screen.queryByRole("button", { name: firstName })).not.toBeInTheDocument();
    expect(scrollContainer.scrollTop).toBe(40);
    fireEvent.scroll(scrollContainer);
    await waitFor(() => {
      expect(getShownSelection()).toEqual([`C:\\${firstName}`]);
    });
  });

  it.each([
    ["folder-tree", "[class*='windowingAnchor']", 22],
    // jsdom's panes are 0 px wide, so both grids have one column: a row (a line) of 62 px per file.
    ["grid", "[style*='--grid-cols'] > :first-child", 62],
    ["foldable-grid", "[data-testid='filesystem-foldable-grid'] > :first-child", 62],
  ])("stops plain Up/Down at the first and the last loaded entry while a long folder has pages left to load in %s view", async (viewType, anchorSelector, rowHeightPx) => {
    // C:\ holds 300 files, listed in pages of 120; the second page comes when the test lets it.
    const entries = Array.from({ length: 300 }, (_, index) => {
      const name = `file-${String(index).padStart(4, "0")}.txt`;
      return { name, path: `C:\\${name}`, is_dir: false };
    });
    const secondPage = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command !== "list_directory_page" || payload?.path !== "C:\\") return baseInvoke(command, payload);
      if (payload.offset > 0) await secondPage.promise;
      const pageEntries = entries.slice(payload.offset, payload.offset + payload.limit);
      return { entries: pageEntries, hasMore: payload.offset + pageEntries.length < entries.length, totalCount: entries.length };
    });
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType } });
    await screen.findByRole("button", { name: /file-0000\.txt/ });
    const scrollContainer = layOutList(document.querySelector(anchorSelector), 10 * rowHeightPx);
    const panel = screen.getByLabelText("Filesystem panel");

    // With nothing selected, Up takes the first entry, not the last loaded one, and from there it
    // doesn't loop around.
    fireEvent.keyDown(panel, { key: "ArrowUp" });
    expect(getShownSelection()).toEqual(["C:\\file-0000.txt"]);
    fireEvent.keyDown(panel, { key: "ArrowUp" });
    expect(getShownSelection()).toEqual(["C:\\file-0000.txt"]);
    expect(scrollContainer.scrollTop).toBe(0);

    // Scrolled to the end of the first page, the list asks for the second.
    scrollContainer.scrollTop = 40 + 110 * rowHeightPx;
    fireEvent.scroll(scrollContainer);
    const lastLoadedRow = await screen.findByRole("button", { name: /file-0119\.txt/ });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({ path: "C:\\", offset: 120 }));
    });
    fireEvent.click(lastLoadedRow);
    fireEvent.keyDown(lastLoadedRow, { key: "ArrowDown" });
    expect(getShownSelection()).toEqual(["C:\\file-0119.txt"]);

    // Once it is in, Down goes on into it.
    await act(async () => secondPage.resolve());
    await screen.findByRole("button", { name: /file-0120\.txt/ });
    fireEvent.keyDown(lastLoadedRow, { key: "ArrowDown" });
    expect(getShownSelection()).toEqual(["C:\\file-0120.txt"]);
  });

  it("keeps the keyboard with a focused long list whose Up/Down loop around, also while the pointer is over another pane", async () => {
    mockLongListing(300);
    const filesystemState = { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 };
    render(
      <PanelsDndLayer>
        <div data-pane-active="false" data-testid="pane-a">
          <FilesystemPanel tabId="tab-loop-focus" paneId="pane-a" filesystemState={filesystemState} />
        </div>
        <div data-pane-active="true" data-testid="pane-b">
          <FilesystemPanel tabId="tab-loop-focus" paneId="pane-b" filesystemState={filesystemState} />
        </div>
      </PanelsDndLayer>,
    );
    const paneA = within(screen.getByTestId("pane-a"));
    const paneB = within(screen.getByTestId("pane-b"));
    const firstRowInB = await paneB.findByRole("button", { name: /file-0000\.txt/ });
    const firstRowInA = await paneA.findByRole("button", { name: /file-0000\.txt/ });
    const scrollContainerA = layOutList(screen.getByTestId("pane-a").querySelector("[class*='windowingAnchor']"), 10 * 22);
    fireEvent.click(firstRowInB);
    fireEvent.click(firstRowInA);
    firstRowInA.focus();

    // The focus moves with the selection.
    fireEvent.keyDown(firstRowInA, { key: "ArrowDown" });
    expect(paneA.getByRole("button", { name: /file-0001\.txt/ })).toHaveFocus();
    // Up to file-0000, then around to file-0299, which has no element yet. The jump takes away
    // file-0000's row, which has the focus, and the focus goes to file-0299's row as it renders.
    fireEvent.keyDown(document.activeElement, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement, { key: "ArrowUp" });
    fireEvent.scroll(scrollContainerA);
    const lastRowInA = await paneA.findByRole("button", { name: /file-0299\.txt/ });
    expect(paneA.queryByRole("button", { name: /file-0000\.txt/ })).not.toBeInTheDocument();
    expect(lastRowInA).toHaveFocus();

    // The next key still goes to A's list, not to B under the pointer.
    fireEvent.keyDown(document.activeElement, { key: "ArrowUp" });
    const rowBeforeLastInA = paneA.getByRole("button", { name: /file-0298\.txt/ });
    expect(rowBeforeLastInA).toHaveAttribute("aria-selected", "true");
    expect(rowBeforeLastInA).toHaveFocus();
    expect(firstRowInB).toHaveAttribute("aria-selected", "true");
  });

  it("gives the focus only to the entry the last arrow key went to, not to one an earlier key left before it rendered", async () => {
    mockLongListing(300);
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 } });
    const firstRow = await screen.findByRole("button", { name: /file-0000\.txt/ });
    const scrollContainer = layOutList(document.querySelector("[class*='windowingAnchor']"), 10 * 22);
    fireEvent.click(firstRow);
    firstRow.focus();

    // Up loops around to file-0299, which has no element yet, and Down comes back to file-0000
    // before file-0299 renders.
    fireEvent.keyDown(firstRow, { key: "ArrowUp" });
    fireEvent.keyDown(firstRow, { key: "ArrowDown" });
    expect(firstRow).toHaveFocus();
    // jsdom has no scrollIntoView, so the view stays at the end, where Up's jump took it, as if
    // scrolled there: file-0299 renders, and it doesn't take the focus.
    fireEvent.scroll(scrollContainer);
    expect(await screen.findByRole("button", { name: /file-0299\.txt/ })).not.toHaveFocus();
  });

  it("leaves the focus where it is for keys that reach a pane by the pointer, so the next ones follow the pointer", async () => {
    const filesystemState = { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 };
    render(
      <PanelsDndLayer>
        <div data-pane-active="true" data-testid="pane-a">
          <FilesystemPanel tabId="tab-pointer-keys" paneId="pane-a" filesystemState={filesystemState} />
        </div>
        <div data-pane-active="false" data-testid="pane-b">
          <FilesystemPanel tabId="tab-pointer-keys" paneId="pane-b" filesystemState={filesystemState} />
        </div>
      </PanelsDndLayer>,
    );
    const paneA = within(screen.getByTestId("pane-a"));
    const paneB = within(screen.getByTestId("pane-b"));
    fireEvent.click(await paneB.findByRole("button", { name: /notes\.txt/ }));
    const usersInA = await paneA.findByRole("button", { name: /^Users/ });
    openConfirmMock.mockResolvedValue(false);

    // A click on A's empty space or scrollbar takes no focus. jsdom moves none on a click; a
    // browser focuses the clicked element when it can take focus, as focus() does.
    const scrollContainerA = screen.getByTestId("pane-a").querySelector("[data-testid='filesystem-panel-scroll-container']");
    scrollContainerA.focus();
    fireEvent.click(scrollContainerA);
    expect(document.body).toHaveFocus();

    // With nothing focused, Down goes to A under the pointer, and the focus stays where it is.
    fireEvent.keyDown(document.activeElement, { key: "ArrowDown" });
    expect(usersInA).toHaveAttribute("aria-selected", "true");
    expect(document.body).toHaveFocus();

    // So once the pointer is over B (WorkspacePanelLayout marks the pane it entered), the keys go
    // to B.
    screen.getByTestId("pane-a").dataset.paneActive = "false";
    screen.getByTestId("pane-b").dataset.paneActive = "true";
    fireEvent.keyDown(document.activeElement, { key: "ArrowDown" });
    expect(paneB.getByRole("button", { name: /draft\.md/ })).toHaveAttribute("aria-selected", "true");
    expect(usersInA).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(document.activeElement, { key: "Delete" });
    await waitFor(() => {
      expect(openConfirmMock).toHaveBeenCalledWith(expect.objectContaining({ message: "Move \"draft.md\" to the Recycle Bin?" }));
    });
  });

  it.each(["folder-tree", "details", "grid", "foldable-grid"])("leaves the rows of a short list, all rendered, to scroll into view themselves in %s view", async (viewType) => {
    const scrolledIntoView = recordScrollIntoView();
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType } });
    const usersButton = await screen.findByRole("button", { name: /^Users/ });

    fireEvent.click(usersButton);
    fireEvent.keyDown(usersButton, { key: "ArrowUp" });

    expect(getShownSelection()).toEqual(["C:\\.grayspace"]);
    expect(scrolledIntoView).toEqual([["C:\\.grayspace", { block: "nearest" }]]);
    expect(screen.getByTestId("filesystem-panel-scroll-container").scrollTop).toBe(0);
  });

  it("leaves the drive list, which is never windowed, to scroll its rows into view themselves", async () => {
    const scrolledIntoView = recordScrollIntoView();
    renderFilesystemPanel();
    await screen.findByRole("button", { name: /C:\\/ });

    fireEvent.keyDown(screen.getByLabelText("Filesystem panel"), { key: "ArrowUp" });

    expect(getShownSelection()).toEqual(["C:\\"]);
    expect(scrolledIntoView).toEqual([["C:\\", { block: "nearest" }]]);
    expect(screen.getByTestId("filesystem-panel-scroll-container").scrollTop).toBe(0);
  });

  it("imports external files dropped over the filesystem panel", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof externalDropCallback).toBe("function");
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    });

    const panel = screen.getByLabelText("Filesystem panel");
    panel.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await externalDropCallback?.({
      payload: {
        type: "drop",
        paths: ["D:\\Downloads\\clip.mp4"],
        position: { x: 100, y: 100 },
      },
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
        paths: ["D:\\Downloads\\clip.mp4"],
        destinationDir: "C:\\",
      }));
    });

    expect(await screen.findByText("clip.mp4")).toBeInTheDocument();
  });

  it("moves externally dropped files when Shift is held", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof externalDropCallback).toBe("function");
      expect(screen.getByRole("button", { name: /Users/i })).toBeInTheDocument();
    });

    const panel = screen.getByLabelText("Filesystem panel");
    panel.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const usersButton = screen.getByRole("button", { name: /Users/i });
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => usersButton);
    fireEvent.keyDown(window, { key: "Shift", shiftKey: true });
    try {
      await externalDropCallback?.({
        payload: {
          type: "drop",
          paths: ["C:\\notes.txt"],
          position: { x: 100, y: 100 },
        },
      });
    } finally {
      fireEvent.keyUp(window, { key: "Shift", shiftKey: false });
      document.elementFromPoint = originalElementFromPoint;
    }

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });
    expect(invoke).not.toHaveBeenCalledWith("import_paths", expect.objectContaining({
      paths: ["C:\\notes.txt"],
      destinationDir: "C:\\Users",
    }));
  });

  it("imports external files into a hovered folder row", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof externalDropCallback).toBe("function");
      expect(screen.getByRole("button", { name: /Users/i })).toBeInTheDocument();
    });

    const panel = screen.getByLabelText("Filesystem panel");
    panel.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const usersButton = screen.getByRole("button", { name: /Users/i });
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => usersButton);

    await externalDropCallback?.({
      payload: {
        type: "drop",
        paths: ["D:\\Downloads\\clip.mp4"],
        position: { x: 100, y: 100 },
      },
    });

    document.elementFromPoint = originalElementFromPoint;

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
        paths: ["D:\\Downloads\\clip.mp4"],
        destinationDir: "C:\\Users",
      }));
    });
  });

  it("highlights hovered folder row during external drag over", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    await waitFor(() => {
      expect(typeof externalDropCallback).toBe("function");
      expect(screen.getByRole("button", { name: /Users/i })).toBeInTheDocument();
    });

    const panel = screen.getByLabelText("Filesystem panel");
    panel.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 500,
      bottom: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const usersButton = screen.getByRole("button", { name: /Users/i });
    const originalElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn(() => usersButton);
    try {
      await externalDropCallback?.({
        payload: {
          type: "over",
          paths: [],
          position: { x: 100, y: 100 },
        },
      });

      await waitFor(() => {
        expect(usersButton.className).toMatch(/dropTarget/);
      });

      await externalDropCallback?.({
        payload: {
          type: "leave",
        },
      });

      await waitFor(() => {
        expect(usersButton.className).not.toMatch(/dropTarget/);
      });
    } finally {
      document.elementFromPoint = originalElementFromPoint;
    }
  });

  it("starts inline rename on F2 and commits on Enter", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "F2" });

    const renameInput = await screen.findByRole("textbox");
    expect(renameInput).toHaveValue("notes.txt");
    fireEvent.change(renameInput, { target: { value: "renamed.txt" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("rename_path", {
        path: "C:\\notes.txt",
        newName: "renamed.txt",
      });
    });
    expect(await screen.findByRole("button", { name: /renamed\.txt/i })).toBeInTheDocument();
  });

  it("navigates entries with ArrowUp/ArrowDown and supports Shift range selection", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const tempButton = await screen.findByRole("button", { name: /Temp/i });
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });

    fireEvent.click(usersButton);
    usersButton.focus();
    fireEvent.keyDown(usersButton, { key: "ArrowDown" });

    await waitFor(() => {
      expect(tempButton).toHaveAttribute("aria-selected", "true");
      expect(usersButton).toHaveAttribute("aria-selected", "false");
    });

    tempButton.focus();
    fireEvent.keyDown(tempButton, { key: "ArrowDown", shiftKey: true });

    await waitFor(() => {
      expect(tempButton).toHaveAttribute("aria-selected", "true");
      expect(notesButton).toHaveAttribute("aria-selected", "true");
    });

    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "ArrowUp" });

    await waitFor(() => {
      expect(tempButton).toHaveAttribute("aria-selected", "true");
      expect(notesButton).toHaveAttribute("aria-selected", "false");
    });
  });

  it.each(["folder-tree", "details", "grid"])("extends a range one more step with each Shift+ArrowUp in %s view", async (viewType) => {
    renderFilesystemPanel({
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType },
    });

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const tempButton = screen.getByRole("button", { name: /Temp/i });
    const notesButton = screen.getByRole("button", { name: /notes\.txt/i });
    const draftButton = screen.getByRole("button", { name: /draft\.md/i });

    fireEvent.click(draftButton);
    fireEvent.keyDown(draftButton, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(draftButton, { key: "ArrowUp", shiftKey: true });

    await waitFor(() => {
      expect(tempButton).toHaveAttribute("aria-selected", "true");
    });
    expect(notesButton).toHaveAttribute("aria-selected", "true");
    expect(draftButton).toHaveAttribute("aria-selected", "true");
    expect(usersButton).toHaveAttribute("aria-selected", "false");

    // draft.md stays the anchor, so Shift+ArrowDown takes the top step back.
    fireEvent.keyDown(draftButton, { key: "ArrowDown", shiftKey: true });
    await waitFor(() => {
      expect(tempButton).toHaveAttribute("aria-selected", "false");
    });
    expect(notesButton).toHaveAttribute("aria-selected", "true");
    expect(draftButton).toHaveAttribute("aria-selected", "true");
  });

  // Paths of the entries shown as selected, in list order.
  function getShownSelection() {
    return Array.from(document.querySelectorAll("[data-context-id][aria-selected='true']"))
      .map((element) => element.dataset.contextId);
  }

  it("stops a Shift+arrow range at the first and the last entry instead of looping", async () => {
    renderFilesystemPanel({
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    const tempButton = await screen.findByRole("button", { name: /Temp/i });
    const draftButton = screen.getByRole("button", { name: /draft\.md/i });

    fireEvent.click(tempButton);
    fireEvent.keyDown(tempButton, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(tempButton, { key: "ArrowUp", shiftKey: true });
    expect(getShownSelection()).toEqual(["C:\\Users", "C:\\Temp"]);

    fireEvent.click(draftButton);
    fireEvent.keyDown(draftButton, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(draftButton, { key: "ArrowDown", shiftKey: true });
    expect(getShownSelection()).toEqual(["C:\\draft.md", "C:\\.grayspace"]);
  });

  it("moves on with plain arrows from the top of a range built upwards", async () => {
    renderFilesystemPanel({
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    const draftButton = await screen.findByRole("button", { name: /draft\.md/i });

    fireEvent.click(draftButton);
    fireEvent.keyDown(draftButton, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(draftButton, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(draftButton, { key: "ArrowDown" });

    expect(getShownSelection()).toEqual(["C:\\notes.txt"]);
  });

  it("moves on with plain arrows from the item last Ctrl+clicked, even one that was deselected", async () => {
    renderFilesystemPanel({
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    const usersButton = await screen.findByRole("button", { name: /Users/i });

    fireEvent.click(screen.getByRole("button", { name: /notes\.txt/i }));
    fireEvent.click(usersButton, { ctrlKey: true });
    fireEvent.click(usersButton, { ctrlKey: true });
    fireEvent.keyDown(usersButton, { key: "ArrowDown" });

    expect(getShownSelection()).toEqual(["C:\\Temp"]);
  });

  it("moves on with plain arrows from the last shown selected item once the folder holding the focus is closed", async () => {
    renderFilesystemPanel({
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    });
    const todoButton = await screen.findByRole("button", { name: /todo\.txt/i });
    const draftButton = screen.getByRole("button", { name: /draft\.md/i });

    fireEvent.click(draftButton);
    fireEvent.click(todoButton, { ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: /Users/i }).querySelector("[data-entry-expander]"));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });
    fireEvent.keyDown(draftButton, { key: "ArrowDown" });

    expect(getShownSelection()).toEqual(["C:\\.grayspace"]);
  });

  it("selects first entry and last entry with arrows when nothing is selected", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const panel = screen.getByLabelText("Filesystem panel");
    const firstButton = await screen.findByRole("button", { name: /^Users/i });
    const configButton = await screen.findByRole("button", { name: /\.grayspace/i });

    fireEvent.keyDown(panel, { key: "ArrowDown" });
    await waitFor(() => {
      expect(firstButton).toHaveAttribute("aria-selected", "true");
    });

    const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
    fireEvent.click(scrollContainer);
    await waitFor(() => {
      expect(firstButton).toHaveAttribute("aria-selected", "false");
    });

    fireEvent.keyDown(panel, { key: "ArrowUp" });
    await waitFor(() => {
      expect(configButton).toHaveAttribute("aria-selected", "true");
    });
  });

  it("loops keyboard navigation from first to last and last to first", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const panel = screen.getByLabelText("Filesystem panel");
    const firstButton = await screen.findByRole("button", { name: /^Users/i });
    const configButton = await screen.findByRole("button", { name: /\.grayspace/i });

    fireEvent.keyDown(panel, { key: "ArrowDown" });
    await waitFor(() => {
      expect(firstButton).toHaveAttribute("aria-selected", "true");
    });

    fireEvent.keyDown(panel, { key: "ArrowUp" });
    await waitFor(() => {
      expect(configButton).toHaveAttribute("aria-selected", "true");
    });

    fireEvent.keyDown(panel, { key: "ArrowDown" });
    await waitFor(() => {
      expect(firstButton).toHaveAttribute("aria-selected", "true");
    });
  });

  it("supports arrow selection while browsing drives", async () => {
    invoke.mockImplementation(async (command) => {
      if (command === "list_drives") {
        return [
          { name: "C:", path: "C:\\" },
          { name: "D:", path: "D:\\" },
        ];
      }
      if (command === "filesystem_watch_start" || command === "filesystem_watch_stop") return null;
      if (command === "thumbnail_resolve_batch") return { results: [] };
      if (command === "filesystem_transfer_conflicts")
        return [];

      throw new Error(`Unhandled invoke: ${command}`);
    });

    renderFilesystemPanel();

    const panel = screen.getByLabelText("Filesystem panel");
    const cDriveButton = await screen.findByRole("button", { name: /C:\\/i });
    const dDriveButton = await screen.findByRole("button", { name: /D:\\/i });

    fireEvent.keyDown(panel, { key: "ArrowDown" });
    await waitFor(() => {
      expect(cDriveButton).toHaveAttribute("aria-selected", "true");
    });

    fireEvent.keyDown(panel, { key: "ArrowDown" });
    await waitFor(() => {
      expect(dDriveButton).toHaveAttribute("aria-selected", "true");
    });

    fireEvent.keyDown(panel, { key: "ArrowUp" });
    await waitFor(() => {
      expect(cDriveButton).toHaveAttribute("aria-selected", "true");
    });
  });

  it("expands and collapses the selected folder with ArrowRight and ArrowLeft", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.click(usersButton);
    usersButton.focus();
    fireEvent.keyDown(usersButton, { key: "ArrowRight" });

    expect(await screen.findByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();

    fireEvent.keyDown(usersButton, { key: "ArrowLeft" });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });
  });

  it("opens the selected file with Enter", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "Enter" });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("open_path", { path: "C:\\notes.txt" });
    });
  });

  it("opens the selected folder in place with Enter", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.click(usersButton);
    usersButton.focus();
    fireEvent.keyDown(usersButton, { key: "Enter" });

    expect(await screen.findByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
  });

  it("opens all selected files with Enter", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    const draftButton = await screen.findByRole("button", { name: /draft\.md/i });

    fireEvent.click(notesButton);
    fireEvent.click(draftButton, { ctrlKey: true });
    fireEvent.keyDown(draftButton, { key: "Enter" });

    await waitFor(() => {
      const openPathCalls = invoke.mock.calls.filter(([command]) => command === "open_path");
      const openedPaths = openPathCalls.map(([, payload]) => payload?.path);
      expect(openedPaths).toContain("C:\\notes.txt");
      expect(openedPaths).toContain("C:\\draft.md");
    });
  });

  it("renames a selected folder on F2", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.click(usersButton);
    usersButton.focus();
    fireEvent.keyDown(usersButton, { key: "F2" });

    const renameInput = await screen.findByRole("textbox");
    expect(renameInput).toHaveValue("Users");
    fireEvent.change(renameInput, { target: { value: "People" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("rename_path", {
        path: "C:\\Users",
        newName: "People",
      });
    });
    expect(await screen.findByRole("button", { name: /People/i })).toBeInTheDocument();
  });

  it("keeps renamed folders expanded and refreshes them via watcher", async () => {
    const directoryState = {
      "C:\\": [
        { name: "Users", path: "C:\\Users", is_dir: true },
      ],
      "C:\\Users": [
        { name: "todo.txt", path: "C:\\Users\\todo.txt", is_dir: false },
      ],
    };

    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_drives") return [{ name: "C:", path: "C:\\" }];
      if (command === "list_directory_page") {
        const entries = (directoryState[payload?.path] ?? []).map(entry => ({ ...entry }));
        const offset = payload?.offset ?? 0;
        const limit = payload?.limit ?? entries.length;
        const pageEntries = entries.slice(offset, offset + limit);
        return {
          entries: pageEntries,
          hasMore: offset + pageEntries.length < entries.length,
          totalCount: entries.length,
        };
      }
      if (command === "list_directory") return (directoryState[payload?.path] ?? []).map(entry => ({ ...entry }));
      if (command === "filesystem_resolve_workspace_folders") return {};
      if (command === "parent_path") {
        if (payload?.path === "C:\\") return null;
        return path.win32.dirname(payload?.path ?? "");
      }
      if (command === "filesystem_watch_start" || command === "filesystem_watch_stop") return null;
      if (command === "thumbnail_resolve_batch") return { results: [] };
      if (command === "rename_path") {
        const sourcePath = payload?.path ?? "";
        const nextName = payload?.newName ?? "";
        const parentPath = path.win32.dirname(sourcePath);
        const sourceEntries = directoryState[parentPath] ?? [];
        const sourceEntry = sourceEntries.find(entry => entry.path === sourcePath);
        if (!sourceEntry) throw new Error("Missing source entry");

        const renamedPath = path.win32.join(parentPath, nextName);
        const remapPath = (candidatePath) => {
          if (candidatePath === sourcePath) return renamedPath;
          if (sourceEntry.is_dir && candidatePath.startsWith(`${sourcePath}\\`))
            return `${renamedPath}${candidatePath.slice(sourcePath.length)}`;
          return candidatePath;
        };
        const nextDirectoryState = {};
        Object.entries(directoryState).forEach(([directoryPath, directoryEntries]) => {
          const remappedDirectoryPath = remapPath(directoryPath);
          nextDirectoryState[remappedDirectoryPath] = directoryEntries.map((entry) => {
            const remappedEntryPath = remapPath(entry.path);
            if (remappedEntryPath === entry.path) return entry;
            return {
              ...entry,
              name: entry.path === sourcePath ? nextName : entry.name,
              path: remappedEntryPath,
            };
          });
        });
        Object.keys(directoryState).forEach((key) => {
          delete directoryState[key];
        });
        Object.assign(directoryState, nextDirectoryState);

        return {
          path: renamedPath,
          name: nextName,
          requestedName: nextName,
          adjusted: false,
        };
      }
      if (command === "filesystem_transfer_conflicts")
        return [];

      throw new Error(`Unhandled invoke: ${command}`);
    });

    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    fireEvent.click(usersButton);
    usersButton.focus();
    fireEvent.keyDown(usersButton, { key: "F2" });
    const renameInput = await screen.findByRole("textbox");
    fireEvent.change(renameInput, { target: { value: "People" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /People/i })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    const peopleWatchStartCall = [...invoke.mock.calls]
      .reverse()
      .find(([command, args]) => (
        command === "filesystem_watch_start" && args?.path === "C:\\People"
      ));
    const peopleWatchId = peopleWatchStartCall?.[1]?.watchId;
    expect(typeof peopleWatchId).toBe("string");

    directoryState["C:\\People"].push({
      name: "later.txt",
      path: "C:\\People\\later.txt",
      is_dir: false,
    });

    vi.useFakeTimers();
    try {
      await filesystemWatchCallback?.({
        payload: {
          watchId: peopleWatchId,
          changedPath: "C:\\People\\later.txt",
        },
      });
      await advanceTimersBy(160);
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /later\.txt/i })).toBeInTheDocument();
    });
  });

  it("starts rename from app command events", async () => {
    renderFilesystemPanel({
      paneId: "pane-event",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.renameSelected",
        context: {
          targetPaneId: "pane-event",
        },
        },
      }));
    });

    expect(await screen.findByRole("textbox")).toHaveValue("notes.txt");
  });

  it("focuses breadcrumb input from app command events", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-focus-breadcrumb",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    expect(await screen.findByRole("navigation", { name: "Current path" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Current folder path" })).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.focusBreadcrumbInput",
          context: {
            targetPaneId: "pane-event-focus-breadcrumb",
          },
        },
      }));
    });

    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    expect(pathInput).toHaveFocus();
  });

  it("navigates backward and forward from filesystem app command events", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-history-navigation",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.doubleClick(usersButton);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.navigateBack",
          context: {
            targetPaneId: "pane-event-history-navigation",
          },
        },
      }));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.navigateForward",
          context: {
            targetPaneId: "pane-event-history-navigation",
          },
        },
      }));
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });
  });

  it("navigates backward and forward from header history buttons", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const historyBackButton = await screen.findByRole("button", {
      name: "Go back in folder history",
    });
    const historyForwardButton = screen.getByRole("button", {
      name: "Go forward in folder history",
    });
    expect(historyBackButton).toBeEnabled();
    expect(historyForwardButton).toBeDisabled();

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.doubleClick(usersButton);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    });

    fireEvent.click(historyBackButton);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });
    expect(historyForwardButton).toBeEnabled();

    fireEvent.click(historyBackButton);
    await waitFor(() => {
      expect(screen.getByText("Select a drive")).toBeInTheDocument();
    });

    fireEvent.click(historyForwardButton);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    });
  });

  it("creates a new text file from app command events and starts rename", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-create-text",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.createTextFile",
        context: {
          targetPaneId: "pane-event-create-text",
        },
        },
      }));
    });

    expect(await screen.findByRole("textbox")).toHaveValue("untitled.txt");
  });

  it("creates a new folder from app command events and starts rename", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-create-folder",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.createFolder",
        context: {
          targetPaneId: "pane-event-create-folder",
        },
        },
      }));
    });

    expect(await screen.findByRole("textbox")).toHaveValue("New folder");
  });

  it("creates a sibling when a file is selected", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-create-sibling",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.createFolder",
        context: {
          targetPaneId: "pane-event-create-sibling",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_folder", {
        parentDir: "C:\\",
        name: "New folder",
      });
    });
  });

  it("creates a child when a folder is selected", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-create-child",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.click(usersButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.createTextFile",
        context: {
          targetPaneId: "pane-event-create-child",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_text_file", {
        parentDir: "C:\\Users",
        name: "untitled.txt",
      });
    });
  });

  it("creates a child in a selected folder whose name ends in a space, under its path as listed", async () => {
    // A name other programs can make, which Windows lists as it is.
    const spacedPath = "C:\\Report ";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (payload?.path === spacedPath) {
        if (command === "list_directory") return [];
        if (command === "list_directory_page") return { entries: [], hasMore: false, totalCount: 0 };
      }
      if (command === "create_folder" && payload.parentDir === spacedPath) {
        return { path: `${spacedPath}\\New folder`, name: "New folder", requestedName: "New folder", adjusted: false };
      }
      const result = await baseInvoke(command, payload);
      if (command !== "list_directory_page" || payload.path !== "C:\\") return result;
      const spacedFolder = { name: "Report ", path: spacedPath, is_dir: true };
      return { ...result, entries: [...result.entries, spacedFolder], totalCount: result.totalCount + 1 };
    });
    renderFilesystemPanel({
      paneId: "pane-event-create-spaced",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });

    fireEvent.click(await screen.findByRole("button", { name: /Report/ }));
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: { commandId: "filesystem.createFolder", context: { targetPaneId: "pane-event-create-spaced" } },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_folder", { parentDir: spacedPath, name: "New folder" });
    });
  });

  it("uses the first selected entry when creating with multi-selection", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-create-multi",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    const todoButton = await screen.findByRole("button", { name: /todo\.txt/i });
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(todoButton);
    fireEvent.click(notesButton, { ctrlKey: true });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.createFolder",
        context: {
          targetPaneId: "pane-event-create-multi",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_folder", {
        parentDir: "C:\\Users",
        name: "New folder",
      });
    });
  });

  it("creates in current root from filesystem panel context menu", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-create-panel-context",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.click(usersButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.createTextFile",
        context: {
          source: "context-menu",
          targetPaneId: "pane-event-create-panel-context",
          targetType: "panel",
          targetPanelType: "Filesystem",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_text_file", {
        parentDir: "C:\\",
        name: "untitled.txt",
      });
    });
  });

  it("creates inside clicked folder from folder context menu", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-create-folder-context",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.createFolder",
        context: {
          source: "context-menu",
          targetPaneId: "pane-event-create-folder-context",
          targetType: "folder",
          targetScope: "tree-entry",
          targetPath: "C:\\Users",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_folder", {
        parentDir: "C:\\Users",
        name: "New folder",
      });
    });
  });

  it("opens a closed folder only once the folder created in it exists, so the rename box shows", async () => {
    const createFolderGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "create_folder") await createFolderGate.promise;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-create-in-closed-folder",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);
    await screen.findByRole("button", { name: /Users/i });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.createFolder",
          context: {
            source: "context-menu",
            targetPaneId: "pane-create-in-closed-folder",
            targetType: "folder",
            targetScope: "tree-entry",
            targetPath: "C:\\Users",
          },
        },
      }));
    });
    await flushPromises();
    expect(invoke).not.toHaveBeenCalledWith("list_directory", expect.objectContaining({ path: "C:\\Users" }));

    await act(async () => {
      createFolderGate.resolve();
    });

    expect(await screen.findByRole("textbox")).toHaveValue("New folder");
    expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
  });

  it("keeps a folder opened by hand during a create in it open, and lists it again for the rename box", async () => {
    const createFolderGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "create_folder") await createFolderGate.promise;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-open-during-create",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    const usersButton = await screen.findByRole("button", { name: /Users/i });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.createFolder",
          context: {
            source: "context-menu",
            targetPaneId: "pane-open-during-create",
            targetType: "folder",
            targetScope: "tree-entry",
            targetPath: "C:\\Users",
          },
        },
      }));
    });
    await flushPromises();
    // Listed before the new folder exists.
    fireEvent.click(usersButton.querySelector("[data-entry-expander]"));
    await screen.findByRole("button", { name: /todo\.txt/i });

    await act(async () => {
      createFolderGate.resolve();
    });

    expect(await screen.findByRole("textbox")).toHaveValue("New folder");
    expect(screen.getByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
  });

  it("leaves a folder closed if the pane moved elsewhere while something was created in it", async () => {
    const createFolderGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "create_folder") await createFolderGate.promise;
      return baseInvoke(command, payload);
    });
    // No tabId: C:\ holds .grayspace, and with a tab Temp would open in a new tab instead.
    renderFilesystemPanel({
      paneId: "pane-leave-during-create",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /Users/i });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.createFolder",
          context: {
            source: "context-menu",
            targetPaneId: "pane-leave-during-create",
            targetType: "folder",
            targetScope: "tree-entry",
            targetPath: "C:\\Users",
          },
        },
      }));
    });
    await flushPromises();
    fireEvent.doubleClick(screen.getByRole("button", { name: /Temp/i }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Users/i })).not.toBeInTheDocument();
    });
    await act(async () => {
      createFolderGate.resolve();
    });
    await flushPromises();

    expect(invoke).not.toHaveBeenCalledWith("list_directory", expect.objectContaining({ path: "C:\\Users" }));
  });

  it("lists a folder in the current sort after a create in it, even if the sort changed meanwhile", async () => {
    const createFolderGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "create_folder") await createFolderGate.promise;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-sort-during-create",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    });
    // Listed once, then closed: cached, so the create re-lists it.
    const usersButton = await screen.findByRole("button", { name: /Users/i });
    await screen.findByRole("button", { name: /todo\.txt/i });
    fireEvent.click(usersButton.querySelector("[data-entry-expander]"));

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.createFolder",
          context: {
            source: "context-menu",
            targetPaneId: "pane-sort-during-create",
            targetType: "folder",
            targetScope: "tree-entry",
            targetPath: "C:\\Users",
          },
        },
      }));
    });
    await flushPromises();
    dispatchFilesystemCommand("filesystem.sort.reverse", "pane-sort-during-create");
    await flushPromises();
    await act(async () => {
      createFolderGate.resolve();
    });
    await screen.findByRole("textbox");

    const usersListings = invoke.mock.calls.filter(([command, args]) => command === "list_directory" && args.path === "C:\\Users");
    expect(usersListings.at(-1)[1]).toEqual(expect.objectContaining({ sortDescending: true }));
  });

  it("opens a selected folder in a new tab from app command events", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-open-folder",
      tabId: "tab-1",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const tempFolderButton = await screen.findByRole("button", { name: /Temp/i });
    fireEvent.click(tempFolderButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.openSelectedFolderInNewTab",
        context: {
          targetPaneId: "pane-event-open-folder",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_folder_from_tab", {
        payload: {
          tabId: "tab-1",
          path: "C:\\Temp",
        },
      });
    });
  });

  it("copies selected entries and pastes them into the current folder from app command events", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-copy-paste",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.copy",
        context: {
          targetPaneId: "pane-event-copy-paste",
        },
        },
      }));
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.paste",
        context: {
          targetPaneId: "pane-event-copy-paste",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
        paths: ["C:\\notes.txt"],
        destinationDir: "C:\\",
      }));
    });
    await flushPromises();
  });

  it("pastes into the selected folder when one is selected", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-copy-paste-selected-folder",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.copy",
        context: {
          targetPaneId: "pane-event-copy-paste-selected-folder",
        },
        },
      }));
    });

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    fireEvent.click(usersButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.paste",
        context: {
          targetPaneId: "pane-event-copy-paste-selected-folder",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
        paths: ["C:\\notes.txt"],
        destinationDir: "C:\\Users",
      }));
    });
  });

  it("pastes next to the selected file when no folder is selected", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-copy-paste-selected-file-neighbor",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.copy",
        context: {
          targetPaneId: "pane-event-copy-paste-selected-file-neighbor",
        },
        },
      }));
    });

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const usersExpander = usersButton.querySelector("[data-entry-expander]");
    expect(usersExpander).toBeTruthy();
    fireEvent.click(usersExpander);

    const todoButton = await screen.findByRole("button", { name: /todo\.txt/i });
    fireEvent.click(todoButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.paste",
        context: {
          targetPaneId: "pane-event-copy-paste-selected-file-neighbor",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
        paths: ["C:\\notes.txt"],
        destinationDir: "C:\\Users",
      }));
    });
  });

  it("uses context selection for copy commands", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-copy-context-selection",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.copy",
        context: {
          source: "context-menu",
          targetPaneId: "pane-event-copy-context-selection",
          targetType: "file",
          targetScope: "tree-entry",
          selectedPaths: ["C:\\draft.md"],
        },
        },
      }));
    });

    await act(async () => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.paste",
        context: {
          targetPaneId: "pane-event-copy-context-selection",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
        paths: ["C:\\draft.md"],
        destinationDir: "C:\\",
      }));
    });
    await flushPromises();
  });

  it("copies only the shown items once the folder holding a selected item is closed", async () => {
    renderFilesystemPanel({
      paneId: "pane-copy-closed-folder",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    });
    fireEvent.click(await screen.findByRole("button", { name: /todo\.txt/i }));
    fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: /Users/i }).querySelector("[data-entry-expander]"));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });

    // App sends Ctrl+C with the pane's saved selection, which closing a folder leaves as it is.
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.copy",
          context: {
            source: "shortcut",
            targetPaneId: "pane-copy-closed-folder",
            selectedPaths: ["C:\\Users\\todo.txt", "C:\\draft.md"],
          },
        },
      }));
    });

    expect(invoke).toHaveBeenCalledWith("filesystem_clipboard_set", { paths: ["C:\\draft.md"], mode: "copy" });
  });

  it("cuts selected entries, pastes into folder context target, and clears the cut once the move is queued, so a second paste queues nothing", async () => {
    const moveGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "move_path") await moveGate.promise;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      tabId: "tab-event-cut-paste",
      paneId: "pane-event-cut-paste",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.cut",
        context: {
          targetPaneId: "pane-event-cut-paste",
        },
        },
      }));
    });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.paste",
        context: {
          source: "context-menu",
          targetPaneId: "pane-event-cut-paste",
          targetType: "folder",
          targetScope: "tree-entry",
          targetPath: "C:\\Users",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
        source: "C:\\notes.txt",
        destinationDir: "C:\\Users",
      }));
    });

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.paste",
        context: {
          source: "context-menu",
          targetPaneId: "pane-event-cut-paste",
          targetType: "folder",
          targetScope: "tree-entry",
          targetPath: "C:\\Users",
        },
        },
      }));
    });
    await flushPromises();

    // The first move still runs: the cut went when it was queued, not when it is done.
    expect(getTabOperations("tab-event-cut-paste")).toMatchObject({
      running: { label: 'Moving "notes.txt" to "Users"' },
      queued: [],
    });
    await act(async () => {
      moveGate.resolve();
    });
    await waitFor(() => {
      expect(hasFilesystemOperations("tab-event-cut-paste")).toBe(false);
    });
    const moveCalls = invoke.mock.calls.filter(([command, args]) => (
      command === "move_path"
      && args?.source === "C:\\notes.txt"
      && args?.destinationDir === "C:\\Users"
    ));
    expect(moveCalls).toHaveLength(1);
  });

  it("selects the right-clicked entry when it is outside current selection", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const usersButton = await screen.findByRole("button", { name: /Users/i });
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });

    fireEvent.click(usersButton);
    fireEvent.contextMenu(notesButton);

    await waitFor(() => {
      expect(notesButton).toHaveAttribute("aria-selected", "true");
      expect(usersButton).toHaveAttribute("aria-selected", "false");
    });
  });

  it("clears selection when right-clicking empty panel space", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
    fireEvent.click(notesButton);

    await waitFor(() => {
      expect(notesButton).toHaveAttribute("aria-selected", "true");
    });

    fireEvent.contextMenu(scrollContainer);

    await waitFor(() => {
      expect(notesButton).toHaveAttribute("aria-selected", "false");
    });
  });

  it("clears selection on left-click empty space but keeps it on middle-click", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
    fireEvent.click(notesButton);
    fireEvent.click(scrollContainer, { button: 1 });

    await waitFor(() => {
      expect(notesButton).toHaveAttribute("aria-selected", "true");
    });

    fireEvent.click(scrollContainer);

    await waitFor(() => {
      expect(notesButton).toHaveAttribute("aria-selected", "false");
    });
  });

  it("cancels inline rename on Escape", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "F2" });

    const renameInput = await screen.findByRole("textbox");
    fireEvent.change(renameInput, { target: { value: "renamed.txt" } });
    fireEvent.keyDown(renameInput, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    });
    expect(invoke).not.toHaveBeenCalledWith("rename_path", expect.objectContaining({
      path: "C:\\notes.txt",
      newName: "renamed.txt",
    }));
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
  });

  it("treats empty blur rename as a no-op", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "F2" });

    const renameInput = await screen.findByRole("textbox");
    fireEvent.change(renameInput, { target: { value: "   " } });
    fireEvent.blur(renameInput);

    await waitFor(() => {
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    });
    expect(invoke).not.toHaveBeenCalledWith("rename_path", expect.objectContaining({
      path: "C:\\notes.txt",
    }));
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
  });

  it("undos and redos a rename with ctrl+z and ctrl+y", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "F2" });

    const renameInput = await screen.findByRole("textbox");
    fireEvent.change(renameInput, { target: { value: "renamed.txt" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    const renamedButton = await screen.findByRole("button", { name: /renamed\.txt/i });
    fireEvent.click(renamedButton);
    renamedButton.focus();
    fireEvent.keyDown(renamedButton, { key: "z", ctrlKey: true });

    const restoredButton = await screen.findByRole("button", { name: /notes\.txt/i });
    expect(restoredButton).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("rename_groups", {
      groups: [[{ path: "C:\\renamed.txt", newName: "notes.txt" }]],
      jobId: null,
      replay: true,
    });

    fireEvent.click(restoredButton);
    restoredButton.focus();
    fireEvent.keyDown(restoredButton, { key: "y", ctrlKey: true });
    expect(await screen.findByRole("button", { name: /renamed\.txt/i })).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("rename_groups", {
      groups: [[{ path: "C:\\notes.txt", newName: "renamed.txt" }]],
      jobId: null,
      replay: true,
    });
  });

  it("opens confirmation and deletes selected entries on Delete key", async () => {
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    fireEvent.keyDown(notesButton, { key: "Delete" });

    await waitFor(() => {
      expect(openConfirmMock).toHaveBeenCalledWith(expect.objectContaining({
        title: "Delete selected items?",
        confirmLabel: "Delete",
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("delete_paths", {
        paths: ["C:\\notes.txt"],
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
    });
  });

  it("deletes selected entries from app command events", async () => {
    renderFilesystemPanel({
      paneId: "pane-event-delete",
    });

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
        commandId: "filesystem.deleteSelected",
        context: {
          targetPaneId: "pane-event-delete",
        },
        },
      }));
    });

    await waitFor(() => {
      expect(openConfirmMock).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("delete_paths", {
        paths: ["C:\\notes.txt"],
      });
    });
  });

  it("does not delete when Delete confirmation is cancelled", async () => {
    openConfirmMock.mockResolvedValue(false);
    renderFilesystemPanel();

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);

    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    fireEvent.keyDown(notesButton, { key: "Delete" });

    await waitFor(() => {
      expect(openConfirmMock).toHaveBeenCalled();
    });
    expect(invoke).not.toHaveBeenCalledWith("delete_paths", expect.anything());
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
  });

  it("sizes grid thumbnails to fill their cells, and the rows to fit them, but keeps small icons at their size", async () => {
    let gridWidthPx = 600;
    // Only the grid itself reports this width; the panel around it is wider by its paddings.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function getClientWidth() {
      return this.style.getPropertyValue("--grid-cols") ? gridWidthPx : gridWidthPx + 64;
    });
    function getLatestThumbnailSizeHint() {
      const latestCall = invoke.mock.calls.findLast(([command]) => command === "thumbnail_resolve_batch");
      return latestCall?.[1]?.request?.items?.[0]?.sizeHintPx;
    }
    const filesystemState = {
      currentDrive: "C:\\",
      currentPath: "C:\\Users",
      scrollTop: 0,
      viewType: "grid",
      thumbnailSizePx: 128,
    };
    const { unmount } = renderFilesystemPanel({ filesystemState });
    await screen.findByRole("button", { name: /todo\.txt/i });

    // 600 px minus 8 px padding each side holds 4 cells of at least 138 px (128 + padding and
    // border) with 8 px gaps; they share the rest and are 140 px wide.
    const grid = document.querySelector("[style*='--grid-cols']");
    expect(grid.style.getPropertyValue("--grid-cols")).toBe("4");
    expect(grid.style.getPropertyValue("--grid-preview-size")).toBe("130px");
    // The rows are as tall as the list window counts them: the preview, the name and the gap.
    expect(grid.style.getPropertyValue("--grid-row-height")).toBe("170px");
    await waitFor(() => {
      expect(getLatestThumbnailSizeHint()).toBe(256);
    });
    unmount();

    // 7 cells of exactly 64 + 10 px: the previews are 64 px, yet still use the larger cached size,
    // as they do at any other width, so a resize doesn't swap cached sizes back and forth.
    gridWidthPx = 7 * 74 + 6 * 8 + 16;
    invoke.mockClear();
    const { unmount: unmountExactFit } = renderFilesystemPanel({
      filesystemState: { ...filesystemState, thumbnailSizePx: 64 },
    });
    await screen.findByRole("button", { name: /todo\.txt/i });
    expect(document.querySelector("[style*='--grid-cols']").style.getPropertyValue("--grid-preview-size")).toBe("64px");
    await waitFor(() => {
      expect(getLatestThumbnailSizeHint()).toBe(256);
    });
    unmountExactFit();

    // From 192 px up, previews can pass 256 px, so the 512 px cache is used.
    gridWidthPx = 600;
    invoke.mockClear();
    const { unmount: unmountLarge } = renderFilesystemPanel({
      filesystemState: { ...filesystemState, thumbnailSizePx: 192 },
    });
    await screen.findByRole("button", { name: /todo\.txt/i });
    await waitFor(() => {
      expect(getLatestThumbnailSizeHint()).toBe(512);
    });
    unmountLarge();

    renderFilesystemPanel({ filesystemState: { ...filesystemState, thumbnailSizePx: 48 } });
    await screen.findByRole("button", { name: /todo\.txt/i });
    expect(document.querySelector("[style*='--grid-cols']").style.getPropertyValue("--grid-preview-size")).toBe("48px");
  });

  it("lets grid cells be dragged and folders in the grid take drops", async () => {
    renderFilesystemPanel({
      tabId: "tab-grid",
      paneId: "pane-grid",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\Users",
        scrollTop: 0,
        viewType: "grid",
      },
    });

    const todoCell = await screen.findByRole("button", { name: /todo\.txt/i });
    const projectsCell = screen.getByRole("button", { name: /Projects/ });
    expect(screen.queryByText("Folder")).not.toBeInTheDocument();
    expect(todoCell).toHaveAttribute("data-drop-destination-path", "C:\\Users");
    expect(projectsCell).toHaveAttribute("data-drop-destination-path", "C:\\Users\\Projects");
    expect(useDraggable).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        kind: "filesystem-entry",
        sourcePath: "C:\\Users\\todo.txt",
        sourcePaneId: "pane-grid",
        dragPaths: ["C:\\Users\\todo.txt"],
      }),
    }));
    expect(useDroppable).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kind: "entry", path: "C:\\Users\\Projects", paneId: "pane-grid" }),
    }));
  });

  it("middle-clicks grid cells like list rows", async () => {
    const onTabSelectedFilesChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-1",
      onTabSelectedFilesChange,
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
        viewType: "grid",
      },
    });

    const fileCell = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.mouseDown(fileCell, { button: 1 });
    fireEvent.mouseUp(fileCell, { button: 1 });
    expect(onTabSelectedFilesChange).toHaveBeenLastCalledWith(expect.objectContaining({
      selectedPaths: ["C:\\notes.txt"],
      previewOpenMode: "pinned",
    }));

    const folderCell = screen.getByRole("button", { name: /Temp/i });
    fireEvent.mouseDown(folderCell, { button: 1 });
    fireEvent.mouseUp(folderCell, { button: 1 });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("workspace_open_folder_from_tab", {
        payload: { tabId: "tab-1", path: "C:\\Temp" },
      });
    });
  });

  it("selects and deletes only the cells grid view shows, not what open folders hold", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-grid-range",
      paneId: "pane-grid-range",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
      onFilesystemStateChange,
    });
    await screen.findByRole("button", { name: /todo\.txt/i });
    dispatchFilesystemCommand("filesystem.view.grid", "pane-grid-range");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Users" }));
    fireEvent.click(screen.getByRole("button", { name: "draft.md" }), { shiftKey: true });
    const shownRange = ["C:\\Users", "C:\\Temp", "C:\\notes.txt", "C:\\draft.md"];
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedPaths: shownRange,
      }));
    });

    dispatchFilesystemCommand("filesystem.deleteSelected", "pane-grid-range");
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("delete_paths", { paths: shownRange });
    });
    expect(openConfirmMock).toHaveBeenCalledWith(expect.objectContaining({
      message: "Move 4 selected items to the Recycle Bin?",
    }));
  });

  it("drops the rename of an item created in a grid folder cell once the pane leaves the folder", async () => {
    renderFilesystemPanel({
      paneId: "pane-grid-create",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType: "grid" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Users" }));
    dispatchFilesystemCommand("filesystem.createFolder", "pane-grid-create");
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_folder", { parentDir: "C:\\Users", name: "New folder" });
    });
    await flushPromises();
    // C:\Users\New folder is no cell here, so its rename waits.
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    fireEvent.doubleClick(screen.getByRole("button", { name: "Temp" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Users" })).not.toBeInTheDocument();
    });
    dispatchFilesystemCommand("filesystem.navigateBack", "pane-grid-create");
    fireEvent.doubleClick(await screen.findByRole("button", { name: "Users" }));
    await screen.findByRole("button", { name: "todo.txt" });
    await flushPromises();

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("still renames an item created in a grid folder cell when the pane goes straight into that folder", async () => {
    renderFilesystemPanel({
      paneId: "pane-grid-create-enter",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType: "grid" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Users" }));
    dispatchFilesystemCommand("filesystem.createFolder", "pane-grid-create-enter");
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_folder", { parentDir: "C:\\Users", name: "New folder" });
    });
    await flushPromises();

    fireEvent.doubleClick(screen.getByRole("button", { name: "Users" }));

    expect(await screen.findByRole("textbox")).toHaveValue("New folder");
  });

  it("marks workspace folders among the cells grid view shows, not the rows the folder tree would", async () => {
    const usersEntries = Array.from({ length: 12 }, (_, index) => ({
      name: `user-${index}`,
      path: `C:\\Users\\user-${index}`,
      is_dir: true,
    }));
    const rootEntries = [
      { name: "Users", path: "C:\\Users", is_dir: true },
      { name: "Workspace", path: "C:\\Workspace", is_dir: true },
      ...Array.from({ length: 200 }, (_, index) => ({
        name: `file-${index}.txt`,
        path: `C:\\file-${index}.txt`,
        is_dir: false,
      })),
    ];
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\") {
        const entries = rootEntries.slice(payload.offset, payload.offset + payload.limit);
        const hasMore = payload.offset + entries.length < rootEntries.length;
        return { entries, hasMore, totalCount: rootEntries.length };
      }
      if (command === "list_directory" && payload?.path === "C:\\Users") return usersEntries;
      if (command === "filesystem_resolve_workspace_folders")
        return Object.fromEntries(payload.paths.map((path) => [path, path === "C:\\Workspace"]));
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-grid-workspace",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    });
    // The rows of the opened Users push Workspace out of the long list's rendered window.
    await screen.findByRole("button", { name: /user-0/i });
    expect(screen.queryByRole("button", { name: /Workspace/i })).not.toBeInTheDocument();

    dispatchFilesystemCommand("filesystem.view.grid", "pane-grid-workspace");

    const workspaceCell = await screen.findByRole("button", { name: "Workspace" });
    await waitFor(() => {
      expect(workspaceCell.className).toMatch(/cellConfig/);
    });
  });

  it("shows sortable detail columns and re-lists the folder when a column header is clicked", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-details",
      paneId: "pane-details",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\Users",
        scrollTop: 0,
        viewType: "details",
      },
      onFilesystemStateChange,
    });

    const todoButton = await screen.findByRole("button", { name: /todo\.txt/i });
    expect(within(todoButton).getByText("TXT file")).toBeInTheDocument();
    const header = screen.getByTestId("filesystem-details-header");
    expect(within(header).getByRole("button", { name: /Name/ })).toHaveTextContent("▴");

    fireEvent.click(within(header).getByRole("button", { name: /Size/ }));

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({
        path: "C:\\Users",
        sortKey: "size",
        sortDescending: true,
        refresh: false,
      }));
    });
    expect(invoke).toHaveBeenCalledWith("workspace_folder_view_styles_set", {
      path: "C:\\Users",
      style: {
        viewType: "details",
        thumbnailSizePx: 22,
        sortKey: "size",
        sortDescending: true,
      },
    });
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        sortKey: "size",
        sortDescending: true,
      }));
    });
  });

  it("sorts from the command palette without leaving the current view", async () => {
    renderFilesystemPanel({
      tabId: "tab-sort-command",
      paneId: "pane-sort-command",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\Users",
        scrollTop: 0,
      },
    });

    await screen.findByRole("button", { name: /todo\.txt/i });
    expect(screen.queryByTestId("filesystem-details-header")).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.sort.modified",
          context: { targetPaneId: "pane-sort-command" },
        },
      }));
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({
        path: "C:\\Users",
        sortKey: "modified",
        sortDescending: true,
      }));
    });
  });

  function dispatchFilesystemCommand(commandId, paneId) {
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: { commandId, context: { targetPaneId: paneId } },
      }));
    });
  }

  it("keeps a selection inside an opened folder when the current folder is listed again", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-nested-selection",
      paneId: "pane-nested-selection",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
      onFilesystemStateChange,
    });
    fireEvent.click(await screen.findByRole("button", { name: /todo\.txt/i }));
    fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedPaths: ["C:\\Users\\todo.txt", "C:\\draft.md"],
      }));
    });

    // Another program deletes draft.md, then reversing the sort lists C:\ again.
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      const result = await baseInvoke(command, payload);
      if (command !== "list_directory_page" || payload?.path !== "C:\\") return result;
      const entries = result.entries.filter((entry) => entry.name !== "draft.md");
      return { ...result, entries, totalCount: entries.length };
    });
    dispatchFilesystemCommand("filesystem.sort.reverse", "pane-nested-selection");

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /draft\.md/i })).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedPaths: ["C:\\Users\\todo.txt"],
      }));
    });
    expect(screen.getByRole("button", { name: /todo\.txt/i })).toHaveAttribute("aria-selected", "true");
  });

  it("filters the current folder by name and restores it on Escape", async () => {
    renderFilesystemPanel({
      tabId: "tab-filter",
      paneId: "pane-filter",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.filterCurrentFolder", "pane-filter");
    const filterInput = await screen.findByRole("searchbox", { name: "Filter current folder" });
    expect(filterInput).toHaveFocus();

    fireEvent.change(filterInput, { target: { value: "NOTES" } });

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /draft\.md/i })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({
      path: "C:\\",
      filter: "NOTES",
      refresh: false,
    }));

    fireEvent.keyDown(filterInput, { key: "Escape" });

    expect(screen.queryByRole("searchbox", { name: "Filter current folder" })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /draft\.md/i })).toBeInTheDocument();
  });

  it("selects the first match on Enter and says when nothing matches", async () => {
    renderFilesystemPanel({
      tabId: "tab-filter-enter",
      paneId: "pane-filter-enter",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.filterCurrentFolder", "pane-filter-enter");
    const filterInput = await screen.findByRole("searchbox", { name: "Filter current folder" });

    fireEvent.change(filterInput, { target: { value: "draft" } });
    const draftButton = await waitFor(() => {
      expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
      return screen.getByRole("button", { name: /draft\.md/i });
    });
    fireEvent.keyDown(filterInput, { key: "Enter" });
    expect(draftButton).toHaveAttribute("aria-selected", "true");

    fireEvent.change(filterInput, { target: { value: "zzz" } });
    expect(await screen.findByText('No items match "zzz".')).toBeInTheDocument();
  });

  it("clears the filter when navigating to another folder", async () => {
    renderFilesystemPanel({
      paneId: "pane-filter-nav",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.filterCurrentFolder", "pane-filter-nav");
    fireEvent.change(
      await screen.findByRole("searchbox", { name: "Filter current folder" }),
      { target: { value: "temp" } },
    );
    const tempButton = await waitFor(() => {
      expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
      return screen.getByRole("button", { name: /Temp/i });
    });

    fireEvent.doubleClick(tempButton);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({
        path: "C:\\Temp",
        filter: "",
      }));
    });
    expect(screen.queryByRole("searchbox", { name: "Filter current folder" })).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith("list_directory_page", expect.objectContaining({
      path: "C:\\Temp",
      filter: "temp",
    }));
  });

  it("searches subfolders in the pane and returns to the folder listing on Escape", async () => {
    renderFilesystemPanel({
      paneId: "pane-search",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.searchCurrentSubtree", "pane-search");
    const searchInput = await screen.findByRole("searchbox", {
      name: "Search current folder and subfolders",
    });
    fireEvent.change(searchInput, { target: { value: "todo" } });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("filesystem_search_start", expect.objectContaining({
        root: "C:\\",
        query: "todo",
      }));
    });
    const [, { searchId }] = invoke.mock.calls.findLast(([command]) => command === "filesystem_search_start");
    await filesystemSearchCallback({
      payload: {
        searchId,
        entries: [{ name: "todo.txt", path: "C:\\Users\\todo.txt", is_dir: false }],
        done: true,
        truncated: false,
      },
    });

    const resultButton = await screen.findByRole("button", { name: /todo\.txt/i });
    expect(within(resultButton).getByText("Users")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent('1 result for "todo"');
    expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();

    fireEvent.keyDown(searchInput, { key: "Escape" });

    expect(await screen.findByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
  });

  it("carries typed text over when switching from filter to search", async () => {
    renderFilesystemPanel({
      paneId: "pane-filter-to-search",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.filterCurrentFolder", "pane-filter-to-search");
    const filterInput = await screen.findByRole("searchbox", { name: "Filter current folder" });
    fireEvent.change(filterInput, { target: { value: "todo" } });
    fireEvent.keyDown(filterInput, { key: "f", ctrlKey: true, shiftKey: true });

    const searchInput = await screen.findByRole("searchbox", {
      name: "Search current folder and subfolders",
    });
    expect(searchInput).toHaveValue("todo");
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("filesystem_search_start", expect.objectContaining({
        query: "todo",
      }));
    });
  });

  it("notes skipped folders when a search finds nothing and shows a refused regex in the status line", async () => {
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "filesystem_search_start" && payload.options.useRegex) throw "Invalid regex: unclosed group";
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-search-status",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.searchCurrentSubtree", "pane-search-status");
    const searchInput = await screen.findByRole("searchbox", {
      name: "Search current folder and subfolders",
    });
    fireEvent.change(searchInput, { target: { value: "zzz" } });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("filesystem_search_start", expect.objectContaining({
        query: "zzz",
        options: expect.objectContaining({ useRegex: false, skipFolderNames: expect.arrayContaining(["node_modules"]) }),
      }));
    });
    const [, { searchId }] = invoke.mock.calls.findLast(([command]) => command === "filesystem_search_start");
    await filesystemSearchCallback({ payload: { searchId, entries: [], done: true, truncated: false } });
    expect(screen.getByRole("status")).toHaveTextContent(
      'No results for "zzz" in this folder or its subfolders (skipped folders not searched).',
    );

    fireEvent.change(searchInput, { target: { value: "a(" } });
    fireEvent.click(screen.getByRole("button", { name: "Use regular expression" }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Invalid regex: unclosed group");
    });
  });

  it("restores search options from the pane state and saves changes to them", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-search-options",
      paneId: "pane-search-options",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
        searchOptions: { useRegex: true, skipFolders: false, skipFolderNames: ["dist"], skipCacheDirTagged: true },
      },
      onFilesystemStateChange,
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.searchCurrentSubtree", "pane-search-options");
    const searchInput = await screen.findByRole("searchbox", {
      name: "Search current folder and subfolders",
    });
    const regexToggle = screen.getByRole("button", { name: "Use regular expression" });
    expect(regexToggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(searchInput, { target: { value: "^notes" } });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("filesystem_search_start", expect.objectContaining({
        query: "^notes",
        options: { useRegex: true, skipFolderNames: [], skipCacheDirTagged: true, skipHidden: false },
      }));
    });

    fireEvent.click(regexToggle);

    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        searchOptions: { useRegex: false, skipFolders: false, skipFolderNames: ["dist"], skipCacheDirTagged: true },
      }));
    });
    await waitFor(() => {
      const [, lastStart] = invoke.mock.calls.findLast(([command]) => command === "filesystem_search_start");
      expect(lastStart).toEqual(expect.objectContaining({
        query: "^notes",
        options: { useRegex: false, skipFolderNames: [], skipCacheDirTagged: true, skipHidden: false },
      }));
    });
  });

  it("saves default search options as null, so untouched panes keep no copy of the defaults", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-default-search-options",
      paneId: "pane-default-search-options",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      onFilesystemStateChange,
    });
    fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedPaths: ["C:\\notes.txt"],
        searchOptions: null,
      }));
    });

    dispatchFilesystemCommand("filesystem.searchCurrentSubtree", "pane-default-search-options");
    const regexToggle = await screen.findByRole("button", { name: "Use regular expression" });
    fireEvent.click(regexToggle);
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        searchOptions: expect.objectContaining({ useRegex: true }),
      }));
    });

    fireEvent.click(regexToggle);
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ searchOptions: null }));
    });
  });

  it("leaves Enter and arrow keys on header controls and in the search options to those controls", async () => {
    renderFilesystemPanel({
      paneId: "pane-header-keys",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    const tempButton = await screen.findByRole("button", { name: /Temp/i });
    fireEvent.click(tempButton);
    expect(tempButton).toHaveAttribute("aria-selected", "true");

    const sizeToggle = screen.getByRole("button", { name: /Toggle icon and thumbnail size/ });
    fireEvent.keyDown(sizeToggle, { key: "Enter" });
    fireEvent.keyDown(sizeToggle, { key: "ArrowDown" });

    dispatchFilesystemCommand("filesystem.searchCurrentSubtree", "pane-header-keys");
    await screen.findByRole("searchbox", { name: "Search current folder and subfolders" });
    fireEvent.click(screen.getByRole("button", { name: "Search options" }));
    const optionsPanel = screen.getByRole("group", { name: "Search options" });
    fireEvent.keyDown(optionsPanel, { key: "Enter" });
    fireEvent.keyDown(optionsPanel, { key: "ArrowDown" });
    await flushPromises();

    expect(invoke).not.toHaveBeenCalledWith("list_directory_page", expect.objectContaining({ path: "C:\\Temp" }));
    expect(tempButton).toHaveAttribute("aria-selected", "true");
  });

  it("does not let Enter on one pane's header open the selection of the pane under the pointer", async () => {
    render(
      <PanelsDndLayer>
        <div data-pane-active="false" data-testid="pane-a">
          <FilesystemPanel tabId="tab-header-keys" paneId="pane-a" />
        </div>
        <div data-pane-active="true" data-testid="pane-b">
          <FilesystemPanel tabId="tab-header-keys" paneId="pane-b" />
        </div>
      </PanelsDndLayer>,
    );
    const paneA = within(screen.getByTestId("pane-a"));
    const paneB = within(screen.getByTestId("pane-b"));
    fireEvent.doubleClick(await paneB.findByRole("button", { name: /C:\\/i }));
    fireEvent.click(await paneB.findByRole("button", { name: /Users/i }));

    const callsBefore = invoke.mock.calls.length;

    fireEvent.keyDown(paneA.getByRole("button", { name: /Toggle icon and thumbnail size/ }), { key: "Enter" });
    await flushPromises();

    const openCalls = invoke.mock.calls.slice(callsBefore)
      .map(([command]) => command)
      .filter((command) => command.startsWith("workspace_open") || command === "list_directory_page");
    expect(openCalls).toEqual([]);
  });

  it("leaves keys the focused list does nothing with to that list, not to the pane under the pointer", async () => {
    const filesystemState = { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 };
    render(
      <PanelsDndLayer>
        <div data-pane-active="false" data-testid="pane-a">
          <FilesystemPanel tabId="tab-list-keys" paneId="pane-a" filesystemState={filesystemState} />
        </div>
        <div data-pane-active="true" data-testid="pane-b">
          <FilesystemPanel tabId="tab-list-keys" paneId="pane-b" filesystemState={filesystemState} />
        </div>
      </PanelsDndLayer>,
    );
    const paneA = within(screen.getByTestId("pane-a"));
    const paneB = within(screen.getByTestId("pane-b"));
    const usersInB = await paneB.findByRole("button", { name: /Users/i });
    fireEvent.click(usersInB);
    const notesInA = await paneA.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesInA);
    notesInA.focus();
    const callsBefore = invoke.mock.calls.length;

    // Right on a file, then Delete and Enter with nothing selected, do nothing in A.
    fireEvent.keyDown(notesInA, { key: "ArrowRight" });
    fireEvent.click(notesInA, { ctrlKey: true });
    fireEvent.keyDown(notesInA, { key: "Delete" });
    fireEvent.keyDown(notesInA, { key: "Enter" });
    await flushPromises();

    expect(openConfirmMock).not.toHaveBeenCalled();
    const listingAndOpenCalls = invoke.mock.calls.slice(callsBefore)
      .map(([command]) => command)
      .filter((command) => command.startsWith("list_directory") || command.startsWith("workspace_open"));
    expect(listingAndOpenCalls).toEqual([]);
    expect(usersInB).toHaveAttribute("aria-selected", "true");

    // With nothing focused, keys go to the pane under the pointer.
    notesInA.blur();
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(paneB.getByRole("button", { name: /Temp/i })).toHaveAttribute("aria-selected", "true");
  });

  // Pane A at C:\ and pane B, under the pointer, at C:\Users.
  function renderPanesWithPointerOverB(tabId) {
    render(
      <PanelsDndLayer>
        <div data-pane-active="false" data-testid="pane-a">
          <FilesystemPanel
            tabId={tabId}
            paneId="pane-a"
            filesystemState={{ currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 }}
          />
        </div>
        <div data-pane-active="true" data-testid="pane-b">
          <FilesystemPanel
            tabId={tabId}
            paneId="pane-b"
            filesystemState={{ currentDrive: "C:\\", currentPath: "C:\\Users", scrollTop: 0 }}
          />
        </div>
      </PanelsDndLayer>,
    );
    return { paneA: within(screen.getByTestId("pane-a")), paneB: within(screen.getByTestId("pane-b")) };
  }

  async function commitRename(pane, newName) {
    const renameInput = await pane.findByRole("textbox");
    fireEvent.change(renameInput, { target: { value: newName } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => {
      expect(pane.queryByRole("textbox")).not.toBeInTheDocument();
    });
  }

  // The rename steps undo and redo replayed from the call at `fromCallIndex`.
  function getUndoAndRedoRenames(fromCallIndex) {
    return invoke.mock.calls.slice(fromCallIndex)
      .filter(([command, payload]) => command === "rename_groups" && payload.replay)
      .flatMap(([, payload]) => payload.groups.flat().map((step) => `${step.path} -> ${step.newName}`));
  }

  it("renames, undoes and redoes in the pane under the pointer, also while another pane's list has focus", async () => {
    const { paneA, paneB } = renderPanesWithPointerOverB("tab-shortcut-keys");
    // Each pane gets a rename to undo: B from F2 on its list, A from the menu.
    const todoInB = await paneB.findByRole("button", { name: /todo\.txt/i });
    fireEvent.click(todoInB);
    todoInB.focus();
    fireEvent.keyDown(todoInB, { key: "F2" });
    await commitRename(paneB, "todo2.txt");
    fireEvent.click(await paneA.findByRole("button", { name: /notes\.txt/i }));
    dispatchFilesystemCommand("filesystem.renameSelected", "pane-a");
    await commitRename(paneA, "renamed.txt");
    // A's list has focus, on a file selected there, which F2 would rename.
    const renamedInA = await paneA.findByRole("button", { name: /renamed\.txt/i });
    fireEvent.click(renamedInA);
    renamedInA.focus();
    const callsBefore = invoke.mock.calls.length;

    fireEvent.keyDown(renamedInA, { key: "z", ctrlKey: true });
    expect(await paneB.findByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    fireEvent.keyDown(renamedInA, { key: "y", ctrlKey: true });
    expect(await paneB.findByRole("button", { name: /todo2\.txt/i })).toBeInTheDocument();
    fireEvent.click(paneB.getByRole("button", { name: /Projects/i }));
    renamedInA.focus();
    fireEvent.keyDown(renamedInA, { key: "F2" });

    expect(await paneB.findByRole("textbox")).toHaveValue("Projects");
    expect(paneA.queryByRole("textbox")).not.toBeInTheDocument();
    expect(getUndoAndRedoRenames(callsBefore)).toEqual([
      "C:\\Users\\todo2.txt -> todo.txt",
      "C:\\Users\\todo.txt -> todo2.txt",
    ]);

    // With nothing focused, the keys go there as well.
    fireEvent.keyDown(paneB.getByRole("textbox"), { key: "Escape" });
    act(() => document.activeElement.blur());
    fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
    expect(await paneB.findByRole("button", { name: /todo\.txt/i })).toBeInTheDocument();
    expect(getUndoAndRedoRenames(callsBefore).at(-1)).toBe("C:\\Users\\todo2.txt -> todo.txt");
    expect(paneA.getByRole("button", { name: /renamed\.txt/i })).toBeInTheDocument();
  });

  // As App's shortcut listener does: F2, Ctrl+Z and Ctrl+Y (or Ctrl+Shift+Z) go to the active pane,
  // the one under the pointer.
  function sendShortcutToPaneB(event) {
    const commandId = [COMMAND_IDS.FILESYSTEM_RENAME_SELECTED, COMMAND_IDS.FILESYSTEM_UNDO, COMMAND_IDS.FILESYSTEM_REDO]
      .find((id) => isCommandShortcutMatch(id, event));
    if (event.defaultPrevented || !commandId) return;
    event.preventDefault();
    executeCommand(commandId, { context: { source: "shortcut", activePaneId: "pane-b" } });
  }

  it.each(["before", "after"])("acts on F2, Ctrl+Z and Ctrl+Y once, in the pane under the pointer, with the app's shortcut listener %s the panes' own", async (appListenerTurn) => {
    // The window runs its listeners in the order they were added. The panes add theirs again
    // whenever what they act on changes, so to run after them the app's is added again before
    // each key.
    const pressKey = (element, keyOptions) => {
      if (appListenerTurn === "after") {
        window.removeEventListener("keydown", sendShortcutToPaneB);
        window.addEventListener("keydown", sendShortcutToPaneB);
      }
      fireEvent.keyDown(element, keyOptions);
    };
    const renameCommandPaneIds = [];
    const recordRenameCommand = ({ detail: { commandId, context } }) => {
      if (commandId !== COMMAND_IDS.FILESYSTEM_RENAME_SELECTED) return;
      renameCommandPaneIds.push(context.targetPaneId || context.activePaneId);
    };
    if (appListenerTurn === "before") window.addEventListener("keydown", sendShortcutToPaneB);
    window.addEventListener(APP_COMMAND_EVENT, recordRenameCommand);
    try {
      const { paneA, paneB } = renderPanesWithPointerOverB("tab-app-shortcuts");
      // Two renames in B: a key acting twice would undo or redo both.
      for (const [name, newName] of [[/todo\.txt/i, "todo2.txt"], [/Projects/i, "Projects2"]]) {
        const button = await paneB.findByRole("button", { name });
        fireEvent.click(button);
        button.focus();
        pressKey(button, { key: "F2" });
        await commitRename(paneB, newName);
      }
      const notesInA = await paneA.findByRole("button", { name: /notes\.txt/i });
      fireEvent.click(notesInA);
      notesInA.focus();
      const callsBefore = invoke.mock.calls.length;

      const expectedRenames = [];
      for (const [keyOptions, rename] of [
        [{ key: "z", ctrlKey: true }, "C:\\Users\\Projects2 -> Projects"],
        [{ key: "z", ctrlKey: true }, "C:\\Users\\todo2.txt -> todo.txt"],
        [{ key: "y", ctrlKey: true }, "C:\\Users\\todo.txt -> todo2.txt"],
        [{ key: "z", ctrlKey: true, shiftKey: true }, "C:\\Users\\Projects -> Projects2"],
      ]) {
        pressKey(notesInA, keyOptions);
        expectedRenames.push(rename);
        // The rename first, then the tab done with it: a key pressed while an undo still runs is
        // ignored, so the next one must wait.
        await waitFor(() => {
          expect(getUndoAndRedoRenames(callsBefore)).toEqual(expectedRenames);
        });
        await waitFor(() => {
          expect(hasFilesystemOperations("tab-app-shortcuts")).toBe(false);
        });
      }

      renameCommandPaneIds.length = 0;
      fireEvent.click(paneB.getByRole("button", { name: /todo2\.txt/i }));
      notesInA.focus();
      pressKey(notesInA, { key: "F2" });
      expect(await paneB.findByRole("textbox")).toHaveValue("todo2.txt");
      expect(paneA.queryByRole("textbox")).not.toBeInTheDocument();
      expect(renameCommandPaneIds).toEqual(["pane-b"]);
    } finally {
      window.removeEventListener("keydown", sendShortcutToPaneB);
      window.removeEventListener(APP_COMMAND_EVENT, recordRenameCommand);
    }
  });

  it("leaves F2, Ctrl+Z and Ctrl+Y in a rename box, the filter box and the path editor to that field", async () => {
    renderFilesystemPanel({
      paneId: "pane-field-keys",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    // A rename first, so the pane has something Ctrl+Z would undo.
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "F2" });
    const notesRenameInput = await screen.findByRole("textbox");
    fireEvent.change(notesRenameInput, { target: { value: "renamed.txt" } });
    fireEvent.keyDown(notesRenameInput, { key: "Enter" });
    await screen.findByRole("button", { name: /renamed\.txt/i });
    const callsBefore = invoke.mock.calls.length;
    const pressShortcutKeys = (field) => {
      [{ key: "z", ctrlKey: true }, { key: "y", ctrlKey: true }, { key: "F2" }].forEach((keyOptions) => {
        const event = createEvent.keyDown(field, keyOptions);
        fireEvent(field, event);
        expect(event.defaultPrevented).toBe(false);
      });
    };

    const draftButton = screen.getByRole("button", { name: /draft\.md/i });
    fireEvent.click(draftButton);
    draftButton.focus();
    fireEvent.keyDown(draftButton, { key: "F2" });
    const renameInput = await screen.findByRole("textbox");
    pressShortcutKeys(renameInput);
    await flushPromises();
    expect(screen.getByRole("textbox")).toBe(renameInput);
    fireEvent.keyDown(renameInput, { key: "Escape" });

    dispatchFilesystemCommand("filesystem.filterCurrentFolder", "pane-field-keys");
    pressShortcutKeys(await screen.findByRole("searchbox", { name: "Filter current folder" }));
    await flushPromises();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

    dispatchFilesystemCommand("filesystem.focusBreadcrumbInput", "pane-field-keys");
    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    pressShortcutKeys(pathInput);
    await flushPromises();
    expect(screen.getByRole("textbox")).toBe(pathInput);

    expect(getUndoAndRedoRenames(callsBefore)).toEqual([]);
  });

  it("starts one rename for a held F2", async () => {
    renderFilesystemPanel({
      paneId: "pane-held-f2",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "F2" });
    const renameInput = await screen.findByRole("textbox");

    // F2 is still down when a click on draft.md ends the rename (its box loses focus), and the
    // key goes on repeating there.
    fireEvent.blur(renameInput);
    await waitFor(() => {
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    });
    const draftButton = screen.getByRole("button", { name: /draft\.md/i });
    fireEvent.click(draftButton);
    draftButton.focus();
    fireEvent.keyDown(draftButton, { key: "F2", repeat: true });
    await flushPromises();

    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  async function renameWithF2(name, newName) {
    const button = await screen.findByRole("button", { name });
    fireEvent.click(button);
    button.focus();
    fireEvent.keyDown(button, { key: "F2" });
    await commitRename(screen, newName);
  }

  it("keeps the listing on screen when the backend refuses an inline rename, and says why in a toast", async () => {
    const reason = "The name cannot end with a dot or a space.";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "rename_path" && payload.newName === "foo.") throw reason;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 } });

    await renameWithF2(/notes\.txt/i, "foo.");

    expect(pushNotificationMock).toHaveBeenCalledWith({ title: "Rename failed", message: reason, tone: "error" });
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: /draft\.md/i })).toBeInTheDocument();
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it.each([
    ["filesystem.createFolder", "create_folder", "Create folder failed"],
    ["filesystem.createTextFile", "create_text_file", "Create file failed"],
  ])("keeps the listing on screen when the backend refuses %s, and says why in a toast", async (commandId, command, title) => {
    const reason = "Access is denied. (os error 5)";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (calledCommand, payload) => {
      if (calledCommand === command) throw reason;
      return baseInvoke(calledCommand, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-create-refused",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand(commandId, "pane-create-refused");
    await waitFor(() => {
      expect(pushNotificationMock).toHaveBeenCalledWith({ title, message: reason, tone: "error" });
    });
    // The error would show in the render after the toast.
    await flushPromises();

    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it.each(["folder-tree", "details", "grid", "foldable-grid"])("shows a listed folder's rows under an error: %s", async (viewType) => {
    // A watch that failed stands for any error raised over a listed folder. Hidden, its rows would still take
    // keys: Up, Up and Enter would open draft.md unseen.
    const reason = "The folder can't be watched.";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "filesystem_watch_start" && payload?.path === "C:\\") throw reason;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: `pane-rows-under-error-${viewType}`,
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType },
    });
    await screen.findByText(reason);

    expect(await screen.findByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
  });

  it("drops an error about the folder once New lists it again, and shows the rename box", async () => {
    // A refresh that failed stands for any error about a listed folder.
    const reason = "The device is not ready. (os error 21)";
    let isRootReadable = true;
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\" && !isRootReadable) throw reason;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-create-after-error",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    await screen.findByRole("button", { name: /notes\.txt/i });
    isRootReadable = false;
    const rootWatchId = invoke.mock.calls.findLast(([command, payload]) => (
      command === "filesystem_watch_start" && payload?.path === "C:\\"
    ))?.[1]?.watchId;
    await filesystemWatchCallback({ payload: { watchId: rootWatchId, changedPath: "C:\\notes.txt" } });
    await screen.findByText(reason);
    isRootReadable = true;

    dispatchFilesystemCommand("filesystem.createFolder", "pane-create-after-error");

    expect(await screen.findByRole("textbox")).toHaveValue("New folder");
    expect(screen.queryByText(reason)).not.toBeInTheDocument();
  });

  it("runs New in a folder that failed to load, even after an arrow key, and keeps its error while New runs and after it fails", async () => {
    const listingReason = "Access is denied. (os error 5)";
    const createReason = "The device is not ready. (os error 21)";
    const createFolderGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") throw listingReason;
      if (command === "create_folder") {
        await createFolderGate.promise;
        throw createReason;
      }
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-create-in-failed-folder",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    fireEvent.doubleClick(await screen.findByRole("button", { name: /Temp/i }));
    await screen.findByText(listingReason);

    // The arrow finds no row to select, so New doesn't go into a folder of C:\.
    fireEvent.keyDown(screen.getByLabelText("Filesystem panel"), { key: "ArrowDown" });
    dispatchFilesystemCommand("filesystem.createFolder", "pane-create-in-failed-folder");
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("create_folder", { parentDir: "C:\\Temp", name: "New folder" });
    });
    expect(screen.getByText(listingReason)).toBeInTheDocument();

    await act(async () => {
      createFolderGate.resolve();
    });
    await waitFor(() => {
      expect(pushNotificationMock).toHaveBeenCalledWith({
        title: "Create folder failed",
        message: createReason,
        tone: "error",
      });
    });
    await flushPromises();

    expect(screen.getByText(listingReason)).toBeInTheDocument();
    expect(screen.queryByText(createReason)).not.toBeInTheDocument();
  });

  it("leaves keys nothing to act on in a folder that failed to load", async () => {
    const listingReason = "Access is denied. (os error 5)";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") throw listingReason;
      return baseInvoke(command, payload);
    });
    const onTabSelectedFilesChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-keys-in-failed-folder",
      // C:\ holds a .grayspace: in a tab outside its workspace, Temp would open in a new tab.
      tabWorkspaceRoot: "C:\\",
      paneId: "pane-keys-in-failed-folder",
      onTabSelectedFilesChange,
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    fireEvent.doubleClick(await screen.findByRole("button", { name: /Temp/i }));
    await screen.findByText(listingReason);
    await flushPromises();
    const callsBefore = invoke.mock.calls.length;

    // Two of C:\'s rows would be selected, so F2 (sent as App's shortcut sends it) would open bulk rename on
    // them, Delete would recycle them and Enter would open one.
    const panel = screen.getByLabelText("Filesystem panel");
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    fireEvent.keyDown(panel, { key: "ArrowDown", shiftKey: true });
    dispatchFilesystemCommand("filesystem.renameSelected", "pane-keys-in-failed-folder");
    fireEvent.keyDown(panel, { key: "Delete" });
    fireEvent.keyDown(panel, { key: "Enter" });
    await flushPromises();

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(openConfirmMock).not.toHaveBeenCalled();
    expect(invoke.mock.calls.slice(callsBefore).map(([command]) => command)).toEqual([]);
    expect(onTabSelectedFilesChange.mock.calls.flatMap(([selection]) => selection.selectedPaths)).toEqual([]);
  });

  it("leaves keys nothing to act on while a folder loads, and nothing selected once it has", async () => {
    const tempListing = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") {
        await tempListing.promise;
        return { entries: [{ name: "log.txt", path: "C:\\Temp\\log.txt", is_dir: false }], hasMore: false, totalCount: 1 };
      }
      return baseInvoke(command, payload);
    });
    const onTabSelectedFilesChange = vi.fn();
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-keys-while-loading",
      // C:\ holds a .grayspace: in a tab outside its workspace, Temp would open in a new tab.
      tabWorkspaceRoot: "C:\\",
      paneId: "pane-keys-while-loading",
      onTabSelectedFilesChange,
      onFilesystemStateChange,
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    fireEvent.doubleClick(await screen.findByRole("button", { name: /Temp/i }));
    await screen.findByText("Loading folder contents...");

    // Up twice from nothing selected would land on C:\'s draft.md, and Enter would open it.
    const panel = screen.getByLabelText("Filesystem panel");
    fireEvent.keyDown(panel, { key: "ArrowUp" });
    fireEvent.keyDown(panel, { key: "ArrowUp" });
    fireEvent.keyDown(panel, { key: "Enter" });
    await act(async () => {
      tempListing.resolve();
    });
    await screen.findByRole("button", { name: /log\.txt/i });

    expect(invoke).not.toHaveBeenCalledWith("open_path", expect.anything());
    expect(onTabSelectedFilesChange.mock.calls.flatMap(([selection]) => selection.selectedPaths)).toEqual([]);
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        currentPath: "C:\\Temp",
        selectedPaths: [],
      }));
    });
  });

  it("lets a click on the current crumb join the folder's listing still on its way", async () => {
    const tempListing = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") {
        await tempListing.promise;
        return { entries: [{ name: "log.txt", path: "C:\\Temp\\log.txt", is_dir: false }], hasMore: false, totalCount: 1 };
      }
      return baseInvoke(command, payload);
    });
    const tempListings = () => invoke.mock.calls
      .filter(([command, payload]) => command === "list_directory_page" && payload?.path === "C:\\Temp");
    renderFilesystemPanel({
      paneId: "pane-join-listing",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    fireEvent.doubleClick(await screen.findByRole("button", { name: /Temp/i }));
    await screen.findByText("Loading folder contents...");

    // As the second click of a double-click on a crumb would, or a click while a slow folder lists.
    fireEvent.click(within(screen.getByRole("navigation", { name: "Current path" })).getByRole("button", { name: "Temp" }));
    await act(async () => {
      tempListing.resolve();
    });

    expect(await screen.findByRole("button", { name: /log\.txt/i })).toBeInTheDocument();
    expect(tempListings()).toHaveLength(1);
  });

  it("never shows the previous folder's rows under the next folder's path, with none of its listings on their way", async () => {
    const tempListing = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") {
        await tempListing.promise;
        return { entries: [{ name: "log.txt", path: "C:\\Temp\\log.txt", is_dir: false }], hasMore: false, totalCount: 1 };
      }
      return baseInvoke(command, payload);
    });
    // Looked at in every commit: navigating renders the new path before the listing even starts.
    const commits = [];
    const recordCommit = () => {
      const contextIdsOf = (boundary) => Array.from(document.querySelectorAll(`[data-contextmenu-boundary="${boundary}"]`))
        .map((element) => element.dataset.contextId);
      commits.push({ crumbs: contextIdsOf("breadcrumb"), rows: contextIdsOf("filesystem-entry") });
    };
    render(
      <PanelsDndLayer>
        <Profiler id="pane-no-stale-commit" onRender={recordCommit}>
          <FilesystemPanel
            paneId="pane-no-stale-commit"
            filesystemState={{ currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 }}
          />
        </Profiler>
      </PanelsDndLayer>,
    );
    fireEvent.doubleClick(await screen.findByRole("button", { name: /Temp/i }));
    await screen.findByText("Loading folder contents...");
    await act(async () => {
      tempListing.resolve();
    });
    await screen.findByRole("button", { name: /log\.txt/i });

    const commitsInTemp = commits.filter(({ crumbs }) => crumbs.includes("C:\\Temp"));
    expect(commitsInTemp.length).toBeGreaterThan(0);
    expect(commitsInTemp.filter(({ rows }) => rows.includes("C:\\notes.txt"))).toEqual([]);
  });

  it("lists a folder that failed to load again from its crumb", async () => {
    const listingReason = "Access is denied. (os error 5)";
    let isTempReadable = false;
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") {
        if (!isTempReadable) throw listingReason;
        return { entries: [{ name: "log.txt", path: "C:\\Temp\\log.txt", is_dir: false }], hasMore: false, totalCount: 1 };
      }
      return baseInvoke(command, payload);
    });
    const tempListings = () => invoke.mock.calls
      .filter(([command, payload]) => command === "list_directory_page" && payload?.path === "C:\\Temp");
    renderFilesystemPanel({
      paneId: "pane-relist-failed-folder",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
    });
    fireEvent.doubleClick(await screen.findByRole("button", { name: /Temp/i }));
    await screen.findByText(listingReason);
    const clickCurrentCrumb = () => fireEvent.click(
      within(screen.getByRole("navigation", { name: "Current path" })).getByRole("button", { name: "Temp" }),
    );

    // Still unreadable: the error comes back.
    clickCurrentCrumb();
    await waitFor(() => expect(tempListings()).toHaveLength(2));
    await screen.findByText(listingReason);

    isTempReadable = true;
    clickCurrentCrumb();
    await screen.findByRole("button", { name: /log\.txt/i });
    expect(screen.queryByText(listingReason)).not.toBeInTheDocument();
    expect(tempListings()).toHaveLength(3);
  });

  it("lists the folder on screen again from its crumb", async () => {
    renderFilesystemPanel({
      paneId: "pane-relist-current-folder",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\Users", scrollTop: 0 },
    });
    fireEvent.click(await screen.findByRole("button", { name: /todo\.txt/i }));
    const usersListings = () => invoke.mock.calls
      .filter(([command, payload]) => command === "list_directory_page" && payload?.path === "C:\\Users");
    expect(usersListings()).toHaveLength(1);

    fireEvent.click(within(screen.getByRole("navigation", { name: "Current path" })).getByRole("button", { name: "Users" }));

    expect(await screen.findByRole("button", { name: /todo\.txt/i })).toHaveAttribute("aria-selected", "false");
    expect(usersListings()).toHaveLength(2);
  });

  it("shows only the error, not that no items match, for a filter typed in a folder that failed to load", async () => {
    const listingReason = "Access is denied. (os error 5)";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") throw listingReason;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-filter-in-failed-folder",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\Temp", scrollTop: 0 },
    });
    await screen.findByText(listingReason);

    dispatchFilesystemCommand("filesystem.filterCurrentFolder", "pane-filter-in-failed-folder");
    fireEvent.change(await screen.findByRole("searchbox", { name: "Filter current folder" }), {
      target: { value: "log" },
    });
    await flushPromises();

    expect(screen.getByText(listingReason)).toBeInTheDocument();
    expect(screen.queryByText(/No items match/)).not.toBeInTheDocument();
  });

  it("shows search results under the error of a folder that failed to load, not hidden behind it", async () => {
    // A drive that wasn't ready a moment ago, say: the search finds what the listing couldn't.
    const listingReason = "The device is not ready. (os error 21)";
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "list_directory_page" && payload?.path === "C:\\Temp") throw listingReason;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      paneId: "pane-search-in-failed-folder",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\Temp", scrollTop: 0 },
    });
    await screen.findByText(listingReason);

    await showSearchResults("pane-search-in-failed-folder", "setup", [
      { name: "setup.exe", path: "C:\\Temp\\setup.exe", is_dir: false },
    ]);

    // Hidden, the result would still take keys: Down and Enter would run it unseen.
    expect(await screen.findByRole("button", { name: /setup\.exe/i })).toBeInTheDocument();
    expect(screen.getByText(listingReason)).toBeInTheDocument();
  });

  it("leaves a name that starts or ends in a space as it is when it is not edited, and renames it by its path as listed", async () => {
    // Names other programs can make, which Windows lists as they are.
    const spacedEntries = [
      { name: "Report ", path: "C:\\Report ", is_dir: false },
      { name: " leading.txt", path: "C:\\ leading.txt", is_dir: false },
    ];
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "rename_path") {
        return { path: `C:\\${payload.newName}`, name: payload.newName, requestedName: payload.newName, adjusted: false };
      }
      const result = await baseInvoke(command, payload);
      if (command !== "list_directory_page" || payload.path !== "C:\\") return result;
      return { ...result, entries: [...result.entries, ...spacedEntries], totalCount: result.totalCount + 2 };
    });
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 } });

    for (const name of [/Report/, /leading\.txt/]) {
      for (const leaveBox of [(input) => fireEvent.keyDown(input, { key: "Enter" }), fireEvent.blur]) {
        const button = await screen.findByRole("button", { name });
        fireEvent.click(button);
        button.focus();
        fireEvent.keyDown(button, { key: "F2" });
        leaveBox(await screen.findByRole("textbox"));
        await waitFor(() => {
          expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
        });
      }
    }
    expect(invoke).not.toHaveBeenCalledWith("rename_path", expect.anything());

    await renameWithF2(/Report/, "Final");

    expect(invoke).toHaveBeenCalledWith("rename_path", { path: "C:\\Report ", newName: "Final" });
  });

  it("keeps a renamed item selected under its new name once the folder is listed again, tells the tab of it, and ranges from it", async () => {
    const onTabSelectedFilesChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-rename-selection",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      onTabSelectedFilesChange,
    });

    await renameWithF2(/notes\.txt/i, "renamed.txt");

    expect(getShownSelection()).toEqual(["C:\\renamed.txt"]);
    // With its kind, so the preview follows the file.
    expect(onTabSelectedFilesChange).toHaveBeenLastCalledWith({
      selectedPaths: ["C:\\renamed.txt"],
      selectedEntryKinds: { "C:\\renamed.txt": "file" },
      previewOpenMode: "ephemeral",
    });
    // It is the anchor of a Shift+click range.
    fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { shiftKey: true });
    expect(getShownSelection()).toEqual(["C:\\renamed.txt", "C:\\draft.md"]);
  });

  it("keeps a folder opened inside a renamed folder open, with its items' paths in their own case", async () => {
    // Projects holds Plan.md, wherever Projects is.
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => (
      command === "list_directory" && payload.path.endsWith("\\Projects")
        ? [{ name: "Plan.md", path: `${payload.path}\\Plan.md`, is_dir: false }]
        : baseInvoke(command, payload)
    ));
    renderFilesystemPanel({
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
        expandedPaths: ["C:\\Users", "C:\\Users\\Projects"],
      },
    });
    await screen.findByRole("button", { name: /Plan\.md/i });

    await renameWithF2(/Users/i, "People");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Projects/i })).toHaveAttribute("data-context-id", "C:\\People\\Projects");
    });
    expect(screen.getByRole("button", { name: /Plan\.md/i }))
      .toHaveAttribute("data-context-id", "C:\\People\\Projects\\Plan.md");
  });

  it("keeps a folder open through a rename that changes only its case", async () => {
    renderFilesystemPanel({
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    });
    await screen.findByRole("button", { name: /todo\.txt/i });

    await renameWithF2(/Users/i, "USERS");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /USERS/ })).toHaveAttribute("data-context-id", "C:\\USERS");
    });
    expect(screen.getByRole("button", { name: /todo\.txt/i })).toHaveAttribute("data-context-id", "C:\\USERS\\todo.txt");
  });

  it("undoes a rename that changed only the case of a name", async () => {
    renderFilesystemPanel({ filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 } });
    await renameWithF2(/notes\.txt/i, "Notes.txt");
    const renamedButton = await screen.findByRole("button", { name: /Notes\.txt/ });
    renamedButton.focus();
    const callsBefore = invoke.mock.calls.length;

    fireEvent.keyDown(renamedButton, { key: "z", ctrlKey: true });

    expect(await screen.findByRole("button", { name: /notes\.txt/ })).toHaveAttribute("data-context-id", "C:\\notes.txt");
    expect(getUndoAndRedoRenames(callsBefore)).toEqual(["C:\\Notes.txt -> notes.txt"]);
  });

  it("keeps a renamed folder open and selected when its rename is undone, and when it is redone", async () => {
    renderFilesystemPanel({
      tabId: "tab-undo-folder-rename",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    });
    await screen.findByRole("button", { name: /todo\.txt/i });
    await renameWithF2(/Users/i, "People");
    const peopleButton = await screen.findByRole("button", { name: /People/i });
    fireEvent.click(peopleButton);
    peopleButton.focus();

    fireEvent.keyDown(peopleButton, { key: "z", ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toHaveAttribute("data-context-id", "C:\\Users\\todo.txt");
    });
    expect(getShownSelection()).toEqual(["C:\\Users"]);

    const usersButton = screen.getByRole("button", { name: /Users/i });
    usersButton.focus();
    fireEvent.keyDown(usersButton, { key: "y", ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toHaveAttribute("data-context-id", "C:\\People\\todo.txt");
    });
    expect(getShownSelection()).toEqual(["C:\\People"]);
  });

  it("lists an opened folder again when an undo renames a folder opened in it, as the watchers start over and drop what they had pending", async () => {
    renderFilesystemPanel({
      tabId: "tab-undo-relist",
      filesystemState: {
        currentDrive: "C:\\",
        currentPath: "C:\\",
        scrollTop: 0,
        expandedPaths: ["C:\\Users", "C:\\Users\\Projects"],
      },
    });
    await screen.findByRole("button", { name: /todo\.txt/i });
    await renameWithF2(/Projects/i, "Work");
    const workButton = await screen.findByRole("button", { name: /Work/i });
    // Made by another program meanwhile: its watcher event is still pending when the undo moves
    // the opened Work back to Projects.
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      const result = await baseInvoke(command, payload);
      return command === "list_directory" && payload.path === "C:\\Users"
        ? [...result, { name: "new.txt", path: "C:\\Users\\new.txt", is_dir: false }]
        : result;
    });
    workButton.focus();

    fireEvent.keyDown(workButton, { key: "z", ctrlKey: true });

    expect(await screen.findByRole("button", { name: /new\.txt/i })).toHaveAttribute("data-context-id", "C:\\Users\\new.txt");
    expect(screen.getByRole("button", { name: /Projects/i })).toHaveAttribute("data-context-id", "C:\\Users\\Projects");
  });

  it("leaves the tab on an item clicked while the rename that click ended is still running", async () => {
    const onTabSelectedFilesChange = vi.fn();
    const renameGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command === "rename_path") await renameGate.promise;
      return baseInvoke(command, payload);
    });
    renderFilesystemPanel({
      tabId: "tab-rename-click",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      onTabSelectedFilesChange,
    });
    const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(notesButton);
    notesButton.focus();
    fireEvent.keyDown(notesButton, { key: "F2" });
    const renameInput = await screen.findByRole("textbox");
    fireEvent.change(renameInput, { target: { value: "renamed.txt" } });

    // The click on draft.md ends the rename: the box loses focus first.
    fireEvent.blur(renameInput);
    fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }));
    await act(async () => renameGate.resolve());
    await screen.findByRole("button", { name: /renamed\.txt/i });
    await flushPromises();

    expect(getShownSelection()).toEqual(["C:\\draft.md"]);
    expect(onTabSelectedFilesChange.mock.lastCall[0].selectedPaths).toEqual(["C:\\draft.md"]);
  });

  it("lists a folder under its new path when an undo renames the folder holding it while it is still loading", async () => {
    // Projects holds Plan.md, wherever Projects is; its first listing under People hangs.
    const listingGate = Promise.withResolvers();
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      if (command !== "list_directory" || !payload.path.endsWith("\\Projects")) return baseInvoke(command, payload);
      if (payload.path === "C:\\People\\Projects") await listingGate.promise;
      return [{ name: "Plan.md", path: `${payload.path}\\Plan.md`, is_dir: false }];
    });
    renderFilesystemPanel({
      tabId: "tab-undo-loading",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    });
    await screen.findByRole("button", { name: /todo\.txt/i });
    await renameWithF2(/Users/i, "People");
    const projectsButton = await screen.findByRole("button", { name: /Projects/i });
    fireEvent.click(projectsButton);
    projectsButton.focus();
    fireEvent.keyDown(projectsButton, { key: "ArrowRight" });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("list_directory", expect.objectContaining({ path: "C:\\People\\Projects" }));
    });

    fireEvent.keyDown(projectsButton, { key: "z", ctrlKey: true });
    expect(await screen.findByRole("button", { name: /Plan\.md/i }))
      .toHaveAttribute("data-context-id", "C:\\Users\\Projects\\Plan.md");
    // The listing that hung lands under the old path, which nothing shows.
    await act(async () => listingGate.resolve());
    await flushPromises();

    expect(screen.getByRole("button", { name: /Plan\.md/i })).toHaveAttribute("data-context-id", "C:\\Users\\Projects\\Plan.md");
    expect(screen.queryAllByText(/loading/i)).toHaveLength(0);
  });

  // C:\ in a pane under the pointer, so keys reach it wherever the focus is, as in the app.
  function renderPaneUnderPointer(paneId, filesystemState = {}) {
    render(
      <PanelsDndLayer>
        <div data-pane-active="true">
          <FilesystemPanel
            tabId={`tab-${paneId}`}
            paneId={paneId}
            filesystemState={{ currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, ...filesystemState }}
          />
        </div>
      </PanelsDndLayer>,
    );
  }

  // As App's shortcut listener does, `when` included: what it offers for a key depends on the
  // selection it saved for the pane, which can lag behind the pane's own.
  function listenToShortcutsAsApp(activePaneId, savedSelectedPaths) {
    const context = {
      source: "shortcut",
      activePaneId,
      activePanelType: "Filesystem",
      isFilesystemBrowsing: true,
      selectedPaths: savedSelectedPaths,
    };
    return (event) => {
      if (event.defaultPrevented || event.repeat) return;
      const command = getCommandsForTrigger("shortcut", context)
        .find((candidate) => isCommandShortcutMatch(candidate.id, event));
      if (!command) return;
      event.preventDefault();
      executeCommand(command.id, { context });
    };
  }

  function getBulkRenameDialog() {
    return screen.getByRole("dialog", { name: /^Rename \d+ items/ });
  }

  // The cells of each preview row: old name, new name, the folder when the rows come from several
  // folders, and the status.
  function getPreviewRows() {
    const preview = within(getBulkRenameDialog()).getByRole("listbox", { name: "Preview" });
    return within(preview).getAllByRole("option")
      .map((row) => Array.from(row.querySelectorAll("span"), (cell) => cell.textContent));
  }

  function getPreviewNames() {
    return getPreviewRows().map(([oldName]) => oldName);
  }

  // Types `template` into New name once the names on disk are in, and renames with Enter.
  async function renameInDialog(template) {
    const dialog = within(getBulkRenameDialog());
    await waitFor(() => {
      expect(dialog.getByRole("status")).not.toHaveTextContent("Checking names");
    });
    const newNameInput = dialog.getByRole("textbox", { name: "New name" });
    fireEvent.change(newNameInput, { target: { value: template } });
    fireEvent.keyDown(newNameInput, { key: "Enter" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  }

  // What the backend got for each bulk rename (not undo or redo) from the call at `fromCallIndex`.
  function getBulkRenameCalls(fromCallIndex = 0) {
    return invoke.mock.calls.slice(fromCallIndex)
      .filter(([command, payload]) => command === "rename_groups" && !payload.replay)
      .map(([, payload]) => payload);
  }

  describe("operation queue", () => {
    // Holds back every call of `command` until the returned gate opens.
    function gateCommand(command) {
      const gate = Promise.withResolvers();
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (calledCommand, payload) => {
        if (calledCommand === command) await gate.promise;
        return baseInvoke(calledCommand, payload);
      });
      return gate;
    }

    // Drags `sourcePath` from the pane `sourcePaneId` (from each pane when left out) onto the
    // droppable `overId`.
    async function dropEntry(sourcePath, overId, sourcePaneId = undefined) {
      const active = { id: `entry:${sourcePath}`, data: { current: { sourcePath, sourcePaneId } } };
      dndCallbacks.onDragStart?.({ active });
      await dndCallbacks.onDragEnd?.({ active, over: { id: overId } });
    }

    // The tab's line in a pane's header (FilesystemOperationStatus).
    function getOperationLine(pane = screen) {
      return pane.queryByRole("status", { name: "File operations" });
    }

    function getQueuedLabels(tabId) {
      return getTabOperations(tabId).queued.map((operation) => operation.label);
    }

    // Each move and copy the backend got, in order.
    function getTransferCalls(fromCallIndex = 0) {
      return invoke.mock.calls.slice(fromCallIndex)
        .filter(([command]) => command === "move_path" || command === "import_paths")
        .map(([command, payload]) => (command === "move_path"
          ? `move ${payload.source} -> ${payload.destinationDir}`
          : `copy ${payload.paths.join(", ")} -> ${payload.destinationDir}`));
    }

    function renderQueuePanel(tabId, paneId = "pane-queue") {
      return renderFilesystemPanel({
        tabId,
        paneId,
        filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      });
    }

    it("keeps the pane usable while a move runs: F2 renames at once, a paste, a drop and an Explorer drop wait their turn, and undo / redo leave the history alone", async () => {
      const moveGate = gateCommand("move_path");
      renderQueuePanel("tab-busy-keys", "pane-busy-keys");
      // A rename first, so Ctrl+Z has something to undo.
      const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
      fireEvent.click(notesButton);
      notesButton.focus();
      fireEvent.keyDown(notesButton, { key: "F2" });
      await commitRename(screen, "renamed.txt");

      await dropEntry("C:\\draft.md", "entry:C:\\Users");
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({ source: "C:\\draft.md" }));
      });
      const callsBefore = invoke.mock.calls.length;
      const renamedButton = screen.getByRole("button", { name: /renamed\.txt/i });
      fireEvent.click(renamedButton);
      renamedButton.focus();
      fireEvent.keyDown(renamedButton, { key: "z", ctrlKey: true });
      // The app's shortcut listener, the palette and the context menu send these as commands.
      dispatchFilesystemCommand("filesystem.undo", "pane-busy-keys");
      dispatchFilesystemCommand("filesystem.redo", "pane-busy-keys");
      await flushPromises();
      expect(getUndoAndRedoRenames(callsBefore)).toEqual([]);

      fireEvent.keyDown(renamedButton, { key: "F2" });
      await commitRename(screen, "renamed2.txt");
      const renamed2Button = await screen.findByRole("button", { name: /renamed2\.txt/i });
      expect(getTabOperations("tab-busy-keys").running.label).toBe('Moving "draft.md" to "Users"');

      fireEvent.click(renamed2Button);
      dispatchFilesystemCommand("filesystem.copy", "pane-busy-keys");
      fireEvent.click(screen.getByRole("button", { name: /^Temp/ }));
      dispatchFilesystemCommand("filesystem.paste", "pane-busy-keys");
      await flushPromises();
      await dropEntry("C:\\renamed2.txt", "entry:C:\\Users");
      expect(getOperationLine()).toHaveTextContent("Moving...Cancel · 2 queuedCancel queued");
      screen.getByLabelText("Filesystem panel").getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: 500,
        bottom: 500,
        width: 500,
        height: 500,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      // Not awaited yet: the drop is done once its import is, after what waits ahead of it.
      const explorerDropped = externalDropCallback({
        payload: { type: "drop", paths: ["D:\\Downloads\\clip.mp4"], position: { x: 100, y: 100 } },
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(getQueuedLabels("tab-busy-keys")).toEqual([
        'Copying "renamed2.txt" to "Temp"',
        'Moving "renamed2.txt" to "Users"',
        'Importing "clip.mp4" to "C:"',
      ]);
      expect(getTransferCalls(callsBefore)).toEqual([]);

      moveGate.resolve();
      await explorerDropped;

      await waitFor(() => {
        expect(getOperationLine()).not.toBeInTheDocument();
      });
      expect(getTransferCalls()).toEqual([
        "move C:\\draft.md -> C:\\Users",
        "copy C:\\renamed2.txt -> C:\\Temp",
        "move C:\\renamed2.txt -> C:\\Users",
        "copy D:\\Downloads\\clip.mp4 -> C:\\",
      ]);
    });

    describe("of a selection that holds an opened folder and what lies in it", () => {
      // Users with todo.txt in it, and notes.txt beside Users.
      async function selectUsersAndWhatItHolds(tabId) {
        renderFilesystemPanel({
          tabId,
          paneId: "pane-queue",
          filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
        });
        const todoButton = await screen.findByRole("button", { name: /todo\.txt/ });
        fireEvent.click(screen.getByRole("button", { name: /Users/ }));
        fireEvent.click(todoButton, { ctrlKey: true });
        fireEvent.click(screen.getByRole("button", { name: /notes\.txt/ }), { ctrlKey: true });
        expect(getShownSelection()).toEqual(["C:\\Users", "C:\\Users\\todo.txt", "C:\\notes.txt"]);
      }

      it.each([
        ["the pane's empty space", "panel:C:\\"],
        ["a file beside them", "entry:C:\\draft.md"],
      ])("moves nothing when it is dropped where it is, on %s", async (_target, overId) => {
        await selectUsersAndWhatItHolds("tab-nested-drop");

        await dropEntry("C:\\notes.txt", overId);
        await flushPromises();

        expect(getTransferCalls()).toEqual([]);
      });

      it("keeps the cut when it is pasted where it is, and elsewhere moves the folder with what it holds", async () => {
        await selectUsersAndWhatItHolds("tab-nested-paste");
        dispatchFilesystemCommand("filesystem.cut", "pane-queue");

        // Next to the selected file.
        fireEvent.click(screen.getByRole("button", { name: /draft\.md/ }));
        dispatchFilesystemCommand("filesystem.paste", "pane-queue");
        await flushPromises();
        expect(getTransferCalls()).toEqual([]);

        fireEvent.click(screen.getByRole("button", { name: /Temp/ }));
        dispatchFilesystemCommand("filesystem.paste", "pane-queue");
        await waitFor(() => {
          expect(getTransferCalls()).toEqual(["move C:\\Users -> C:\\Temp", "move C:\\notes.txt -> C:\\Temp"]);
        });
      });

      it("copies each of them when it is dropped elsewhere with Ctrl held", async () => {
        await selectUsersAndWhatItHolds("tab-nested-copy");
        const drag = {
          active: { id: "entry:C:\\notes.txt", data: { current: { sourcePath: "C:\\notes.txt" } } },
          activatorEvent: { ctrlKey: true },
        };

        dndCallbacks.onDragStart?.(drag);
        await dndCallbacks.onDragEnd?.({ ...drag, over: { id: "entry:C:\\Temp" } });

        await waitFor(() => {
          expect(getTransferCalls()).toEqual(["copy C:\\Users, C:\\Users\\todo.txt, C:\\notes.txt -> C:\\Temp"]);
        });
      });

      it("selects none of it again once the move is undone", async () => {
        await selectUsersAndWhatItHolds("tab-nested-undo");
        await dropEntry("C:\\notes.txt", "entry:C:\\Temp");
        await waitFor(() => {
          expect(screen.queryByRole("button", { name: /notes\.txt/ })).not.toBeInTheDocument();
        });

        dispatchFilesystemCommand("filesystem.undo", "pane-queue");

        expect(await screen.findByRole("button", { name: /todo\.txt/ })).toBeInTheDocument();
        expect(getShownSelection()).toEqual([]);
      });
    });

    it("shows the tab's operations in every Filesystem pane of the tab, also in one mounted later, and runs them one after another", async () => {
      const moveGate = gateCommand("move_path");
      const { paneA, paneB } = renderPanesWithPointerOverB("tab-two-panes");
      await paneA.findByRole("button", { name: /notes\.txt/i });
      await paneB.findByRole("button", { name: /todo\.txt/i });

      await dropEntry("C:\\notes.txt", "entry:C:\\Users", "pane-a");
      await dropEntry("C:\\draft.md", "entry:C:\\Temp", "pane-a");
      await waitFor(() => {
        expect(getOperationLine(paneA)).toHaveTextContent("Moving...Cancel · 1 queuedCancel queued");
      });
      expect(getOperationLine(paneB)).toHaveTextContent("Moving...Cancel · 1 queuedCancel queued");
      expect(within(getOperationLine(paneA)).getByText(/1 queued/)).toHaveAttribute("title", 'Moving "draft.md" to "Temp"');
      render(
        <PanelsDndLayer>
          <div data-testid="pane-later">
            <FilesystemPanel tabId="tab-two-panes" paneId="pane-later" />
          </div>
          <div data-testid="pane-other-tab">
            <FilesystemPanel tabId="tab-other" paneId="pane-other-tab" />
          </div>
        </PanelsDndLayer>,
      );
      const paneLater = within(screen.getByTestId("pane-later"));
      expect(getOperationLine(paneLater)).toHaveTextContent("Moving...Cancel · 1 queued");
      expect(getOperationLine(within(screen.getByTestId("pane-other-tab")))).not.toBeInTheDocument();
      expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users"]);

      await act(async () => {
        moveGate.resolve();
      });

      await waitFor(() => {
        expect(getOperationLine(paneA)).not.toBeInTheDocument();
      });
      expect(getOperationLine(paneB)).not.toBeInTheDocument();
      expect(getOperationLine(paneLater)).not.toBeInTheDocument();
      expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users", "move C:\\draft.md -> C:\\Temp"]);
      // Each pane of the tab lists its folder again.
      await waitFor(() => {
        expect(paneB.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
        expect(paneA.queryByRole("button", { name: /draft\.md/i })).not.toBeInTheDocument();
      });
    });

    it("keeps the tab's operation, its Cancel and the pane's history across a remount, as on a tab switch", async () => {
      const moveGate = gateCommand("move_path");
      const props = {
        tabId: "tab-remount",
        paneId: "pane-remount",
        filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      };
      const firstMount = renderFilesystemPanel(props);
      await screen.findByRole("button", { name: /notes\.txt/i });
      await dropEntry("C:\\notes.txt", "entry:C:\\Users");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Moving...Cancel");
      });
      firstMount.unmount();

      renderFilesystemPanel(props);
      expect(getOperationLine()).toHaveTextContent("Moving...Cancel");
      await act(async () => {
        moveGate.resolve();
      });
      await waitFor(() => {
        expect(getOperationLine()).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
      });

      // The move went into the pane's history, which the remount kept: Ctrl+Z moves it back.
      const usersButton = await screen.findByRole("button", { name: /^Users/ });
      usersButton.focus();
      fireEvent.keyDown(usersButton, { key: "z", ctrlKey: true });
      await waitFor(() => {
        expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users", "move C:\\Users\\notes.txt -> C:\\"]);
      });
      expect(await screen.findByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    });

    it("takes back the pane's newest waiting operation on Ctrl+Z, and undoes nothing while one runs", async () => {
      const moveGate = gateCommand("move_path");
      renderQueuePanel("tab-take-back");
      await screen.findByRole("button", { name: /notes\.txt/i });
      await dropEntry("C:\\notes.txt", "entry:C:\\Users");
      await dropEntry("C:\\draft.md", "entry:C:\\Temp");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("· 1 queued");
      });

      const tempButton = screen.getByRole("button", { name: /^Temp/ });
      tempButton.focus();
      fireEvent.keyDown(tempButton, { key: "z", ctrlKey: true });
      expect(getOperationLine()).not.toHaveTextContent("queued");
      // Nothing of the pane waits any more, and the move still runs.
      fireEvent.keyDown(tempButton, { key: "z", ctrlKey: true });
      await flushPromises();
      expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users"]);

      await act(async () => {
        moveGate.resolve();
      });
      await waitFor(() => {
        expect(getOperationLine()).not.toBeInTheDocument();
      });
      expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users"]);
      const tempButtonAfterMove = screen.getByRole("button", { name: /^Temp/ });
      tempButtonAfterMove.focus();
      fireEvent.keyDown(tempButtonAfterMove, { key: "z", ctrlKey: true });
      await waitFor(() => {
        expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users", "move C:\\Users\\notes.txt -> C:\\"]);
      });
    });

    it("asks about conflicts when an operation starts: one started meanwhile waits, and its question comes later without taking the focus", async () => {
      const baseInvoke = invoke.getMockImplementation();
      // Every source is taken in its destination.
      invoke.mockImplementation(async (command, payload) => (command === "filesystem_transfer_conflicts"
        ? payload.sources.map((path) => ({ path, mergesFolders: false }))
        : baseInvoke(command, payload)));
      const firstAnswer = Promise.withResolvers();
      openChoiceMock.mockReturnValueOnce(firstAnswer.promise).mockResolvedValueOnce("keep-both");
      renderQueuePanel("tab-conflicts");
      await screen.findByRole("button", { name: /notes\.txt/i });

      await dropEntry("C:\\notes.txt", "entry:C:\\Users");
      await waitFor(() => {
        expect(openChoiceMock).toHaveBeenCalledTimes(1);
      });
      // In an idle tab the question comes at once, as before: with the focus, closed by a click elsewhere.
      expect(openChoiceMock).toHaveBeenLastCalledWith(expect.objectContaining({
        title: "Item already exists",
        takeFocus: true,
        dismissOnOutside: true,
      }));
      expect(getOperationLine()).toHaveTextContent('Moving "notes.txt" to "Users"...');
      expect(within(getOperationLine()).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();

      await dropEntry("C:\\draft.md", "entry:C:\\Temp");
      await flushPromises();
      expect(getQueuedLabels("tab-conflicts")).toEqual(['Moving "draft.md" to "Temp"']);
      expect(openChoiceMock).toHaveBeenCalledTimes(1);
      // The user goes on renaming meanwhile.
      const usersButton = screen.getByRole("button", { name: /^Users/ });
      fireEvent.click(usersButton);
      usersButton.focus();
      fireEvent.keyDown(usersButton, { key: "F2" });
      const renameInput = await screen.findByRole("textbox");
      fireEvent.change(renameInput, { target: { value: "Users2" } });
      await waitFor(() => {
        expect(renameInput).toHaveFocus();
      });

      await act(async () => {
        firstAnswer.resolve("replace");
      });
      await waitFor(() => {
        expect(getOperationLine()).not.toBeInTheDocument();
      });

      // Asked once the first move was done, naming its operation, and leaving the keyboard alone:
      // the rename box keeps its focus (a blur would commit it), and a stray Enter can't pick
      // Replace.
      expect(openChoiceMock).toHaveBeenCalledTimes(2);
      expect(openChoiceMock).toHaveBeenLastCalledWith(expect.objectContaining({
        title: 'Moving "draft.md" to "Temp": Item already exists',
        takeFocus: false,
        dismissOnOutside: false,
      }));
      expect(renameInput).toHaveFocus();
      expect(renameInput).toHaveValue("Users2");
      expect(invoke).not.toHaveBeenCalledWith("rename_path", expect.anything());
      expect(invoke.mock.calls
        .filter(([command]) => command === "move_path")
        .map(([, payload]) => `${payload.source} (${payload.conflictPolicy})`))
        .toEqual(["C:\\notes.txt (replace)", "C:\\draft.md (keep-both)"]);
      fireEvent.keyDown(renameInput, { key: "Escape" });
    });

    it("stops the running copy on Cancel and pauses the queue, until Cancel queued drops what waits", async () => {
      const copyGate = Promise.withResolvers();
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        if (command === "import_paths") return copyGate.promise;
        // The backend stops the copy, whose call then tells what it copied by then.
        if (command === "filesystem_transfer_cancel") {
          copyGate.resolve({ copiedPaths: [], skippedPaths: [], leftOutLinks: [], errors: [] });
          return null;
        }
        return baseInvoke(command, payload);
      });
      renderQueuePanel("tab-cancel");
      fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
      dispatchFilesystemCommand("filesystem.copy", "pane-queue");
      fireEvent.click(screen.getByRole("button", { name: /^Temp/ }));
      dispatchFilesystemCommand("filesystem.paste", "pane-queue");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Copying...Cancel");
      });
      await dropEntry("C:\\draft.md", "entry:C:\\Users");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Copying...Cancel · 1 queuedCancel queued");
      });

      fireEvent.click(within(getOperationLine()).getByRole("button", { name: "Cancel" }));
      expect(getOperationLine()).toHaveTextContent("Cancelling...");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Paused · 1 queuedResumeCancel queued");
      });
      // What is started meanwhile waits too.
      await dropEntry("C:\\notes.txt", "entry:C:\\Users");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Paused · 2 queued");
      });
      expect(getTransferCalls()).toEqual(["copy C:\\notes.txt -> C:\\Temp"]);
      expect(pushNotificationMock).not.toHaveBeenCalled();

      fireEvent.click(within(getOperationLine()).getByRole("button", { name: "Cancel queued" }));
      expect(getOperationLine()).not.toBeInTheDocument();
      await dropEntry("C:\\draft.md", "entry:C:\\Users");
      await waitFor(() => {
        expect(getTransferCalls()).toEqual(["copy C:\\notes.txt -> C:\\Temp", "move C:\\draft.md -> C:\\Users"]);
      });
    });

    it("pauses the queue after a failed move, with a toast that leaves the focus alone, and runs what waits on Resume", async () => {
      const failGate = Promise.withResolvers();
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        if (command === "move_path" && payload.source === "C:\\notes.txt") {
          await failGate.promise;
          throw "Access is denied. (os error 5)";
        }
        return baseInvoke(command, payload);
      });
      renderQueuePanel("tab-failure");
      await screen.findByRole("button", { name: /notes\.txt/i });
      await dropEntry("C:\\notes.txt", "entry:C:\\Users");
      await dropEntry("C:\\draft.md", "entry:C:\\Users");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("· 1 queued");
      });

      await act(async () => {
        failGate.resolve();
      });
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Paused · 1 queuedResumeCancel queued");
      });
      expect(pushNotificationMock).toHaveBeenCalledWith({
        title: "Move failed",
        message: "Access is denied. (os error 5)",
        tone: "error",
        takeFocus: false,
      });
      expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users"]);

      fireEvent.click(within(getOperationLine()).getByRole("button", { name: "Resume" }));
      await waitFor(() => {
        expect(getOperationLine()).not.toBeInTheDocument();
      });
      expect(getTransferCalls()).toEqual(["move C:\\notes.txt -> C:\\Users", "move C:\\draft.md -> C:\\Users"]);
    });

    it("asks before a delete, saying the Recycle Bin, clears the selection on confirm and shows the delete without Cancel", async () => {
      const deleteGate = gateCommand("delete_paths");
      renderQueuePanel("tab-delete");
      const notesButton = await screen.findByRole("button", { name: /notes\.txt/i });
      fireEvent.click(notesButton);
      fireEvent.keyDown(notesButton, { key: "Delete" });

      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent('Deleting "notes.txt"...');
      });
      expect(openConfirmMock).toHaveBeenCalledWith(expect.objectContaining({
        title: "Delete selected items?",
        message: 'Move "notes.txt" to the Recycle Bin?',
        confirmLabel: "Delete",
      }));
      expect(getShownSelection()).toEqual([]);
      expect(within(getOperationLine()).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();

      await act(async () => {
        deleteGate.resolve();
      });
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: /notes\.txt/i })).not.toBeInTheDocument();
      });
      expect(getOperationLine()).not.toBeInTheDocument();
    });

    it("queues a bulk rename behind a running copy, and takes it back on Ctrl+Z before it runs", async () => {
      const copyGate = gateCommand("import_paths");
      renderQueuePanel("tab-bulk-queue", "pane-bulk-queue");
      fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
      dispatchFilesystemCommand("filesystem.copy", "pane-bulk-queue");
      fireEvent.click(screen.getByRole("button", { name: /^Temp/ }));
      dispatchFilesystemCommand("filesystem.paste", "pane-bulk-queue");
      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Copying...Cancel");
      });
      fireEvent.click(screen.getByRole("button", { name: /notes\.txt/i }));
      fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
      dispatchFilesystemCommand(COMMAND_IDS.FILESYSTEM_BULK_RENAME, "pane-bulk-queue");
      expect(within(await screen.findByRole("dialog")).getByText("Starts after the tab's running operation"))
        .toBeInTheDocument();

      await renameInDialog("x [C]");

      await waitFor(() => {
        expect(getOperationLine()).toHaveTextContent("Copying...Cancel · 1 queuedCancel queued");
      });
      expect(within(getOperationLine()).getByText(/1 queued/)).toHaveAttribute("title", "Renaming 2 items");
      const notesButton = screen.getByRole("button", { name: /notes\.txt/i });
      notesButton.focus();
      fireEvent.keyDown(notesButton, { key: "z", ctrlKey: true });
      expect(getOperationLine()).not.toHaveTextContent("queued");

      await act(async () => {
        copyGate.resolve();
      });
      await waitFor(() => {
        expect(getOperationLine()).not.toBeInTheDocument();
      });
      expect(invoke).not.toHaveBeenCalledWith("rename_groups", expect.anything());
      expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    });
  });

  describe("bulk rename", () => {
    it.each([
      ["before", "lags at one item", ["C:\\Users\\todo.txt"]],
      ["before", "is up to date", ["C:\\Users\\Projects", "C:\\Users\\todo.txt"]],
      ["after", "lags at one item", ["C:\\Users\\todo.txt"]],
      ["after", "is up to date", ["C:\\Users\\Projects", "C:\\Users\\todo.txt"]],
    ])("opens one dialog on F2 for two items selected in the pane under the pointer, with the app's shortcut listener %s the panes' own and its saved selection that %s", async (appListenerTurn, _, savedSelectedPaths) => {
      // The window runs its listeners in the order they were added. The panes add theirs again
      // whenever what they act on changes, so to run after them the app's is added again before
      // the key.
      const appListener = listenToShortcutsAsApp("pane-b", savedSelectedPaths);
      const renameCommandPaneIds = [];
      const recordRenameCommand = ({ detail: { commandId, context } }) => {
        if (commandId !== COMMAND_IDS.FILESYSTEM_RENAME_SELECTED && commandId !== COMMAND_IDS.FILESYSTEM_BULK_RENAME) return;
        renameCommandPaneIds.push(context.targetPaneId || context.activePaneId);
      };
      if (appListenerTurn === "before") window.addEventListener("keydown", appListener);
      window.addEventListener(APP_COMMAND_EVENT, recordRenameCommand);
      try {
        const { paneA, paneB } = renderPanesWithPointerOverB("tab-bulk-routing");
        // Picked in the reverse of the order shown.
        fireEvent.click(await paneB.findByRole("button", { name: /todo\.txt/i }));
        fireEvent.click(paneB.getByRole("button", { name: /Projects/i }), { ctrlKey: true });
        // A's list has focus, on a file selected there, which F2 would rename.
        const notesInA = await paneA.findByRole("button", { name: /notes\.txt/i });
        fireEvent.click(notesInA);
        notesInA.focus();
        if (appListenerTurn === "after") {
          window.removeEventListener("keydown", appListener);
          window.addEventListener("keydown", appListener);
        }

        fireEvent.keyDown(notesInA, { key: "F2" });

        expect(await screen.findByRole("dialog", { name: 'Rename 2 items in "Users"' })).toBeInTheDocument();
        expect(screen.getAllByRole("dialog")).toHaveLength(1);
        expect(getPreviewNames()).toEqual(["Projects", "todo.txt"]);
        expect(renameCommandPaneIds).toEqual(["pane-b"]);
        expect(paneA.queryByRole("textbox")).not.toBeInTheDocument();
        expect(paneB.queryByRole("textbox")).not.toBeInTheDocument();
        await waitFor(() => {
          expect(within(getBulkRenameDialog()).getByRole("status")).not.toHaveTextContent("Checking names");
        });
        expect(invoke.mock.calls.filter(([command]) => command === "list_folder_names"))
          .toEqual([["list_folder_names", { paths: ["C:\\Users"] }]]);

        fireEvent.keyDown(screen.getByRole("textbox", { name: "New name" }), { key: "Escape" });
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(notesInA).toHaveFocus();
      } finally {
        window.removeEventListener("keydown", appListener);
        window.removeEventListener(APP_COMMAND_EVENT, recordRenameCommand);
      }
    });

    it("gives one shown selected item the inline box, also while the saved selection holds one in a closed folder, and opens nothing on a held F2", async () => {
      // App saved both items, of which the pane shows one once Users is closed.
      const appListener = listenToShortcutsAsApp("pane-bulk-shown", ["C:\\Users\\todo.txt", "C:\\draft.md"]);
      window.addEventListener("keydown", appListener);
      try {
        renderPaneUnderPointer("pane-bulk-shown", { expandedPaths: ["C:\\Users"] });
        fireEvent.click(await screen.findByRole("button", { name: /todo\.txt/i }));
        fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
        fireEvent.click(screen.getByRole("button", { name: /^Users/ }).querySelector("[data-entry-expander]"));
        await waitFor(() => {
          expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
        });

        fireEvent.keyDown(document.body, { key: "F2" });

        expect(await screen.findByRole("textbox")).toHaveValue("draft.md");
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });

        // Two shown now, but F2 is held down from before.
        fireEvent.click(screen.getByRole("button", { name: /notes\.txt/i }), { ctrlKey: true });
        fireEvent.keyDown(document.body, { key: "F2", repeat: true });
        await flushPromises();
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      } finally {
        window.removeEventListener("keydown", appListener);
      }
    });

    it("opens the dialog from the palette, the context menu and Rename in the Windows menu", async () => {
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => (
        command === "filesystem_show_shell_menu" ? "rename" : baseInvoke(command, payload)
      ));
      renderFilesystemPanel({
        tabId: "tab-bulk-entry",
        paneId: "pane-bulk-entry",
        filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      });
      fireEvent.click(await screen.findByRole("button", { name: /draft\.md/i }));
      fireEvent.click(screen.getByRole("button", { name: /notes\.txt/i }), { ctrlKey: true });
      // As App sends them: its saved selection (out of display order, as a re-sort can leave it)
      // and, from a menu, the item right-clicked.
      const selectedPaths = ["C:\\draft.md", "C:\\notes.txt"];
      const menuContext = {
        source: "context-menu",
        activePaneId: "pane-bulk-entry",
        targetPaneId: "pane-bulk-entry",
        targetType: "file",
        targetScope: "tree-entry",
        targetPath: "C:\\notes.txt",
        selectedPaths,
        pointerX: 40,
        pointerY: 60,
      };

      for (const [commandId, context] of [
        [COMMAND_IDS.FILESYSTEM_BULK_RENAME, { source: "palette", activePaneId: "pane-bulk-entry", selectedPaths }],
        [COMMAND_IDS.FILESYSTEM_BULK_RENAME, menuContext],
        [COMMAND_IDS.FILESYSTEM_SHOW_SHELL_MENU, menuContext],
      ]) {
        act(() => {
          executeCommand(commandId, { context });
        });
        const dialog = await screen.findByRole("dialog", { name: 'Rename 2 items in "C:"' });
        expect(getPreviewNames()).toEqual(["notes.txt", "draft.md"]);
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      }
      expect(invoke).toHaveBeenCalledWith("filesystem_show_shell_menu", expect.objectContaining({
        target: { kind: "items", paths: selectedPaths },
      }));
    });

    it("lists the rows in the order the pane shows them, which a re-sort changes, not in the order they were picked", async () => {
      // The backend sorts: descending, it lists the folder the other way round.
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        const result = await baseInvoke(command, payload);
        return command === "list_directory_page" && payload.sortDescending
          ? { ...result, entries: result.entries.toReversed() }
          : result;
      });
      renderPaneUnderPointer("pane-bulk-order");
      fireEvent.click(await screen.findByRole("button", { name: /draft\.md/i }));
      fireEvent.click(screen.getByRole("button", { name: /notes\.txt/i }), { ctrlKey: true });

      fireEvent.keyDown(document.body, { key: "F2" });
      await screen.findByRole("dialog");
      expect(getPreviewNames()).toEqual(["notes.txt", "draft.md"]);
      fireEvent.keyDown(screen.getByRole("textbox", { name: "New name" }), { key: "Escape" });

      dispatchFilesystemCommand(COMMAND_IDS.FILESYSTEM_SORT_REVERSE, "pane-bulk-order");
      await waitFor(() => {
        expect(getShownSelection()).toEqual(["C:\\draft.md", "C:\\notes.txt"]);
      });
      fireEvent.keyDown(document.body, { key: "F2" });
      await screen.findByRole("dialog");
      expect(getPreviewNames()).toEqual(["draft.md", "notes.txt"]);
      fireEvent.keyDown(screen.getByRole("textbox", { name: "New name" }), { key: "Escape" });
    });

    it("lists an item a search shows twice once, at its first row, with the folder of each row when they come from several", async () => {
      renderPaneUnderPointer("pane-bulk-search");
      await screen.findByRole("button", { name: /notes\.txt/i });
      await showSearchResults("pane-bulk-search", "t", [
        { name: "Users", path: "C:\\Users", is_dir: true },
        { name: "todo.txt", path: "C:\\Users\\todo.txt", is_dir: false },
        { name: "notes.txt", path: "C:\\notes.txt", is_dir: false },
      ]);
      const getRows = (path) => Array.from(document.querySelectorAll("[data-context-id]"))
        .filter((element) => element.dataset.contextId === path);
      await waitFor(() => {
        expect(getRows("C:\\Users")).toHaveLength(1);
      });
      // Opened, the result Users shows todo.txt a second time, above its own result row.
      fireEvent.click(getRows("C:\\Users")[0].querySelector("[data-entry-expander]"));
      await waitFor(() => {
        expect(getRows("C:\\Users\\todo.txt")).toHaveLength(2);
      });
      fireEvent.click(getRows("C:\\notes.txt")[0]);
      fireEvent.click(getRows("C:\\Users\\todo.txt")[1], { ctrlKey: true });
      fireEvent.click(getRows("C:\\Users")[0], { ctrlKey: true });

      fireEvent.keyDown(document.body, { key: "F2" });

      await screen.findByRole("dialog", { name: "Rename 3 items from 2 folders" });
      expect(getPreviewRows().map(([oldName, , folder]) => [oldName, folder])).toEqual([
        ["Users", ""],
        ["todo.txt", "Users"],
        ["notes.txt", ""],
      ]);
      fireEvent.keyDown(screen.getByRole("textbox", { name: "New name" }), { key: "Escape" });
    });

    it("renames with one rename_groups call, keeps the items selected and an opened renamed folder open under their new names, and undoes and redoes the batch in one step each", async () => {
      renderPaneUnderPointer("pane-bulk-flow", { expandedPaths: ["C:\\Users"] });
      fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
      fireEvent.click(screen.getByRole("button", { name: /^Users/ }), { ctrlKey: true });
      await screen.findByRole("button", { name: /todo\.txt/i });
      fireEvent.keyDown(document.body, { key: "F2" });
      await screen.findByRole("dialog", { name: 'Rename 2 items in "C:"' });
      expect(getPreviewNames()).toEqual(["Users", "notes.txt"]);
      const callsBefore = invoke.mock.calls.length;

      await renameInDialog("x [C]");

      await waitFor(() => {
        expect(getShownSelection()).toEqual(["C:\\x 1", "C:\\x 2.txt"]);
      });
      expect(getBulkRenameCalls(callsBefore)).toEqual([{
        groups: [[{ path: "C:\\Users", newName: "x 1" }], [{ path: "C:\\notes.txt", newName: "x 2.txt" }]],
        jobId: expect.stringMatching(/^filesystem-transfer-/),
        replay: false,
      }]);
      expect(screen.getByRole("button", { name: /Projects/i })).toHaveAttribute("data-context-id", "C:\\x 1\\Projects");
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toHaveAttribute("data-context-id", "C:\\x 1\\todo.txt");
      // A key pressed while the tab's operation still runs is ignored.
      await waitFor(() => {
        expect(hasFilesystemOperations("tab-pane-bulk-flow")).toBe(false);
      });

      fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
      await waitFor(() => {
        expect(getShownSelection()).toEqual(["C:\\Users", "C:\\notes.txt"]);
      });
      expect(screen.getByRole("button", { name: /todo\.txt/i })).toHaveAttribute("data-context-id", "C:\\Users\\todo.txt");
      await waitFor(() => {
        expect(hasFilesystemOperations("tab-pane-bulk-flow")).toBe(false);
      });
      fireEvent.keyDown(document.body, { key: "y", ctrlKey: true });
      await waitFor(() => {
        expect(getShownSelection()).toEqual(["C:\\x 1", "C:\\x 2.txt"]);
      });

      expect(screen.getByRole("button", { name: /todo\.txt/i })).toHaveAttribute("data-context-id", "C:\\x 1\\todo.txt");
      expect(getUndoAndRedoRenames(callsBefore)).toEqual([
        "C:\\x 2.txt -> notes.txt",
        "C:\\x 1 -> Users",
        "C:\\Users -> x 1",
        "C:\\notes.txt -> x 2.txt",
      ]);
      expect(getBulkRenameCalls(callsBefore)).toHaveLength(1);
    });

    it("renames what grid view shows, leaving out an item selected in a folder it doesn't show", async () => {
      renderPaneUnderPointer("pane-bulk-grid", { expandedPaths: ["C:\\Users"] });
      fireEvent.click(await screen.findByRole("button", { name: /todo\.txt/i }));
      fireEvent.click(screen.getByRole("button", { name: /notes\.txt/i }), { ctrlKey: true });
      fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
      dispatchFilesystemCommand(COMMAND_IDS.FILESYSTEM_VIEW_GRID, "pane-bulk-grid");
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: /todo\.txt/i })).not.toBeInTheDocument();
      });

      fireEvent.keyDown(document.body, { key: "F2" });
      await screen.findByRole("dialog", { name: 'Rename 2 items in "C:"' });
      expect(getPreviewNames()).toEqual(["notes.txt", "draft.md"]);
      await renameInDialog("x [C]");

      expect(await screen.findByRole("button", { name: "x 2.md" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "x 1.txt" })).toBeInTheDocument();
      await waitFor(() => {
        expect(getShownSelection()).toEqual(["C:\\x 1.txt", "C:\\x 2.md"]);
      });
    });

    it("keeps Enter, Delete, F2, Ctrl+Z and the arrows pressed in the dialog from the pane and the app", async () => {
      const appListener = listenToShortcutsAsApp("pane-bulk-keys", ["C:\\renamed.txt", "C:\\draft.md"]);
      const commandIds = [];
      const recordCommand = ({ detail: { commandId } }) => commandIds.push(commandId);
      window.addEventListener("keydown", appListener);
      window.addEventListener(APP_COMMAND_EVENT, recordCommand);
      try {
        renderPaneUnderPointer("pane-bulk-keys");
        // A rename first, so the pane has something Ctrl+Z would undo.
        await renameWithF2(/notes\.txt/i, "renamed.txt");
        fireEvent.click(await screen.findByRole("button", { name: /renamed\.txt/i }));
        fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
        act(() => document.activeElement.blur());
        fireEvent.keyDown(document.body, { key: "F2" });
        const dialog = within(await screen.findByRole("dialog"));
        const callsBefore = invoke.mock.calls.length;
        commandIds.length = 0;

        const keys = [
          { key: "Enter" },
          { key: "Delete" },
          { key: "F2" },
          { key: "z", ctrlKey: true },
          { key: "ArrowDown" },
          { key: "ArrowUp" },
          { key: "ArrowLeft" },
          { key: "ArrowRight" },
        ];
        keys.forEach((keyOptions) => fireEvent.keyDown(dialog.getByRole("button", { name: "Cancel" }), keyOptions));
        // Enter there would rename, or with nothing to rename close the dialog.
        keys.slice(1).forEach((keyOptions) => fireEvent.keyDown(dialog.getByRole("listbox", { name: "Preview" }), keyOptions));
        await flushPromises();

        expect(screen.getAllByRole("dialog")).toHaveLength(1);
        expect(getShownSelection()).toEqual(["C:\\renamed.txt", "C:\\draft.md"]);
        expect(commandIds).toEqual([]);
        expect(openConfirmMock).not.toHaveBeenCalled();
        expect(invoke.mock.calls.slice(callsBefore).map(([command]) => command)).not.toContain("open_path");
        expect(getUndoAndRedoRenames(callsBefore)).toEqual([]);
        fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      } finally {
        window.removeEventListener("keydown", appListener);
        window.removeEventListener(APP_COMMAND_EVENT, recordCommand);
      }
    });

    it("keeps the pane's selection on clicks and right-clicks in the dialog, and its thumbnail size on Ctrl+wheel over it", async () => {
      renderPaneUnderPointer("pane-bulk-pointer");
      fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
      fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
      const sizeToggle = screen.getByRole("button", { name: /Toggle icon and thumbnail size/ });
      const sizeLabel = sizeToggle.getAttribute("aria-label");
      fireEvent.keyDown(document.body, { key: "F2" });
      const dialogElement = await screen.findByRole("dialog");
      const dialog = within(dialogElement);
      const [firstRow] = within(dialog.getByRole("listbox", { name: "Preview" })).getAllByRole("option");
      const backdrop = dialogElement.previousElementSibling;

      [dialogElement, dialog.getByRole("heading"), firstRow, backdrop].forEach((target) => {
        fireEvent.mouseDown(target);
        fireEvent.click(target);
        fireEvent.contextMenu(target);
        fireEvent.wheel(target, { ctrlKey: true, deltaY: -100 });
      });

      expect(getShownSelection()).toEqual(["C:\\notes.txt", "C:\\draft.md"]);
      expect(sizeToggle).toHaveAttribute("aria-label", sizeLabel);
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      // The same wheel over the list does change it.
      fireEvent.wheel(screen.getByRole("button", { name: /notes\.txt/i }), { ctrlKey: true, deltaY: -100 });
      expect(sizeToggle).not.toHaveAttribute("aria-label", sizeLabel);
    });

    it("offers Retry for an item it could not rename, without taking the focus, and renames only that item again", async () => {
      lockedPaths.add("C:\\draft.md");
      const answer = Promise.withResolvers();
      openChoiceMock.mockReturnValueOnce(answer.promise);
      renderPaneUnderPointer("pane-bulk-retry");
      fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
      fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
      fireEvent.keyDown(document.body, { key: "F2" });
      await screen.findByRole("dialog");
      await renameInDialog("x [C]");

      await waitFor(() => {
        expect(openChoiceMock).toHaveBeenCalledWith({
          title: "1 of 2 items not renamed",
          message: "'draft.md': The process cannot access the file because it is being used by another process. (os error 32)",
          tone: "error",
          choices: [{ id: "retry", label: "Retry" }],
          cancelLabel: "Close",
          takeFocus: false,
        });
      });
      expect(await screen.findByRole("button", { name: /x 1\.txt/i })).toBeInTheDocument();
      const callsBefore = invoke.mock.calls.length;
      lockedPaths.delete("C:\\draft.md");

      await act(async () => {
        answer.resolve("retry");
      });

      expect(await screen.findByRole("button", { name: /x 2\.md/i })).toBeInTheDocument();
      expect(getBulkRenameCalls(callsBefore)).toEqual([{
        groups: [[{ path: "C:\\draft.md", newName: "x 2.md" }]],
        jobId: null,
        replay: false,
      }]);
    });

    it("only tells, without Retry or the focus, about an item that is gone", async () => {
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        // Another program deletes draft.md just before the rename.
        if (command === "rename_groups") await baseInvoke("delete_paths", { paths: ["C:\\draft.md"] });
        return baseInvoke(command, payload);
      });
      renderPaneUnderPointer("pane-bulk-gone");
      fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
      fireEvent.click(screen.getByRole("button", { name: /draft\.md/i }), { ctrlKey: true });
      fireEvent.keyDown(document.body, { key: "F2" });
      await screen.findByRole("dialog");
      await renameInDialog("x [C]");

      await waitFor(() => {
        expect(pushNotificationMock).toHaveBeenCalledWith({
          title: "1 of 2 items not renamed",
          message: "'draft.md' no longer exists.",
          tone: "error",
          takeFocus: false,
        });
      });
      expect(openChoiceMock).not.toHaveBeenCalled();
    });
  });

  it("lets go of focus when a header button is clicked, so keys go to the pane under the pointer", async () => {
    const filesystemState = { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 };
    render(
      <PanelsDndLayer>
        <div data-pane-active="false" data-testid="pane-a">
          <FilesystemPanel tabId="tab-header-focus" paneId="pane-a" filesystemState={filesystemState} />
        </div>
        <div data-pane-active="true" data-testid="pane-b">
          <FilesystemPanel tabId="tab-header-focus" paneId="pane-b" filesystemState={filesystemState} />
        </div>
      </PanelsDndLayer>,
    );
    const paneA = within(screen.getByTestId("pane-a"));
    const paneB = within(screen.getByTestId("pane-b"));
    (await paneA.findByRole("button", { name: /Users/i })).focus();
    const sizeToggleInB = paneB.getByRole("button", { name: /Toggle icon and thumbnail size/ });

    fireEvent.mouseDown(sizeToggleInB);
    expect(document.activeElement).toBe(document.body);

    dispatchFilesystemCommand("filesystem.focusBreadcrumbInput", "pane-b");
    expect(await paneB.findByRole("textbox", { name: "Current folder path" })).toHaveFocus();
    fireEvent.mouseDown(sizeToggleInB);
    expect(paneB.queryByRole("textbox", { name: "Current folder path" })).not.toBeInTheDocument();
  });

  async function showSearchResults(paneId, query, entries) {
    dispatchFilesystemCommand("filesystem.searchCurrentSubtree", paneId);
    fireEvent.change(
      await screen.findByRole("searchbox", { name: "Search current folder and subfolders" }),
      { target: { value: query } },
    );
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("filesystem_search_start", expect.objectContaining({ query }));
    });
    const [, { searchId }] = invoke.mock.calls.findLast(([command]) => command === "filesystem_search_start");
    await filesystemSearchCallback({ payload: { searchId, entries, done: true, truncated: false } });
  }

  it("clears the selection when the search options change during a search", async () => {
    const onFilesystemStateChange = vi.fn();
    renderFilesystemPanel({
      tabId: "tab-search-options-selection",
      paneId: "pane-search-options-selection",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      onFilesystemStateChange,
    });
    await screen.findByRole("button", { name: /notes\.txt/i });
    await showSearchResults("pane-search-options-selection", "notes", [
      { name: "notes.txt", path: "C:\\notes.txt", is_dir: false },
    ]);
    fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedPaths: ["C:\\notes.txt"],
      }));
    });

    fireEvent.click(screen.getByRole("button", { name: "Use regular expression" }));

    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ selectedPaths: [] }));
    });
  });

  function mockHiddenEntries() {
    const hiddenFixture = {
      "C:\\": [
        { name: "Users", path: "C:\\Users", is_dir: true, is_hidden: false },
        { name: "$Recycle.Bin", path: "C:\\$Recycle.Bin", is_dir: true, is_hidden: true },
        { name: "notes.txt", path: "C:\\notes.txt", is_dir: false, is_hidden: false },
        { name: "pagefile.sys", path: "C:\\pagefile.sys", is_dir: false, is_hidden: true },
      ],
      "C:\\Users": [
        { name: "Projects", path: "C:\\Users\\Projects", is_dir: true, is_hidden: false },
        { name: "AppData", path: "C:\\Users\\AppData", is_dir: true, is_hidden: true },
      ],
    };
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => {
      const folderEntries = hiddenFixture[payload?.path];
      if (command === "list_directory_page" && folderEntries) {
        const entries = folderEntries.filter((entry) => payload.showHidden !== false || !entry.is_hidden);
        return { entries, hasMore: false, totalCount: entries.length };
      }
      if (command === "list_directory" && folderEntries) return folderEntries;
      return baseInvoke(command, payload);
    });
  }

  // Returns a setter that rerenders the panel with another hidden-files preference.
  function renderHiddenEntriesPanel(showHiddenFiles) {
    const props = {
      paneId: "pane-hidden",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, expandedPaths: ["C:\\Users"] },
    };
    const view = renderFilesystemPanel({ ...props, showHiddenFiles });
    return (nextShowHiddenFiles) => view.rerender(<PanelsDndLayer>
      <FilesystemPanel {...props} showHiddenFiles={nextShowHiddenFiles} />
    </PanelsDndLayer>);
  }

  it("dims hidden entries when shown and drops them from the listing and expanded folders when hidden", async () => {
    mockHiddenEntries();
    const setShowHiddenFiles = renderHiddenEntriesPanel(true);

    const pagefileButton = await screen.findByRole("button", { name: /pagefile\.sys/i });
    expect(pagefileButton.className).toMatch(/hiddenEntry/);
    expect(await screen.findByRole("button", { name: /AppData/i })).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({
      path: "C:\\",
      showHidden: true,
    }));

    setShowHiddenFiles(false);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /pagefile\.sys/i })).not.toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /Recycle\.Bin/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /AppData/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Projects/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /notes\.txt/i })).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({
      path: "C:\\",
      showHidden: false,
      refresh: false,
    }));

    setShowHiddenFiles(true);

    expect(await screen.findByRole("button", { name: /pagefile\.sys/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /AppData/i })).toBeInTheDocument();
  });

  it("drops a selected hidden entry from the selection once hidden files are hidden", async () => {
    mockHiddenEntries();
    const setShowHiddenFiles = renderHiddenEntriesPanel(true);
    const pagefileButton = await screen.findByRole("button", { name: /pagefile\.sys/i });
    fireEvent.click(pagefileButton);
    expect(pagefileButton).toHaveAttribute("aria-selected", "true");

    setShowHiddenFiles(false);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /pagefile\.sys/i })).not.toBeInTheDocument();
    });
    dispatchFilesystemCommand("filesystem.deleteSelected", "pane-hidden");
    await flushPromises();

    expect(openConfirmMock).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("delete_paths", expect.anything());
  });

  it("cuts only the shown items once a selected item in an opened folder is hidden", async () => {
    mockHiddenEntries();
    const setShowHiddenFiles = renderHiddenEntriesPanel(true);
    fireEvent.click(await screen.findByRole("button", { name: /AppData/i }));
    fireEvent.click(screen.getByRole("button", { name: /notes\.txt/i }), { ctrlKey: true });

    setShowHiddenFiles(false);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /AppData/i })).not.toBeInTheDocument();
    });
    // App sends Ctrl+X with the pane's saved selection, which still holds AppData: listing C:\ again
    // only drops what C:\ itself no longer lists.
    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.cut",
          context: {
            source: "shortcut",
            targetPaneId: "pane-hidden",
            selectedPaths: ["C:\\Users\\AppData", "C:\\notes.txt"],
          },
        },
      }));
    });

    expect(invoke).toHaveBeenCalledWith("filesystem_clipboard_set", { paths: ["C:\\notes.txt"], mode: "cut" });
  });

  it("leaves hidden folders out of path suggestions when hidden files are hidden", async () => {
    mockHiddenEntries();
    const setShowHiddenFiles = renderHiddenEntriesPanel(true);
    await screen.findByRole("button", { name: /notes\.txt/i });
    fireEvent.click(screen.getByRole("navigation", { name: "Current path" }));
    const pathInput = await screen.findByRole("textbox", { name: "Current folder path" });
    act(() => pathInput.focus());

    // The draft starts as the current path, so a different spelling is needed to trigger a change.
    fireEvent.change(pathInput, { target: { value: "C:/" } });
    expect(await screen.findByRole("button", { name: /C:\\\$Recycle\.Bin/i })).toBeInTheDocument();

    setShowHiddenFiles(false);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /C:\\\$Recycle\.Bin/i })).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /C:\\Users/i })).toBeInTheDocument();
  });

  it("searches without hidden entries once hidden files are hidden", async () => {
    mockHiddenEntries();
    renderHiddenEntriesPanel(false);
    await screen.findByRole("button", { name: /notes\.txt/i });

    dispatchFilesystemCommand("filesystem.searchCurrentSubtree", "pane-hidden");
    fireEvent.change(
      await screen.findByRole("searchbox", { name: "Search current folder and subfolders" }),
      { target: { value: "notes" } },
    );

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("filesystem_search_start", expect.objectContaining({
        query: "notes",
        options: expect.objectContaining({ skipHidden: true }),
      }));
    });
  });

  it("clears a search selection holding a hidden entry once hidden files are hidden", async () => {
    mockHiddenEntries();
    const onFilesystemStateChange = vi.fn();
    const props = {
      tabId: "tab-hidden-search",
      paneId: "pane-hidden-search",
      filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      onFilesystemStateChange,
    };
    const view = renderFilesystemPanel({ ...props, showHiddenFiles: true });
    await screen.findByRole("button", { name: /notes\.txt/i });
    await showSearchResults("pane-hidden-search", "s", [
      { name: "notes.txt", path: "C:\\notes.txt", is_dir: false, is_hidden: false },
      { name: "pagefile.sys", path: "C:\\pagefile.sys", is_dir: false, is_hidden: true },
    ]);
    fireEvent.click(await screen.findByRole("button", { name: /notes\.txt/i }));
    fireEvent.click(screen.getByRole("button", { name: /pagefile\.sys/i }), { shiftKey: true });
    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedPaths: ["C:\\notes.txt", "C:\\pagefile.sys"],
      }));
    });

    view.rerender(<PanelsDndLayer>
      <FilesystemPanel {...props} showHiddenFiles={false} />
    </PanelsDndLayer>);

    await waitFor(() => {
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ selectedPaths: [] }));
    });
  });

  it("renames the item the Windows menu was opened on, not the earlier selection", async () => {
    renderFilesystemPanel({ paneId: "pane-shell-menu" });
    const baseInvoke = invoke.getMockImplementation();
    invoke.mockImplementation(async (command, payload) => (
      command === "filesystem_show_shell_menu" ? "rename" : baseInvoke(command, payload)
    ));

    const driveButton = await screen.findByRole("button", { name: /C:\\/i });
    fireEvent.doubleClick(driveButton);
    fireEvent.click(await screen.findByRole("button", { name: /draft\.md/i }));

    act(() => {
      window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
        detail: {
          commandId: "filesystem.showShellMenu",
          context: {
            source: "context-menu",
            targetPaneId: "pane-shell-menu",
            targetType: "file",
            targetScope: "tree-entry",
            targetPath: "C:\\notes.txt",
            selectedPaths: ["C:\\notes.txt"],
            pointerX: 12,
            pointerY: 34,
          },
        },
      }));
    });

    expect(invoke).toHaveBeenCalledWith("filesystem_show_shell_menu", {
      target: { kind: "items", paths: ["C:\\notes.txt"] },
      x: 12,
      y: 34,
      extended: false,
    });
    expect(await screen.findByRole("textbox")).toHaveValue("notes.txt");
  });

  describe("foldable grid", () => {
    // Only the foldable grid reports this width; the panel around it is wider by its paddings.
    let foldableGridWidthPx;

    beforeEach(() => {
      foldableGridWidthPx = 600;
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function getClientWidth() {
        return this.dataset.testid === "filesystem-foldable-grid" ? foldableGridWidthPx : foldableGridWidthPx + 64;
      });
    });

    function renderFoldableGrid(filesystemState = {}, props = {}) {
      return renderFilesystemPanel({
        tabId: "tab-foldable",
        paneId: "pane-foldable",
        ...props,
        filesystemState: {
          currentDrive: "C:\\",
          currentPath: "C:\\",
          scrollTop: 0,
          viewType: "foldable-grid",
          ...filesystemState,
        },
      });
    }

    // The entries the foldable grid shows, in reading order.
    function getShownPaths() {
      return Array.from(screen.getByTestId("filesystem-foldable-grid").querySelectorAll("[data-context-id]"))
        .map((element) => element.dataset.contextId);
    }

    // The block a tile is drawn in: all the lines of its folder's files between two folder rows.
    function getTileRun(tile) {
      return tile.closest("[style*='--line-cols']");
    }

    // The sizes a tile gets from its run, as its styles read them.
    function getTileSizes(tile) {
      const style = getComputedStyle(tile);
      const readPx = (name) => Number.parseFloat(style.getPropertyValue(name));
      return {
        columnCount: Number(style.getPropertyValue("--line-cols")),
        cellWidthPx: readPx("--grid-cell-width"),
        previewSizePx: readPx("--grid-preview-size"),
        lineHeightPx: readPx("--tile-line-height"),
      };
    }

    function isBefore(element, laterElement) {
      return Boolean(element.compareDocumentPosition(laterElement) & Node.DOCUMENT_POSITION_FOLLOWING);
    }

    // The returned function resizes the foldable grid and reports it to the ResizeObservers made
    // after this call, as a browser would.
    function observeFoldableGridResizes() {
      const reportResizes = new Set();
      vi.stubGlobal("ResizeObserver", class {
        constructor(callback) {
          this.callback = callback;
        }

        observe() {
          reportResizes.add(this.callback);
        }

        unobserve() { /* the test reports every resize to every observer */ }

        disconnect() {
          reportResizes.delete(this.callback);
        }
      });
      return (widthPx) => {
        foldableGridWidthPx = widthPx;
        act(() => reportResizes.forEach((reportResize) => reportResize([])));
      };
    }

    // C:\ holds the folder Media (files m1..m3), then the files a..f. At 600 px and 128 px
    // thumbnails a root line holds 4 tiles, so the lines are [Media] [a b c d] [e f]. Entries put
    // into the returned array show up in later listings of C:\.
    function mockMediaListing() {
      const rootEntries = [
        { name: "Media", path: "C:\\Media", is_dir: true },
        ...["a", "b", "c", "d", "e", "f"].map((name) => ({ name, path: `C:\\${name}`, is_dir: false })),
      ];
      const mediaEntries = ["m1", "m2", "m3"].map((name) => ({ name, path: `C:\\Media\\${name}`, is_dir: false }));
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        if (command === "list_directory_page" && payload?.path === "C:\\") {
          const entries = rootEntries.slice(payload.offset, payload.offset + payload.limit);
          const hasMore = payload.offset + entries.length < rootEntries.length;
          return { entries, hasMore, totalCount: rootEntries.length };
        }
        if (command === "list_directory" && payload?.path === "C:\\Media")
          return mediaEntries.map((entry) => ({ ...entry }));
        return baseInvoke(command, payload);
      });
      return rootEntries;
    }

    // Another program changed something in C:\: its watcher reports it, and C:\ is listed again.
    async function reportRootChange(changedPath) {
      const rootWatchId = invoke.mock.calls.findLast(([command, payload]) => (
        command === "filesystem_watch_start" && payload?.path === "C:\\"
      ))?.[1]?.watchId;
      await filesystemWatchCallback({ payload: { watchId: rootWatchId, changedPath } });
    }

    function pressInFoldableGrid(key, options = {}) {
      fireEvent.keyDown(screen.getByTestId("filesystem-foldable-grid"), { key, ...options });
    }

    it("shows folders as rows and files as tiles once switched to the view", async () => {
      renderFilesystemPanel({
        paneId: "pane-foldable-switch",
        filesystemState: { currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0 },
      });
      await screen.findByRole("button", { name: /notes\.txt/i });
      expect(screen.queryByTestId("filesystem-foldable-grid")).not.toBeInTheDocument();

      dispatchFilesystemCommand("filesystem.view.foldableGrid", "pane-foldable-switch");

      const foldableGrid = await screen.findByTestId("filesystem-foldable-grid");
      expect(getShownPaths()).toEqual(["C:\\Users", "C:\\Temp", "C:\\notes.txt", "C:\\draft.md", "C:\\.grayspace"]);
      const usersRow = within(foldableGrid).getByRole("button", { name: /Users/ });
      expect(usersRow.querySelector("[data-entry-expander]")).toBeTruthy();
      expect(within(usersRow).getByText("Folder")).toBeInTheDocument();
      const notesTile = within(foldableGrid).getByRole("button", { name: "notes.txt" });
      const draftTile = within(foldableGrid).getByRole("button", { name: "draft.md" });
      expect(notesTile.className).toMatch(/cell/);
      expect(notesTile.querySelector("[data-entry-expander]")).toBeNull();
      expect(within(notesTile).queryByText("File")).not.toBeInTheDocument();
      expect(getTileRun(notesTile)).toBe(getTileRun(draftTile));
      expect(screen.getByTestId("filesystem-panel-scroll-container").className).toMatch(/gridPanelBody/);
    });

    it("opens a folder in place from its expander: its subfolders as rows, then its files as tiles, one level in", async () => {
      const onCurrentPathChange = vi.fn();
      // No tab: Users is a workspace folder, which a tab would open in a new tab.
      renderFoldableGrid({}, { tabId: "", onCurrentPathChange });
      const usersRow = await screen.findByRole("button", { name: /Users/ });

      fireEvent.click(usersRow.querySelector("[data-entry-expander]"));

      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      expect(getShownPaths()).toEqual([
        "C:\\Users",
        "C:\\Users\\Projects",
        "C:\\Users\\todo.txt",
        "C:\\Users\\.grayspace",
        "C:\\Temp",
        "C:\\notes.txt",
        "C:\\draft.md",
        "C:\\.grayspace",
      ]);
      expect(todoTile.className).toMatch(/cell/);
      // The rows' indent guide runs on through the tiles.
      expect(screen.getByRole("button", { name: /Projects/ }).querySelectorAll("[class*='indentGuide']")).toHaveLength(1);
      expect(getTileRun(todoTile).querySelectorAll("[class*='indentGuide']")).toHaveLength(1);
      expect(usersRow).toHaveAttribute("aria-selected", "false");
      expect(onCurrentPathChange).toHaveBeenLastCalledWith("C:\\");

      fireEvent.click(usersRow.querySelector("[data-entry-expander]"));
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "todo.txt" })).not.toBeInTheDocument();
      });
      expect(screen.queryByRole("button", { name: /Projects/ })).not.toBeInTheDocument();

      // A double-click on the expander stays there; one on the row goes into the folder.
      fireEvent.doubleClick(usersRow.querySelector("[data-entry-expander]"));
      await flushPromises();
      expect(onCurrentPathChange).toHaveBeenLastCalledWith("C:\\");
      expect(usersRow).toHaveAttribute("aria-selected", "false");

      fireEvent.doubleClick(usersRow);
      await waitFor(() => {
        expect(onCurrentPathChange).toHaveBeenLastCalledWith("C:\\Users");
      });
    });

    it("selects a Shift+click range in reading order, across levels", async () => {
      const onFilesystemStateChange = vi.fn();
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] }, { onFilesystemStateChange });
      fireEvent.click(await screen.findByRole("button", { name: "todo.txt" }));

      fireEvent.click(screen.getByRole("button", { name: "notes.txt" }), { shiftKey: true });

      const range = ["C:\\Users\\todo.txt", "C:\\Users\\.grayspace", "C:\\Temp", "C:\\notes.txt"];
      await waitFor(() => {
        expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ selectedPaths: range }));
      });
      expect(getShownSelection()).toEqual(range);
    });

    // The tiles' cells and gaps fill their level's width, but for under a pixel per cell lost to
    // rounding, so no column is left empty.
    function expectTilesToFillLine(tile, lineWidthPx) {
      const { columnCount, cellWidthPx } = getTileSizes(tile);
      const filledWidthPx = columnCount * cellWidthPx + (columnCount - 1) * 8;
      expect(filledWidthPx).toBeLessThanOrEqual(lineWidthPx);
      expect(filledWidthPx).toBeGreaterThan(lineWidthPx - columnCount);
    }

    it("gives an opened folder its parent's columns, in tiles a little smaller that fill the folder's width", async () => {
      // 602 px, so the cells don't divide evenly and must round down to fit.
      foldableGridWidthPx = 602;
      renderFoldableGrid({ thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      const notesTile = screen.getByRole("button", { name: "notes.txt" });

      // As in grid view, 602 px minus 8 px padding each side holds 4 cells of at least 138 px with
      // 8 px gaps, widened to 140 px: 130 px previews on 170 px lines.
      expect(getTileSizes(notesTile)).toEqual({ columnCount: 4, cellWidthPx: 140, previewSizePx: 130, lineHeightPx: 170 });
      expectTilesToFillLine(notesTile, 586);
      // One level in, the 24 px indent leaves 562 px: still 4 cells, of 134 px, under 10% narrower
      // than 138 px.
      expect(getTileSizes(todoTile)).toEqual({ columnCount: 4, cellWidthPx: 134, previewSizePx: 124, lineHeightPx: 164 });
      expectTilesToFillLine(todoTile, 562);
      // Folder rows stay 32 px tall.
      expect(screen.getByTestId("filesystem-foldable-grid").style.getPropertyValue("--entry-row-height")).toBe("32px");
    });

    it("drops a column in a level whose tiles would shrink by more than 10% to keep their parent's, and fills its width", async () => {
      // Users > Projects > Site > Assets, each holding a file: tiles 1 to 4 levels in.
      const nestedEntries = {
        "C:\\Users\\Projects": [
          { name: "plan.md", path: "C:\\Users\\Projects\\plan.md", is_dir: false },
          { name: "Site", path: "C:\\Users\\Projects\\Site", is_dir: true },
        ],
        "C:\\Users\\Projects\\Site": [
          { name: "index.html", path: "C:\\Users\\Projects\\Site\\index.html", is_dir: false },
          { name: "Assets", path: "C:\\Users\\Projects\\Site\\Assets", is_dir: true },
        ],
        "C:\\Users\\Projects\\Site\\Assets": [
          { name: "logo.png", path: "C:\\Users\\Projects\\Site\\Assets\\logo.png", is_dir: false },
        ],
      };
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => (
        command === "list_directory" && nestedEntries[payload?.path]
          ? nestedEntries[payload.path].map((entry) => ({ ...entry }))
          : baseInvoke(command, payload)
      ));
      renderFoldableGrid({ thumbnailSizePx: 128, expandedPaths: ["C:\\Users", ...Object.keys(nestedEntries)] });
      const logoTile = await screen.findByRole("button", { name: "logo.png" });

      // Each level in is 16 px narrower. The 4 columns stay while their cells are at least 90% of
      // 138 px: 130 px in 544 px two levels in, 126 px in 528 px three in.
      const planTile = screen.getByRole("button", { name: "plan.md" });
      const indexTile = screen.getByRole("button", { name: "index.html" });
      expect(getTileSizes(planTile)).toMatchObject({ columnCount: 4, cellWidthPx: 130 });
      expect(getTileSizes(indexTile)).toMatchObject({ columnCount: 4, cellWidthPx: 126 });
      expectTilesToFillLine(planTile, 544);
      expectTilesToFillLine(indexTile, 528);
      // Four levels in, 4 cells would be 122 px. 3 cells of at least 138 px fit in 512 px, widened
      // to 165 px.
      expect(getTileSizes(logoTile)).toEqual({ columnCount: 3, cellWidthPx: 165, previewSizePx: 155, lineHeightPx: 195 });
      expectTilesToFillLine(logoTile, 512);
    });

    it("shows a loading line under a folder listed for the first time, then what it holds", async () => {
      const usersListingGate = Promise.withResolvers();
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        if (command === "list_directory" && payload?.path === "C:\\Users") await usersListingGate.promise;
        return baseInvoke(command, payload);
      });
      renderFoldableGrid();
      const usersRow = await screen.findByRole("button", { name: /Users/ });

      fireEvent.click(usersRow.querySelector("[data-entry-expander]"));

      const loadingRow = (await screen.findByText("Loading...")).closest("button");
      expect(loadingRow).not.toHaveAttribute("data-context-id");
      expect(loadingRow.querySelectorAll("[class*='indentGuide']")).toHaveLength(1);
      expect(isBefore(usersRow, loadingRow)).toBe(true);
      expect(isBefore(loadingRow, screen.getByRole("button", { name: /Temp/ }))).toBe(true);

      await act(async () => {
        usersListingGate.resolve();
      });

      expect(await screen.findByRole("button", { name: "todo.txt" })).toBeInTheDocument();
      expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
    });

    it("asks for thumbnails of every tile it renders, nested ones included, at grid view's cached sizes", async () => {
      function getLatestThumbnailItems() {
        const latestCall = invoke.mock.calls.findLast(([command]) => command === "thumbnail_resolve_batch");
        return latestCall?.[1]?.request?.items ?? [];
      }
      const filesystemState = { thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] };
      const { unmount } = renderFoldableGrid(filesystemState);
      await screen.findByRole("button", { name: "todo.txt" });

      // Files only, in reading order; 128 px previews fill their 140 px cells and use the 256 px cache.
      await waitFor(() => {
        expect(getLatestThumbnailItems()).toEqual(["C:\\Users\\todo.txt", "C:\\notes.txt", "C:\\draft.md"]
          .map((sourcePath) => ({ sourcePath, sizeHintPx: 256, priority: "visible" })));
      });
      unmount();

      // From 192 px up, previews can pass 256 px, so the 512 px cache is used.
      invoke.mockClear();
      const { unmount: unmountLarge } = renderFoldableGrid({ ...filesystemState, thumbnailSizePx: 192 });
      await screen.findByRole("button", { name: "todo.txt" });
      await waitFor(() => {
        expect(getLatestThumbnailItems()[0]).toEqual(expect.objectContaining({ sizeHintPx: 512 }));
      });
      unmountLarge();

      // Small icons keep their size at every level, and the small cache.
      invoke.mockClear();
      renderFoldableGrid({ ...filesystemState, thumbnailSizePx: 48 });
      const smallTodoTile = await screen.findByRole("button", { name: "todo.txt" });
      expect(getTileSizes(smallTodoTile).previewSizePx).toBe(48);
      expect(getTileSizes(screen.getByRole("button", { name: "notes.txt" })).previewSizePx).toBe(48);
      await waitFor(() => {
        expect(getLatestThumbnailItems()[0]).toEqual(expect.objectContaining({ sizeHintPx: 64 }));
      });
    });

    it("styles workspace folders among the rows it renders, nested ones included", async () => {
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => (
        command === "filesystem_resolve_workspace_folders"
          ? Object.fromEntries(payload.paths.map((path) => [path, path === "C:\\Users\\Projects"]))
          : baseInvoke(command, payload)
      ));
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] });

      const projectsRow = await screen.findByRole("button", { name: /Projects/ });
      await waitFor(() => {
        expect(projectsRow.className).toMatch(/configEntry/);
      });
    });

    it("renders only the lines near the viewport in large folders, and pages, thumbnails and workspace folders follow them", async () => {
      // One column: each file is a 62 px tile line (22 px previews).
      foldableGridWidthPx = 0;
      const largeEntries = Array.from({ length: 500 }, (_, index) => {
        const name = `file-${String(index).padStart(4, "0")}.txt`;
        return { name, path: `C:\\${name}`, is_dir: false };
      });
      largeEntries[330] = { name: "Workspace", path: "C:\\Workspace", is_dir: true };
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        if (command === "filesystem_resolve_workspace_folders")
          return Object.fromEntries(payload.paths.map((path) => [path, path === "C:\\Workspace"]));
        if (command !== "list_directory_page" || payload?.path !== "C:\\") return baseInvoke(command, payload);
        const pageEntries = largeEntries.slice(payload.offset, payload.offset + payload.limit);
        const hasMore = payload.offset + pageEntries.length < largeEntries.length;
        return { entries: pageEntries, hasMore, totalCount: largeEntries.length };
      });
      renderFoldableGrid();

      expect(await screen.findByRole("button", { name: "file-0000.txt" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /file-04\d\d\.txt/ })).not.toBeInTheDocument();

      // The folder tree's window, kept for that view, stays at the top.
      const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
      scrollContainer.scrollTop = 330 * 62;
      fireEvent.scroll(scrollContainer);

      const workspaceRow = await screen.findByRole("button", { name: /Workspace/ });
      expect(screen.getAllByRole("button", { name: /file-\d{4}\.txt/ }).length).toBeLessThan(450);
      expect(invoke).toHaveBeenCalledWith("list_directory_page", expect.objectContaining({ path: "C:\\", offset: 120 }));
      await waitFor(() => {
        expect(workspaceRow.className).toMatch(/configEntry/);
      });
      await waitFor(() => {
        const latestCall = invoke.mock.calls.findLast(([command]) => command === "thumbnail_resolve_batch");
        expect(latestCall[1].request.items).toContainEqual(expect.objectContaining({ sourcePath: "C:\\file-0331.txt" }));
      });
    });

    it("scrolls to a line outside the window of a large folder when Up/Down loop around, and the tile renders selected", async () => {
      // 600 px hold 7 columns of 22 px previews: 300 files are 43 lines of 62 px, the last one
      // holding file-0294 to file-0299.
      mockLongListing(300);
      renderFoldableGrid();
      const firstTile = await screen.findByRole("button", { name: "file-0000.txt" });
      const scrollContainer = layOutList(screen.getByTestId("filesystem-foldable-grid").firstElementChild, 5 * 62);

      fireEvent.click(firstTile);
      pressInFoldableGrid("ArrowUp");
      // file-0294, in the same column on the last line (42), below the view.
      expect(screen.queryByRole("button", { name: "file-0294.txt" })).not.toBeInTheDocument();
      expect(scrollContainer.scrollTop).toBe(40 + 43 * 62 - 5 * 62);
      fireEvent.scroll(scrollContainer);
      expect(await screen.findByRole("button", { name: "file-0294.txt" })).toHaveAttribute("aria-selected", "true");

      pressInFoldableGrid("ArrowDown");
      expect(screen.queryByRole("button", { name: "file-0000.txt" })).not.toBeInTheDocument();
      expect(scrollContainer.scrollTop).toBe(40);
      fireEvent.scroll(scrollContainer);
      await waitFor(() => {
        expect(getShownSelection()).toEqual(["C:\\file-0000.txt"]);
      });
    });

    it("shows folder results as rows with their location and file results as one block of tiles, below the status line", async () => {
      renderFoldableGrid();
      await screen.findByRole("button", { name: "notes.txt" });

      await showSearchResults("pane-foldable", "o", [
        { name: "todo.txt", path: "C:\\Users\\todo.txt", is_dir: false },
        { name: "Projects", path: "C:\\Users\\Projects", is_dir: true },
        { name: "notes.txt", path: "C:\\notes.txt", is_dir: false },
      ]);

      const projectsRow = await screen.findByRole("button", { name: /Projects/ });
      expect(isBefore(screen.getByRole("status"), screen.getByTestId("filesystem-foldable-grid"))).toBe(true);
      expect(getShownPaths()).toEqual(["C:\\Users\\Projects", "C:\\notes.txt", "C:\\Users\\todo.txt"]);
      expect(projectsRow.querySelector("[data-entry-expander]")).toBeTruthy();
      expect(within(projectsRow).getByText("Users")).toBeInTheDocument();
      const todoTile = screen.getByRole("button", { name: "todo.txt" });
      expect(todoTile.className).toMatch(/cell/);
      expect(within(todoTile).queryByText("Users")).not.toBeInTheDocument();
      expect(getTileRun(todoTile)).toBe(getTileRun(screen.getByRole("button", { name: "notes.txt" })));
      // A file result takes drops for the folder it is in, not for the searched one.
      expect(todoTile).toHaveAttribute("data-drop-destination-path", "C:\\Users");
    });

    it("filters the top level only and says above the grid when nothing matches", async () => {
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] });
      await screen.findByRole("button", { name: "todo.txt" });

      dispatchFilesystemCommand("filesystem.filterCurrentFolder", "pane-foldable");
      const filterInput = await screen.findByRole("searchbox", { name: "Filter current folder" });
      fireEvent.change(filterInput, { target: { value: "users" } });

      // The opened Users matches, and shows all it holds.
      await waitFor(() => {
        expect(getShownPaths()).toEqual([
          "C:\\Users",
          "C:\\Users\\Projects",
          "C:\\Users\\todo.txt",
          "C:\\Users\\.grayspace",
        ]);
      });

      fireEvent.change(filterInput, { target: { value: "zzz" } });
      const unmatchedNote = await screen.findByText('No items match "zzz".');
      await waitFor(() => {
        expect(isBefore(unmatchedNote, screen.getByTestId("filesystem-foldable-grid"))).toBe(true);
      });
    });

    it("renames a tile inside an opened folder on F2", async () => {
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });

      fireEvent.click(todoTile);
      todoTile.focus();
      fireEvent.keyDown(todoTile, { key: "F2" });

      const renameInput = await screen.findByRole("textbox");
      expect(renameInput).toHaveValue("todo.txt");
      expect(renameInput.className).toMatch(/cellRenameInput/);
      fireEvent.change(renameInput, { target: { value: "done.txt" } });
      fireEvent.keyDown(renameInput, { key: "Enter" });

      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("rename_path", {
          path: "C:\\Users\\todo.txt",
          newName: "done.txt",
        });
      });
      expect(await screen.findByRole("button", { name: "done.txt" })).toBeInTheDocument();
    });

    it("keeps a tile, and its focus, when an item is added before it or the columns change", async () => {
      const rootEntries = mockMediaListing();
      const resizeFoldableGrid = observeFoldableGridResizes();
      renderFoldableGrid({ thumbnailSizePx: 128 });
      const dTile = await screen.findByRole("button", { name: "d" });
      dTile.focus();

      // a0 pushes d onto the next line: [a a0 b c] [d e f].
      rootEntries.splice(2, 0, { name: "a0", path: "C:\\a0", is_dir: false });
      await reportRootChange("C:\\a0");
      await screen.findByRole("button", { name: "a0" });
      expect(screen.getByRole("button", { name: "d" })).toBe(dTile);
      expect(dTile).toHaveFocus();

      // At 2 columns d moves down a line again: [a a0] [b c] [d e] [f].
      resizeFoldableGrid(400);
      expect(getTileRun(dTile).style.getPropertyValue("--line-cols")).toBe("2");
      expect(screen.getByRole("button", { name: "d" })).toBe(dTile);
      expect(dTile).toHaveFocus();
    });

    it("keeps what was typed into a tile's rename when an item is added before it or the columns change", async () => {
      const rootEntries = mockMediaListing();
      const resizeFoldableGrid = observeFoldableGridResizes();
      renderFoldableGrid({ thumbnailSizePx: 128 });
      const dTile = await screen.findByRole("button", { name: "d" });
      fireEvent.click(dTile);
      dTile.focus();
      fireEvent.keyDown(dTile, { key: "F2" });
      const renameInput = await screen.findByRole("textbox");
      fireEvent.change(renameInput, { target: { value: "d-renamed" } });

      rootEntries.splice(2, 0, { name: "a0", path: "C:\\a0", is_dir: false });
      await reportRootChange("C:\\a0");
      await screen.findByRole("button", { name: "a0" });
      expect(screen.getByRole("textbox")).toBe(renameInput);
      expect(renameInput).toHaveValue("d-renamed");

      resizeFoldableGrid(400);
      expect(getTileRun(renameInput).style.getPropertyValue("--line-cols")).toBe("2");
      expect(screen.getByRole("textbox")).toBe(renameInput);
      expect(renameInput).toHaveValue("d-renamed");
    });

    it("asks for thumbnails again when a folder is listed again, but not for a resize that keeps every column count", async () => {
      const resizeFoldableGrid = observeFoldableGridResizes();
      renderFoldableGrid({ thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      const countThumbnailBatches = () => (
        invoke.mock.calls.filter(([command]) => command === "thumbnail_resolve_batch").length
      );
      await waitFor(() => {
        expect(countThumbnailBatches()).toBeGreaterThan(0);
      });
      await flushPromises(100);
      const batchCount = countThumbnailBatches();

      // 604 px widens the cells to 141 px at the root and to 135 px in Users; the lines still hold
      // 4 tiles at both levels.
      resizeFoldableGrid(604);
      await flushPromises(100);
      expect(getTileSizes(screen.getByRole("button", { name: "notes.txt" })))
        .toMatchObject({ columnCount: 4, cellWidthPx: 141 });
      expect(getTileSizes(todoTile)).toMatchObject({ columnCount: 4, cellWidthPx: 135 });
      expect(countThumbnailBatches()).toBe(batchCount);

      // Users is listed again (todo.txt was edited), so its thumbnail may be out of date.
      let usersWatchId;
      await waitFor(() => {
        usersWatchId = invoke.mock.calls.findLast(([command, payload]) => (
          command === "filesystem_watch_start" && payload?.path === "C:\\Users"
        ))?.[1]?.watchId;
        expect(usersWatchId).toEqual(expect.any(String));
      });
      await filesystemWatchCallback({ payload: { watchId: usersWatchId, changedPath: "C:\\Users\\todo.txt" } });
      await waitFor(() => {
        expect(countThumbnailBatches()).toBe(batchCount + 1);
      });
    });

    it("opens a closed folder something was created in from its menu, and renames the new row there", async () => {
      renderFoldableGrid();
      await screen.findByRole("button", { name: /Users/ });

      act(() => {
        window.dispatchEvent(new CustomEvent(APP_COMMAND_EVENT, {
          detail: {
            commandId: "filesystem.createFolder",
            context: {
              source: "context-menu",
              targetPaneId: "pane-foldable",
              targetType: "folder",
              targetScope: "tree-entry",
              targetPath: "C:\\Users",
            },
          },
        }));
      });

      const renameInput = await screen.findByRole("textbox");
      expect(renameInput).toHaveValue("New folder");
      expect(screen.getByTestId("filesystem-foldable-grid")).toContainElement(renameInput);
      expect(screen.getByRole("button", { name: "todo.txt" })).toBeInTheDocument();
      // The new folder's row, renamed in place inside the opened Users.
      expect(renameInput.className).toMatch(/entryRenameInput/);
      expect(isBefore(screen.getByRole("button", { name: /^Users/ }), renameInput)).toBe(true);
      expect(isBefore(renameInput, screen.getByRole("button", { name: /^Temp/ }))).toBe(true);
      // Users is listed only once the folder exists, so the listing holds it.
      const createIndex = invoke.mock.calls.findIndex(([command]) => command === "create_folder");
      const usersListingIndex = invoke.mock.calls.findIndex(([command, payload]) => (
        command === "list_directory" && payload?.path === "C:\\Users"
      ));
      expect(createIndex).toBeGreaterThanOrEqual(0);
      expect(usersListingIndex).toBeGreaterThan(createIndex);
    });

    it("lets nested tiles be dragged, and drops on them go into their folder, whose row lights up", async () => {
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] }, { paneId: "pane-foldable-dnd" });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      const usersRow = screen.getByRole("button", { name: /^Users/ });
      expect(todoTile).toHaveAttribute("data-drop-destination-path", "C:\\Users");
      expect(todoTile).toHaveAttribute("data-context-scope", "tree-entry");
      expect(useDraggable).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ sourcePath: "C:\\Users\\todo.txt", sourcePaneId: "pane-foldable-dnd" }),
      }));

      dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
      dndCallbacks.onDragOver?.({
        active: { id: "entry:C:\\notes.txt" },
        over: { id: "entry:C:\\Users\\todo.txt" },
      });
      await waitFor(() => {
        expect(usersRow.className).toMatch(/dropTarget/);
      });
      expect(todoTile.className).not.toMatch(/cellDropTarget/);

      await dndCallbacks.onDragEnd?.({
        active: { id: "entry:C:\\notes.txt" },
        over: { id: "entry:C:\\Users\\todo.txt" },
      });
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
          source: "C:\\notes.txt",
          destinationDir: "C:\\Users",
        }));
      });
    });

    it("middle-clicks nested tiles and rows like tree rows", async () => {
      const onTabSelectedFilesChange = vi.fn();
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] }, { tabId: "tab-foldable-middle", onTabSelectedFilesChange });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });

      fireEvent.mouseDown(todoTile, { button: 1 });
      fireEvent.mouseUp(todoTile, { button: 1 });
      expect(onTabSelectedFilesChange).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedPaths: ["C:\\Users\\todo.txt"],
        previewOpenMode: "pinned",
      }));

      const projectsRow = screen.getByRole("button", { name: /Projects/ });
      fireEvent.mouseDown(projectsRow, { button: 1 });
      fireEvent.mouseUp(projectsRow, { button: 1 });
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("workspace_open_folder_from_tab", {
          payload: { tabId: "tab-foldable-middle", path: "C:\\Users\\Projects" },
        });
      });
    });

    it("shares opened folders with the other views, which draw them as before", async () => {
      const onFilesystemStateChange = vi.fn();
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] }, { onFilesystemStateChange });
      expect((await screen.findByRole("button", { name: "todo.txt" })).className).toMatch(/cell/);

      dispatchFilesystemCommand("filesystem.view.folderTree", "pane-foldable");
      await waitFor(() => {
        expect(screen.queryByTestId("filesystem-foldable-grid")).not.toBeInTheDocument();
      });
      expect(screen.getByRole("button", { name: /todo\.txt/ }).className).not.toMatch(/cell/);
      expect(onFilesystemStateChange).toHaveBeenLastCalledWith(expect.objectContaining({
        viewType: "folder-tree",
        expandedPaths: ["C:\\Users"],
      }));

      dispatchFilesystemCommand("filesystem.view.grid", "pane-foldable");
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: /todo\.txt/ })).not.toBeInTheDocument();
      });
      expect(screen.getByRole("button", { name: "Users" }).className).toMatch(/cell/);
      expect(screen.queryByTestId("filesystem-foldable-grid")).not.toBeInTheDocument();
    });

    it("moves by column with Up/Down, a folder row counting as column 0, and loops at the ends", async () => {
      mockMediaListing();
      renderFoldableGrid({ thumbnailSizePx: 128 });
      fireEvent.click(await screen.findByRole("button", { name: "b" }));
      expect(getTileRun(screen.getByRole("button", { name: "b" })).style.getPropertyValue("--line-cols")).toBe("4");

      pressInFoldableGrid("ArrowDown");
      expect(getShownSelection()).toEqual(["C:\\f"]);

      // Clamped to the shorter line.
      fireEvent.click(screen.getByRole("button", { name: "c" }));
      pressInFoldableGrid("ArrowDown");
      expect(getShownSelection()).toEqual(["C:\\f"]);

      fireEvent.click(screen.getByRole("button", { name: "a" }));
      pressInFoldableGrid("ArrowUp");
      expect(getShownSelection()).toEqual(["C:\\Media"]);
      pressInFoldableGrid("ArrowUp");
      expect(getShownSelection()).toEqual(["C:\\e"]);
    });

    it("opens and closes folder rows with Right/Left, and otherwise steps through the reading order up to either end", async () => {
      mockMediaListing();
      renderFoldableGrid({ thumbnailSizePx: 128 });
      const mediaRow = await screen.findByRole("button", { name: /^Media/ });

      fireEvent.click(screen.getByRole("button", { name: "d" }));
      pressInFoldableGrid("ArrowRight");
      expect(getShownSelection()).toEqual(["C:\\e"]);
      pressInFoldableGrid("ArrowLeft");
      expect(getShownSelection()).toEqual(["C:\\d"]);

      fireEvent.click(screen.getByRole("button", { name: "a" }));
      pressInFoldableGrid("ArrowLeft");
      expect(getShownSelection()).toEqual(["C:\\Media"]);
      pressInFoldableGrid("ArrowLeft");
      expect(getShownSelection()).toEqual(["C:\\Media"]);
      fireEvent.click(screen.getByRole("button", { name: "f" }));
      pressInFoldableGrid("ArrowRight");
      expect(getShownSelection()).toEqual(["C:\\f"]);

      fireEvent.click(mediaRow);
      pressInFoldableGrid("ArrowRight");
      expect(await screen.findByRole("button", { name: "m1" })).toBeInTheDocument();
      expect(getShownSelection()).toEqual(["C:\\Media"]);
      pressInFoldableGrid("ArrowRight");
      expect(getShownSelection()).toEqual(["C:\\Media\\m1"]);
      pressInFoldableGrid("ArrowLeft");
      expect(getShownSelection()).toEqual(["C:\\Media"]);
      pressInFoldableGrid("ArrowLeft");
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "m1" })).not.toBeInTheDocument();
      });
      expect(getShownSelection()).toEqual(["C:\\Media"]);
    });

    it("extends Shift ranges in reading order up to either end, and Shift+Right/Left never open or close folders", async () => {
      mockMediaListing();
      renderFoldableGrid({ thumbnailSizePx: 128 });
      const rootPaths = ["C:\\Media", "C:\\a", "C:\\b", "C:\\c", "C:\\d", "C:\\e", "C:\\f"];
      fireEvent.click(await screen.findByRole("button", { name: "b" }));

      pressInFoldableGrid("ArrowDown", { shiftKey: true });
      expect(getShownSelection()).toEqual(rootPaths.slice(2));

      // Each Shift+Up goes on from the line it reached, not from the anchor.
      fireEvent.click(screen.getByRole("button", { name: "f" }));
      pressInFoldableGrid("ArrowUp", { shiftKey: true });
      expect(getShownSelection()).toEqual(rootPaths.slice(2));
      pressInFoldableGrid("ArrowUp", { shiftKey: true });
      expect(getShownSelection()).toEqual(rootPaths);
      pressInFoldableGrid("ArrowUp", { shiftKey: true });
      pressInFoldableGrid("ArrowLeft", { shiftKey: true });
      expect(getShownSelection()).toEqual(rootPaths);

      fireEvent.click(screen.getByRole("button", { name: /^Media/ }));
      pressInFoldableGrid("ArrowRight", { shiftKey: true });
      expect(getShownSelection()).toEqual(["C:\\Media", "C:\\a"]);
      expect(screen.queryByRole("button", { name: "m1" })).not.toBeInTheDocument();

      pressInFoldableGrid("ArrowLeft", { shiftKey: true });
      pressInFoldableGrid("ArrowRight");
      await screen.findByRole("button", { name: "m1" });
      pressInFoldableGrid("ArrowLeft", { shiftKey: true });
      expect(getShownSelection()).toEqual(["C:\\Media"]);
      expect(screen.getByRole("button", { name: "m1" })).toBeInTheDocument();
    });

    it("takes arrow keys from the list and, in the active pane, from the window, once each and not while held", async () => {
      mockMediaListing();
      render(
        <PanelsDndLayer>
          <div data-pane-active="true">
            <FilesystemPanel
              tabId="tab-foldable-keys"
              paneId="pane-foldable-keys"
              filesystemState={{
                currentDrive: "C:\\",
                currentPath: "C:\\",
                scrollTop: 0,
                viewType: "foldable-grid",
                thumbnailSizePx: 128,
              }}
            />
          </div>
        </PanelsDndLayer>,
      );
      fireEvent.click(await screen.findByRole("button", { name: "b" }));

      // Nothing has focus, as after a click on a header button: the window passes the key on.
      fireEvent.keyDown(document.body, { key: "ArrowDown" });
      expect(getShownSelection()).toEqual(["C:\\f"]);

      // Handled by the list, so the window leaves it: one step up, and the folder opened only once.
      fireEvent.keyDown(screen.getByRole("button", { name: "f" }), { key: "ArrowUp" });
      expect(getShownSelection()).toEqual(["C:\\b"]);
      const mediaRow = screen.getByRole("button", { name: /^Media/ });
      fireEvent.click(mediaRow);
      fireEvent.keyDown(mediaRow, { key: "ArrowRight" });
      expect(await screen.findByRole("button", { name: "m1" })).toBeInTheDocument();

      fireEvent.keyDown(mediaRow, { key: "ArrowRight", repeat: true });
      fireEvent.keyDown(document.body, { key: "ArrowDown", repeat: true });
      expect(getShownSelection()).toEqual(["C:\\Media"]);
    });

    it.each(["folder-tree", "details"])("keeps Up/Down to the entry order and Right/Left to folders in %s view", async (viewType) => {
      renderFoldableGrid({ viewType, thumbnailSizePx: 128 });
      const usersButton = await screen.findByRole("button", { name: /^Users/ });
      const notesButton = screen.getByRole("button", { name: /notes\.txt/ });

      fireEvent.click(usersButton);
      fireEvent.keyDown(usersButton, { key: "ArrowDown" });
      expect(getShownSelection()).toEqual(["C:\\Temp"]);

      fireEvent.click(notesButton);
      fireEvent.keyDown(notesButton, { key: "ArrowRight" });
      fireEvent.keyDown(notesButton, { key: "ArrowLeft" });
      expect(getShownSelection()).toEqual(["C:\\notes.txt"]);
    });

    it("walks grid view's own rows: what open folders hold stays out, and a resize re-wraps them", async () => {
      const resizeGrid = observeFoldableGridResizes();
      renderFoldableGrid({ viewType: "grid", thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] });
      const usersButton = await screen.findByRole("button", { name: /^Users/ });
      const tempButton = screen.getByRole("button", { name: /^Temp/ });
      const draftButton = screen.getByRole("button", { name: /draft\.md/ });

      // Users is open (as the folder tree would show it), yet the rows are only the top level:
      // [Users Temp notes.txt draft.md] [.grayspace].
      fireEvent.click(tempButton);
      fireEvent.keyDown(tempButton, { key: "ArrowDown" });
      expect(getShownSelection()).toEqual(["C:\\.grayspace"]);
      // Left on the open Users doesn't close it (checked in the folder tree below).
      fireEvent.click(usersButton);
      fireEvent.keyDown(usersButton, { key: "ArrowLeft" });
      expect(getShownSelection()).toEqual(["C:\\Users"]);

      // 3 columns: [Users Temp notes.txt] [draft.md .grayspace].
      resizeGrid(450);
      fireEvent.click(tempButton);
      fireEvent.keyDown(tempButton, { key: "ArrowDown" });
      expect(getShownSelection()).toEqual(["C:\\.grayspace"]);
      fireEvent.click(draftButton);
      fireEvent.keyDown(draftButton, { key: "ArrowUp" });
      expect(getShownSelection()).toEqual(["C:\\Users"]);

      dispatchFilesystemCommand("filesystem.view.folderTree", "pane-foldable");
      expect(await screen.findByRole("button", { name: /todo\.txt/ })).toBeInTheDocument();
    });

    it("moves by column with Up/Down in grid view, and through the cells with Right/Left", async () => {
      renderFoldableGrid({ viewType: "grid", thumbnailSizePx: 128 });
      const usersButton = await screen.findByRole("button", { name: /^Users/ });
      const tempButton = screen.getByRole("button", { name: /^Temp/ });
      const draftButton = screen.getByRole("button", { name: /draft\.md/ });
      const configButton = screen.getByRole("button", { name: /\.grayspace/ });

      // 4 columns: [Users Temp notes.txt draft.md] [.grayspace]. Down clamps to the shorter row,
      // and Up loops around like every view's arrows.
      fireEvent.click(tempButton);
      fireEvent.keyDown(tempButton, { key: "ArrowDown" });
      expect(getShownSelection()).toEqual(["C:\\.grayspace"]);
      fireEvent.keyDown(configButton, { key: "ArrowUp" });
      expect(getShownSelection()).toEqual(["C:\\Users"]);
      fireEvent.keyDown(usersButton, { key: "ArrowUp" });
      expect(getShownSelection()).toEqual(["C:\\.grayspace"]);

      // Right/Left step through the cells, across a row's end, and stop at the ends.
      fireEvent.click(draftButton);
      fireEvent.keyDown(draftButton, { key: "ArrowRight" });
      expect(getShownSelection()).toEqual(["C:\\.grayspace"]);
      fireEvent.keyDown(configButton, { key: "ArrowRight" });
      expect(getShownSelection()).toEqual(["C:\\.grayspace"]);
      fireEvent.click(usersButton);
      fireEvent.keyDown(usersButton, { key: "ArrowLeft" });
      expect(getShownSelection()).toEqual(["C:\\Users"]);
      // A folder cell doesn't open in place, so Right moves on instead.
      fireEvent.keyDown(usersButton, { key: "ArrowRight" });
      expect(getShownSelection()).toEqual(["C:\\Temp"]);
      expect(invoke).not.toHaveBeenCalledWith("list_directory", expect.objectContaining({ path: "C:\\Users" }));

      // Shift+Down extends by a row and stops at the last one.
      fireEvent.keyDown(tempButton, { key: "ArrowDown", shiftKey: true });
      expect(getShownSelection()).toEqual(["C:\\Temp", "C:\\notes.txt", "C:\\draft.md", "C:\\.grayspace"]);
      fireEvent.keyDown(tempButton, { key: "ArrowDown", shiftKey: true });
      expect(getShownSelection()).toEqual(["C:\\Temp", "C:\\notes.txt", "C:\\draft.md", "C:\\.grayspace"]);
    });

    it("takes drops in the empty space between an opened folder's tiles into that folder, lighting its row and tiles", async () => {
      // Users lists todo.txt between two folders, then u1..u5: at 128 px, 4 columns in Users, so
      // two lines of one run.
      mockLaterUsersEntries().push(...["u1", "u2", "u3", "u4", "u5"].map((name) => ({
        name,
        path: `C:\\Users\\${name}`,
        is_dir: false,
      })));
      renderFoldableGrid({ thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] }, { paneId: "pane-foldable-gap" });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      const usersRow = screen.getByRole("button", { name: /^Users/ });
      const usersRun = getTileRun(todoTile);
      const laterUsersRun = getTileRun(screen.getByRole("button", { name: "u1" }));
      const rootRun = getTileRun(screen.getByRole("button", { name: "notes.txt" }));
      expect(getTileRun(screen.getByRole("button", { name: "u5" }))).toBe(laterUsersRun);
      expect(usersRun).toHaveAttribute("data-drop-destination-path", "C:\\Users");
      expect(laterUsersRun).toHaveAttribute("data-drop-destination-path", "C:\\Users");
      expect(rootRun).not.toHaveAttribute("data-drop-destination-path");
      // A droppable per line of a run, scoped to the pane: another pane can show the same tiles.
      const lineDroppables = useDroppable.mock.calls
        .map(([options]) => options)
        .filter((options) => options.data?.kind === "folder-run");
      const findLineDroppable = (id) => lineDroppables.findLast((options) => options.id === id);
      const usersRunDroppable = findLineDroppable("foldable-run:pane-foldable-gap:tiles:1:C:\\Users:0:0");
      expect(usersRunDroppable).toEqual({
        id: "foldable-run:pane-foldable-gap:tiles:1:C:\\Users:0:0",
        data: { kind: "folder-run", path: "C:\\Users", isDirectory: true, paneId: "pane-foldable-gap" },
      });
      expect(usersRun.querySelectorAll("[class*='tileRunLine']")).toHaveLength(1);
      expect(laterUsersRun.querySelectorAll("[class*='tileRunLine']")).toHaveLength(2);
      ["foldable-run:pane-foldable-gap:tiles:1:C:\\Users:1:0", "foldable-run:pane-foldable-gap:tiles:1:C:\\Users:1:1"]
        .forEach((id) => {
          expect(findLineDroppable(id)).toEqual({ id, data: usersRunDroppable.data });
        });
      // Root runs leave drops to the pane: the current folder.
      expect(rootRun.querySelectorAll("[class*='tileRunLine']")).toHaveLength(0);
      expect(lineDroppables.some((options) => options.data.path === "C:\\")).toBe(false);

      const overUsersRun = { id: usersRunDroppable.id, data: { current: usersRunDroppable.data } };
      dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
      dndCallbacks.onDragOver?.({ active: { id: "entry:C:\\notes.txt" }, over: overUsersRun });
      await waitFor(() => {
        expect(usersRun.className).toMatch(/tileRunDropTarget/);
      });
      expect(laterUsersRun.className).toMatch(/tileRunDropTarget/);
      expect(usersRow.className).toMatch(/dropTarget/);
      expect(rootRun.className).not.toMatch(/tileRunDropTarget/);

      await dndCallbacks.onDragEnd?.({ active: { id: "entry:C:\\notes.txt" }, over: overUsersRun });
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
          source: "C:\\notes.txt",
          destinationDir: "C:\\Users",
        }));
      });
    });

    // Users lists `count` files after its three entries, named by `toName(index)`.
    function addUsersFiles(count, toName) {
      mockLaterUsersEntries().push(...Array.from({ length: count }, (_, index) => {
        const name = toName(index);
        return { name, path: `C:\\Users\\${name}`, is_dir: false };
      }));
    }

    // The element each droppable was last rendered into, by id.
    function recordDroppableNodes() {
      const nodeById = new Map();
      useDroppable.mockImplementation(({ id }) => ({
        isOver: false,
        setNodeRef: (node) => {
          if (node) nodeById.set(id, node);
        },
      }));
      return nodeById;
    }

    it("takes drops on any line of an opened folder's long run, each line a droppable of its own, also while a move runs", async () => {
      // At 128 px, u01..u16 are 4 lines of 4 in one run. As one droppable, a run taller than the
      // pane would lose to the pane's (pointerWithin prefers the rect whose corners are nearest).
      addUsersFiles(16, (index) => `u${String(index + 1).padStart(2, "0")}`);
      const moveGate = Promise.withResolvers();
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => {
        if (command === "move_path") await moveGate.promise;
        return baseInvoke(command, payload);
      });
      const droppableNodeById = recordDroppableNodes();
      renderFoldableGrid({ thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] }, { paneId: "pane-foldable-long" });
      const run = getTileRun(await screen.findByRole("button", { name: "u01" }));
      const usersRow = screen.getByRole("button", { name: /^Users/ });

      const lineIds = [0, 1, 2, 3].map((index) => `foldable-run:pane-foldable-long:tiles:1:C:\\Users:1:${index}`);
      expect(run.querySelectorAll("[class*='tileRunLine']")).toHaveLength(4);
      lineIds.forEach((id, index) => {
        expect(run).toContainElement(droppableNodeById.get(id));
        expect(droppableNodeById.get(id).style.getPropertyValue("--line-index")).toBe(String(index));
      });
      const getLineOptions = (id) => useDroppable.mock.calls.map(([options]) => options).findLast((options) => options.id === id);
      const thirdLine = getLineOptions(lineIds[2]);
      expect(thirdLine).toEqual({
        id: lineIds[2],
        data: { kind: "folder-run", path: "C:\\Users", isDirectory: true, paneId: "pane-foldable-long" },
      });

      const overThirdLine = { id: thirdLine.id, data: { current: thirdLine.data } };
      dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\notes.txt" } });
      dndCallbacks.onDragOver?.({ active: { id: "entry:C:\\notes.txt" }, over: overThirdLine });
      await waitFor(() => {
        expect(run.className).toMatch(/tileRunDropTarget/);
      });
      expect(usersRow.className).toMatch(/dropTarget/);

      await dndCallbacks.onDragEnd?.({ active: { id: "entry:C:\\notes.txt" }, over: overThirdLine });
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
          source: "C:\\notes.txt",
          destinationDir: "C:\\Users",
        }));
      });

      // Like the rest of the pane, the lines keep taking drops while the move runs; the next move
      // waits its turn.
      dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\draft.md" } });
      dndCallbacks.onDragOver?.({ active: { id: "entry:C:\\draft.md" }, over: overThirdLine });
      await waitFor(() => {
        expect(run.className).toMatch(/tileRunDropTarget/);
      });
      await dndCallbacks.onDragEnd?.({ active: { id: "entry:C:\\draft.md" }, over: overThirdLine });
      expect(lineIds.map((id) => getLineOptions(id).disabled)).toEqual([undefined, undefined, undefined, undefined]);
      expect(getTabOperations("tab-foldable").queued.map((operation) => operation.label))
        .toEqual(['Moving "draft.md" to "Users"']);

      await act(async () => {
        moveGate.resolve();
      });
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
          source: "C:\\draft.md",
          destinationDir: "C:\\Users",
        }));
      });
    });

    it("lays an opened folder's line droppables over its lines of tiles, at its own line height", async () => {
      // At 128 px, u1..u9 are lines of 4, 4 and 1 in Users, whose 134 px tiles fill the 560 px one
      // level in, on lines shorter than the root's.
      addUsersFiles(9, (index) => `u${index + 1}`);
      renderFoldableGrid({ thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] });
      const run = getTileRun(await screen.findByRole("button", { name: "u1" }));
      const lineDroppables = Array.from(run.querySelectorAll("[class*='tileRunLine']"));
      const cellGrid = run.querySelector("[class*='tileCells']");

      // Droppable i is one line tall and i lines down; so is row i of the cells' grid.
      expect(lineDroppables.map((element) => element.style.getPropertyValue("--line-index"))).toEqual(["0", "1", "2"]);
      [...lineDroppables, cellGrid].forEach((element) => {
        expect(getComputedStyle(element).getPropertyValue("--tile-line-height")).toBe("164px");
      });
    });

    it("keeps a line's droppable, and its id, while the window slides through the run", async () => {
      // 240 files in Users, 60 lines of 4 at 128 px: enough for the window.
      addUsersFiles(240, (index) => `u${String(index).padStart(3, "0")}`);
      const droppableNodeById = recordDroppableNodes();
      renderFoldableGrid({ thumbnailSizePx: 128, expandedPaths: ["C:\\Users"] }, { paneId: "pane-foldable-slide" });
      await screen.findByRole("button", { name: "u000" });
      const lineId = (indexInRun) => `foldable-run:pane-foldable-slide:tiles:1:C:\\Users:1:${indexInRun}`;

      // Users' lines are 164 px tall, not the root's 170 px: its 134 px tiles fill the 560 px one
      // level in. Its run starts 260 px down, below 32 px rows and todo.txt's line. Scrolled to its
      // line 30, the window starts 10 lines earlier: line 20 (u080..u083) is the first rendered,
      // below a spacer for the lines above it.
      const scrollContainer = screen.getByTestId("filesystem-panel-scroll-container");
      scrollContainer.scrollTop = 260 + 30 * 164;
      fireEvent.scroll(scrollContainer);
      const run = getTileRun(await screen.findByRole("button", { name: "u080" }));
      expect(screen.queryByRole("button", { name: "u079" })).not.toBeInTheDocument();
      expect(run.previousElementSibling.style.height).toBe(`${260 + 20 * 164}px`);
      const line22 = droppableNodeById.get(lineId(22));
      expect(run).toContainElement(line22);
      expect(line22.style.getPropertyValue("--line-index")).toBe("2");

      // One line further down, line 22 is the second rendered: the same droppable, moved up.
      scrollContainer.scrollTop += 164;
      fireEvent.scroll(scrollContainer);
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "u080" })).not.toBeInTheDocument();
      });
      expect(droppableNodeById.get(lineId(22))).toBe(line22);
      expect(line22.style.getPropertyValue("--line-index")).toBe("1");
    });

    it("drops into the current folder from the top level's empty space", async () => {
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] });
      await screen.findByRole("button", { name: "todo.txt" });

      dndCallbacks.onDragStart?.({ active: { id: "entry:C:\\Users\\todo.txt" } });
      await dndCallbacks.onDragEnd?.({
        active: { id: "entry:C:\\Users\\todo.txt" },
        over: { id: "panel:C:\\" },
      });

      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("move_path", expect.objectContaining({
          source: "C:\\Users\\todo.txt",
          destinationDir: "C:\\",
        }));
      });
    });

    it("imports from Explorer into the opened folder whose empty space the files are dropped on, and into the current folder at the top level", async () => {
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      await waitFor(() => {
        expect(typeof externalDropCallback).toBe("function");
      });
      screen.getByLabelText("Filesystem panel").getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: 500,
        bottom: 500,
        width: 500,
        height: 500,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const usersRun = getTileRun(todoTile);
      const rootRun = getTileRun(screen.getByRole("button", { name: "notes.txt" }));
      const position = { x: 100, y: 100 };
      const originalElementFromPoint = document.elementFromPoint;
      document.elementFromPoint = vi.fn(() => usersRun);
      try {
        await externalDropCallback({ payload: { type: "over", paths: [], position } });
        await waitFor(() => {
          expect(usersRun.className).toMatch(/tileRunDropTarget/);
        });
        expect(screen.getByRole("button", { name: /^Users/ }).className).toMatch(/dropTarget/);
        await externalDropCallback({ payload: { type: "drop", paths: ["D:\\Downloads\\clip.mp4"], position } });
        await waitFor(() => {
          expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
            paths: ["D:\\Downloads\\clip.mp4"],
            destinationDir: "C:\\Users",
          }));
        });

        document.elementFromPoint = vi.fn(() => rootRun);
        await externalDropCallback({ payload: { type: "drop", paths: ["D:\\Downloads\\photo.jpg"], position } });
        await waitFor(() => {
          expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
            paths: ["D:\\Downloads\\photo.jpg"],
            destinationDir: "C:\\",
          }));
        });
      } finally {
        document.elementFromPoint = originalElementFromPoint;
      }
    });

    // Inside the pane's own menu boundary, as WorkspacePanelLayout renders every pane.
    function renderFoldableGridInPane(filesystemState) {
      render(
        <PanelsDndLayer>
          <div
            data-contextmenu-boundary="panel"
            data-context-kind="panel"
            data-context-id="pane-foldable"
            data-context-panel-type="Filesystem"
          >
            <FilesystemPanel
              tabId="tab-foldable"
              paneId="pane-foldable"
              filesystemState={{ currentDrive: "C:\\", currentPath: "C:\\", scrollTop: 0, viewType: "foldable-grid", ...filesystemState }}
            />
          </div>
        </PanelsDndLayer>,
      );
    }

    it("treats clicks between an opened folder's tiles as the pane's empty space, and right-clicks there as the pane's for that folder", async () => {
      renderFoldableGridInPane({ expandedPaths: ["C:\\Users"] });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      const usersRun = getTileRun(todoTile);
      const rootRun = getTileRun(screen.getByRole("button", { name: "notes.txt" }));
      // The pane's menu, for Users; at the top level the pane's own, for the current folder.
      expect(resolveContextMenuTarget(usersRun)).toMatchObject({ kind: "panel", panelType: "Filesystem", path: "C:\\Users" });
      expect(resolveContextMenuTarget(rootRun)).toMatchObject({ kind: "panel", panelType: "Filesystem", path: "" });

      fireEvent.click(todoTile);
      fireEvent.click(usersRun);
      expect(getShownSelection()).toEqual([]);

      fireEvent.click(todoTile);
      fireEvent.contextMenu(usersRun);
      expect(getShownSelection()).toEqual([]);
    });

    // The context App gives the menu of a right-click on `element` (App.handleContextMenu).
    function getMenuContextAsApp(element) {
      const target = resolveContextMenuTarget(element);
      return {
        source: "context-menu",
        activePaneId: "pane-foldable",
        activePanelType: "Filesystem",
        isFilesystemBrowsing: true,
        targetType: target.kind,
        targetPath: target.path,
        targetScope: target.scope,
        targetPaneId: target.paneId,
        targetPanelType: target.panelType,
        selectedPaths: [],
        pointerX: 12,
        pointerY: 34,
      };
    }

    it("pastes, opens the Windows menu and creates in the opened folder whose empty space is right-clicked, renaming the new tile there", async () => {
      const baseInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (command, payload) => (
        command === "filesystem_show_shell_menu" ? null : baseInvoke(command, payload)
      ));
      renderFoldableGridInPane({ expandedPaths: ["C:\\Users"] });
      const usersRun = getTileRun(await screen.findByRole("button", { name: "todo.txt" }));
      fireEvent.click(screen.getByRole("button", { name: "notes.txt" }));
      dispatchFilesystemCommand("filesystem.copy", "pane-foldable");
      fireEvent.contextMenu(usersRun);
      const menuContext = getMenuContextAsApp(usersRun);
      // The pane's menu: View and Sort By still act on the whole pane.
      expect(getCommandsForTrigger("context-menu", menuContext).map((command) => command.id)).toEqual([
        COMMAND_IDS.FILESYSTEM_PASTE,
        COMMAND_IDS.FILESYSTEM_CREATE_TEXT_FILE,
        COMMAND_IDS.FILESYSTEM_CREATE_FOLDER,
        COMMAND_IDS.FILESYSTEM_VIEW,
        COMMAND_IDS.FILESYSTEM_SORT,
        COMMAND_IDS.FILESYSTEM_SHOW_SHELL_MENU,
      ]);

      await act(async () => {
        executeCommand(COMMAND_IDS.FILESYSTEM_PASTE, { context: menuContext });
      });
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("import_paths", expect.objectContaining({
          paths: ["C:\\notes.txt"],
          destinationDir: "C:\\Users",
        }));
      });

      act(() => {
        executeCommand(COMMAND_IDS.FILESYSTEM_SHOW_SHELL_MENU, { context: menuContext });
      });
      expect(invoke).toHaveBeenCalledWith("filesystem_show_shell_menu", {
        target: { kind: "background", folder: "C:\\Users" },
        x: 12,
        y: 34,
        extended: false,
      });

      act(() => {
        executeCommand(COMMAND_IDS.FILESYSTEM_CREATE_TEXT_FILE, { context: menuContext });
      });
      const renameInput = await screen.findByRole("textbox");
      expect(invoke).toHaveBeenCalledWith("create_text_file", { parentDir: "C:\\Users", name: "untitled.txt" });
      expect(renameInput).toHaveValue("untitled.txt");
      // A tile of Users' block: below its row, above Temp's.
      expect(getTileRun(renameInput)).toHaveAttribute("data-drop-destination-path", "C:\\Users");
      expect(isBefore(screen.getByRole("button", { name: /^Users/ }), renameInput)).toBe(true);
      expect(isBefore(renameInput, screen.getByRole("button", { name: /^Temp/ }))).toBe(true);
    });

    it("bulk renames tiles of an opened folder and of the top level together, numbered in reading order", async () => {
      renderFoldableGrid({ expandedPaths: ["C:\\Users"] });
      const todoTile = await screen.findByRole("button", { name: "todo.txt" });
      fireEvent.click(screen.getByRole("button", { name: "notes.txt" }));
      fireEvent.click(todoTile, { ctrlKey: true });
      todoTile.focus();
      fireEvent.keyDown(todoTile, { key: "F2" });
      await screen.findByRole("dialog", { name: "Rename 2 items from 2 folders" });
      expect(getPreviewRows().map(([oldName, , folder]) => [oldName, folder])).toEqual([
        ["todo.txt", "Users"],
        ["notes.txt", ""],
      ]);
      const callsBefore = invoke.mock.calls.length;

      await renameInDialog("x [C]");

      await waitFor(() => {
        expect(getShownPaths()).toEqual(expect.arrayContaining(["C:\\Users\\x 1.txt", "C:\\x 2.txt"]));
      });
      expect(getBulkRenameCalls(callsBefore)).toEqual([{
        groups: [[{ path: "C:\\Users\\todo.txt", newName: "x 1.txt" }], [{ path: "C:\\notes.txt", newName: "x 2.txt" }]],
        jobId: expect.stringMatching(/^filesystem-transfer-/),
        replay: false,
      }]);
    });
  });
});

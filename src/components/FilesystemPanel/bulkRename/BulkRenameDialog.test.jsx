import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  cancelQueuedFilesystemOperations,
  enqueueFilesystemOperation,
  resetFilesystemOperationQueue,
  startFilesystemOperationNow,
} from "../operations/filesystemOperationQueue";
import { compileFind } from "./bulkRenameNames";
import BulkRenameDialog, { forgetBulkRenameSettings } from "./BulkRenameDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// The operation queue listens to the backend's progress while it has operations.
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const file = (path) => ({ name: path.slice(path.lastIndexOf("\\") + 1), path, is_dir: false });
const filesIn = (folderPath, names) => names.map((name) => file(`${folderPath}\\${name}`));

const PHOTOS = filesIn("C:\\Photos", ["a.jpg", "b.png"]);
const PETS = filesIn("C:\\Pets", ["cat.jpg", "dog.png", "bat.gif"]);

// list_folder_names answers with these names per folder path, and none for any other folder.
function mockNamesOnDisk(namesByFolder = {}) {
  invoke.mockImplementation(async (command, { paths }) => paths.map((path) => namesByFolder[path] ?? []));
}

function renderDialog({ entries = PHOTOS, currentPath = "C:\\Photos", tabId = "tab-1" } = {}) {
  const onApply = vi.fn();
  const onClose = vi.fn();
  const view = render(
    <BulkRenameDialog tabId={tabId} currentPath={currentPath} entries={entries} onApply={onApply} onClose={onClose} />,
  );
  return { ...view, onApply, onClose };
}

const waitForNamesOnDisk = () => waitFor(() => {
  expect(screen.getByRole("status")).not.toHaveTextContent("Checking names");
});

async function renderLoadedDialog(options) {
  const view = renderDialog(options);
  await waitForNamesOnDisk();
  return view;
}

const getField = (name) => screen.getByRole("textbox", { name });
const getCounterField = (name) => screen.getByRole("spinbutton", { name });
const getSelect = (name) => screen.getByRole("combobox", { name });
const getToggle = (name) => screen.getByRole("button", { name });
const getRenameButton = () => screen.getByRole("button", { name: /^Rename/ });
const typeInto = (name, value) => fireEvent.change(getField(name), { target: { value } });
// The Case and Change selects hold options too.
const getPreviewOptions = () => within(screen.getByRole("listbox", { name: "Preview" })).getAllByRole("option");
// Each preview row's cells: old name, new name, (folder,) status.
const getPreviewRows = () => getPreviewOptions()
  .map((option) => [...option.querySelectorAll("span")].map((span) => span.textContent));
const getNewNamesShown = () => getPreviewRows().map(([, newName]) => newName);
const getActiveRow = () => document.getElementById(screen.getByRole("listbox").getAttribute("aria-activedescendant"));

beforeEach(() => {
  mockNamesOnDisk();
});

afterEach(() => {
  forgetBulkRenameSettings();
  resetFilesystemOperationQueue();
});

describe("BulkRenameDialog", () => {
  it("opens over the page, titled after the folder, with focus in New name and its [N] selected", async () => {
    await renderLoadedDialog();

    const dialog = screen.getByRole("dialog", { name: 'Rename 2 items in "Photos"' });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.parentElement).toBe(document.body);
    const newName = getField("New name");
    expect(newName).toHaveFocus();
    expect(newName).toHaveValue("[N]");
    expect([newName.selectionStart, newName.selectionEnd]).toEqual([0, 3]);
    expect(newName).toHaveAccessibleDescription("[N] name · [C] number · plain text numbers like Explorer");
    expect(getPreviewRows()).toEqual([["a.jpg", "a.jpg", ""], ["b.png", "b.png", ""]]);
    expect(screen.queryByText("Folder")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("0 of 2 change");
    expect(getRenameButton()).toHaveAccessibleName("Rename");
    expect(getRenameButton()).toBeDisabled();
  });

  it("titles a batch from several folders and shows each row's folder relative to the pane", async () => {
    await renderLoadedDialog({
      entries: [file("C:\\Photos\\a.jpg"), file("C:\\Photos\\2024\\b.jpg"), file("C:\\Photos\\2024\\trip\\c.jpg")],
    });

    expect(screen.getByRole("dialog", { name: "Rename 3 items from 3 folders" })).toBeInTheDocument();
    expect(screen.getByText("Folder")).toBeInTheDocument();
    expect(getPreviewRows().map(([, , folder]) => folder)).toEqual(["", "2024", "2024\\trip"]);
  });

  it("previews plain text numbered like Explorer, and Enter applies the changing pairs in display order", async () => {
    const { onApply, onClose } = await renderLoadedDialog();

    typeInto("New name", "Holiday");
    expect(getNewNamesShown()).toEqual(["Holiday (1).jpg", "Holiday (2).png"]);
    expect(screen.getByRole("status")).toHaveTextContent("2 of 2 change");
    expect(getRenameButton()).toHaveAccessibleName("Rename 2");
    expect(getRenameButton()).toBeEnabled();

    expect(fireEvent.keyDown(getField("New name"), { key: "Enter" })).toBe(false);
    expect(onApply).toHaveBeenCalledExactlyOnceWith([
      { path: "C:\\Photos\\a.jpg", newName: "Holiday (1).jpg" },
      { path: "C:\\Photos\\b.png", newName: "Holiday (2).png" },
    ]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("moves on with Enter from Find to Replace to New name without renaming, and Ctrl+Enter renames from Find", async () => {
    const { onApply, onClose } = await renderLoadedDialog({
      entries: filesIn("C:\\Pets", ["dog.png", "cat.jpg", "bat.gif"]),
      currentPath: "C:\\Pets",
    });
    const find = getField("Find");

    find.focus();
    typeInto("Find", "a");
    // With Replace still empty, renaming now would strip every 'a'.
    expect(fireEvent.keyDown(find, { key: "Enter" })).toBe(false);
    expect(getField("Replace")).toHaveFocus();
    typeInto("Replace", "o");
    fireEvent.keyDown(getField("Replace"), { key: "Enter" });
    expect(getField("New name")).toHaveFocus();
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    find.focus();
    fireEvent.keyDown(find, { key: "Enter", ctrlKey: true });
    expect(find).toHaveFocus();
    // dog.png doesn't change, so it isn't passed.
    expect(onApply).toHaveBeenCalledExactlyOnceWith([
      { path: "C:\\Pets\\cat.jpg", newName: "cot.jpg" },
      { path: "C:\\Pets\\bat.gif", newName: "bot.gif" },
    ]);
  });

  it("closes on Enter when nothing would change", async () => {
    const { onApply, onClose } = await renderLoadedDialog();

    fireEvent.keyDown(getField("New name"), { key: "Enter" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onApply).not.toHaveBeenCalled();
  });

  it("closes on Enter when nothing would change, also before the names on disk are in", () => {
    invoke.mockReturnValue(new Promise(() => {}));
    const { onApply, onClose } = renderDialog();
    expect(screen.getByRole("status")).toHaveTextContent("Checking names…");

    fireEvent.keyDown(getField("New name"), { key: "Enter" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onApply).not.toHaveBeenCalled();
  });

  it("leaves Enter on a button to the button, while Ctrl+Enter there renames", async () => {
    const { onApply, onClose } = await renderLoadedDialog();
    typeInto("New name", "x [C]");
    const cancelButton = screen.getByRole("button", { name: "Cancel" });

    expect(fireEvent.keyDown(cancelButton, { key: "Enter" })).toBe(true);
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(cancelButton, { key: "Enter", ctrlKey: true })).toBe(false);
    expect(onApply).toHaveBeenCalledOnce();

    fireEvent.click(getRenameButton());
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onApply).toHaveBeenLastCalledWith([
      { path: "C:\\Photos\\a.jpg", newName: "x 1.jpg" },
      { path: "C:\\Photos\\b.png", newName: "x 2.png" },
    ]);
    fireEvent.click(cancelButton);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows why a regex doesn't parse, keeps the last pattern that did and disables Rename", async () => {
    const { onApply, onClose } = await renderLoadedDialog({ entries: PETS, currentPath: "C:\\Pets" });
    fireEvent.click(getToggle("Regular expression"));
    typeInto("Find", "a");
    typeInto("Replace", "o");
    expect(getNewNamesShown()).toEqual(["cot.jpg", "dog.png", "bot.gif"]);

    typeInto("Find", "a(");
    const { error } = compileFind({ find: "a(", useRegex: true, matchCase: false, firstOnly: false });
    expect(getField("Find")).toHaveAttribute("aria-invalid", "true");
    expect(getField("Find")).toHaveAccessibleDescription(error);
    expect(screen.getByText(error)).toBeInTheDocument();
    expect(getNewNamesShown()).toEqual(["cot.jpg", "dog.png", "bot.gif"]);
    expect(getRenameButton()).toBeDisabled();
    // Replace still applies, through the last pattern that compiled.
    typeInto("Replace", "u");
    expect(getNewNamesShown()).toEqual(["cut.jpg", "dog.png", "but.gif"]);
    fireEvent.keyDown(getField("New name"), { key: "Enter" });
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    typeInto("Find", "a(t)");
    expect(getField("Find")).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByText(error)).not.toBeInTheDocument();
    expect(getNewNamesShown()).toEqual(["cu.jpg", "dog.png", "bu.gif"]);
    expect(getRenameButton()).toBeEnabled();
  });

  it("disables Rename while a row is blocked; Enter goes to the first blocked row and F8 round the blocked rows", async () => {
    const { onApply } = await renderLoadedDialog({
      entries: filesIn("C:\\Photos", ["k.jpg", "xa.jpg", " b.jpg", "xb.jpg", "xc.jpg", " e.jpg", "xe.jpg"]),
    });
    typeInto("Find", "x");
    typeInto("Replace", " ");
    expect(getPreviewRows()).toEqual([
      ["k.jpg", "k.jpg", ""],
      ["xa.jpg", " a.jpg", "Starts with a space"],
      [" b.jpg", " b.jpg", ""],
      ["xb.jpg", " b.jpg", '" b.jpg" keeps this name'],
      ["xc.jpg", " c.jpg", "Starts with a space"],
      [" e.jpg", " e.jpg", ""],
      ["xe.jpg", " e.jpg", '" e.jpg" keeps this name'],
    ]);
    expect(screen.getByRole("status")).toHaveTextContent("4 of 7 change · 2 blocked · 2 warnings");
    expect(getRenameButton()).toBeDisabled();

    const newName = getField("New name");
    const list = screen.getByRole("listbox", { name: "Preview" });
    // Back from the first row goes round to the last blocked row.
    expect(fireEvent.keyDown(newName, { key: "F8", shiftKey: true })).toBe(false);
    expect(getActiveRow()).toHaveTextContent("xe.jpg");
    // Either way, the warnings in between are passed by.
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xb.jpg");
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xe.jpg");
    fireEvent.keyDown(newName, { key: "F8", shiftKey: true });
    expect(getActiveRow()).toHaveTextContent("xb.jpg");
    // The active row moves; focus stays where it is.
    expect(newName).toHaveFocus();
    // Enter goes to the first blocked row, not the next one: from xc that would be xe.
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(getActiveRow()).toHaveTextContent("xc.jpg");
    fireEvent.keyDown(newName, { key: "Enter" });
    expect(onApply).not.toHaveBeenCalled();
    expect(getActiveRow()).toHaveTextContent("xb.jpg");

    // The blocked count goes round the blocked rows too.
    const blockedCount = screen.getByRole("button", { name: "2 blocked" });
    expect(fireEvent.mouseDown(blockedCount)).toBe(false);
    fireEvent.click(blockedCount);
    expect(getActiveRow()).toHaveTextContent("xe.jpg");
    fireEvent.click(blockedCount);
    expect(getActiveRow()).toHaveTextContent("xb.jpg");
    expect(newName).toHaveFocus();

    // With xe left out, xb is the one blocked row, and F8 still passes the warnings by.
    fireEvent.keyDown(list, { key: "End" });
    fireEvent.keyDown(list, { key: " " });
    expect(screen.getByRole("status")).toHaveTextContent("3 of 7 change · 1 blocked · 2 warnings");
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xb.jpg");
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xb.jpg");
    // With xb left out too, nothing is blocked, and F8 goes round the warnings.
    fireEvent.keyDown(list, { key: " " });
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xc.jpg");
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xa.jpg");
    expect(onApply).not.toHaveBeenCalled();
  });

  it("goes round the warnings with F8 once no row is blocked", async () => {
    await renderLoadedDialog({ entries: filesIn("C:\\Photos", ["a.jpg", "xb.jpg", "c.jpg", "xd.jpg"]) });
    typeInto("Find", "x");
    typeInto("Replace", " ");
    expect(screen.getByRole("status")).toHaveTextContent(/^2 of 4 change · 2 warnings$/);
    const newName = getField("New name");

    // Back from the first row goes round to the last warning.
    fireEvent.keyDown(newName, { key: "F8", shiftKey: true });
    expect(getActiveRow()).toHaveTextContent("xd.jpg");
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xb.jpg");
    fireEvent.keyDown(newName, { key: "F8" });
    expect(getActiveRow()).toHaveTextContent("xd.jpg");
  });

  it("counts warnings in the plural", async () => {
    await renderLoadedDialog();
    typeInto("New name", " x [C]");

    expect(screen.getByRole("status")).toHaveTextContent(/^2 of 2 change · 2 warnings$/);
    expect(getRenameButton()).toBeEnabled();
  });

  it("excludes the active row with Space: it keeps its name, and the others renumber", async () => {
    const { onApply } = await renderLoadedDialog({ entries: filesIn("C:\\Photos", ["a.jpg", "b.jpg", "c.jpg"]) });
    typeInto("New name", "x [C]");
    expect(getNewNamesShown()).toEqual(["x 1.jpg", "x 2.jpg", "x 3.jpg"]);
    const list = screen.getByRole("listbox", { name: "Preview" });

    list.focus();
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(fireEvent.keyDown(list, { key: " " })).toBe(false);
    expect(getNewNamesShown()).toEqual(["x 1.jpg", "b.jpg", "x 2.jpg"]);
    expect(getPreviewOptions().map((option) => option.getAttribute("aria-selected"))).toEqual(["true", "false", "true"]);
    expect(screen.getByRole("status")).toHaveTextContent("2 of 3 change");

    fireEvent.keyDown(list, { key: "Enter" });
    expect(onApply).toHaveBeenCalledExactlyOnceWith([
      { path: "C:\\Photos\\a.jpg", newName: "x 1.jpg" },
      { path: "C:\\Photos\\c.jpg", newName: "x 2.jpg" },
    ]);

    fireEvent.keyDown(list, { key: " " });
    expect(getNewNamesShown()).toEqual(["x 1.jpg", "x 2.jpg", "x 3.jpg"]);
  });

  it("moves the active row with the arrows, Home, End and the page keys, and a click makes a row active", async () => {
    await renderLoadedDialog({ entries: filesIn("C:\\Photos", Array.from({ length: 10 }, (_, index) => `${index}.jpg`)) });
    const list = screen.getByRole("listbox");
    // 5 rows in view, one of them under the header: a page is 3 rows, keeping one in view.
    Object.defineProperty(list.parentElement, "clientHeight", { configurable: true, value: 5 * 22 });
    const pressAndGetActiveRow = (key) => {
      expect(fireEvent.keyDown(list, { key })).toBe(false);
      return getActiveRow().textContent;
    };

    list.focus();
    expect(getActiveRow()).toHaveTextContent("0.jpg");
    expect(pressAndGetActiveRow("End")).toMatch(/^9\.jpg/);
    expect(pressAndGetActiveRow("ArrowDown")).toMatch(/^9\.jpg/);
    expect(pressAndGetActiveRow("PageUp")).toMatch(/^6\.jpg/);
    expect(pressAndGetActiveRow("ArrowUp")).toMatch(/^5\.jpg/);
    expect(pressAndGetActiveRow("Home")).toMatch(/^0\.jpg/);
    expect(pressAndGetActiveRow("ArrowUp")).toMatch(/^0\.jpg/);
    expect(pressAndGetActiveRow("PageDown")).toMatch(/^3\.jpg/);

    const row = getPreviewOptions()[7];
    expect(fireEvent.mouseDown(row)).toBe(false);
    fireEvent.click(row);
    expect(getActiveRow()).toBe(row);
  });

  it("keeps Rename disabled until the names on disk are in, and an item on disk outside the batch blocks its row", async () => {
    const namesOnDisk = Promise.withResolvers();
    invoke.mockReturnValue(namesOnDisk.promise);
    const { onApply, onClose } = renderDialog();

    typeInto("New name", "x [C]");
    expect(screen.getByRole("status")).toHaveTextContent("2 of 2 change · Checking names…");
    expect(getRenameButton()).toBeDisabled();
    fireEvent.keyDown(getField("New name"), { key: "Enter" });
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledExactlyOnceWith("list_folder_names", { paths: ["C:\\Photos"] });

    // Hidden, or not loaded in the pane, it is there all the same; names compare in any case.
    await act(async () => namesOnDisk.resolve([["a.jpg", "b.png", "X 2.Png"]]));
    expect(getPreviewRows()[1]).toEqual(["b.png", "x 2.png", '"x 2.png" already exists']);
    expect(screen.getByRole("status")).toHaveTextContent(/^2 of 2 change · 1 blocked$/);
    expect(getRenameButton()).toBeDisabled();

    typeInto("New name", "y [C]");
    expect(getRenameButton()).toBeEnabled();
  });

  it("lets a case-only rename through: the item's own name on disk is no clash", async () => {
    mockNamesOnDisk({ "C:\\Photos": ["a.jpg", "b.png"] });
    await renderLoadedDialog();

    fireEvent.change(getSelect("Case"), { target: { value: "upper" } });
    expect(getPreviewRows()).toEqual([["a.jpg", "A.jpg", ""], ["b.png", "B.png", ""]]);
    expect(getRenameButton()).toBeEnabled();
  });

  it("tells folders apart by their exact path, a trailing space included, and lists each folder once", async () => {
    mockNamesOnDisk({ "C:\\d1": ["a.txt", "c.txt"], "C:\\d1 ": ["a.txt", "b.txt"] });
    await renderLoadedDialog({
      entries: [file("C:\\d1\\a.txt"), file("C:\\d1 \\a.txt"), file("C:\\d1\\c.txt")],
      currentPath: "C:\\",
    });

    expect(invoke).toHaveBeenCalledExactlyOnceWith("list_folder_names", { paths: ["C:\\d1", "C:\\d1 "] });
    expect(screen.getByRole("dialog", { name: "Rename 3 items from 2 folders" })).toBeInTheDocument();
    typeInto("New name", "b");
    // Alone in 'd1 ', its item takes no number; 'b.txt' is taken there, and not in 'd1'.
    expect(getPreviewRows()).toEqual([
      ["a.txt", "b (1).txt", "d1", ""],
      ["a.txt", "b.txt", "d1 ", '"b.txt" already exists'],
      ["c.txt", "b (2).txt", "d1", ""],
    ]);
  });

  it("cycles Tab through the fields in order, skipping the toggles, and wraps at both ends", async () => {
    await renderLoadedDialog();
    typeInto("New name", "x [C]");
    const dialog = screen.getByRole("dialog");
    const cancelButton = screen.getByRole("button", { name: "Cancel" });
    const expectedOrder = [
      getField("Find"),
      getField("Replace"),
      getField("New name"),
      getCounterField("Start"),
      getCounterField("Step"),
      getCounterField("Digits"),
      getSelect("Case"),
      getSelect("Change"),
      screen.getByRole("listbox"),
      cancelButton,
      getRenameButton(),
    ];
    // The browser's own Tab order: these, in document order.
    const tabStops = [...dialog.querySelectorAll("input, select, button, [tabindex]")]
      .filter((element) => element.tabIndex >= 0 && !element.disabled);
    expect(tabStops.map((element) => expectedOrder.indexOf(element))).toEqual(expectedOrder.map((_, index) => index));
    ["Regular expression", "Match case", "First match only"].forEach((name) => {
      expect(getToggle(name)).toHaveAttribute("tabindex", "-1");
    });

    getRenameButton().focus();
    expect(fireEvent.keyDown(getRenameButton(), { key: "Tab" })).toBe(false);
    expect(getField("Find")).toHaveFocus();
    expect(fireEvent.keyDown(getField("Find"), { key: "Tab", shiftKey: true })).toBe(false);
    expect(getRenameButton()).toHaveFocus();
    // In between, the browser moves focus.
    expect(fireEvent.keyDown(getField("Find"), { key: "Tab" })).toBe(true);
    expect(fireEvent.keyDown(getField("New name"), { key: "Tab", shiftKey: true })).toBe(true);

    // A disabled Rename is no stop.
    typeInto("New name", "[N]");
    expect(getRenameButton()).toBeDisabled();
    cancelButton.focus();
    fireEvent.keyDown(cancelButton, { key: "Tab" });
    expect(getField("Find")).toHaveFocus();
  });

  it("switches the toggles with Alt+R, Alt+C and Alt+F, while AltGr (Ctrl+Alt) letters still type", async () => {
    await renderLoadedDialog();
    const find = getField("Find");

    expect(fireEvent.keyDown(getField("New name"), { key: "r", altKey: true })).toBe(false);
    expect(getToggle("Regular expression")).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(find, { key: "c", altKey: true });
    expect(getToggle("Match case")).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(find, { key: "F", altKey: true, shiftKey: true });
    expect(getToggle("First match only")).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(find, { key: "c", altKey: true });
    expect(getToggle("Match case")).toHaveAttribute("aria-pressed", "false");

    // AltGr+C on a Polish layout, which Windows reports as Ctrl+Alt.
    expect(fireEvent.keyDown(find, { key: "ć", code: "KeyC", ctrlKey: true, altKey: true })).toBe(true);
    fireEvent.change(find, { target: { value: "ć" } });
    expect(find).toHaveValue("ć");
    // Where AltGr+C types nothing, the key still reads 'c'.
    expect(fireEvent.keyDown(find, { key: "c", code: "KeyC", ctrlKey: true, altKey: true })).toBe(true);
    expect(getToggle("Match case")).toHaveAttribute("aria-pressed", "false");
  });

  it("switches a toggle on a click, which keeps the caret where it is", async () => {
    await renderLoadedDialog();
    const matchCase = getToggle("Match case");

    expect(matchCase).toHaveAttribute("aria-keyshortcuts", "Alt+C");
    expect(fireEvent.mouseDown(matchCase)).toBe(false);
    fireEvent.click(matchCase);
    expect(matchCase).toHaveAttribute("aria-pressed", "true");
    expect(getField("New name")).toHaveFocus();
  });

  describe("focus on closing", () => {
    function Host({ isOpen, hasRow = true, onClose }) {
      return <>
        {hasRow && <button type="button">Row</button>}
        {isOpen && <BulkRenameDialog
          tabId="tab-1"
          currentPath={"C:\\Photos"}
          entries={PHOTOS}
          onApply={vi.fn()}
          onClose={onClose}
        />}
      </>;
    }

    it("closes with Escape, and focus goes back to what had it before", async () => {
      const onClose = vi.fn();
      const { rerender } = render(<Host isOpen={false} onClose={onClose} />);
      const row = screen.getByRole("button", { name: "Row" });
      row.focus();

      rerender(<Host isOpen onClose={onClose} />);
      await waitForNamesOnDisk();
      expect(getField("New name")).toHaveFocus();
      expect(fireEvent.keyDown(getField("New name"), { key: "Escape" })).toBe(false);
      expect(onClose).toHaveBeenCalledOnce();

      rerender(<Host isOpen={false} onClose={onClose} />);
      expect(row).toHaveFocus();
    });

    it("leaves focus on the body when what had it is gone", async () => {
      const { rerender } = render(<Host isOpen={false} onClose={vi.fn()} />);
      screen.getByRole("button", { name: "Row" }).focus();

      rerender(<Host isOpen onClose={vi.fn()} />);
      await waitForNamesOnDisk();
      rerender(<Host isOpen={false} hasRow={false} onClose={vi.fn()} />);
      expect(document.body).toHaveFocus();
    });
  });

  it("opens and closes the same under StrictMode, which runs the effects twice", async () => {
    const outside = document.createElement("button");
    document.body.append(outside);
    onTestFinished(() => outside.remove());
    outside.focus();

    const { unmount } = render(<StrictMode>
      <BulkRenameDialog tabId="tab-1" currentPath={"C:\\Photos"} entries={PHOTOS} onApply={vi.fn()} onClose={vi.fn()} />
    </StrictMode>);
    await waitForNamesOnDisk();
    const newName = getField("New name");
    expect(newName).toHaveFocus();
    expect([newName.selectionStart, newName.selectionEnd]).toEqual([0, 3]);

    unmount();
    expect(outside).toHaveFocus();
  });

  it("lets no key pressed in the dialog reach a listener on window or a React parent", async () => {
    const windowKeyDown = vi.fn();
    const parentKeyDown = vi.fn();
    window.addEventListener("keydown", windowKeyDown);
    onTestFinished(() => window.removeEventListener("keydown", windowKeyDown));
    render(<div onKeyDown={parentKeyDown}>
      <BulkRenameDialog tabId="tab-1" currentPath={"C:\\Photos"} entries={PHOTOS} onApply={vi.fn()} onClose={vi.fn()} />
    </div>);
    await waitForNamesOnDisk();
    typeInto("New name", "x [C]");

    const targets = [
      getField("New name"),
      getToggle("Match case"),
      screen.getByRole("listbox"),
      getPreviewOptions()[0],
      screen.getByRole("button", { name: "Cancel" }),
      getRenameButton(),
    ];
    const keys = [
      { key: "Enter" },
      { key: "Delete" },
      { key: "F2" },
      { key: "z", ctrlKey: true },
      { key: "ArrowDown" },
      { key: "ArrowUp" },
      { key: "Escape" },
    ];
    targets.forEach((target) => keys.forEach((init) => fireEvent.keyDown(target, init)));
    expect(windowKeyDown).not.toHaveBeenCalled();
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it("stops a key aimed at the body while the dialog is open, and puts focus back in the dialog", async () => {
    const windowKeyDown = vi.fn();
    window.addEventListener("keydown", windowKeyDown);
    onTestFinished(() => window.removeEventListener("keydown", windowKeyDown));
    const { unmount } = await renderLoadedDialog();
    const dialog = screen.getByRole("dialog");

    // As when a notification that took focus closes.
    document.activeElement.blur();
    expect(document.body).toHaveFocus();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(windowKeyDown).not.toHaveBeenCalled();
    expect(dialog).toHaveFocus();
    // Shift+Tab from the dialog itself stays inside it.
    expect(fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true })).toBe(false);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    // Dropped, not only stopped: Shift+Tab would move focus from the dialog out of it.
    document.activeElement.blur();
    expect(fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true })).toBe(false);
    expect(dialog).toHaveFocus();

    unmount();
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(windowKeyDown).toHaveBeenCalledOnce();
  });

  it("moves focus to the list on a left click on a row, so Space then excludes that row", async () => {
    await renderLoadedDialog({ entries: filesIn("C:\\Photos", ["a.jpg", "b.jpg", "c.jpg"]) });
    typeInto("New name", "x [C]");
    const list = screen.getByRole("listbox", { name: "Preview" });
    const focus = vi.spyOn(list, "focus");
    const secondRow = getPreviewOptions()[1];

    // A right or middle click picks no row, so focus stays where it was.
    expect(fireEvent.mouseDown(secondRow, { button: 2 })).toBe(false);
    expect(fireEvent.mouseDown(secondRow, { button: 1 })).toBe(false);
    expect(getField("New name")).toHaveFocus();
    expect(fireEvent.mouseDown(secondRow)).toBe(false);
    fireEvent.click(secondRow);
    expect(list).toHaveFocus();
    // A plain focus() would slide the top of a tall list under the header.
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    fireEvent.keyDown(document.activeElement, { key: " " });

    expect(getNewNamesShown()).toEqual(["x 1.jpg", "b.jpg", "x 2.jpg"]);
  });

  it("includes and excludes a row with its checkbox, which moves focus to the list, not the checkbox", async () => {
    await renderLoadedDialog();
    typeInto("New name", "x [C]");
    const secondRow = getPreviewOptions()[1];
    const checkbox = within(secondRow).getByRole("checkbox", { hidden: true });

    expect(checkbox).toHaveAttribute("tabindex", "-1");
    expect(fireEvent.mouseDown(checkbox)).toBe(false);
    fireEvent.click(checkbox);
    expect(screen.getByRole("listbox", { name: "Preview" })).toHaveFocus();
    expect(secondRow).toHaveAttribute("aria-selected", "false");
    expect(getNewNamesShown()).toEqual(["x 1.jpg", "b.png"]);
    expect(getActiveRow()).toBe(secondRow);

    fireEvent.click(checkbox);
    expect(getNewNamesShown()).toEqual(["x 1.jpg", "x 2.png"]);
  });

  it("does nothing on a click on the backdrop, which keeps focus in the dialog", async () => {
    const { onClose } = await renderLoadedDialog();
    const backdrop = screen.getByRole("dialog").previousElementSibling;

    expect(fireEvent.mouseDown(backdrop)).toBe(false);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    expect(getField("New name")).toHaveFocus();
  });

  it("shows Start, Step and Digits only with [C], applies each value that parses and drops the rest on blur", async () => {
    await renderLoadedDialog();
    expect(screen.queryByRole("spinbutton", { name: "Start" })).not.toBeInTheDocument();

    typeInto("New name", "x [c]");
    expect(getCounterField("Start")).toHaveValue(1);
    expect(getCounterField("Digits")).toHaveValue(null);
    expect(getCounterField("Digits")).toHaveAttribute("placeholder", "auto");
    fireEvent.change(getCounterField("Start"), { target: { value: "-1" } });
    expect(getNewNamesShown()).toEqual(["x -1.jpg", "x 0.png"]);

    fireEvent.change(getCounterField("Step"), { target: { value: "1.5" } });
    expect(getCounterField("Step")).toHaveValue(1.5);
    expect(getNewNamesShown()).toEqual(["x -1.jpg", "x 0.png"]);
    fireEvent.blur(getCounterField("Step"));
    expect(getCounterField("Step")).toHaveValue(1);

    // No name holds more than 255 characters.
    expect(getCounterField("Digits")).toHaveAttribute("max", "255");
    fireEvent.change(getCounterField("Digits"), { target: { value: "300" } });
    expect(getNewNamesShown()).toEqual(["x -1.jpg", "x 0.png"]);
    fireEvent.change(getCounterField("Digits"), { target: { value: "4" } });
    expect(getNewNamesShown()).toEqual(["x -0001.jpg", "x 0000.png"]);
    fireEvent.change(getCounterField("Digits"), { target: { value: "" } });
    expect(getNewNamesShown()).toEqual(["x -1.jpg", "x 0.png"]);
  });

  it("applies Case and Change", async () => {
    await renderLoadedDialog({ entries: filesIn("C:\\Photos", ["My Trip.JPG", "notes.txt"]) });

    fireEvent.change(getSelect("Case"), { target: { value: "lower" } });
    expect(getNewNamesShown()).toEqual(["my trip.JPG", "notes.txt"]);
    fireEvent.change(getSelect("Change"), { target: { value: "both" } });
    expect(getNewNamesShown()).toEqual(["my trip.jpg", "notes.txt"]);
    fireEvent.change(getSelect("Case"), { target: { value: "keep" } });
    fireEvent.change(getSelect("Change"), { target: { value: "extension" } });
    typeInto("New name", "png");
    expect(getNewNamesShown()).toEqual(["My Trip.png", "notes.png"]);
  });

  it("remembers the toggles and the counter settings for the next dialog, but not the texts, Case or Change", async () => {
    const { unmount } = await renderLoadedDialog();
    ["Regular expression", "Match case", "First match only"].forEach((name) => fireEvent.click(getToggle(name)));
    typeInto("Find", "a");
    typeInto("Replace", "b");
    typeInto("New name", "x [C]");
    fireEvent.change(getCounterField("Start"), { target: { value: "5" } });
    fireEvent.change(getCounterField("Step"), { target: { value: "2" } });
    fireEvent.change(getCounterField("Digits"), { target: { value: "3" } });
    fireEvent.change(getSelect("Case"), { target: { value: "upper" } });
    fireEvent.change(getSelect("Change"), { target: { value: "both" } });
    unmount();

    await renderLoadedDialog();
    ["Regular expression", "Match case", "First match only"].forEach((name) => {
      expect(getToggle(name)).toHaveAttribute("aria-pressed", "true");
    });
    expect(getField("Find")).toHaveValue("");
    expect(getField("Replace")).toHaveValue("");
    expect(getField("New name")).toHaveValue("[N]");
    expect(getSelect("Case")).toHaveValue("keep");
    expect(getSelect("Change")).toHaveValue("name");
    typeInto("New name", "x [C]");
    expect(getCounterField("Start")).toHaveValue(5);
    expect(getCounterField("Step")).toHaveValue(2);
    expect(getCounterField("Digits")).toHaveValue(3);
    expect(getNewNamesShown()).toEqual(["x 005.jpg", "x 007.png"]);
  });

  it("tells when the rename would wait for the tab's operations", async () => {
    await renderLoadedDialog({ tabId: "tab-1" });
    const getQueueNote = () => screen.queryByText(/^(Starts after|Waits:)/)?.textContent;
    const copy = Promise.withResolvers();
    expect(getQueueNote()).toBeUndefined();

    act(() => {
      enqueueFilesystemOperation("tab-1", { label: "Copy", paneKey: "pane-1", run: () => copy.promise });
    });
    expect(getQueueNote()).toBe("Starts after the tab's running operation");
    // Cut short in a narrow dialog, the note is in full in its title.
    expect(screen.getByText(/^Starts after/)).toHaveAttribute("title", "Starts after the tab's running operation");
    act(() => {
      enqueueFilesystemOperation("tab-1", { label: "Delete", paneKey: "pane-1", run: async () => "done" });
    });
    expect(getQueueNote()).toBe("Starts after the tab's running and queued operations");
    // A failed operation holds back what waits behind it.
    await act(async () => copy.resolve("failed"));
    expect(getQueueNote()).toBe("Waits: the tab's queue is paused");
    // An undo runs ahead of the paused queue, which the rename still waits behind.
    const undo = Promise.withResolvers();
    act(() => {
      startFilesystemOperationNow("tab-1", { label: "Undo", paneKey: "pane-1", run: () => undo.promise });
    });
    expect(getQueueNote()).toBe("Waits: the tab's queue is paused");
    await act(async () => undo.resolve("done"));
    expect(getQueueNote()).toBe("Waits: the tab's queue is paused");
    act(() => cancelQueuedFilesystemOperations("tab-1"));
    expect(getQueueNote()).toBeUndefined();

    act(() => {
      enqueueFilesystemOperation("tab-2", { label: "Copy", paneKey: "pane-2", run: () => new Promise(() => {}) });
    });
    expect(getQueueNote()).toBeUndefined();
  });

  it("renders only the rows in and near the view of a long list, and End and Home scroll to rows outside it", async () => {
    const entries = filesIn("C:\\Photos", Array.from({ length: 300 }, (_, index) => `file-${String(index).padStart(4, "0")}.txt`));
    await renderLoadedDialog({ entries });
    const list = screen.getByRole("listbox");
    const scrollContainer = list.parentElement;
    // 10 rows in view; the list starts below the 22 px header.
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 10 * 22 });
    Object.defineProperty(list, "offsetTop", { configurable: true, value: 22 });
    Object.defineProperty(list, "offsetParent", { configurable: true, value: scrollContainer });
    scrollContainer.scrollTop = 0;
    fireEvent.scroll(scrollContainer);
    await waitFor(() => {
      expect(getPreviewOptions()).toHaveLength(20);
    });
    expect(getPreviewOptions()[0]).toHaveTextContent("file-0000.txt");

    list.focus();
    fireEvent.keyDown(list, { key: "End" });
    // Row 299 has no element yet: its bottom comes to the view's bottom.
    expect(scrollContainer.scrollTop).toBe(22 + 300 * 22 - 10 * 22);
    expect(list).not.toHaveAttribute("aria-activedescendant");
    fireEvent.scroll(scrollContainer);
    await waitFor(() => {
      expect(getActiveRow()).toHaveTextContent("file-0299.txt");
    });
    expect(screen.queryByText("file-0000.txt")).not.toBeInTheDocument();

    // Row 0's top comes to the header's bottom, not under it.
    fireEvent.keyDown(list, { key: "Home" });
    expect(scrollContainer.scrollTop).toBe(0);
  });

  it("scrolls back to the blocked row on Enter, F8 and the blocked count, also when it is already active", async () => {
    mockNamesOnDisk({ "C:\\Photos": ["x 001.txt"] });
    const entries = filesIn("C:\\Photos", Array.from({ length: 300 }, (_, index) => `file-${String(index).padStart(4, "0")}.txt`));
    await renderLoadedDialog({ entries });
    const list = screen.getByRole("listbox");
    const scrollContainer = list.parentElement;
    Object.defineProperty(scrollContainer, "clientHeight", { configurable: true, value: 10 * 22 });
    Object.defineProperty(list, "offsetTop", { configurable: true, value: 22 });
    Object.defineProperty(list, "offsetParent", { configurable: true, value: scrollContainer });
    typeInto("New name", "x [C]");
    // Row 0, active from the start, is the only one blocked.
    expect(screen.getByRole("status")).toHaveTextContent("300 of 300 change · 1 blocked");

    scrollContainer.scrollTop = 3000;
    fireEvent.keyDown(getField("New name"), { key: "Enter" });
    expect(scrollContainer.scrollTop).toBe(0);
    scrollContainer.scrollTop = 3000;
    fireEvent.keyDown(getField("New name"), { key: "F8" });
    expect(scrollContainer.scrollTop).toBe(0);
    scrollContainer.scrollTop = 3000;
    fireEvent.click(screen.getByRole("button", { name: "1 blocked" }));
    expect(scrollContainer.scrollTop).toBe(0);
  });
});

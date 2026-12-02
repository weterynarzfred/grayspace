import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { getParentDirectoryPath, toPathKey } from "../../../utils/pathWatch";
import { getResultLocation } from "../filesystemPanelUtils";
import { getPathName } from "../hooks/filesystemEntryOperationUtils";
import { getTabOperations, subscribeToFilesystemOperations } from "../operations/filesystemOperationQueue";
import { checkRenames, getOutsiderKeysByFolder } from "./bulkRenameChecks";
import { compileFind, DEFAULT_RENAME_RULES, getNewNames } from "./bulkRenameNames";
import BulkRenameFields from "./BulkRenameFields";
import BulkRenamePreview from "./BulkRenamePreview";
import styles from "./BulkRenameDialog.module.scss";

// Taken with Alt alone: Windows reports AltGr as Ctrl+Alt, and AltGr+C must still type 'ć'.
const TOGGLED_RULE_BY_KEY = { r: "useRegex", c: "matchCase", f: "firstOnly" };

// What the next dialog opens with. Find, Replace, the template, Case and Change start fresh, so F2
// then Enter never renames anything by itself.
let rememberedSettings = {};

// For tests, which share this module within a file.
export function forgetBulkRenameSettings() {
  rememberedSettings = {};
}

const isBlocked = (status) => Boolean(status.error);
const hasWarning = (status) => Boolean(status.warning);

// The rows as the names and checks modules take them. toPathKey keeps a trailing space in the
// folder's key: a folder 'd1 ' made by another program is not 'd1'.
function buildRows(entries, currentPath) {
  return entries.map(({ name, path, is_dir: isDir }) => {
    const folderPath = getParentDirectoryPath(path);
    return {
      path,
      name,
      isDir,
      folderPath,
      folderKey: toPathKey(folderPath),
      location: getResultLocation(path, currentPath),
    };
  });
}

// The rename rules, a live preview of what they give and the checks that block it. Keys pressed in
// the dialog reach no pane and not the app, so they can't touch the list behind it.
export default function BulkRenameDialog({ tabId, currentPath, entries, onApply, onClose }) {
  // The batch the dialog opened with: a relist of the pane meanwhile doesn't change it.
  const [rows] = useState(() => buildRows(entries, currentPath));
  const [folderPathByKey] = useState(() => new Map(rows.map((row) => [row.folderKey, row.folderPath])));
  const [included, setIncluded] = useState(() => rows.map(() => true));
  const [rules, setRules] = useState(() => ({ ...DEFAULT_RENAME_RULES, ...rememberedSettings }));
  // The last Find that compiled: while the field holds a regex that doesn't, the preview keeps it.
  const [pattern, setPattern] = useState(null);
  const [findError, setFindError] = useState("");
  // A new object on every move, so a jump to the row that is already active still scrolls it into
  // view.
  const [activeRow, setActiveRow] = useState({ index: 0 });
  // Per folderKey, the keys of the names on disk that no row has; null until list_folder_names
  // answers.
  const [outsiderKeysByFolder, setOutsiderKeysByFolder] = useState(null);
  const { running, queued, paused } = useSyncExternalStore(
    subscribeToFilesystemOperations,
    () => getTabOperations(tabId),
  );
  const panelRef = useRef(null);
  const newNameRef = useRef(null);
  const titleId = useId();

  const names = useMemo(() => getNewNames(rows, included, rules, pattern), [rows, included, rules, pattern]);
  const statuses = useMemo(
    () => checkRenames(rows, names, included, outsiderKeysByFolder, rules.scope),
    [rows, names, included, outsiderKeysByFolder, rules.scope],
  );
  const changingCount = statuses.filter((status) => status.changes).length;
  const blockedCount = statuses.filter(isBlocked).length;
  const warningCount = statuses.filter(hasWarning).length;
  const isCheckingNames = outsiderKeysByFolder === null;
  const canRename = !isCheckingNames && !findError && changingCount > 0 && blockedCount === 0;
  let queueNote = "";
  if (paused) queueNote = "Waits: the tab's queue is paused";
  else if (running && queued.length > 0) queueNote = "Starts after the tab's running and queued operations";
  else if (running) queueNote = "Starts after the tab's running operation";

  // Keyed once, as the rows never change: a folder can hold tens of thousands of names, too many to
  // key again on every keystroke.
  useEffect(() => {
    const folderKeys = [...folderPathByKey.keys()];
    invoke("list_folder_names", { paths: [...folderPathByKey.values()] }).then((namesByFolder) => {
      const namesByFolderKey = new Map(folderKeys.map((folderKey, index) => [folderKey, namesByFolder[index]]));
      setOutsiderKeysByFolder(getOutsiderKeysByFolder(rows, namesByFolderKey));
    });
  }, [rows, folderPathByKey]);

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    newNameRef.current.focus();
    newNameRef.current.select();
    // Back to what had focus before F2, the list row for example. When that is gone, focus() does
    // nothing and focus stays on the body, where it falls with the dialog: keys follow the pointer.
    return () => previouslyFocused.focus({ preventScroll: true });
  }, []);

  // Focus falls to the body when a notification that took it closes, or when the focused Rename
  // button gets disabled. A key aimed there would go to the pane under the pointer (Enter would
  // open its selection), and Shift+Tab would move focus out of the dialog, so the key is stopped
  // and dropped, and focus comes back to the dialog.
  useEffect(() => {
    const guardBody = (event) => {
      if (event.target !== document.body) return;
      event.stopPropagation();
      event.preventDefault();
      panelRef.current.focus();
    };
    window.addEventListener("keydown", guardBody, true);
    return () => window.removeEventListener("keydown", guardBody, true);
  }, []);

  const changeRules = (patch) => {
    const nextRules = { ...rules, ...patch };
    const { pattern: nextPattern, error = "" } = compileFind(nextRules);
    setRules(nextRules);
    setFindError(error);
    if (!error) setPattern(nextPattern);
    const { useRegex, matchCase, firstOnly, start, step, digits } = nextRules;
    rememberedSettings = { useRegex, matchCase, firstOnly, start, step, digits };
  };

  const toggleIncluded = (index) => setIncluded((current) => current.with(index, !current[index]));

  // To the next row after the active one whose status matches (the previous one for step -1),
  // going round at the ends.
  const goToRow = (matches, step) => {
    for (let offset = 1; offset <= rows.length; offset += 1) {
      const index = (activeRow.index + step * offset + rows.length) % rows.length;
      if (matches(statuses[index])) {
        setActiveRow({ index });
        return;
      }
    }
  };

  const submit = () => {
    if (findError) return;
    // Only a change can be blocked, so nothing to change closes before the names on disk are in.
    if (changingCount === 0) {
      onClose();
      return;
    }
    if (isCheckingNames) return;
    const blockedIndex = statuses.findIndex(isBlocked);
    if (blockedIndex >= 0) setActiveRow({ index: blockedIndex });
    else onApply(rows.flatMap((row, index) => (statuses[index].changes ? [{ path: row.path, newName: names[index] }] : [])));
  };

  // Tab and Shift+Tab go round inside the dialog: from its last stop to the first, and from the first
  // (or from the dialog itself, where the body guard puts focus) to the last. In between, the browser
  // moves focus.
  const wrapFocus = (event) => {
    const tabStops = [...panelRef.current.querySelectorAll("input, select, button, [tabindex]")]
      .filter((element) => element.tabIndex >= 0 && !element.disabled);
    if (event.shiftKey && (event.target === tabStops[0] || event.target === panelRef.current)) {
      event.preventDefault();
      tabStops.at(-1).focus();
    } else if (!event.shiftKey && event.target === tabStops.at(-1)) {
      event.preventDefault();
      tabStops[0].focus();
    }
  };

  const handleKeyDown = (event) => {
    // React dispatches the dialog's events from the body, its portal's container: stopped here, they
    // reach no listener on window (the app's, the panes', a popover's Escape) and none of the
    // dialog's React parents.
    event.stopPropagation();
    if (event.defaultPrevented) return;
    const toggledRule = event.altKey && !event.ctrlKey && !event.metaKey && TOGGLED_RULE_BY_KEY[event.key.toLowerCase()];
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Tab") {
      wrapFocus(event);
    } else if (toggledRule) {
      event.preventDefault();
      changeRules({ [toggledRule]: !rules[toggledRule] });
    } else if (event.key === "F8") {
      event.preventDefault();
      // Warnings only once no row is blocked.
      goToRow(blockedCount > 0 ? isBlocked : hasWarning, event.shiftKey ? -1 : 1);
    } else if (event.key === "Enter" && (event.ctrlKey || event.target.tagName !== "BUTTON")) {
      event.preventDefault();
      submit();
    }
  };

  const title = folderPathByKey.size === 1
    ? `Rename ${rows.length} items in "${getPathName(rows[0].folderPath)}"`
    : `Rename ${rows.length} items from ${folderPathByKey.size} folders`;

  return createPortal(
    <>
      {/* Keeps focus in the dialog: a click on the backdrop does nothing. */}
      <div className={styles.backdrop} onMouseDown={(event) => event.preventDefault()} />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={styles.dialog}
        onKeyDown={handleKeyDown}
      >
        <h2 id={titleId} className={styles.title}>{title}</h2>
        <BulkRenameFields rules={rules} findError={findError} newNameRef={newNameRef} onChange={changeRules} />
        <BulkRenamePreview
          rows={rows}
          names={names}
          statuses={statuses}
          included={included}
          activeRow={activeRow}
          showsFolders={folderPathByKey.size > 1}
          onActiveIndexChange={(index) => setActiveRow({ index })}
          onIncludedToggle={toggleIncluded}
        />
        <footer className={styles.footer}>
          <p className={styles.summary} role="status">
            {changingCount} of {rows.length} change
            {blockedCount > 0 && <>
              {" · "}
              <button
                type="button"
                tabIndex={-1}
                className={styles.blockedCount}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => goToRow(isBlocked, 1)}
              >{blockedCount} blocked</button>
            </>}
            {warningCount > 0 && ` · ${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`}
            {isCheckingNames && " · Checking names…"}
          </p>
          {queueNote && <p className={styles.queueNote} title={queueNote}>{queueNote}</p>}
          <button type="button" className={styles.button} onClick={onClose}>Cancel</button>
          <button
            type="button"
            className={`${styles.button} ${styles.renameButton}`}
            disabled={!canRename}
            onClick={submit}
          >{changingCount > 0 ? `Rename ${changingCount}` : "Rename"}</button>
        </footer>
      </div>
    </>,
    document.body,
  );
}

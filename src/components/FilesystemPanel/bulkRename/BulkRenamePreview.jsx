import { useEffect, useId, useRef } from "react";
import useVirtualizedEntryWindow from "../hooks/useVirtualizedEntryWindow";
import styles from "./BulkRenameDialog.module.scss";

const ROW_HEIGHT_PX = 22;
// From this many rows on, only those in and near the view render.
const WINDOWING_THRESHOLD = 200;

// Old and new name of every row, with what blocks or is worth a look. A left click on a row or its
// checkbox puts focus on the list itself, where the active row (aria-activedescendant) is what the
// keys work on: Space then toggles the row just clicked.
export default function BulkRenamePreview({
  rows,
  names,
  statuses,
  included,
  activeRow,
  showsFolders,
  onActiveIndexChange,
  onIncludedToggle,
}) {
  const activeIndex = activeRow.index;
  const scrollContainerRef = useRef(null);
  const listRef = useRef(null);
  const rowIdPrefix = useId();
  const { startIndex, endIndex, topSpacerHeight, bottomSpacerHeight, scheduleRecompute, scrollRowIntoView } =
    useVirtualizedEntryWindow({
      itemCount: rows.length,
      rowHeightPx: ROW_HEIGHT_PX,
      isEnabled: rows.length >= WINDOWING_THRESHOLD,
      scrollContainerRef,
      listStartAnchorRef: listRef,
    });

  // activeRow is a new object on every move, so a jump to the row that is already active scrolls
  // too. The sticky header covers a row's height at the top of the view.
  useEffect(() => {
    scrollRowIntoView(activeRow.index, ROW_HEIGHT_PX);
  }, [activeRow, scrollRowIntoView]);

  const handleKeyDown = (event) => {
    if (event.key === " ") {
      event.preventDefault();
      onIncludedToggle(activeIndex);
      return;
    }
    // A page keeps one row of the last one in view, below the header.
    const pageRowCount = Math.max(1, Math.floor(scrollContainerRef.current.clientHeight / ROW_HEIGHT_PX) - 2);
    const nextIndex = {
      ArrowUp: activeIndex - 1,
      ArrowDown: activeIndex + 1,
      Home: 0,
      End: rows.length - 1,
      PageUp: activeIndex - pageRowCount,
      PageDown: activeIndex + pageRowCount,
    }[event.key];
    if (nextIndex === undefined) return;
    event.preventDefault();
    onActiveIndexChange(Math.max(0, Math.min(nextIndex, rows.length - 1)));
  };

  const isActiveRowShown = activeIndex >= startIndex && activeIndex < endIndex;

  return (
    <div
      ref={scrollContainerRef}
      className={`${styles.preview} ${showsFolders ? styles.previewWithFolders : ""}`}
      style={{ "--row-height": `${ROW_HEIGHT_PX}px` }}
      onScroll={scheduleRecompute}
    >
      <div className={`${styles.row} ${styles.headerRow}`} aria-hidden="true">
        <span />
        <span>Old name</span>
        <span>New name</span>
        {showsFolders && <span>Folder</span>}
        <span>Status</span>
      </div>
      <div
        ref={listRef}
        role="listbox"
        aria-label="Preview"
        aria-multiselectable="true"
        aria-activedescendant={isActiveRowShown ? `${rowIdPrefix}row-${activeIndex}` : undefined}
        tabIndex={0}
        className={styles.list}
        onKeyDown={handleKeyDown}
        // A left click puts focus on the list, not the checkbox, and without scrolling: a plain focus()
        // slides the top of a tall list under the header, and the click then lands on no row. Other
        // buttons pick no row, so they leave focus where it is.
        onMouseDown={(event) => {
          event.preventDefault();
          if (event.button === 0) event.currentTarget.focus({ preventScroll: true });
        }}
      >
        <div style={{ height: topSpacerHeight }} aria-hidden="true" />
        {rows.slice(startIndex, endIndex).map((row, offset) => {
          const index = startIndex + offset;
          return (
            <PreviewRow
              key={row.path}
              id={`${rowIdPrefix}row-${index}`}
              index={index}
              row={row}
              newName={names[index]}
              status={statuses[index]}
              isIncluded={included[index]}
              isActive={index === activeIndex}
              showsFolder={showsFolders}
              onActivate={onActiveIndexChange}
              onIncludedToggle={onIncludedToggle}
            />
          );
        })}
        <div style={{ height: bottomSpacerHeight }} aria-hidden="true" />
      </div>
    </div>
  );
}

function PreviewRow({ id, index, row, newName, status, isIncluded, isActive, showsFolder, onActivate, onIncludedToggle }) {
  const className = [
    styles.row,
    index % 2 === 1 && styles.stripedRow,
    !status.changes && styles.unchangedRow,
    isActive && styles.activeRow,
  ].filter(Boolean).join(" ");
  const statusText = status.error || status.warning;

  return (
    <div
      id={id}
      role="option"
      aria-selected={isIncluded}
      className={className}
      onClick={() => onActivate(index)}
    >
      <input type="checkbox" tabIndex={-1} aria-hidden="true" checked={isIncluded} onChange={() => onIncludedToggle(index)} />
      <span title={row.name}>{row.name}</span>
      <span title={newName}>{newName}</span>
      {showsFolder && <span title={row.location}>{row.location}</span>}
      <span title={statusText} className={status.error ? styles.errorText : styles.warningText}>{statusText}</span>
    </div>
  );
}

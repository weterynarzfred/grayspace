import { useId, useRef, useState } from "react";
import styles from "./BulkRenameDialog.module.scss";

const FIND_TOGGLES = [
  { rule: "useRegex", text: ".*", label: "Regular expression", shortcut: "Alt+R" },
  { rule: "matchCase", text: "Aa", label: "Match case", shortcut: "Alt+C" },
  { rule: "firstOnly", text: "1x", label: "First match only", shortcut: "Alt+F" },
];

const CASE_OPTIONS = [["keep", "Keep"], ["lower", "lowercase"], ["upper", "UPPERCASE"], ["title", "Title Case"]];
const SCOPE_OPTIONS = [["name", "Name"], ["extension", "Extension"], ["both", "Name and extension"]];

const parseInteger = (text) => (/^-?\d+$/.test(text) ? Number(text) : null);
// Empty is auto (0). A name holds at most 255 characters, and a bigger width would build huge names
// on every keystroke.
const parseDigits = (text) => {
  if (text === "") return 0;
  return /^\d+$/.test(text) && Number(text) <= 255 ? Number(text) : null;
};

// Enter moves on from Find and from Replace instead of renaming: with Replace still empty, a reflex
// Enter after typing Find would strip the match from every name. Ctrl+Enter still renames.
function moveOnWithEnter(event, nextFieldRef) {
  if (event.key !== "Enter" || event.ctrlKey) return;
  event.preventDefault();
  nextFieldRef.current.focus();
}

// The rules, top to bottom in the order they apply. Each change goes to onChange as a patch of the
// rules.
export default function BulkRenameFields({ rules, findError, newNameRef, onChange }) {
  const id = useId();
  const replaceRef = useRef(null);

  return (
    <div className={styles.fields}>
      <label className={styles.label} htmlFor={`${id}find`}>Find</label>
      <div className={styles.findBox}>
        <input
          id={`${id}find`}
          className={`${styles.input} ${findError ? styles.invalidInput : ""}`}
          value={rules.find}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={Boolean(findError)}
          aria-describedby={findError ? `${id}findError` : undefined}
          onChange={(event) => onChange({ find: event.target.value })}
          onKeyDown={(event) => moveOnWithEnter(event, replaceRef)}
        />
        {FIND_TOGGLES.map(({ rule, text, label, shortcut }) => (
          <button
            key={rule}
            type="button"
            tabIndex={-1}
            className={styles.toggle}
            aria-label={label}
            aria-pressed={rules[rule]}
            aria-keyshortcuts={shortcut}
            title={`${label} (${shortcut})`}
            // Keeps the caret where it is.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChange({ [rule]: !rules[rule] })}
          >{text}</button>
        ))}
      </div>
      {findError && <p id={`${id}findError`} className={styles.fieldError}>{findError}</p>}

      <label className={styles.label} htmlFor={`${id}replace`}>Replace</label>
      <input
        ref={replaceRef}
        id={`${id}replace`}
        className={styles.input}
        value={rules.replace}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onChange({ replace: event.target.value })}
        onKeyDown={(event) => moveOnWithEnter(event, newNameRef)}
      />

      <label className={styles.label} htmlFor={`${id}template`}>New name</label>
      <input
        ref={newNameRef}
        id={`${id}template`}
        className={styles.input}
        value={rules.template}
        spellCheck={false}
        autoComplete="off"
        aria-describedby={`${id}hint`}
        onChange={(event) => onChange({ template: event.target.value })}
      />
      <p id={`${id}hint`} className={styles.hint}>[N] name · [C] number · plain text numbers like Explorer</p>

      {/\[c\]/i.test(rules.template) && (
        <div className={styles.inlineFields}>
          <CounterField label="Start" text={String(rules.start)} parse={parseInteger} onChange={(start) => onChange({ start })} />
          <CounterField label="Step" text={String(rules.step)} parse={parseInteger} onChange={(step) => onChange({ step })} />
          <CounterField
            label="Digits"
            text={rules.digits ? String(rules.digits) : ""}
            placeholder="auto"
            min={0}
            max={255}
            parse={parseDigits}
            onChange={(digits) => onChange({ digits })}
          />
        </div>
      )}

      <label className={styles.label} htmlFor={`${id}case`}>Case</label>
      <div className={styles.inlineFields}>
        <select
          id={`${id}case`}
          className={styles.select}
          value={rules.caseMode}
          onChange={(event) => onChange({ caseMode: event.target.value })}
        >
          {CASE_OPTIONS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
        <label className={styles.label} htmlFor={`${id}scope`}>Change</label>
        <select
          id={`${id}scope`}
          className={styles.select}
          value={rules.scope}
          onChange={(event) => onChange({ scope: event.target.value })}
        >
          {SCOPE_OPTIONS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </div>
    </div>
  );
}

// A counter setting that applies each value as soon as it parses. What doesn't yet ('-', or 1.5)
// stays in the field while it has focus; leaving it shows the value in use again.
function CounterField({ label, text, placeholder, min, max, parse, onChange }) {
  const [draft, setDraft] = useState(null);
  return (
    <label className={styles.counterField}>
      {label}
      <input
        type="number"
        className={`${styles.input} ${styles.counterInput}`}
        value={draft ?? text}
        placeholder={placeholder}
        min={min}
        max={max}
        onChange={(event) => {
          setDraft(event.target.value);
          const value = parse(event.target.value);
          if (value !== null) onChange(value);
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  );
}

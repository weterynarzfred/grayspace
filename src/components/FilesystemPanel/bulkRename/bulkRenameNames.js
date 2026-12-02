// The names a bulk rename's rules give. They apply in a fixed order: Find / Replace on the part of
// the name the scope picks, then the New name template, then Case.

export const DEFAULT_RENAME_RULES = {
  find: "",
  replace: "",
  useRegex: false,
  matchCase: false,
  firstOnly: false,
  template: "[N]",
  start: 1,
  step: 1,
  digits: 0,
  caseMode: "keep",
  scope: "name",
};

// [stem, extension], cut as Rust's file_stem cuts: at the last dot, but a leading dot belongs to
// the stem ('.gitignore' has no extension). A folder's name is all stem.
export function splitName(name, isDir) {
  const dotIndex = isDir ? -1 : name.lastIndexOf(".");
  return dotIndex > 0 ? [name.slice(0, dotIndex), name.slice(dotIndex + 1)] : [name, ""];
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The Find field as a RegExp (null when empty), or the parser's message when a regex doesn't
// parse. It replaces every match unless First only, in any case unless Match case. No u flag, so a
// needless escape such as '\-' still parses.
export function compileFind({ find, useRegex, matchCase, firstOnly }) {
  if (!find) return { pattern: null };
  const flags = `${firstOnly ? "" : "g"}${matchCase ? "" : "i"}`;
  try {
    return { pattern: new RegExp(useRegex ? find : escapeRegExp(find), flags) };
  } catch (error) {
    return { error: error.message };
  }
}

// [N] is the name after Find / Replace, [C] the counter; either in any case.
const TOKEN = /\[([NC])\]/gi;

const CASE_CHANGES = {
  keep: (text) => text,
  lower: (text) => text.toLowerCase(),
  upper: (text) => text.toUpperCase(),
  // A word starts after anything but a letter, a combining mark, a digit or an apostrophe:
  // "Don't Stop", "2nd Try".
  title: (text) => text.toLowerCase().replace(
    /(^|[^\p{L}\p{M}\p{N}'’])(\p{L})/gu,
    (_, before, letter) => `${before}${letter.toUpperCase()}`,
  ),
};

// The new name of each row ({ name, isDir, folderKey }), or its old name, exactly, when it is
// excluded or the rules change nothing. `pattern` is the last Find that compiled, or null. The
// counter runs through the rows in their order, which is the order they are shown in.
export function getNewNames(rows, included, rules, pattern) {
  // Under Extension a folder keeps its name, and like an excluded row it takes no number.
  const isNumbered = rows.map((row, index) => included[index] && !(rules.scope === "extension" && row.isDir));
  const numberedCount = isNumbered.filter(Boolean).length;
  const lastNumber = rules.start + rules.step * (numberedCount - 1);
  // Auto digits pad to the widest number, at either end of the sequence: 120 items give 001..120.
  const digits = rules.digits
    || Math.max(String(Math.abs(rules.start)).length, String(Math.abs(lastNumber)).length);
  const formatNumber = (number) => `${number < 0 ? "-" : ""}${String(Math.abs(number)).padStart(digits, "0")}`;
  // Plain text numbers like Explorer, 'Holiday (1).jpg', 'Holiday (2).png', counted within each
  // folder: an item alone in its folder gets plain 'Holiday.jpg'.
  const numbersLikeExplorer = rules.template !== ""
    && !/\[[NC]\]/i.test(rules.template)
    && rules.scope !== "extension";
  const numberedCountByFolder = new Map();
  rows.forEach((row, index) => {
    if (isNumbered[index]) numberedCountByFolder.set(row.folderKey, (numberedCountByFolder.get(row.folderKey) ?? 0) + 1);
  });
  const explorerNumberByFolder = new Map();
  let numberIndex = 0;

  return rows.map((row, index) => {
    if (!isNumbered[index]) return row.name;
    const number = rules.start + rules.step * numberIndex;
    numberIndex += 1;

    const [stem, extension] = splitName(row.name, row.isDir);
    const part = { name: stem, extension, both: row.name }[rules.scope];
    // Plain text is replaced through a function, so '$&' or '$$' in Replace stay as typed.
    const replaced = pattern ? part.replace(pattern, rules.useRegex ? rules.replace : () => rules.replace) : part;
    let result = rules.template.replace(TOKEN, (_, token) => (
      token.toUpperCase() === "N" ? replaced : formatNumber(number)
    ));
    if (numbersLikeExplorer && numberedCountByFolder.get(row.folderKey) > 1) {
      const explorerNumber = (explorerNumberByFolder.get(row.folderKey) ?? 0) + 1;
      explorerNumberByFolder.set(row.folderKey, explorerNumber);
      result = `${result} (${explorerNumber})`;
    }
    result = CASE_CHANGES[rules.caseMode](result);

    if (result === part) return row.name;
    if (rules.scope === "name") return result === "" ? "" : `${result}${extension ? `.${extension}` : ""}`;
    if (rules.scope === "extension") return `${stem}${result ? `.${result}` : ""}`;
    return result;
  });
}

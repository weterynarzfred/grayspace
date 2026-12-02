import { getNameError, getNameKey } from "../../../utils/windowsNames";
import { replacePathName } from "../hooks/filesystemEntryOperationUtils";
import { splitName } from "./bulkRenameNames";

// A longer full path is past MAX_PATH (260 with the closing null), which some programs can't open.
const MAX_PATH_LENGTH = 259;

// The keys of the names on disk that no row has now, per folderKey, from every name on disk in
// each folder (`namesByFolder`, hidden ones too): the names a row must not take. A row's own name
// is freed or kept, so it is left out, matched exactly: getNameKey joins names NTFS keeps apart
// ('ılık' and 'ilik'), and must not hide one.
export function getOutsiderKeysByFolder(rows, namesByFolder) {
  const rowsByFolder = Map.groupBy(rows, (row) => row.folderKey);
  return new Map([...namesByFolder].map(([folderKey, names]) => {
    const currentNames = new Set(rowsByFolder.get(folderKey)?.map((row) => row.name));
    return [folderKey, new Set(names.filter((name) => !currentNames.has(name)).map(getNameKey))];
  }));
}

// What renaming each row ({ path, name, isDir, folderKey }) to its name in `names` would do:
// { changes, error, warning }, "" for no error or warning. An error blocks the rename. An excluded
// row keeps its current name, whatever `names` says, and holds it against the others.
// outsiderKeysByFolder comes from getOutsiderKeysByFolder; while the names on disk load it is null
// and only the batch itself is checked. `scope` is the rules'.
export function checkRenames(rows, names, included, outsiderKeysByFolder, scope) {
  const finalNames = rows.map((row, index) => (included[index] ? names[index] : row.name));
  const finalKeys = finalNames.map((name) => getNameKey(name));
  // Per folder and final name: how many rows change to it, and the row that keeps it.
  const finalsByFolder = new Map();
  rows.forEach((row, index) => {
    if (!finalsByFolder.has(row.folderKey)) finalsByFolder.set(row.folderKey, new Map());
    const finals = finalsByFolder.get(row.folderKey);
    const final = finals.get(finalKeys[index]) ?? { changingCount: 0, keptName: "" };
    if (finalNames[index] === row.name) final.keptName = row.name;
    else final.changingCount += 1;
    finals.set(finalKeys[index], final);
  });

  const getError = (row, index) => {
    const nameError = getNameError(finalNames[index]);
    if (nameError) return nameError;
    const final = finalsByFolder.get(row.folderKey).get(finalKeys[index]);
    if (final.changingCount > 1) return "Another item gets this name too";
    if (final.keptName) return `"${final.keptName}" keeps this name`;
    const isTakenOnDisk = outsiderKeysByFolder?.get(row.folderKey)?.has(finalKeys[index]);
    return isTakenOnDisk ? `"${finalNames[index]}" already exists` : "";
  };

  return rows.map((row, index) => {
    if (finalNames[index] === row.name) return { changes: false, error: "", warning: "" };
    const error = getError(row, index);
    return { changes: true, error, warning: error ? "" : getWarning(row, finalNames[index], scope) };
  });
}

function getWarning(row, newName, scope) {
  const warnings = [];
  if (newName.startsWith(" ")) warnings.push("Starts with a space");
  const [, oldExtension] = splitName(row.name, row.isDir);
  const [, newExtension] = splitName(newName, row.isDir);
  // Only Name and extension can touch the extension; a change of its case alone is harmless.
  if (scope === "both" && getNameKey(newExtension) !== getNameKey(oldExtension)) warnings.push("Changes the extension");
  // Measured on the name as it is: joinPath would trim a leading space.
  if (replacePathName(row.path, newName).length > MAX_PATH_LENGTH) {
    warnings.push(`Full path longer than ${MAX_PATH_LENGTH} characters`);
  }
  return warnings.join(" · ");
}

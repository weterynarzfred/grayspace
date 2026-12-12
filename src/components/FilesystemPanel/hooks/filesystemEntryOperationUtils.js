import { getParentDirectoryPath, toPathKey } from "../../../utils/pathWatch";

// Only trailing separators are trimmed, not spaces: a name may end in one (made by another
// program), and paths come from listings, which add none.
export function getPathName(path) {
  if (typeof path !== "string") return "";
  const trimmedPath = path.replace(/[\\/]+$/, "");
  if (!trimmedPath) return "";

  const separatorIndex = Math.max(
    trimmedPath.lastIndexOf("\\"),
    trimmedPath.lastIndexOf("/"),
  );
  return separatorIndex >= 0 ? trimmedPath.slice(separatorIndex + 1) : trimmedPath;
}

// `path` with its name, as getPathName gives it, replaced by `newName`. Spaces stay: the folder
// part is kept exactly as written, and a new name may start with one (joinPath would trim it).
export function replacePathName(path, newName) {
  const trimmedPath = path.replace(/[\\/]+$/, "");
  const separatorIndex = Math.max(
    trimmedPath.lastIndexOf("\\"),
    trimmedPath.lastIndexOf("/"),
  );
  return `${trimmedPath.slice(0, separatorIndex + 1)}${newName}`;
}

export function joinPath(directoryPath, pathName) {
  if (typeof directoryPath !== "string" || typeof pathName !== "string") return "";
  const trimmedDirectoryPath = directoryPath.trim().replace(/[\\/]+$/, "");
  const trimmedPathName = pathName.trim();
  if (!trimmedDirectoryPath || !trimmedPathName) return "";

  if (trimmedDirectoryPath === "/") return `/${trimmedPathName}`;
  if (/^[A-Za-z]:$/.test(trimmedDirectoryPath)) return `${trimmedDirectoryPath}\\${trimmedPathName}`;

  const separator = trimmedDirectoryPath.includes("\\") ? "\\" : "/";
  return `${trimmedDirectoryPath}${separator}${trimmedPathName}`;
}

// Whether `path` lies anywhere under one of the folders in `folderSet`. Looks up the folders above
// the path, instead of comparing it with each of a set that can be a long selection.
export function isInsideOneOf(path, folderSet) {
  const folder = getParentDirectoryPath(path);
  return folder !== "" && (folderSet.has(folder) || isInsideOneOf(folder, folderSet));
}

// What a move of `paths` into `destinationDir` has to move: not that folder itself, nor what moves
// along with another one of them (a range selected across an opened folder holds the folder and what
// it holds), nor what is already there.
export function getPathsToMove(paths, destinationDir) {
  const destinationKey = toPathKey(destinationDir);
  const otherPaths = paths.filter((path) => toPathKey(path) !== destinationKey);
  const otherPathSet = new Set(otherPaths);
  return otherPaths.filter((path) => (
    !isInsideOneOf(path, otherPathSet) && toPathKey(getParentDirectoryPath(path)) !== destinationKey
  ));
}

export function resolveDestinationPath(sourcePath, destinationDir, movedResult) {
  if (typeof movedResult === "string" && movedResult.trim()) return movedResult;
  return joinPath(destinationDir, getPathName(sourcePath));
}

export function normalizeMoveHistoryItems(items = []) {
  return items
    .filter(item =>
      typeof item?.sourcePath === "string"
      && item.sourcePath
      && typeof item?.destinationPath === "string"
      && item.destinationPath,
    )
    .map(item => ({
      sourcePath: item.sourcePath,
      destinationPath: item.destinationPath,
    }));
}

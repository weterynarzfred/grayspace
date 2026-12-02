import { getParentDirectoryPath, toPathKey } from "../../../utils/pathWatch";
import { getNameKey } from "../../../utils/windowsNames";
import { getPathName, replacePathName } from "../hooks/filesystemEntryOperationUtils";

// TEMPORARY_NAME_PREFIX in rename_groups.rs: an item a failed rollback leaves under a temporary
// name is named in the error, and its group kept from Retry, only with this prefix.
const makeUniqueTemporaryName = () => `~grayspace-rename-${crypto.randomUUID()}`;

// Orders renames ({ path, newName }, each changing a name, no two giving a folder the same name)
// into groups of steps ({ path, newName }) for rename_groups, which runs each group all or
// nothing. Each group also lists the renames it carries out. Folders go deepest first, so the
// items inside a renamed folder are renamed while their paths still hold.
export function planRenameGroups(renames, makeTemporaryName = makeUniqueTemporaryName) {
  const renamesByFolder = Map.groupBy(renames, (rename) => toPathKey(getParentDirectoryPath(rename.path)));
  const getDepth = (folderKey) => folderKey.split("/").length;
  return [...renamesByFolder.keys()]
    .sort((left, right) => getDepth(right) - getDepth(left))
    .flatMap((folderKey) => planFolderRenames(renamesByFolder.get(folderKey), makeTemporaryName));
}

// In a folder, a rename waits for the one whose current name it takes. New names are unique, so
// the waits form separate chains and cycles. A chain runs from the rename whose new name is free,
// one rename per group, so a link that fails rolls back no other. A cycle is one group: its first
// rename steps aside to a temporary name, the others move, and it takes its new name last.
function planFolderRenames(renames, makeTemporaryName) {
  const renameByCurrentKey = new Map(renames.map((rename) => [getNameKey(getPathName(rename.path)), rename]));
  // A case-only rename takes its own name, so it waits for nobody.
  const getBlocker = (rename) => {
    const blocker = renameByCurrentKey.get(getNameKey(rename.newName));
    return blocker === rename ? undefined : blocker;
  };
  const waiterByBlocker = new Map();
  renames.forEach((rename) => {
    const blocker = getBlocker(rename);
    if (blocker) waiterByBlocker.set(blocker, rename);
  });

  const groups = [];
  const planned = new Set();
  for (const rename of renames) {
    if (getBlocker(rename)) continue;
    for (let link = rename; link; link = waiterByBlocker.get(link)) {
      groups.push({ steps: [{ path: link.path, newName: link.newName }], renames: [link] });
      planned.add(link);
    }
  }
  for (const first of renames) {
    if (planned.has(first)) continue;
    const temporaryName = makeTemporaryName();
    const steps = [{ path: first.path, newName: temporaryName }];
    const members = [first];
    for (let link = waiterByBlocker.get(first); link !== first; link = waiterByBlocker.get(link)) {
      steps.push({ path: link.path, newName: link.newName });
      members.push(link);
    }
    steps.push({ path: replacePathName(first.path, temporaryName), newName: first.newName });
    members.forEach((member) => planned.add(member));
    groups.push({ steps, renames: members });
  }
  return groups;
}

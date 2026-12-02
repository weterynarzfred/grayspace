function stripWindowsDevicePrefix(path) {
  if (typeof path !== "string" || !path) return "";

  const normalized = path.replaceAll("/", "\\");
  if (normalized.startsWith("\\\\?\\UNC\\")) return `\\\\${normalized.slice(8)}`;
  if (normalized.startsWith("\\\\?\\")) return normalized.slice(4);
  if (normalized.startsWith("\\\\.\\"))
    return normalized.slice(4);
  return path;
}

export function normalizePathForComparison(path) {
  if (typeof path !== "string" || !path.trim()) return "";

  return stripWindowsDevicePrefix(path.trim())
    .trim()
    .replace(/[\\/]+$/, "")
    .replaceAll("\\", "/")
    .toLowerCase();
}

export function isSamePath(leftPath, rightPath) {
  const normalizedLeft = normalizePathForComparison(leftPath);
  const normalizedRight = normalizePathForComparison(rightPath);
  if (!normalizedLeft || !normalizedRight) return false;
  return normalizedLeft === normalizedRight;
}

// Whether `path` is `rootPath` or lies anywhere under it.
export function isPathInsideRoot(path, rootPath) {
  const normalizedPath = normalizePathForComparison(path);
  const normalizedRootPath = normalizePathForComparison(rootPath);
  if (!normalizedPath || !normalizedRootPath) return false;
  return normalizedPath === normalizedRootPath || normalizedPath.startsWith(`${normalizedRootPath}/`);
}

// Any case and either separator, as Windows compares, but unlike normalizePathForComparison it
// keeps trailing spaces (a name may end in one, and 'X ' is not 'X') and device prefixes (a step
// and a path written in different forms don't match, rather than being cut in the wrong place).
const toRemapKey = (path) => path.replace(/[\\/]+$/, "").replaceAll("\\", "/").toLowerCase();

// A function that moves a path along renames done in order, given as { sourcePath,
// destinationPath } steps: a path at or under a step's source moves to its destination, and the
// rest of the path keeps its case. Each step sees the path as the steps before it left it, so a
// temp-name swap (a -> T, b -> a, T -> b) is applied once. A path neither renamed nor inside a
// renamed folder comes back as it is without walking the steps, since callers pass every path
// they hold (the tree its whole cache).
export function createPathRemapper(steps) {
  const sourceKeys = steps.map((step) => toRemapKey(step.sourcePath));
  const sourceKeySet = new Set(sourceKeys);
  const isRenamedOrInsideRenamed = (pathKey) => {
    let ancestor = pathKey;
    while (ancestor) {
      if (sourceKeySet.has(ancestor)) return true;
      ancestor = ancestor.slice(0, Math.max(0, ancestor.lastIndexOf("/")));
    }
    return false;
  };

  return (path) => {
    let pathKey = toRemapKey(path);
    if (!isRenamedOrInsideRenamed(pathKey)) return path;

    let remappedPath = path;
    steps.forEach(({ sourcePath, destinationPath }, index) => {
      const sourceKey = sourceKeys[index];
      if (pathKey !== sourceKey && !pathKey.startsWith(`${sourceKey}/`)) return;
      remappedPath = `${destinationPath}${remappedPath.slice(sourcePath.length)}`;
      pathKey = toRemapKey(remappedPath);
    });
    return remappedPath;
  };
}

export function getParentDirectoryPath(path) {
  if (typeof path !== "string") return "";

  const normalizedPath = path.trim().replace(/[\\/]+$/, "");
  if (!normalizedPath) return "";

  const separatorIndex = Math.max(
    normalizedPath.lastIndexOf("\\"),
    normalizedPath.lastIndexOf("/"),
  );
  if (separatorIndex < 0) return "";
  if (separatorIndex === 0) return normalizedPath[0];

  if (separatorIndex === 2 && /^[A-Za-z]:/.test(normalizedPath)) {
    return normalizedPath.slice(0, 3);
  }

  return normalizedPath.slice(0, separatorIndex);
}

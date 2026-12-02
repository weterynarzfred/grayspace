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

// A key to compare paths by: any case and either separator, as Windows compares, but unlike
// normalizePathForComparison it keeps trailing spaces (a name may end in one, and 'X ' is not
// 'X') and device prefixes (a step and a path written in different forms don't match, rather
// than being cut in the wrong place).
export const toPathKey = (path) => path.replace(/[\\/]+$/, "").replaceAll("\\", "/").toLowerCase();

// A function that moves a path along renames done in order, given as { sourcePath,
// destinationPath } steps: a path at or under a step's source moves to its destination, and the
// rest of the path keeps its case. Each step sees the path as the steps before it left it, so a
// temp-name swap (a -> T, b -> a, T -> b) is applied once. The steps that apply are looked up by
// the keys of the path and its folders instead of walking every step: callers pass every path
// they hold (the tree its whole cache), and a bulk rename can bring thousands of steps.
export function createPathRemapper(steps) {
  const remapFrom = createPartialPathRemapper(steps);
  // One argument, so it can go straight to Array.map, which passes the index second.
  return (path) => remapFrom(path, 0);
}

// As createPathRemapper, but its function also takes the index of the first step to apply, for a
// path written after the steps before it ran.
export function createPartialPathRemapper(steps) {
  const stepIndicesBySourceKey = Map.groupBy(steps.keys(), (index) => toPathKey(steps[index].sourcePath));
  // The first step after `afterIndex` whose source is the path or a folder above it, or Infinity.
  const findNextStepIndex = (pathKey, afterIndex) => {
    let nextIndex = Infinity;
    let key = pathKey;
    while (key) {
      const index = stepIndicesBySourceKey.get(key)?.find((stepIndex) => stepIndex > afterIndex) ?? Infinity;
      nextIndex = Math.min(nextIndex, index);
      key = key.slice(0, Math.max(0, key.lastIndexOf("/")));
    }
    return nextIndex;
  };

  return (path, firstStepIndex) => {
    let remappedPath = path;
    let index = findNextStepIndex(toPathKey(path), firstStepIndex - 1);
    while (index < steps.length) {
      const { sourcePath, destinationPath } = steps[index];
      remappedPath = `${destinationPath}${remappedPath.slice(sourcePath.length)}`;
      index = findNextStepIndex(toPathKey(remappedPath), index);
    }
    return remappedPath;
  };
}

export function getParentDirectoryPath(path) {
  if (typeof path !== "string") return "";

  // Not trimmed: a name may be all whitespace (Explorer takes Alt+0160 as a folder name).
  const normalizedPath = path.replace(/[\\/]+$/, "");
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

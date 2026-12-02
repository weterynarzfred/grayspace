import {
  createPathRemapper,
  getParentDirectoryPath,
  isPathInsideRoot,
  isSamePath,
  normalizePathForComparison,
} from "./pathWatch";

describe("pathWatch", () => {
  it("normalizes windows paths and device-prefixed paths for comparisons", () => {
    expect(normalizePathForComparison("  C:\\Users\\Alice\\ ")).toBe("c:/users/alice");
    expect(normalizePathForComparison("\\\\?\\C:\\Users\\Alice\\")).toBe("c:/users/alice");
    expect(normalizePathForComparison("\\\\?\\UNC\\Server\\Share\\Folder\\")).toBe("//server/share/folder");
    expect(normalizePathForComparison("\\\\.\\C:\\Temp\\Logs\\")).toBe("c:/temp/logs");
  });

  it("returns empty normalized paths for non-strings and blank strings", () => {
    expect(normalizePathForComparison("")).toBe("");
    expect(normalizePathForComparison("   ")).toBe("");
    expect(normalizePathForComparison(null)).toBe("");
    expect(normalizePathForComparison(undefined)).toBe("");
  });

  it("compares paths by normalized value and rejects empty inputs", () => {
    expect(isSamePath("C:\\Users\\Alice\\notes.txt", "c:/users/alice/notes.txt/")).toBe(true);
    expect(isSamePath("\\\\?\\C:\\Users\\Alice", "c:/users/alice")).toBe(true);
    expect(isSamePath("", "c:/users/alice")).toBe(false);
    expect(isSamePath("c:/users/alice", "")).toBe(false);
    expect(isSamePath("c:/users/alice", "c:/users/bob")).toBe(false);
  });

  it("finds a path inside a root at any depth, or the root itself, by normalized value", () => {
    expect(isPathInsideRoot("C:\\Users\\Alice\\notes.txt", "c:/users/")).toBe(true);
    expect(isPathInsideRoot("\\\\?\\C:\\Users\\Alice", "C:\\Users\\Alice\\")).toBe(true);
    expect(isPathInsideRoot("C:\\Users\\Alice", "C:\\")).toBe(true);
    expect(isPathInsideRoot("C:\\Users2", "C:\\Users")).toBe(false);
    expect(isPathInsideRoot("C:\\Users", "C:\\Users\\Alice")).toBe(false);
    expect(isPathInsideRoot("", "C:\\Users")).toBe(false);
    expect(isPathInsideRoot("C:\\Users", "")).toBe(false);
  });

  it("computes parent directories across file, drive, and mixed separator paths", () => {
    expect(getParentDirectoryPath("C:\\Users\\Alice\\notes.txt")).toBe("C:\\Users\\Alice");
    expect(getParentDirectoryPath("C:/Users/Alice/notes.txt")).toBe("C:/Users/Alice");
    expect(getParentDirectoryPath("C:\\Users\\")).toBe("C:\\");
    expect(getParentDirectoryPath("folder/subfolder")).toBe("folder");
    expect(getParentDirectoryPath("no-separator")).toBe("");
    expect(getParentDirectoryPath(42)).toBe("");
  });

  describe("createPathRemapper", () => {
    it("moves the renamed item and what it holds, keeping the case of the rest of the path", () => {
      const remap = createPathRemapper([{ sourcePath: "C:\\Photos", destinationPath: "C:\\Pictures" }]);

      expect(remap("C:\\Photos")).toBe("C:\\Pictures");
      expect(remap("C:\\Photos\\Trip 2019\\IMG_0001.JPG")).toBe("C:\\Pictures\\Trip 2019\\IMG_0001.JPG");
      // A path written in another case is still the same folder.
      expect(remap("c:\\photos\\Trip 2019")).toBe("C:\\Pictures\\Trip 2019");
    });

    it("follows a case-only folder rename", () => {
      const remap = createPathRemapper([{ sourcePath: "C:\\photos", destinationPath: "C:\\Photos" }]);

      expect(remap("C:\\photos")).toBe("C:\\Photos");
      expect(remap("C:\\photos\\Trip\\a.jpg")).toBe("C:\\Photos\\Trip\\a.jpg");
    });

    it("applies each step to the path the steps before it left, so a chain and a temp-name swap move a path once", () => {
      // 1..3 renumbered to 2..4, the free end first.
      const renumber = createPathRemapper([
        { sourcePath: "C:\\x\\3.jpg", destinationPath: "C:\\x\\4.jpg" },
        { sourcePath: "C:\\x\\2.jpg", destinationPath: "C:\\x\\3.jpg" },
        { sourcePath: "C:\\x\\1.jpg", destinationPath: "C:\\x\\2.jpg" },
      ]);
      const swap = createPathRemapper([
        { sourcePath: "C:\\x\\a", destinationPath: "C:\\x\\~temp" },
        { sourcePath: "C:\\x\\b", destinationPath: "C:\\x\\a" },
        { sourcePath: "C:\\x\\~temp", destinationPath: "C:\\x\\b" },
      ]);

      expect(["1", "2", "3"].map((name) => renumber(`C:\\x\\${name}.jpg`)))
        .toEqual(["C:\\x\\2.jpg", "C:\\x\\3.jpg", "C:\\x\\4.jpg"]);
      expect(swap("C:\\x\\a")).toBe("C:\\x\\b");
      expect(swap("C:\\x\\b\\Notes.txt")).toBe("C:\\x\\a\\Notes.txt");
    });

    it("moves a path deep inside a renamed folder", () => {
      const remap = createPathRemapper([
        { sourcePath: "C:\\Users\\Old", destinationPath: "C:\\Users\\New" },
        { sourcePath: "D:\\Elsewhere", destinationPath: "D:\\Moved" },
      ]);

      expect(remap("C:\\Users\\Old\\a\\b\\c\\d\\e.txt")).toBe("C:\\Users\\New\\a\\b\\c\\d\\e.txt");
    });

    it("leaves alone a sibling whose name only starts like the renamed one, and every unaffected path", () => {
      const remap = createPathRemapper([{ sourcePath: "C:\\X", destinationPath: "C:\\Y" }]);

      expect(remap("C:\\Xavier")).toBe("C:\\Xavier");
      expect(remap("C:\\Xavier\\X")).toBe("C:\\Xavier\\X");
      expect(remap("C:\\")).toBe("C:\\");
      expect(remap("D:\\X")).toBe("D:\\X");
      expect(remap("")).toBe("");
      expect(createPathRemapper([])("C:\\X")).toBe("C:\\X");
    });

    it("tells apart names that differ only in a trailing space", () => {
      const renameReport = createPathRemapper([{ sourcePath: "C:\\cur\\Report", destinationPath: "C:\\cur\\Final" }]);
      const renameReportSpace = createPathRemapper([{ sourcePath: "C:\\cur\\Report ", destinationPath: "C:\\cur\\Final" }]);

      expect(renameReport("C:\\cur\\Report ")).toBe("C:\\cur\\Report ");
      expect(renameReport("C:\\cur\\Report \\a.txt")).toBe("C:\\cur\\Report \\a.txt");
      expect(renameReportSpace("C:\\cur\\Report \\a.txt")).toBe("C:\\cur\\Final\\a.txt");
      expect(renameReportSpace("C:\\cur\\Report")).toBe("C:\\cur\\Report");
      expect(renameReportSpace("C:\\cur\\Report\\x")).toBe("C:\\cur\\Report\\x");
    });

    it("leaves a path written with a device prefix to steps written with one, and the other way round", () => {
      const prefixed = createPathRemapper([{ sourcePath: "\\\\?\\C:\\cur\\Pictures", destinationPath: "\\\\?\\C:\\cur\\Photos" }]);
      const plain = createPathRemapper([{ sourcePath: "C:\\cur\\Pictures", destinationPath: "C:\\cur\\Photos" }]);

      expect(prefixed("C:\\cur\\Pictures\\2019")).toBe("C:\\cur\\Pictures\\2019");
      expect(plain("\\\\?\\C:\\cur\\Pictures\\2019")).toBe("\\\\?\\C:\\cur\\Pictures\\2019");
      expect(prefixed("\\\\?\\C:\\cur\\Pictures\\2019")).toBe("\\\\?\\C:\\cur\\Photos\\2019");
    });
  });
});

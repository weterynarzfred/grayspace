import { getPathName, getPathsToMove, replacePathName } from "./filesystemEntryOperationUtils";

describe("filesystemEntryOperationUtils", () => {
  it("gives a path's name with a trailing space kept, dropping only trailing separators", () => {
    // Made by WSL, macOS or another tool: Windows itself strips trailing spaces from names.
    expect(getPathName("C:\\Users\\Report ")).toBe("Report ");
    expect(getPathName("C:\\Users\\Report \\")).toBe("Report ");
    expect(getPathName("C:\\Users\\Photos\\\\")).toBe("Photos");
    expect(getPathName("C:/Users/Photos/")).toBe("Photos");
    expect(getPathName("notes.txt")).toBe("notes.txt");
  });

  it("replaces a path's name, keeping the folder part exactly as written", () => {
    expect(replacePathName("C:\\Users\\ME \\Docs\\Report ", "Report")).toBe("C:\\Users\\ME \\Docs\\Report");
    expect(replacePathName("C:/Users/Photos", "Pictures")).toBe("C:/Users/Pictures");
    expect(replacePathName("C:\\a.txt", "b.txt")).toBe("C:\\b.txt");
    expect(replacePathName("notes.txt", "todo.txt")).toBe("todo.txt");
    // The name replaced is the one getPathName gives.
    expect(replacePathName("C:\\Users\\Photos\\", "Pictures")).toBe("C:\\Users\\Pictures");
  });

  it("keeps a new name that starts with a space whole", () => {
    expect(replacePathName("C:\\Users\\a.txt", " a.txt")).toBe("C:\\Users\\ a.txt");
  });

  it("moves what lies in a picked folder along with it, and keeps the order of the rest", () => {
    expect(getPathsToMove([
      "C:\\Users\\Photos",
      "C:\\Users\\Photos\\a.jpg",
      "C:\\Users\\Photos\\Trips\\2024\\paris.jpg",
      // Only its folder's name starts like the listed one's.
      "C:\\Users\\Photos 2024\\b.jpg",
      "\\\\nas\\share\\Music\\song.mp3",
      "\\\\nas\\share\\Music",
      "D:/Docs",
      "D:/Docs/notes.txt",
      "E:\\",
      "E:\\Backup",
    ], "F:\\Archive")).toEqual([
      "C:\\Users\\Photos",
      "C:\\Users\\Photos 2024\\b.jpg",
      "\\\\nas\\share\\Music",
      "D:/Docs",
      "E:\\",
    ]);
  });

  it("has nothing to move in what is there already, nor in what a picked folder there holds", () => {
    const paths = ["C:\\Users\\Photos", "C:\\Users\\Photos\\a.jpg", "C:\\Users\\notes.txt"];
    expect(getPathsToMove(paths, "C:\\Users")).toEqual([]);
    expect(getPathsToMove(paths, "c:/users/")).toEqual([]);
    // Another folder, whose name ends in a space.
    expect(getPathsToMove(paths, "C:\\Users ")).toEqual(["C:\\Users\\Photos", "C:\\Users\\notes.txt"]);
  });

  it("moves the other picked paths into one of them, also what lies deeper in it", () => {
    expect(getPathsToMove([
      "C:\\Users\\Photos",
      "C:\\Users\\Photos\\a.jpg",
      "C:\\Users\\Photos\\Trips\\paris.jpg",
      "C:\\Users\\notes.txt",
    ], "C:\\Users\\Photos")).toEqual(["C:\\Users\\Photos\\Trips\\paris.jpg", "C:\\Users\\notes.txt"]);
  });
});

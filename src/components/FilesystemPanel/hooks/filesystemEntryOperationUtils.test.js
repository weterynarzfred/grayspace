import { getPathName, replacePathName } from "./filesystemEntryOperationUtils";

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
});

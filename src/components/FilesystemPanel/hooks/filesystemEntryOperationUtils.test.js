import { getPathName } from "./filesystemEntryOperationUtils";

describe("filesystemEntryOperationUtils", () => {
  it("gives a path's name with a trailing space kept, dropping only trailing separators", () => {
    // Made by WSL, macOS or another tool: Windows itself strips trailing spaces from names.
    expect(getPathName("C:\\Users\\Report ")).toBe("Report ");
    expect(getPathName("C:\\Users\\Report \\")).toBe("Report ");
    expect(getPathName("C:\\Users\\Photos\\\\")).toBe("Photos");
    expect(getPathName("C:/Users/Photos/")).toBe("Photos");
    expect(getPathName("notes.txt")).toBe("notes.txt");
  });
});

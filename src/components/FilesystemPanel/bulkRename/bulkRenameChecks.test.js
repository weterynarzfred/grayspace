import { checkRenames, getOutsiderKeysByFolder } from "./bulkRenameChecks";

const PHOTOS = "C:\\Photos";
const row = (name, folder = PHOTOS, isDir = false) => ({
  path: `${folder}\\${name}`,
  name,
  isDir,
  folderKey: folder.toLowerCase(),
});
// Every name on disk, per folder, as list_folder_names gives them.
const onDisk = (namesByFolder) => new Map(Object.entries(namesByFolder).map(([folder, names]) => (
  [folder.toLowerCase(), names]
)));
const fine = { changes: true, error: "", warning: "" };
const unchanged = { changes: false, error: "", warning: "" };

// `existing` is null while the names on disk load.
function check(rows, names, { included = rows.map(() => true), existing = onDisk({}), scope = "name" } = {}) {
  return checkRenames(rows, names, included, existing && getOutsiderKeysByFolder(rows, existing), scope);
}

describe("checkRenames", () => {
  it("lets a renumbering through when the last name is free, and blocks it on a hidden name on disk", () => {
    const rows = ["1.jpg", "2.jpg", "3.jpg"].map((name) => row(name));
    const names = ["2.jpg", "3.jpg", "4.jpg"];

    expect(check(rows, names, { existing: onDisk({ [PHOTOS]: ["1.jpg", "2.jpg", "3.jpg"] }) }))
      .toEqual([fine, fine, fine]);
    expect(check(rows, names, { existing: onDisk({ [PHOTOS]: ["1.jpg", "2.jpg", "3.jpg", "4.JPG"] }) }))
      .toEqual([fine, fine, { ...fine, error: "\"4.jpg\" already exists" }]);
  });

  it("marks every row that lands on the same name in one folder, in any case", () => {
    expect(check([row("x.txt"), row("y.txt"), row("z.txt")], ["a.txt", "A.TXT", "b.txt"])).toEqual([
      { ...fine, error: "Another item gets this name too" },
      { ...fine, error: "Another item gets this name too" },
      fine,
    ]);
  });

  it("marks only the changing row when it takes the name of a row that keeps its own", () => {
    const rows = [row("a.txt"), row("b.txt"), row("c.txt")];

    // c.txt is in the batch but its name doesn't change.
    expect(check(rows, ["a.txt", "C.txt", "c.txt"])).toEqual([unchanged, { ...fine, error: "\"c.txt\" keeps this name" }, unchanged]);
    // An excluded row keeps its current name, whatever the rules would give it.
    expect(check(rows, ["x.txt", "A.TXT", "c.txt"], { included: [false, true, true] }))
      .toEqual([unchanged, { ...fine, error: "\"a.txt\" keeps this name" }, unchanged]);
    expect(check(rows, ["b.txt", "x.txt", "c.txt"], { included: [true, false, true] }))
      .toEqual([{ ...fine, error: "\"b.txt\" keeps this name" }, unchanged, unchanged]);
  });

  it("sees a name on disk that getNameKey joins with a row's own name, which NTFS keeps apart", () => {
    // NTFS: 'ılık.txt' and 'ilik.txt' are two names, and 'ILIK.txt' is the one 'ilik.txt' holds.
    expect(check([row("ılık.txt"), row("a.txt")], ["ILIK.txt", "A.txt"], {
      existing: onDisk({ [PHOTOS]: ["ılık.txt", "ilik.txt", "a.txt"] }),
    })).toEqual([{ ...fine, error: "\"ILIK.txt\" already exists" }, fine]);
  });

  it("lets through the same new name in two folders, a case-only rename and a swap", () => {
    const existing = onDisk({ [PHOTOS]: ["a.txt", "b.txt", "photo.jpg"], "C:\\Other": ["c.txt"] });

    expect(check([row("c.txt", "C:\\Other"), row("photo.jpg")], ["cover.jpg", "cover.jpg"], { existing })).toEqual([fine, fine]);
    expect(check([row("photo.jpg")], ["Photo.JPG"], { existing })).toEqual([fine]);
    expect(check([row("a.txt"), row("b.txt")], ["b.txt", "a.txt"], { existing })).toEqual([fine, fine]);
  });

  it("checks only the batch while the names on disk load", () => {
    expect(check([row("a.txt"), row("b.txt")], ["c.txt", "c.txt"], { existing: null })).toEqual([
      { ...fine, error: "Another item gets this name too" },
      { ...fine, error: "Another item gets this name too" },
    ]);
    expect(check([row("a.txt")], ["d.txt"], { existing: null })).toEqual([fine]);
  });

  it("gives the reason Windows would refuse a name", () => {
    expect(check([row("a.txt"), row("b.txt"), row("c.txt")], ["con.txt", "", "c?.txt"])).toEqual([
      { ...fine, error: "'con' is reserved by Windows." },
      { ...fine, error: "The name cannot be empty." },
      { ...fine, error: "The name cannot contain '?'." },
    ]);
  });

  it("warns about a leading space, an extension change under Name and extension, and a long path", () => {
    const longFolder = `C:\\${"d".repeat(240)}`;
    // 'C:\' + 240 + '\' is 244 characters, so a 15-character name ends at 259.
    const longRows = [row("a.txt", longFolder), row("b.txt", longFolder)];

    expect(check([row("a.txt")], [" a.txt"])).toEqual([{ ...fine, warning: "Starts with a space" }]);
    expect(check(longRows, ["123456789012345", "1234567890123456"])).toEqual([
      fine,
      { ...fine, warning: "Full path longer than 259 characters" },
    ]);
    // The leading space counts towards the length too: trimmed, this name would end at 259.
    expect(check(longRows.slice(0, 1), [" 123456789012345"])).toEqual([
      { ...fine, warning: "Starts with a space · Full path longer than 259 characters" },
    ]);
  });

  it("warns about an extension change only under Name and extension, and not for a change of its case", () => {
    const rows = [row("a.jpg"), row("b.png"), row("c.tar.gz"), row("Docs", PHOTOS, true)];
    const names = ["Holiday (1)", "Holiday (2).PNG", "Holiday (3).zip", "Holiday (4)"];

    expect(check(rows, names, { scope: "both" })).toEqual([
      { ...fine, warning: "Changes the extension" },
      fine,
      { ...fine, warning: "Changes the extension" },
      fine,
    ]);
    expect(check(rows.slice(0, 1), ["a.png"], { scope: "extension" })).toEqual([fine]);
  });

  it("gives a blocked row no warning", () => {
    expect(check([row("a.txt")], [" a."])).toEqual([{ ...fine, error: "The name cannot end with a dot or a space." }]);
  });
});

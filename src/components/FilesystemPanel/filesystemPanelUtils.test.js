import { getEntriesInViewOrder } from "./filesystemPanelUtils";

const entry = (path, extra = {}) => ({ path, name: path.split("\\").at(-1), is_dir: false, ...extra });

describe("filesystemPanelUtils", () => {
  it("gives the entries at the paths in the order they are shown, whatever order the paths come in", () => {
    const entries = [entry("C:\\a"), entry("C:\\b"), entry("C:\\c"), entry("C:\\d")];

    expect(getEntriesInViewOrder(entries, ["C:\\d", "C:\\a", "C:\\c"])).toEqual([entries[0], entries[2], entries[3]]);
    expect(getEntriesInViewOrder(entries, ["C:\\gone", "C:\\b"])).toEqual([entries[1]]);
    expect(getEntriesInViewOrder(entries, [])).toEqual([]);
  });

  it("gives each path once, from its first row, when the view shows an item twice", () => {
    // A search lists a result, and again inside an expanded result folder.
    const first = entry("C:\\Photos\\a.jpg", { parentPath: "C:\\" });
    const again = entry("C:\\Photos\\a.jpg", { parentPath: "C:\\Photos" });
    const entries = [entry("C:\\Photos", { is_dir: true }), first, entry("C:\\b.jpg"), again];

    const shown = getEntriesInViewOrder(entries, ["C:\\Photos\\a.jpg", "C:\\b.jpg"]);

    expect(shown).toEqual([first, entries[2]]);
    expect(shown[0]).toBe(first);
  });
});

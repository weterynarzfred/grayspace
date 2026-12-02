import { getNameError, getNameKey } from "./windowsNames";

// The table of invalid_name_reason_explains_the_names_windows_refuses_or_changes in
// src-tauri/src/commands/filesystem/tests.rs, case for case ("" where Rust has None), so the two
// rule sets can't drift apart. Change both together.
const CONTROL = "The name cannot contain control characters.";
const TRAILING = "The name cannot end with a dot or a space.";
const TOO_LONG = "The name cannot be longer than 255 characters.";
const NAME_CASES = [
  ["", "The name cannot be empty."],
  ["tab\there", CONTROL],
  ["a\u0001", CONTROL],
  ["a<b", "The name cannot contain '<'."],
  ["a>b", "The name cannot contain '>'."],
  ["a:b", "The name cannot contain ':'."],
  ["a\"b", "The name cannot contain '\"'."],
  ["a/b", "The name cannot contain '/'."],
  ["a\\b", "The name cannot contain '\\'."],
  ["a|b", "The name cannot contain '|'."],
  ["a?b", "The name cannot contain '?'."],
  ["a*b", "The name cannot contain '*'."],
  ["foo.", TRAILING],
  ["bar ", TRAILING],
  ["CON", "'CON' is reserved by Windows."],
  ["con.txt", "'con' is reserved by Windows."],
  ["CON .txt", "'CON' is reserved by Windows."],
  ["nul.tar.gz", "'nul' is reserved by Windows."],
  ["COM0", "'COM0' is reserved by Windows."],
  ["COM¹.log", "'COM¹' is reserved by Windows."],
  ["LPT9", "'LPT9' is reserved by Windows."],
  ["conin$.log", "'conin$' is reserved by Windows."],
  // Counted in UTF-16 units: 255 'é' take 510 bytes, 128 emoji are 256 units.
  ["x".repeat(256), TOO_LONG],
  ["\u{1F600}".repeat(128), TOO_LONG],
  ["x".repeat(255), ""],
  ["é".repeat(255), ""],
  ["CLOCK$", ""],
  [" NUL.txt", ""],
  ["CONSOLE.txt", ""],
  [".gitignore", ""],
];

describe("windowsNames", () => {
  it("explains the names Windows refuses or changes, as the backend does", () => {
    NAME_CASES.forEach(([name, reason]) => {
      expect(getNameError(name), JSON.stringify(name)).toBe(reason);
    });
  });

  it("checks in the backend's order, so both give the same reason for a name with several faults", () => {
    expect(getNameError("a<\t")).toBe(CONTROL);
    expect(getNameError("a<.")).toBe("The name cannot contain '<'.");
    expect(getNameError("CON.")).toBe(TRAILING);
    expect(getNameError(`nul.${"x".repeat(300)}`)).toBe("'nul' is reserved by Windows.");
  });

  it("matches device names the way the backend does: ASCII letters in any case, trailing spaces dropped", () => {
    expect(getNameError("Com1.txt")).toBe("'Com1' is reserved by Windows.");
    expect(getNameError("COM10")).toBe("");
    // A dotless 'ı' uppercases to 'I', but Rust's eq_ignore_ascii_case doesn't fold it.
    expect(getNameError("conın$")).toBe("");
    // Only spaces are dropped, as Rust's trim_end_matches(' '); a no-break space stays.
    expect(getNameError("CON\u00A0.txt")).toBe("");
  });

  it("refuses a broken character last, a check only JS needs", () => {
    expect(getNameError("a\uD800b")).toBe("The name cannot contain a broken character.");
    expect(getNameError("photo\uDE00.jpg")).toBe("The name cannot contain a broken character.");
    expect(getNameError("a\uD800.")).toBe(TRAILING);
    expect(getNameError("\u{1F600}.txt")).toBe("");
  });

  it("compares names as Windows does, one UTF-16 unit at a time", () => {
    expect(getNameKey("Photo.JPG")).toBe("PHOTO.JPG");
    expect(getNameKey("Photo.JPG")).toBe(getNameKey("photo.jpg"));
    expect(getNameKey("Résumé.pdf")).toBe(getNameKey("RÉSUMÉ.PDF"));
    // Letters whose uppercase takes two units stay themselves.
    expect(getNameKey("straße")).toBe("STRAßE");
    expect(getNameKey("straße")).not.toBe(getNameKey("STRASSE"));
    expect(getNameKey("ﬀ")).not.toBe(getNameKey("FF"));
    // So does a surrogate pair: Deseret small and capital long I are two names on NTFS.
    expect(getNameKey("\u{10428}")).not.toBe(getNameKey("\u{10400}"));
  });
});

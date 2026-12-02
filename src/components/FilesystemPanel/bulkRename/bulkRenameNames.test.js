import { compileFind, DEFAULT_RENAME_RULES, getNewNames, splitName } from "./bulkRenameNames";

const file = (name, folderKey = "c:/photos") => ({ name, isDir: false, folderKey });
const folder = (name, folderKey = "c:/photos") => ({ name, isDir: true, folderKey });

// The names the rules give, every row included unless `included` says otherwise.
function rename(rows, rules, included = rows.map(() => true)) {
  const fullRules = { ...DEFAULT_RENAME_RULES, ...rules };
  return getNewNames(rows, included, fullRules, compileFind(fullRules).pattern);
}

describe("bulkRenameNames", () => {
  it("splits a file name at its last dot, keeping a leading dot and a folder's name whole", () => {
    expect(splitName("a.tar.gz", false)).toEqual(["a.tar", "gz"]);
    expect(splitName(".gitignore", false)).toEqual([".gitignore", ""]);
    expect(splitName("README", false)).toEqual(["README", ""]);
    expect(splitName("v1.2", true)).toEqual(["v1.2", ""]);
  });

  describe("Find and Replace", () => {
    it("takes plain text literally, '$' sequences in Replace included", () => {
      expect(rename([file("A$B.txt")], { find: "$", replace: "$&$$" })).toEqual(["A$&$$B.txt"]);
      expect(rename([file("a.b.txt"), file("x (1).txt")], { find: ".", replace: "_" })).toEqual(["a_b.txt", "x (1).txt"]);
      expect(rename([file("x (1).txt")], { find: "(1)", replace: "[1]" })).toEqual(["x [1].txt"]);
    });

    it("matches any case unless Match case is on, and every match unless First only is on", () => {
      expect(rename([file("IMG_img.jpg")], { find: "img", replace: "pic" })).toEqual(["pic_pic.jpg"]);
      expect(rename([file("IMG_img.jpg")], { find: "img", replace: "pic", matchCase: true })).toEqual(["IMG_pic.jpg"]);
      expect(rename([file("banana.txt")], { find: "a", replace: "", firstOnly: true })).toEqual(["bnana.txt"]);
      expect(rename([file("banana.txt")], { find: "a", replace: "" })).toEqual(["bnn.txt"]);
    });

    it("works on the stem under Name, so the extension stays", () => {
      expect(rename([file("txt.txt")], { find: "txt", replace: "doc" })).toEqual(["doc.txt"]);
    });

    it("fills in groups in regex mode", () => {
      expect(rename([file("10-20.txt")], { find: "(\\d+)-(\\d+)", replace: "$2-$1", useRegex: true }))
        .toEqual(["20-10.txt"]);
      expect(rename([file("trip 2019.jpg")], { find: "(?<year>\\d{4})", replace: "($<year>)", useRegex: true }))
        .toEqual(["trip (2019).jpg"]);
      expect(rename([file("a.txt")], { find: "a", replace: "[$&]", useRegex: true })).toEqual(["[a].txt"]);
    });

    it("inserts once for ^ and $, and at every empty match for x*", () => {
      expect(rename([file("ab.txt")], { find: "^", replace: "x_", useRegex: true })).toEqual(["x_ab.txt"]);
      expect(rename([file("ab.txt")], { find: "$", replace: "_x", useRegex: true })).toEqual(["ab_x.txt"]);
      expect(rename([file("ab.txt")], { find: "x*", replace: "-", useRegex: true })).toEqual(["-a-b-.txt"]);
    });

    it("gives the parser's message for a regex that doesn't parse, and parses a needless escape", () => {
      expect(compileFind({ ...DEFAULT_RENAME_RULES, find: "(", useRegex: true }))
        .toEqual({ error: expect.stringContaining("Invalid regular expression") });
      expect(compileFind({ ...DEFAULT_RENAME_RULES, find: "(" }).pattern).toBeInstanceOf(RegExp);
      expect(compileFind(DEFAULT_RENAME_RULES)).toEqual({ pattern: null });
      expect(rename([file("a-b.txt")], { find: "\\-", replace: "_", useRegex: true })).toEqual(["a_b.txt"]);
    });

    it("never expands tokens that Replace puts in", () => {
      expect(rename([file("a.txt")], { find: "a", replace: "[C][N]", template: "[N] [C]" })).toEqual(["[C][N] 1.txt"]);
    });
  });

  describe("New name", () => {
    it("puts the name and the counter where [N] and [C] stand, in either case", () => {
      expect(rename([file("a.jpg"), file("b.jpg")], { template: "[n] - [c]" })).toEqual(["a - 1.jpg", "b - 2.jpg"]);
      expect(rename([file("a.jpg")], { template: "[N] [N]" })).toEqual(["a a.jpg"]);
    });

    it("counts from Start by Step, padded to Digits", () => {
      const rows = ["a", "b", "c"].map((name) => file(`${name}.jpg`));

      expect(rename(rows, { template: "[C]", start: 10, step: 5, digits: 3 }))
        .toEqual(["010.jpg", "015.jpg", "020.jpg"]);
    });

    it("pads to the widest number when Digits is auto", () => {
      const rows = (count) => Array.from({ length: count }, (_, index) => file(`${index}.jpg`));
      const names = rename(rows(120), { template: "[C]" });

      expect([names[0], names[8], names[119]]).toEqual(["001.jpg", "009.jpg", "120.jpg"]);
      expect(rename(rows(9), { template: "[C]" }).at(-1)).toBe("9.jpg");
      // Counting down, the first number is the widest.
      expect(rename(rows(10), { template: "[C]", start: 10, step: -1 }).filter((_, index) => index % 9 === 0))
        .toEqual(["10.jpg", "01.jpg"]);
      // Below zero the sign goes before the padding.
      expect(rename(rows(3), { template: "[C]", start: 1, step: -1, digits: 2 })).toEqual(["01.jpg", "00.jpg", "-01.jpg"]);
    });

    it("numbers plain text like Explorer, within each folder, leaving an item alone in its folder plain", () => {
      const rows = [file("a.jpg"), file("b.png"), file("c"), file("d.jpg", "c:/other")];

      expect(rename(rows, { template: "Holiday" }))
        .toEqual(["Holiday (1).jpg", "Holiday (2).png", "Holiday (3)", "Holiday.jpg"]);
      expect(rename([...rows, file("e.jpg", "c:/other")], { template: "Holiday" }).slice(3))
        .toEqual(["Holiday (1).jpg", "Holiday (2).jpg"]);
    });

    it("numbers folders like files under Name, keeping their whole name as the stem", () => {
      expect(rename([folder("v1.2"), folder("v1.3")], { template: "old [N]" })).toEqual(["old v1.2", "old v1.3"]);
      expect(rename([folder("v1.2"), file("a.txt")], { template: "Holiday" })).toEqual(["Holiday (1)", "Holiday (2).txt"]);
    });

    it("doesn't number an empty template or the Extension scope", () => {
      expect(rename([file("a.jpg"), file("b.jpg")], { template: "" })).toEqual(["", ""]);
      expect(rename([file("a.jpg"), file("b.jpg")], { template: "png", scope: "extension" })).toEqual(["a.png", "b.png"]);
    });

    it("leaves excluded rows as they are, and numbers only the included ones", () => {
      const rows = [file("a.jpg"), file("b.png"), file("c"), file("d.jpg", "c:/other")];

      expect(rename(rows, { template: "x [C]" }, [true, false, true, true])).toEqual(["x 1.jpg", "b.png", "x 2", "x 3.jpg"]);
      // b no longer counts for Explorer numbering either.
      expect(rename(rows.slice(0, 2), { template: "Holiday" }, [true, false])).toEqual(["Holiday.jpg", "b.png"]);
    });
  });

  describe("Case and scope", () => {
    it("applies Case last, to the whole new name", () => {
      expect(rename([file("don't STOP me_now.txt")], { caseMode: "title" })).toEqual(["Don't Stop Me_Now.txt"]);
      expect(rename([file("o\u2019NEIL 2nd try.txt")], { caseMode: "title" })).toEqual(["O\u2019neil 2nd Try.txt"]);
      expect(rename([file("stra\u00DFe.txt")], { caseMode: "upper" })).toEqual(["STRASSE.txt"]);
      expect(rename([file("Photo.JPG")], { caseMode: "lower" })).toEqual(["photo.JPG"]);
      expect(rename([file("a.jpg"), file("b.jpg")], { template: "Holiday", caseMode: "upper" }))
        .toEqual(["HOLIDAY (1).jpg", "HOLIDAY (2).jpg"]);
    });

    it("keeps an accent written as a combining mark inside its word", () => {
      // 'résumé müller.pdf' as macOS stores it: each accent follows its letter as a separate mark.
      expect(rename([file("re\u0301sume\u0301 mu\u0308ller.pdf")], { caseMode: "title" }))
        .toEqual(["Re\u0301sume\u0301 Mu\u0308ller.pdf"]);
    });

    it("sets, adds and removes extensions under Extension, leaving folders alone and unnumbered", () => {
      const rows = [folder("Docs"), file("Photo.JPG"), file("README"), file("notes.txt")];

      expect(rename(rows, { caseMode: "lower", scope: "extension" })).toEqual(["Docs", "Photo.jpg", "README", "notes.txt"]);
      expect(rename(rows, { template: "md", scope: "extension" })).toEqual(["Docs", "Photo.md", "README.md", "notes.md"]);
      expect(rename(rows, { template: "", scope: "extension" })).toEqual(["Docs", "Photo", "README", "notes"]);
      expect(rename(rows, { template: "[C]", scope: "extension" })).toEqual(["Docs", "Photo.1", "README.2", "notes.3"]);
    });

    it("renames the whole name under Name and extension", () => {
      expect(rename([file("a.jpg"), file("b.png")], { template: "Holiday", scope: "both" })).toEqual(["Holiday (1)", "Holiday (2)"]);
      expect(rename([file("a.tar.gz")], { find: ".", replace: "_", scope: "both" })).toEqual(["a_tar_gz"]);
    });

    it("gives the old name exactly when nothing changes, and '' for an empty name under Name", () => {
      // Rebuilt from its parts, 'notes.' would lose its dot.
      expect(rename([file("notes."), file("a.txt")], {})).toEqual(["notes.", "a.txt"]);
      expect(rename([file("notes.")], { find: "x", replace: "y", scope: "extension" })).toEqual(["notes."]);
      expect(rename([file("abc.txt")], { find: "abc", replace: "" })).toEqual([""]);
    });
  });
});

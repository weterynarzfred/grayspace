import { getPathName } from "../hooks/filesystemEntryOperationUtils";
import { planRenameGroups } from "./renamePlan";

// Temporary names ~T0, ~T1, ... in the order the planner asks for them.
function plan(renames) {
  let count = 0;
  return planRenameGroups(renames, () => `~T${count++}`);
}

// 'name>newName' pairs as renames inside `folder`.
const renamesIn = (folder, pairs) => pairs.map((pair) => {
  const [name, newName] = pair.split(">");
  return { path: `${folder}\\${name}`, newName };
});

// Each group's steps as 'name>newName', the folder left out.
const describeGroups = (groups) => groups.map((group) => (
  group.steps.map((step) => `${getPathName(step.path)}>${step.newName}`).join(" ")
));

describe("planRenameGroups", () => {
  it("runs a chain from its free end, one group per rename, with no temporary name", () => {
    expect(describeGroups(plan(renamesIn("C:\\F", ["1>2", "2>3", "3>4"])))).toEqual(["3>4", "2>3", "1>2"]);
    expect(describeGroups(plan(renamesIn("C:\\F", ["1>2", "2>3", "3>4", "4>5", "5>6"]))))
      .toEqual(["5>6", "4>5", "3>4", "2>3", "1>2"]);
  });

  it("makes a swap and a 3-cycle one group each, through one temporary name", () => {
    const swap = plan(renamesIn("C:\\F", ["a>b", "b>a"]));

    expect(describeGroups(swap)).toEqual(["a>~T0 b>a ~T0>b"]);
    expect(swap[0].steps.map((step) => step.path)).toEqual(["C:\\F\\a", "C:\\F\\b", "C:\\F\\~T0"]);
    expect(describeGroups(plan(renamesIn("C:\\F", ["a>b", "b>c", "c>a"])))).toEqual(["a>~T0 c>a b>c ~T0>b"]);
  });

  it("does a case-only rename in one plain step, but sees a cycle in a.txt>B.txt with b.txt>A.txt", () => {
    expect(describeGroups(plan(renamesIn("C:\\F", ["a.txt>A.txt"])))).toEqual(["a.txt>A.txt"]);
    expect(describeGroups(plan(renamesIn("C:\\F", ["a.txt>B.txt", "b.txt>A.txt"]))))
      .toEqual(["a.txt>~T0 b.txt>A.txt ~T0>B.txt"]);
  });

  it("renames inside a folder before the folder itself, the deepest folder first", () => {
    const groups = plan([
      { path: "C:\\F", newName: "G" },
      { path: "C:\\F\\x", newName: "y" },
      { path: "C:\\Other\\a", newName: "b" },
      { path: "C:\\F\\x\\deep", newName: "deeper" },
    ]);

    expect(groups.map((group) => group.steps[0].path)).toEqual(["C:\\F\\x\\deep", "C:\\F\\x", "C:\\Other\\a", "C:\\F"]);
  });

  it("renames a blank-named child before its folder", () => {
    const groups = plan([{ path: "C:\\F", newName: "G" }, { path: "C:\\F\\\u00A0", newName: "x" }]);

    expect(groups.map((group) => group.steps[0].path)).toEqual(["C:\\F\\\u00A0", "C:\\F"]);
  });

  it("keeps equal names in different folders apart, and plans a chain and a cycle sharing a folder", () => {
    expect(describeGroups(plan([...renamesIn("C:\\A", ["x>y"]), ...renamesIn("C:\\B", ["y>x"])]))).toEqual(["x>y", "y>x"]);
    expect(describeGroups(plan(renamesIn("C:\\F", ["a>b", "1>2", "b>a", "2>3"]))))
      .toEqual(["2>3", "1>2", "a>~T0 b>a ~T0>b"]);
  });

  it("keys and builds paths with trailing spaces, in names and in folders", () => {
    // 'Report ' is not 'Report', so Notes can take that name at once.
    expect(describeGroups(plan(renamesIn("C:\\F", ["Report >Notes", "Notes>Report"])))).toEqual(["Notes>Report", "Report >Notes"]);
    // A swap in 'Docs ' parks its item in 'Docs ', and a rename in its sibling 'Docs' is not part of it.
    const groups = plan([...renamesIn("C:\\Docs ", ["a>b", "b>a"]), ...renamesIn("C:\\Docs", ["c>a"])]);

    expect(groups.map((group) => group.steps.map((step) => step.path))).toEqual([
      ["C:\\Docs \\a", "C:\\Docs \\b", "C:\\Docs \\~T0"],
      ["C:\\Docs\\c"],
    ]);
  });

  it("lists in each group the renames it carries out", () => {
    const renames = renamesIn("C:\\F", ["1>2", "a>b", "b>a", "2>3"]);
    const groups = plan(renames);

    expect(groups.map((group) => group.renames)).toEqual([[renames[3]], [renames[0]], [renames[1], renames[2]]]);
    expect(groups[2].renames[0]).toBe(renames[1]);
  });

  it("names a cycle's temporary item so it can't meet a real one", () => {
    const groups = planRenameGroups([...renamesIn("C:\\F", ["a>b", "b>a"]), ...renamesIn("C:\\G", ["a>b", "b>a"])]);
    const temporaryNames = groups.map((group) => group.steps[0].newName);

    expect(temporaryNames[0]).toMatch(/^~grayspace-rename-[0-9a-f-]{36}$/);
    expect(temporaryNames[1]).not.toBe(temporaryNames[0]);
  });
});

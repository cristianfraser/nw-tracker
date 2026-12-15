import { describe, expect, it } from "vitest";
import { foreignDescendantGroups, parseProcessTable, profileHolders } from "./processTree.js";

describe("parseProcessTable", () => {
  it("reads pid, ppid and pgid from padded lines and leaves out anything else", () => {
    const text = "    1     0     1\n  500     1   500\n  hello\n 501   500   500 extra\n\n  502   500   500\n";
    expect(parseProcessTable(text)).toEqual([
      { pid: 1, ppid: 0, pgid: 1 },
      { pid: 500, ppid: 1, pgid: 500 },
      { pid: 502, ppid: 500, pgid: 500 },
    ]);
  });
});

describe("foreignDescendantGroups", () => {
  // Runner 100 (group 100) → step shell 200 (group 200) → tsx 201 → node 202 → Chrome 300 (its own
  // group 300) → helper 301; node 202 also started a detached 400 that started 401 in group 500.
  const ps = `
  100     1   100
  200   100   200
  201   200   200
  202   201   200
  300   202   300
  301   300   300
  400   202   400
  401   400   500
  900     1   900
  901   900   300
`;

  it("finds every group below the step other than its own", () => {
    expect(foreignDescendantGroups(parseProcessTable(ps), 200, 100).sort()).toEqual([300, 400, 500]);
  });

  it("starts from any member of the step's group, so a dead shell still leads to the node's browser", () => {
    const shellGone = ps.replace(/^\s*200 .*$/m, "").replace(/^(\s*201\s+)200/m, "$1  1");
    expect(foreignDescendantGroups(parseProcessTable(shellGone), 200, 100).sort()).toEqual([300, 400, 500]);
  });

  it("finds nothing once the tree is broken (the browser reparented to launchd)", () => {
    const orphaned = "  100     1   100\n  300     1   300\n";
    expect(foreignDescendantGroups(parseProcessTable(orphaned), 200, 100)).toEqual([]);
  });

  it("never returns group 0, 1 or the runner's own", () => {
    const odd = "  200   100   200\n  210   200     1\n  211   200     0\n  212   200   100\n";
    expect(foreignDescendantGroups(parseProcessTable(odd), 200, 100)).toEqual([]);
  });
});

describe("profileHolders", () => {
  const dir = "/Users/me/cfraser/.santander-profile";
  const ps = [
    `  10   501 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --no-first-run --user-data-dir=${dir} --remote-debugging-pipe about:blank`,
    `  11   501 /Applications/Google Chrome.app/Contents/Frameworks/Helper --type=renderer --user-data-dir=${dir}`,
    `  12   501 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${dir}-promos --no-first-run`,
    `  13   502 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${dir} --no-first-run`,
    `  14   501 /bin/zsh`,
    `garbage`,
  ].join("\n");

  it("lists this user's processes naming exactly the profile, helpers included", () => {
    expect(profileHolders(ps, 501, dir)).toEqual([10, 11]);
  });

  it("does not take a profile whose name starts with another's", () => {
    expect(profileHolders(ps, 501, `${dir}-promos`)).toEqual([12]);
    expect(profileHolders(ps, 501, "/Users/me/cfraser/.santander")).toEqual([]);
  });
});

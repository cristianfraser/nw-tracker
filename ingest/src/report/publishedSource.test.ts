import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PublishedSource } from "./publishedSource.js";

const TS = `
export class LedgerError extends Error {}
class Wrapped extends LedgerError { constructor(name: string) { super(\`the account \${name} was not found here\`); } }
throw new LedgerError("the statement does not add up");
throw new LedgerError(\`statement of \${card.last4 ?? "none"} closes at \${format({ a: "}" })} and not before\`);
throw new ClassifiedStepError({ class: "transient", kind: "timeout" }, "the bank's page did not open: " + reason);
throw new LedgerError("these lines are of no month: " + lines.map((l) => \`\${l}\`).join(", ") + " (see the page)");
throw new Error(\`\${a}: \${b}\`);
throw new Error("no quote of " + ticker + " is on file");
CREATE TRIGGER t BEFORE INSERT ON x BEGIN SELECT RAISE(ABORT, 'a loan''s currency never changes'); END;
throw new Error("write to the maintainer at someone@example.com please");
router.get("/api/accounts/:id", h); guardRuntime("queue:conditions", f);
`;
const PY = `raise ValueError(f"the cartola {name} has no opening balance")\n`;
const FILES = new Set(["server/src/ledger.ts", "ingest/python/cartola.py"]);
const source = PublishedSource.fromTexts(FILES, [
  { file: "server/src/ledger.ts", text: TS },
  { file: "ingest/python/cartola.py", text: PY },
]);

describe("an error in the words of the published source", () => {
  it.each([
    ["the statement does not add up", "the statement does not add up"],
    ["the account Zz Marker was not found here", "the account «…» was not found here"],
    ["statement of 1234 closes at 5 and not before", "statement of «…» closes at «…» and not before"],
    ["the bank's page did not open: Zz Marker", "the bank's page did not open: «…»"],
    ["these lines are of no month: a, b (see the page)", "these lines are of no month: «…» (see the page)"],
    ["the cartola Zz Marker.pdf has no opening balance", "the cartola «…» has no opening balance"],
    ["no quote of ZZMARKER is on file", "no quote of «…» is on file"],
    ["a loan's currency never changes", "a loan's currency never changes"],
    ["Zz Marker.pdf: HTTP 500: the statement does not add up", "the statement does not add up"],
    ["the statement does not add up\n  Zz Marker 12", "the statement does not add up"],
    ["the bank's page did not open: Zz Marker (no such table: zzmarker)", "the bank's page did not open: «…» [in it: no such table: «…»]"],
    ["spawnSync /Users/zzmarker/bin/x ENOENT", "spawnSync «…» ENOENT"],
    ["UNIQUE constraint failed: flows.zzmarker", "UNIQUE constraint failed: «…»"],
  ])("%s", (message, shown) => {
    expect(source.messageSentence(message)).toBe(shown);
  });

  it("withholds a message no sentence explains, one only a wildcard fits, and one whose sentence looks personal", () => {
    for (const message of ["Zz Marker owes 5", "Zz: Marker", "the statement does not add up for Zz Marker", "write to the maintainer at someone@example.com please"]) {
      expect(source.messageSentence(message), message).toBe("message withheld");
    }
  });

  it("never repeats a value, whatever the message", () => {
    const around = fc.constantFrom("the account ", " was not found here", "the bank's page did not open: ", "no such table: ", " is not a function", ": ", "\n", "");
    fc.assert(
      fc.property(fc.array(fc.oneof(around, fc.constant("ZZMARKER"), fc.string()), { maxLength: 8 }), (pieces) => !source.messageSentence(["ZZMARKER", ...pieces].join("")).includes("ZZMARKER"))
    );
  });

  it("names a class, a code, a place and a file only when the code has them", () => {
    expect(source.errorName({ class: "LedgerError", code: "SQLITE_BUSY" })).toBe("LedgerError [SQLITE_BUSY]");
    expect(source.errorName({ class: "ZzMarkerError", code: "ZZ_MARKER" })).toBe("an error of a class (not in this version's list) [(not in this version's list)]");
    expect(source.siteName("GET /api/accounts/:id")).toBe("GET /api/accounts/:id");
    expect(source.siteName("GET /api/accounts/zzmarker")).toBe("GET (not in this version's list)");
    expect(source.siteName("queue:conditions")).toBe("queue:conditions");
    expect(source.siteName("check-failed:zzmarker")).toBe("check-failed:");
    expect(source.siteName("zzmarker")).toBe("(not in this version's list)");
    const stack = "    at zzmarker (file:///Users/zzmarker/nw/server/src/ledger.ts:12:3)\n    at x (/Users/zzmarker/nw/server/src/zzmarker.ts:1:1)\n    at y (/Users/zzmarker/server/node_modules/z/i.js:1:1)";
    expect(source.frames(stack, "v8")).toBe("server/src/ledger.ts:12");
    expect(source.frames('  File "/Users/zz marker/ingest/python/cartola.py", line 7, in zzmarker', "python")).toBe("ingest/python/cartola.py:7");
  });
});

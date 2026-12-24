import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chainVerdict, type ChainStatement, type ChainSuccessor, type ChainVerdict } from "./statementChain.js";

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../contracts/data/ccStatementChainCases.json");
// json-ok: a committed case file, each case typed below
const { cases } = JSON.parse(fs.readFileSync(file, "utf8")) as { cases: { name: string; s: ChainStatement; t: ChainSuccessor; verdict: ChainVerdict }[] };

describe("the successor-opening check (shared cases)", () => {
  it.each(cases)("$name", ({ s, t, verdict }) => {
    expect(chainVerdict(s, t)).toBe(verdict);
  });
});

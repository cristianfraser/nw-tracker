import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rootDotenvValuesChangedAt } from "./rootDotenv.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-dotenv-"));
const file = path.join(dir, "vitest.env");

afterEach(() => vi.unstubAllEnvs());

describe("rootDotenvValuesChangedAt", () => {
  it("is the file's date once a process has started with it, and unknown while the running one holds older values", () => {
    vi.stubEnv("NW_TRACKER_ROOT_DOTENV", "1");
    const edited = new Date("2030-01-16T12:00:00Z");
    fs.writeFileSync(file, "VITEST=1\n");
    fs.utimesSync(file, edited, edited);
    expect(rootDotenvValuesChangedAt(file, edited.getTime() + 60_000)).toEqual(edited);
    expect(rootDotenvValuesChangedAt(file, edited.getTime() - 60_000)).toBeNull();
    fs.rmSync(dir, { recursive: true });
    expect(rootDotenvValuesChangedAt(file, edited.getTime())).toBeNull();
  });
});

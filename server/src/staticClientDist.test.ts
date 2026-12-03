import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "nw-client-dist-"));
vi.mock("./rootDotenv.js", () => ({ repoRootFromSrc: () => root }));

function build(name: string, asset: string): string {
  const dir = path.join(root, "client", "builds", name);
  fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "assets", asset), "x");
  fs.writeFileSync(path.join(dir, "index.html"), `<script type="module" src="/assets/${asset}"></script>`);
  return fs.realpathSync(dir);
}

describe("pinClientDist", () => {
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("pins the real path of a client/dist symlink and keeps it after the link moves", async () => {
    const { pinClientDist, pinnedClientDistDir } = await import("./staticClientDist.js");
    const a = build("aaaa0001", "index-A.js");
    build("bbbb0002", "index-B.js");
    fs.symlinkSync("builds/aaaa0001", path.join(root, "client", "dist"));
    expect(pinClientDist()).toBe(a);
    fs.rmSync(path.join(root, "client", "dist"));
    fs.symlinkSync("builds/bbbb0002", path.join(root, "client", "dist"));
    expect(pinnedClientDistDir()).toBe(a);
  });

  it("throws without an index.html", async () => {
    const { pinClientDist } = await import("./staticClientDist.js");
    fs.rmSync(path.join(root, "client", "dist"));
    fs.mkdirSync(path.join(root, "client", "dist"));
    expect(() => pinClientDist()).toThrow(/does not exist/);
  });
});

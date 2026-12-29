import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFeederServer } from "../service/feederServer.js";
import { PARSE_ERROR_FILE } from "./stagedReceipts.js";
import {
  GroceryReceiptRefused,
  listGroceryStagedReceipts,
  removeGroceryReceipt,
  retryGroceryReceipt,
  stageGroceryReceiptUpload,
  type GroceryUploadDirs,
} from "./uploads.js";

const tmpDirs: string[] = [];
let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function dirs(): GroceryUploadDirs {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-grocery-uploads-"));
  tmpDirs.push(d);
  return { stagedDir: path.join(d, "staged"), removedDir: path.join(d, "removed") };
}

const NOW = new Date("2037-01-05T12:00:00Z");
const upload = (content: string, filename = "image.jpg", lastModified: Date | null = new Date(2037, 0, 4, 12)) => ({
  filename,
  lastModified,
  content: Buffer.from(content),
});

describe("receipt uploads", () => {
  it("files an upload like an inbox photo, and the same bytes again as a duplicate", () => {
    const d = dirs();
    const first = stageGroceryReceiptUpload(upload("receipt one"), d, NOW);
    expect(first.status).toBe("staged");
    expect(first.dir).toMatch(/^2037-01-04-photo-[0-9a-f]{12}$/);
    const meta = JSON.parse(fs.readFileSync(path.join(d.stagedDir, first.dir, "meta.json"), "utf8"));
    expect(meta).toMatchObject({ source: "photo", original_file: "receipt.jpg", original_name: "image.jpg" });
    expect(meta.photo_taken_on).toBeUndefined();
    expect(fs.readFileSync(path.join(d.stagedDir, first.dir, "receipt.jpg"), "utf8")).toBe("receipt one");

    // The owner's alone.
    const staged = path.join(d.stagedDir, first.dir);
    expect([staged, path.join(staged, "receipt.jpg")].map((p) => fs.statSync(p).mode & 0o777)).toEqual([0o700, 0o600]);

    // A phone names every photo image.jpg: only the bytes tell documents apart.
    expect(stageGroceryReceiptUpload(upload("receipt one", "other.jpg"), d, NOW)).toEqual({ status: "duplicate", dir: first.dir });
    expect(stageGroceryReceiptUpload(upload("receipt two"), d, NOW).status).toBe("staged");
    const pdf = stageGroceryReceiptUpload(upload("%PDF", "boleta.PDF", null), d, NOW);
    expect(pdf.dir).toMatch(/^\d{4}-\d{2}-\d{2}-pdf-/);
    expect(() => stageGroceryReceiptUpload(upload("x", "notes.txt"), d, NOW)).toThrow(GroceryReceiptRefused);
  });

  it("lists each receipt's state; a failed one can be retried, a never-imported one removed", () => {
    const d = dirs();
    const a = stageGroceryReceiptUpload(upload("a"), d, NOW).dir;
    const b = stageGroceryReceiptUpload(upload("b"), d, NOW).dir;
    const c = stageGroceryReceiptUpload(upload("c"), d, NOW).dir;
    fs.writeFileSync(path.join(d.stagedDir, b, PARSE_ERROR_FILE), JSON.stringify({ error: "no issuer RUT found" }));
    fs.writeFileSync(
      path.join(d.stagedDir, c, "imported.json"),
      JSON.stringify({ receipt_id: 9, receipt_status: "inserted", imported_at: "2037-01-05T12:30:00.000Z" })
    );
    const byDir = Object.fromEntries(listGroceryStagedReceipts(d).map((r) => [r.dir, r]));
    expect(byDir[a]).toMatchObject({ state: "waiting", error: null, receipt_id: null });
    expect(byDir[b]).toMatchObject({ state: "failed", error: "no issuer RUT found" });
    expect(byDir[c]).toMatchObject({ state: "imported", receipt_id: 9 });

    expect(() => retryGroceryReceipt(a, d)).toThrow(/no failed read/);
    retryGroceryReceipt(b, d);
    expect(fs.existsSync(path.join(d.stagedDir, b, PARSE_ERROR_FILE))).toBe(false);

    expect(() => removeGroceryReceipt(c, d)).toThrow(/was imported/);
    removeGroceryReceipt(b, d);
    expect(fs.existsSync(path.join(d.removedDir, b, "meta.json"))).toBe(true);
    expect(listGroceryStagedReceipts(d).map((r) => r.dir).sort()).toEqual([a, c].sort());

    // Only a staged dir's own name reaches the disk.
    expect(() => retryGroceryReceipt("../staged", d)).toThrow(/no staged receipt/);
  });

  it("the service answers uploads and refusals over HTTP", async () => {
    const d = dirs();
    const feeder = createFeederServer({
      run: () => new Promise(() => {}),
      report: async () => {},
      santanderState: () => ({ last_attempt_at: null, last_success_at: null, login_latched: false }),
      liderState: () => ({ last_attempt_at: null, last_success_at: null, latched: null }),
      sourceSwitches: () => ({}),
      log: () => {},
      groceryReceipts: {
        upload: (u) => stageGroceryReceiptUpload(u, d, NOW),
        list: () => listGroceryStagedReceipts(d),
        thumbnail: () => Buffer.from("jpeg"),
        retry: (dir) => retryGroceryReceipt(dir, d),
        remove: (dir) => removeGroceryReceipt(dir, d),
      },
    });
    await new Promise<void>((r) => feeder.server.listen(0, "127.0.0.1", () => r()));
    close = () => new Promise((r) => feeder.server.close(() => r()));
    const base = `http://127.0.0.1:${(feeder.server.address() as AddressInfo).port}/grocery-receipts`;
    const post = (url: string, body?: unknown) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

    const res = await post(base, { filename: "image.jpg", last_modified: null, content_base64: Buffer.from("hi").toString("base64") });
    expect(res.status).toBe(200);
    const { dir } = (await res.json()) as { dir: string };
    expect(((await (await fetch(base)).json()) as { receipts: { dir: string }[] }).receipts.map((r) => r.dir)).toEqual([dir]);
    const thumb = await fetch(`${base}/${dir}/thumbnail`);
    expect(thumb.headers.get("content-type")).toBe("image/jpeg");
    expect(await (await post(`${base}/${dir}/retry`)).json()).toEqual({ error: "not_failed", message: `${dir} has no failed read to retry` });
    expect((await post(`${base}/2037-01-01-photo-000000000000/remove`)).status).toBe(404);
    expect((await post(base, { filename: "a.txt", last_modified: null, content_base64: "aGk=" })).status).toBe(400);
    expect((await post(`${base}/${dir}/remove`)).status).toBe(200);
  });
});

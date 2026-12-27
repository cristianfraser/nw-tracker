import { requireAt } from "../requireAt.js";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { GroceryReceiptPhotosPayload, GroceryStagedReceipt } from "nw-tracker-contracts";
import { db } from "../db.js";
import { registerGroceriesRoutes } from "./groceries.js";

/**
 * The groceries page's receipt photos: the server forwards each request to the ingest service
 * (a fake one here), joins the list with the receipts on file and queues the import after an upload.
 */
const PREFIX = "vitest-receipt-photos";
const IMPORT_KEY = "ingest.unit:hourly:imports";
const NOW = Date.now();

let app: Server;
let feeder: Server;
let base = "";
let feederUrl = "";
let receiptId = 0;

type Seen = { method: string; path: string; body: string };
let seen: Seen[] = [];
let answer: (req: Seen) => { status: number; body: unknown; type?: string } = () => ({ status: 500, body: {} });

function staged(over: Partial<GroceryStagedReceipt> & { dir: string }): GroceryStagedReceipt {
  return {
    source: "photo",
    original_name: "IMG_0001.HEIC",
    staged_at: new Date(NOW - 3_600_000).toISOString(),
    state: "waiting",
    error: null,
    receipt_id: null,
    imported_at: null,
    ...over,
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

beforeAll(async () => {
  receiptId = Number(
    db
      .prepare(
        `INSERT INTO grocery_receipts (receipt_key, source, source_key, receipt_number, store_chain, branch,
           purchased_at, total_clp, payments_json)
         VALUES (?, 'photo', ?, '1', 'lider', 'Express Alerce', '2026-12-01 10:00:00', 12345, '[]')`
      )
      .run(`${PREFIX}|1|2026-12-01`, `${PREFIX}-sha`).lastInsertRowid
  );

  feeder = createServer((req, res) => {
    void readBody(req).then((body) => {
      const s = { method: req.method ?? "", path: req.url ?? "", body };
      seen.push(s);
      const a = answer(s);
      res.statusCode = a.status;
      res.setHeader("content-type", a.type ?? "application/json");
      res.end(a.type ? (a.body as Buffer) : JSON.stringify(a.body));
    });
  });
  await new Promise<void>((resolve) => feeder.listen(0, "127.0.0.1", () => resolve()));
  feederUrl = `http://127.0.0.1:${(feeder.address() as AddressInfo).port}`;

  const ex = express();
  ex.use(express.json());
  registerGroceriesRoutes(ex);
  ex.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  app = await new Promise<Server>((resolve) => {
    const started: Server = ex.listen(0, "127.0.0.1", () => resolve(started));
  });
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

beforeEach(() => {
  seen = [];
  process.env.INGEST_URL = feederUrl;
  process.env.INGEST_SCHEDULER_ENABLED = "1";
  db.prepare(`DELETE FROM jobs WHERE dedupe_key = ?`).run(IMPORT_KEY);
});

afterAll(async () => {
  db.prepare(`DELETE FROM jobs WHERE dedupe_key = ?`).run(IMPORT_KEY);
  db.prepare(`DELETE FROM grocery_receipts WHERE id = ?`).run(receiptId);
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await new Promise<void>((resolve) => feeder.close(() => resolve()));
});

async function upload(name: string, lastModified?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const form = new FormData();
  form.append("file", new Blob([Buffer.from("receipt bytes")]), name);
  if (lastModified) form.append("last_modified", lastModified);
  const res = await fetch(`${base}/api/groceries/receipt-photos`, { method: "POST", body: form });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("receipt photos", () => {
  it("lists waiting and failed documents and recent imports, joined with their receipts", async () => {
    const old = new Date(NOW - 60 * 86_400_000).toISOString();
    answer = () => ({
      status: 200,
      body: {
        receipts: [
          staged({ dir: "2026-12-07-photo-aaaaaaaaaaaa" }),
          staged({ dir: "2026-12-06-photo-bbbbbbbbbbbb", state: "failed", error: "no printed date", staged_at: old }),
          staged({ dir: "2026-12-05-photo-cccccccccccc", state: "imported", receipt_id: receiptId, imported_at: new Date(NOW).toISOString() }),
          staged({ dir: "2026-10-01-photo-dddddddddddd", state: "imported", receipt_id: receiptId, staged_at: old, imported_at: old }),
        ],
      },
    });
    const res = await fetch(`${base}/api/groceries/receipt-photos`);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as GroceryReceiptPhotosPayload;
    expect(payload.photos.map((p) => p.dir)).toEqual([
      "2026-12-07-photo-aaaaaaaaaaaa",
      "2026-12-06-photo-bbbbbbbbbbbb",
      "2026-12-05-photo-cccccccccccc",
    ]);
    expect(requireAt(payload.photos, 2, "photo 2").receipt).toEqual({
      id: receiptId,
      purchased_at: "2026-12-01 10:00:00",
      store_chain: "lider",
      branch: "Express Alerce",
      total_clp: 12345,
    });
    expect(requireAt(payload.photos, 0, "photo 0").receipt).toBeNull();
    expect(payload.import).toEqual({ state: "idle", job_id: null });
  });

  it("forwards an upload and queues the import; the same bytes again queue nothing", async () => {
    answer = () => ({ status: 200, body: { status: "staged", dir: "2026-12-08-photo-eeeeeeeeeeee" } });
    const first = await upload("IMG_0002.HEIC", "2026-12-08T12:00:00.000Z");
    expect(first.status).toBe(200);
    expect(first.json.status).toBe("staged");
    const start = first.json.import as { status: string; job_id: number };
    expect(start.status).toBe("queued");
    const sentRequest = requireAt(seen, 0, "seen request");
    expect(sentRequest.method).toBe("POST");
    expect(JSON.parse(sentRequest.body)).toEqual({
      filename: "IMG_0002.HEIC",
      last_modified: "2026-12-08T12:00:00.000Z",
      content_base64: Buffer.from("receipt bytes").toString("base64"),
    });
    const job = db.prepare(`SELECT status FROM jobs WHERE id = ?`).get(start.job_id) as { status: string };
    expect(job.status).toBe("queued");

    answer = (s) => (s.method === "GET" ? { status: 200, body: { receipts: [] } } : { status: 200, body: { status: "duplicate", dir: "2026-12-08-photo-eeeeeeeeeeee" } });
    const listed = (await (await fetch(`${base}/api/groceries/receipt-photos`)).json()) as GroceryReceiptPhotosPayload;
    expect(listed.import).toEqual({ state: "queued", job_id: start.job_id });

    const again = await upload("IMG_0002 copy.HEIC");
    expect(again.json).toEqual({ status: "duplicate", dir: "2026-12-08-photo-eeeeeeeeeeee", import: null });
  });

  it("says when the import cannot be queued on this instance", async () => {
    process.env.INGEST_SCHEDULER_ENABLED = "0";
    answer = () => ({ status: 200, body: { status: "staged", dir: "2026-12-08-photo-ffffffffffff" } });
    const res = await upload("scan.pdf");
    expect(res.json.import).toEqual({ status: "not_started", reason: "scheduler_off" });
  });

  it("retries a failed receipt and queues the import; a refusal keeps its status", async () => {
    answer = () => ({ status: 200, body: { ok: true } });
    const ok = await fetch(`${base}/api/groceries/receipt-photos/2026-12-06-photo-bbbbbbbbbbbb/retry`, { method: "POST" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { import: { status: string } }).import.status).toBe("queued");
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/grocery-receipts/2026-12-06-photo-bbbbbbbbbbbb/retry" });

    answer = () => ({ status: 409, body: { error: "not_failed", message: "It has not failed" } });
    const refused = await fetch(`${base}/api/groceries/receipt-photos/2026-12-07-photo-aaaaaaaaaaaa/retry`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "It has not failed", reason: "not_failed" });
  });

  it("removes and serves a thumbnail; a name that is no staged dir never reaches the feeder", async () => {
    answer = () => ({ status: 200, body: { ok: true } });
    const del = await fetch(`${base}/api/groceries/receipt-photos/2026-12-07-photo-aaaaaaaaaaaa`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/grocery-receipts/2026-12-07-photo-aaaaaaaaaaaa/remove" });

    answer = () => ({ status: 200, body: Buffer.from([0xff, 0xd8, 0xff]), type: "image/jpeg" });
    const thumb = await fetch(`${base}/api/groceries/receipt-photos/2026-12-07-photo-aaaaaaaaaaaa/thumbnail`);
    expect(thumb.headers.get("content-type")).toBe("image/jpeg");
    expect(Buffer.from(await thumb.arrayBuffer())).toEqual(Buffer.from([0xff, 0xd8, 0xff]));

    seen = [];
    const bad = await fetch(`${base}/api/groceries/receipt-photos/..%2Fetc/thumbnail`);
    expect(bad.status).toBe(404);
    expect(seen).toEqual([]);
  });

  it("answers 503 when the ingest service is down", async () => {
    process.env.INGEST_URL = "http://127.0.0.1:1";
    const res = await fetch(`${base}/api/groceries/receipt-photos`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { reason: string }).reason).toBe("ingest_unavailable");
  });
});

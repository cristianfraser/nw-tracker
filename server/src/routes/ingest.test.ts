import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SOURCE_IDS,
  type SourceSwitches,
  IngestRequestError,
  bankAccountBalancesKind,
  bankAccountMovementsKind,
  createIngestClient,
  defineIngestKind,
  ingestJsonSchemas,
  type BankAccountBalancesPayload,
  type IngestKindDefinition,
} from "nw-tracker-contracts";
import { insertAppMessage } from "../appMessages.js";
import { db } from "../db.js";
import { enqueueJob } from "../jobQueue.js";
import { INGEST_HANDLERS, type IngestApplyContext, type IngestHandler } from "../ingestHandlers.js";
import { IngestConflict } from "../ingestReceiver.js";
import { storeReportedSourceSwitches } from "../sourceSwitches.js";
import { pesosOrDollars } from "../ingestCurrencies.js";
import { SeriesNotSyncedError, SeriesSourceDownError } from "../seriesNotSynced.js";
import { serverOutageTitle } from "../serverOutages.js";
import { ingestServiceErrorSite, serviceErrorLike } from "../ingestServiceErrors.js";
import { errorSignature, resetRuntimeErrorMemory } from "../runtimeErrors.js";
import { registerIngestRoutes, type IngestRoutesOptions } from "./ingest.js";

/** A synthetic kind: the route and client are tested on their own, not on a real source. */
const testKind = defineIngestKind({
  kind: "test.note",
  schema_version: 2,
  description: "Synthetic test kind.",
  ref: "read",
  payload: z.object({ text: z.string().min(1), amount: z.number().int() }).strict(),
});

/** The same payload as an immutable document: the receiver keeps its ref once applied. */
const docKind = defineIngestKind({ ...testKind, kind: "test.document", ref: "document" });

db.exec(`CREATE TABLE IF NOT EXISTS vitest_ingest_notes (text TEXT NOT NULL)`);
const notes = () => (db.prepare(`SELECT text FROM vitest_ingest_notes ORDER BY rowid`).all() as { text: string }[]).map((r) => r.text);

/** Writes the note, so a rollback shows. */
function writingHandler(retry = false) {
  let calls = 0;
  const handler: IngestHandler<{ text: string; amount: number }> = {
    apply({ payload }) {
      calls++;
      db.prepare(`INSERT INTO vitest_ingest_notes (text) VALUES (?)`).run(payload.text);
      return { details: { wrote: payload.text }, retry };
    },
  };
  return { handler, calls: () => calls };
}

const LOCAL_AUTH = { token: null, allowRemote: false, demoMode: false };
const SOURCE = { channel: "file", ref: "sha256:test" } as const;

let server: Server | null = null;

afterEach(async () => {
  db.exec(`DELETE FROM vitest_ingest_notes`);
  db.prepare(`DELETE FROM ingest_documents WHERE kind = ?`).run(docKind.kind);
  const s = server;
  server = null;
  if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
});

async function startApp(options: IngestRoutesOptions): Promise<string> {
  const app = express();
  app.use(express.json());
  registerIngestRoutes(app, options);
  app.use(
    (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  );
  const s = await new Promise<Server>((resolve) => {
    const started: Server = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  server = s;
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

function recordingHandler(conflict = false) {
  const seen: IngestApplyContext<unknown>[] = [];
  const handler: IngestHandler<unknown> = {
    apply(ctx) {
      seen.push(ctx);
      if (conflict) throw new IngestConflict("disagrees", [{ at: "vitest:1", fields: ["amount"], message: "amount differs" }], { report: ["x"] });
      return { message: `saw ${JSON.stringify(ctx.payload)}` };
    },
  };
  return { seen, handler };
}

function post(base: string, kind: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}/api/ingest/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const kinds: readonly IngestKindDefinition[] = [testKind];

describe("registerIngestRoutes", () => {
  it("applies a valid document through the client and returns the handler's outcome", async () => {
    const { seen, handler } = recordingHandler();
    const base = await startApp({ kinds, handlers: { "test.note": handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    const result = await client.send(testKind, { text: "hola", amount: 5 }, SOURCE);
    expect(result).toEqual({
      status: "applied",
      kind: "test.note",
      schema_version: 2,
      retry: false,
      dry_run: false,
      message: 'saw {"text":"hola","amount":5}',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.envelope.feeder_id).toBe("vitest");
    expect(seen[0]?.envelope.source).toEqual(SOURCE);
  });

  it("refuses an unknown kind, a wrong version and a bad payload before any handler runs", async () => {
    const { seen, handler } = recordingHandler();
    const base = await startApp({ kinds, handlers: { "test.note": handler }, auth: LOCAL_AUTH });
    const envelope = { schema_version: 2, feeder_id: "vitest", source: SOURCE };

    const unknown = await post(base, "test.other", { ...envelope, payload: {} });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toBe("unknown_ingest_kind");

    const version = await post(base, "test.note", {
      ...envelope,
      schema_version: 1,
      payload: { text: "a", amount: 1 },
    });
    expect(version.status).toBe(400);
    expect((await version.json()).error).toBe("unsupported_schema_version");

    const payload = await post(base, "test.note", { ...envelope, payload: { text: "", amount: 1.5 } });
    expect(payload.status).toBe(400);
    const payloadBody = await payload.json();
    expect(payloadBody.error).toBe("invalid_payload");
    expect(payloadBody.issues.length).toBeGreaterThan(0);

    const noEnvelope = await post(base, "test.note", { payload: { text: "a", amount: 1 } });
    expect(noEnvelope.status).toBe(400);
    expect((await noEnvelope.json()).error).toBe("invalid_envelope");

    const extraField = await post(base, "test.note", {
      ...envelope,
      payload: { text: "a", amount: 1 },
      kind: "test.note",
    });
    expect(extraField.status).toBe(400);

    expect(seen).toHaveLength(0);
  });

  it("validates in the client before sending", async () => {
    const { seen, handler } = recordingHandler();
    const base = await startApp({ kinds, handlers: { "test.note": handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    await expect(client.send(testKind, { text: "", amount: 1 }, SOURCE)).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("reports a conflict as a result, and a server refusal as an IngestRequestError", async () => {
    const { handler } = recordingHandler(true);
    const base = await startApp({ kinds, handlers: { "test.note": handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    expect(await client.send(testKind, { text: "x", amount: 1 }, SOURCE)).toEqual({
      status: "conflict",
      kind: "test.note",
      schema_version: 2,
      retry: false,
      dry_run: false,
      message: "disagrees",
      conflicts: [{ at: "vitest:1", fields: ["amount"], message: "amount differs" }],
      details: { report: ["x"] },
    });

    const newer = defineIngestKind({ ...testKind, schema_version: 3 });
    const err = await client.send(newer, { text: "x", amount: 1 }, SOURCE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IngestRequestError);
    expect((err as IngestRequestError).httpStatus).toBe(400);
    expect((err as IngestRequestError).body?.error).toBe("unsupported_schema_version");
  });

  it("turns a handler fault into a 500", async () => {
    const base = await startApp({
      kinds,
      handlers: {
        "test.note": {
          apply() {
            throw new Error("boom");
          },
        },
      },
      auth: LOCAL_AUTH,
    });
    const res = await post(base, "test.note", {
      schema_version: 2,
      feeder_id: "vitest",
      source: SOURCE,
      payload: { text: "a", amount: 1 },
    });
    expect(res.status).toBe(500);
  });

  it("answers a rate series the install has not loaded as a typed 409, writing nothing and keeping no ref", async () => {
    const base = await startApp({
      kinds: [docKind],
      handlers: {
        "test.document": {
          apply({ payload }) {
            db.prepare(`INSERT INTO vitest_ingest_notes (text) VALUES (?)`).run((payload as { text: string }).text);
            throw new SeriesNotSyncedError("observado_usd");
          },
        },
      },
      auth: LOCAL_AUTH,
    });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    for (let i = 0; i < 2; i++) {
      const err = await client.send(docKind, { text: "waits", amount: 1 }, SOURCE).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IngestRequestError);
      expect((err as IngestRequestError).httpStatus).toBe(409);
      expect((err as IngestRequestError).body).toEqual({ error: "series_not_synced", message: expect.stringMatching(/^No dólar observado stored yet/) });
    }
    expect(notes()).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ingest_documents WHERE kind = ?`).get(docKind.kind)).toEqual({ n: 0 });
  });

  it("answers the same 409 when the site a handler's prepare reads rates from is down", async () => {
    const base = await startApp({
      kinds,
      handlers: {
        "test.note": {
          async prepare() {
            throw new SeriesSourceDownError("rates: the site did not answer");
          },
          apply: () => ({}),
        },
      },
      auth: LOCAL_AUTH,
    });
    const res = await post(base, "test.note", { schema_version: 2, feeder_id: "vitest", source: SOURCE, payload: { text: "a", amount: 1 } });
    expect([res.status, await res.json()]).toEqual([409, { error: "series_not_synced", message: "rates: the site did not answer" }]);
  });

  it("requires the token when one is configured, and sends it from the client", async () => {
    const { handler } = recordingHandler();
    const base = await startApp({
      kinds,
      handlers: { "test.note": handler },
      auth: { token: "s3cret", allowRemote: false, demoMode: false },
    });
    const without = createIngestClient({ baseUrl: base, feederId: "vitest" });
    const err = await without.send(testKind, { text: "a", amount: 1 }, SOURCE).catch((e: unknown) => e);
    expect((err as IngestRequestError).httpStatus).toBe(401);

    const wrong = createIngestClient({ baseUrl: base, feederId: "vitest", token: "nope" });
    expect(
      ((await wrong.send(testKind, { text: "a", amount: 1 }, SOURCE).catch((e: unknown) => e)) as IngestRequestError)
        .httpStatus
    ).toBe(401);

    const right = createIngestClient({ baseUrl: base, feederId: "vitest", token: "s3cret" });
    expect((await right.send(testKind, { text: "a", amount: 1 }, SOURCE)).status).toBe("applied");
  });

  it("refuses everything in demo mode", async () => {
    const { handler } = recordingHandler();
    const base = await startApp({
      kinds,
      handlers: { "test.note": handler },
      auth: { token: null, allowRemote: false, demoMode: true },
    });
    const res = await fetch(`${base}/api/ingest/kinds`);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("ingest_disabled");
  });

  it("lists the accepted kinds", async () => {
    const { handler } = recordingHandler();
    const base = await startApp({ kinds, handlers: { "test.note": handler }, auth: LOCAL_AUTH });
    expect(await (await fetch(`${base}/api/ingest/kinds`)).json()).toEqual({
      kinds: [{ kind: "test.note", schema_version: 2, ref: "read", description: "Synthetic test kind." }],
    });
  });

  it("rolls a dry run back and reports what the handler did", async () => {
    const { handler } = writingHandler();
    const base = await startApp({ kinds, handlers: { "test.note": handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    const dry = await client.send(testKind, { text: "dry", amount: 1 }, SOURCE, { dryRun: true });
    expect(dry).toMatchObject({ status: "applied", dry_run: true, details: { wrote: "dry" } });
    expect(notes()).toEqual([]);
    await client.send(testKind, { text: "real", amount: 1 }, SOURCE);
    expect(notes()).toEqual(["real"]);
  });

  it("applies a read kind on every send", async () => {
    const { handler, calls } = writingHandler();
    const base = await startApp({ kinds, handlers: { "test.note": handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    await client.send(testKind, { text: "a", amount: 1 }, SOURCE);
    await client.send(testKind, { text: "b", amount: 2 }, SOURCE);
    expect(calls()).toBe(2);
    expect(notes()).toEqual(["a", "b"]);
  });

  it("keeps a document's ref once applied: the same payload is a duplicate, another a conflict", async () => {
    const { handler, calls } = writingHandler();
    const base = await startApp({ kinds: [docKind], handlers: { "test.document": handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    await client.send(docKind, { text: "a", amount: 1 }, SOURCE, { dryRun: true });
    expect((await client.send(docKind, { text: "a", amount: 1 }, SOURCE)).status).toBe("applied");
    const again = await client.send(docKind, { text: "a", amount: 1 }, SOURCE);
    expect(again).toMatchObject({ status: "duplicate", retry: false, details: { wrote: "a" } });
    const other = await client.send(docKind, { text: "b", amount: 1 }, SOURCE);
    expect(other.status).toBe("conflict");
    expect(other.conflicts?.[0]).toMatchObject({ at: `ingest_documents:test.document|${SOURCE.ref}`, fields: ["payload_sha256"] });
    // The dry run, the first send; never the duplicate or the conflict.
    expect(calls()).toBe(2);
    expect(notes()).toEqual(["a"]);
  });

  it("does not keep a document whose outcome may change, so a resend runs again", async () => {
    const { handler, calls } = writingHandler(true);
    const base = await startApp({ kinds: [docKind], handlers: { "test.document": handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    expect((await client.send(docKind, { text: "a", amount: 1 }, SOURCE)).retry).toBe(true);
    expect((await client.send(docKind, { text: "a", amount: 1 }, SOURCE)).status).toBe("applied");
    expect(calls()).toBe(2);
  });

  it("fails at registration when a kind and the handlers disagree", () => {
    const { handler } = recordingHandler();
    expect(() => registerIngestRoutes(express(), { kinds, handlers: {}, auth: LOCAL_AUTH })).toThrow(
      /no server handler/
    );
    expect(() =>
      registerIngestRoutes(express(), {
        kinds: [],
        handlers: { "test.note": handler },
        auth: LOCAL_AUTH,
      })
    ).toThrow(/no contract kind/);
    expect(() =>
      registerIngestRoutes(express(), {
        kinds: [testKind, testKind],
        handlers: { "test.note": handler },
        auth: LOCAL_AUTH,
      })
    ).toThrow(/Duplicate ingest kind/);
  });

  it("registers with the real contract kinds and handlers", () => {
    expect(() => registerIngestRoutes(express(), { auth: LOCAL_AUTH })).not.toThrow();
  });
});

describe("the job of the run that sends", () => {
  const PREFIX = "vitest-ingest-job ";
  let jobId = 0;
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE title LIKE ?`).run(`${PREFIX}%`);
    db.prepare(`DELETE FROM jobs WHERE id = ?`).run(jobId);
  });
  /** A handler that writes a message, as an import log does many calls deep. */
  const messageHandler: IngestHandler<{ text: string; amount: number }> = {
    apply({ payload }) {
      insertAppMessage("log", `${PREFIX}${payload.text}`, "applied");
      return { details: {} };
    },
  };
  const jobOf = (text: string) =>
    (db.prepare(`SELECT job_id FROM app_messages WHERE title = ?`).get(`${PREFIX}${text}`) as { job_id: number | null } | undefined)?.job_id;

  it("attaches what applying a document writes to the job the request names, and nothing without one", async () => {
    jobId = enqueueJob({ kind: "deploy", dedupe_key: null, payload: {}, enqueued_by: "vitest", reason: "vitest" }, new Date()).job.id;
    const base = await startApp({ kinds, handlers: { "test.note": messageHandler }, auth: LOCAL_AUTH });
    await createIngestClient({ baseUrl: base, feederId: "vitest", jobId }).send(testKind, { text: "with", amount: 1 }, SOURCE);
    await createIngestClient({ baseUrl: base, feederId: "vitest" }).send(testKind, { text: "without", amount: 1 }, SOURCE);
    expect(jobOf("with")).toBe(jobId);
    expect(jobOf("without")).toBeNull();
  });

  it("refuses a request naming a job that does not exist, before the handler runs", async () => {
    jobId = enqueueJob({ kind: "deploy", dedupe_key: null, payload: {}, enqueued_by: "vitest", reason: "vitest" }, new Date()).job.id;
    const base = await startApp({ kinds, handlers: { "test.note": messageHandler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest", jobId: jobId + 1_000_000 });
    const err = await client.send(testKind, { text: "ghost", amount: 1 }, SOURCE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IngestRequestError);
    expect((err as IngestRequestError).httpStatus).toBe(400);
    expect((err as IngestRequestError).body?.error).toBe("unknown_job");
    expect(jobOf("ghost")).toBeUndefined();
  });
});

describe("ingestJsonSchemas", () => {
  it("exports each kind's payload schema with its version", () => {
    const schemas = ingestJsonSchemas([testKind]);
    expect(schemas.kinds["test.note"]?.schema_version).toBe(2);
    expect(schemas.kinds["test.note"]?.payload).toMatchObject({
      type: "object",
      required: ["text", "amount"],
    });
  });
});

describe("currencies on receipt", () => {
  const balances = (currency: string) => ({
    issuer: "santander",
    observed_at: "2026-11-12T10:00:00-03:00",
    accounts: [{ number: "900000001", product: "demand_deposit" as const, currency, balance: 10.5, label: "Cuenta vitest", status: "VIGENTE" }],
  });

  // The balances handler takes any currency the app knows (any-currency C4); a handler that still
  // reads pesos and dollars only narrows through `pesosOrDollars` — stood in for here.
  const pesosAndDollarsHandler: IngestHandler<BankAccountBalancesPayload> = {
    apply: (ctx) => {
      for (const a of ctx.payload.accounts) pesosOrDollars(a.currency, "bank_account.balances (pesos and dollars)");
      return INGEST_HANDLERS["bank_account.balances"].apply(ctx);
    },
  };

  async function sendBalancesResult(currency: string, handler: IngestHandler<BankAccountBalancesPayload>, ref = `vitest-cur-${currency}`): Promise<unknown> {
    const base = await startApp({
      kinds: [bankAccountBalancesKind],
      handlers: { "bank_account.balances": handler },
      auth: LOCAL_AUTH,
    });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest", connectionRetryDelaysMs: [] });
    return client
      .send(bankAccountBalancesKind, balances(currency), { channel: "file", ref })
      .catch((e: unknown) => e);
  }

  async function sendBalances(currency: string, handler = pesosAndDollarsHandler): Promise<IngestRequestError> {
    const err = await sendBalancesResult(currency, handler);
    expect(err).toBeInstanceOf(IngestRequestError);
    return err as IngestRequestError;
  }

  it("records a balance in any currency the app knows", async () => {
    const ref = "vitest-cur-eur-recorded";
    try {
      const res = await sendBalancesResult("eur", INGEST_HANDLERS["bank_account.balances"], ref);
      expect(res).toMatchObject({ status: "applied" });
      expect(db.prepare(`SELECT currency FROM bank_account_balance_snapshots WHERE source_ref = ?`).all(ref)).toEqual([{ currency: "eur" }]);
    } finally {
      db.prepare(`DELETE FROM bank_account_balance_snapshots WHERE source_ref = ?`).run(ref);
      db.prepare(`DELETE FROM ingest_documents WHERE source_ref = ?`).run(ref);
    }
  });

  it("refuses a known currency the handler cannot take yet, naming it and the kind", async () => {
    const err = await sendBalances("eur");
    expect(err.httpStatus).toBe(422);
    expect(err.body?.error).toBe("unsupported_currency");
    expect(err.body?.message).toMatch(/bank_account\.balances.*EUR/);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM bank_account_balance_snapshots WHERE source_ref = 'vitest-cur-eur'`).get()).toEqual({ n: 0 });
  });

  it("refuses a code the currencies table does not know", async () => {
    const err = await sendBalances("xyz", INGEST_HANDLERS["bank_account.balances"]);
    expect(err.httpStatus).toBe(422);
    expect(err.body?.error).toBe("unknown_currency");
    expect(err.body?.message).toMatch(/"xyz"/);
  });
});

describe("bank_account.movements without the instant it was read", () => {
  it("refuses a peso listing with no source.fetched_at (422 missing_fetched_at), writing nothing", async () => {
    const base = await startApp({
      kinds: [bankAccountMovementsKind],
      handlers: { "bank_account.movements": INGEST_HANDLERS["bank_account.movements"] },
      auth: LOCAL_AUTH,
    });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest", connectionRetryDelaysMs: [] });
    const description = "vitest-fwd-route no fetch";
    const err = await client
      .send(
        bankAccountMovementsKind,
        {
          account: { issuer: "santander", product: "checking", currency: "clp" },
          movements: [{ date: "1801-03-16", description, currency: "clp", amount: -1, document_no: null, wire_reference: null }],
          rejected_rows: [],
        },
        { channel: "file", ref: "vitest-fwd-route.xlsx" }
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IngestRequestError);
    expect((err as IngestRequestError).httpStatus).toBe(422);
    expect((err as IngestRequestError).body?.error).toBe("missing_fetched_at");
    expect(db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE note LIKE ?`).get(`%${description}%`)).toEqual({ n: 0 });
  });
});

describe("POST /api/ingest/errors", () => {
  afterEach(() => {
    resetRuntimeErrorMemory();
    db.prepare(`DELETE FROM app_messages WHERE condition_key IN (SELECT 'error:' || hash FROM runtime_error_signatures WHERE site LIKE 'ingest-service:%')`).run();
    db.prepare(`DELETE FROM runtime_error_signatures WHERE site LIKE 'ingest-service:%'`).run();
  });

  it("records the service's error as a signature of its own site and class, and refuses a malformed body", async () => {
    const base = await startApp({ kinds, handlers: { "test.note": recordingHandler().handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    const reported = { site: "process:uncaughtException" as const, error_class: "TypeError", message: "cannot read 'x' of run 42", stack: "TypeError: boom\n    at a (x.ts:1:1)" };
    await client.reportServiceError(reported);
    const sig = errorSignature(ingestServiceErrorSite(reported.site), serviceErrorLike(reported));
    expect(sig.error_class).toBe("TypeError");
    const stored = db.prepare(`SELECT site, error_class, count, sample_stack FROM runtime_error_signatures WHERE hash = ?`).get(sig.hash) as Record<string, unknown>;
    expect(stored).toMatchObject({ site: "ingest-service:process:uncaughtException", error_class: "TypeError", count: 1 });
    expect(stored.sample_stack).toContain("x.ts:1:1");
    const refused = await post(base, "errors", { ...reported, error_class: "not a class" });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_service_error");
  });
});

describe("POST /api/ingest/source-switches", () => {
  const stored = () => db.prepare(`SELECT source, enabled FROM source_switches ORDER BY rowid`).all();
  afterEach(() => storeReportedSourceSwitches(undefined, new Date()));

  it("stores what the service states when it starts; no setup file is every source on", async () => {
    const base = await startApp({ kinds, handlers: { "test.note": recordingHandler().handler }, auth: LOCAL_AUTH });
    const client = createIngestClient({ baseUrl: base, feederId: "vitest" });
    db.prepare(`DELETE FROM source_switches`).run();
    await client.reportSourceSwitches({ source_switches: Object.fromEntries(SOURCE_IDS.map((s) => [s, s === "mail"])) as SourceSwitches });
    expect(stored()).toEqual(SOURCE_IDS.map((source) => ({ source, enabled: source === "mail" ? 1 : 0 })));
    await client.reportSourceSwitches({});
    expect(stored()).toEqual(SOURCE_IDS.map((source) => ({ source, enabled: 1 })));
    expect((await post(base, "source-switches", { source_switches: { mail: "yes" } })).status).toBe(400);
    expect(stored()).toEqual(SOURCE_IDS.map((source) => ({ source, enabled: 1 })));
  });
});

describe("POST /api/ingest/server-outages", () => {
  const outageLogs = () =>
    db.prepare(`SELECT kind, title, condition_key, job_id FROM app_messages WHERE title LIKE 'Server was unreachable from %' ORDER BY id`).all() as {
      kind: string;
      title: string;
      condition_key: string | null;
      job_id: number | null;
    }[];
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE title LIKE 'Server was unreachable from %'`).run();
  });
  const nowS = () => Math.floor(Date.now() / 1000);

  it("writes one keyless log with no job, the gap in Chile time", async () => {
    const base = await startApp({ kinds, handlers: { "test.note": recordingHandler().handler }, auth: LOCAL_AUTH });
    const to = nowS() - 60;
    const res = await post(base, "server-outages", { from_at: to - 1800, to_at: to });
    expect(res.status).toBe(200);
    const logs = outageLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ kind: "log", condition_key: null, job_id: null });
    expect(logs[0]?.title).toMatch(/^Server was unreachable from \d{4}-\d\d-\d\d \d\d:\d\d to \d{4}-\d\d-\d\d \d\d:\d\d$/);
    expect(serverOutageTitle("a", "b")).toBe("Server was unreachable from a to b");
  });

  it("refuses an empty or reversed gap, an absurd span, a future end and an unknown field, writing nothing", async () => {
    const base = await startApp({ kinds, handlers: { "test.note": recordingHandler().handler }, auth: LOCAL_AUTH });
    const t = nowS() - 3600;
    for (const body of [
      { from_at: t, to_at: t },
      { from_at: t, to_at: t - 10 },
      { from_at: 1000, to_at: t },
      { from_at: t - 31 * 86400, to_at: t },
      { from_at: t, to_at: nowS() + 3600 },
      { from_at: t, to_at: t + 600, extra: 1 },
      { from_at: "x", to_at: t },
    ]) {
      const res = await post(base, "server-outages", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_server_outage");
    }
    expect(outageLogs()).toEqual([]);
  });

  it("is refused on the demo like every ingest route", async () => {
    const base = await startApp({ kinds, handlers: { "test.note": recordingHandler().handler }, auth: { ...LOCAL_AUTH, demoMode: true } });
    const t = nowS() - 60;
    expect((await post(base, "server-outages", { from_at: t - 900, to_at: t })).status).toBe(403);
    expect(outageLogs()).toEqual([]);
  });
});

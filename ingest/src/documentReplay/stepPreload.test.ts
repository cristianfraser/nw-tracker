import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveRepoRoot } from "../paths.js";
import { replayScripts } from "./replaySteps.js";

let work: string;
beforeEach(() => (work = fs.mkdtempSync(path.join(os.tmpdir(), "nw-preload-test-"))));
afterEach(() => fs.rmSync(work, { recursive: true, force: true }));

const ingestDir = path.join(resolveRepoRoot(), "ingest");

/** A command that reads one stream twice and has a fund to look up, started as a step is. */
function runCommand(scripts: (s: Record<string, string>) => Record<string, string>, env: NodeJS.ProcessEnv) {
  const cache = path.join(work, "cfraser", "mail-cache", "m__s");
  fs.mkdirSync(cache, { recursive: true });
  const mail = (id: string, subject: string, day: string) => ({ message_id: id, subject, sent_at_chile: `${day} 10:00` });
  const mails = [mail("<1@x>", "Bill 1", "2026-05-02"), mail("<2@x>", "Other", "2026-05-03"), mail("<3@x>", "Bill 3", "2019-05-02")];
  for (const [i, m] of mails.entries()) fs.writeFileSync(path.join(cache, `${i}.json`), JSON.stringify({ id: m.message_id, format: 1, mail: m }));
  const file = path.join(work, "command.mts");
  const from = (rel: string) => JSON.stringify(path.join(ingestDir, "src", rel));
  fs.writeFileSync(
    file,
    `import { MailSession } from ${from("email/imapSession.ts")};
import { readMailStream } from ${from("email/mailCursor.ts")};
import { sendWithLookups } from ${from("brokers/tickerLookup.ts")};
const session = new MailSession({ connect: async () => Promise.reject(new Error("the mailbox was opened")) });
const spec = { dir: "m", label: "s", stream: "m/s", bootstrapDays: 30, query: { from: "a@example.com" }, wantSubject: (s: string) => s.startsWith("Bill") };
const read = () => readMailStream(session, spec as never, { dryRun: false, now: new Date("2026-05-10T12:00:00Z"), todayYmd: "2026-05-10" });
const reads = [await read(), await read()].map((r) => [r.fresh, r.pending.map((p) => [p.id, p.old ?? false])]);
const planned = [{ occurred_on: "2026-05-02", unknown_fund: { name: "Invented fund", price: 1, lookup_due: true } }];
const { second } = await sendWithLookups({ broker: "fintual", notifications: [], unclassified: [] }, async () => ({ planned, written: 0 }) as never);
console.log("RESULT " + JSON.stringify([reads, second!.lookups.map((l) => l.result)]));
`
  );
  const { PATH } = process.env;
  const bin = path.join(resolveRepoRoot(), "node_modules", ".bin");
  return spawnSync("/bin/sh", ["-c", scripts({ c: `tsx ${file}` }).c!], {
    cwd: ingestDir,
    env: { PATH: `${bin}:${PATH ?? ""}`, CFRASER_CSV_DIR: path.join(work, "cfraser"), ...env },
    encoding: "utf8",
  });
}

it("a replay's command reads the captured mails once, marks the old ones and takes a fund's name from the kept lookups alone", () => {
  const r = runCommand(replayScripts, { NW_REPLAY_INSIDE: work });
  const result = r.stdout.split("RESULT ")[1];
  expect(result, r.stderr).toBeDefined();
  const pending = [["<3@x>", true], ["<1@x>", false]];
  // json-ok: what the command above printed
  expect(JSON.parse(result!)).toEqual([[[2, pending], [0, pending]], [{ status: "failed", error: "no earlier lookup of the name is kept" }]]);
}, 60_000);

it("no setting makes the product's own command line read anything but the mailbox", () => {
  const r = runCommand((s) => s, { NW_REPLAY_INSIDE: work, NW_TRACKER_DOCUMENT_REPLAY: "1" });
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain("the mailbox was opened");
}, 60_000);

it("refuses a cfraser/ that is not the replay's, which it would empty", () => {
  const elsewhere = path.join(work, "elsewhere");
  fs.mkdirSync(elsewhere);
  for (const env of [{}, { NW_REPLAY_INSIDE: elsewhere }]) {
    const r = runCommand(replayScripts, env);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("only over the replay's own cfraser/");
  }
  expect(fs.readdirSync(path.join(work, "cfraser", "mail-cache", "m__s"))).toHaveLength(3);
}, 60_000);

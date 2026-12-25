import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ingestKeyedNoticesSchema, ingestNoticeConditionKey } from "nw-tracker-contracts";
import {
  pendingCartolaNotices,
  pendingCartolaSubjectPrefix,
  documentOfFileLog,
  FILED_NOT_SENT_PROBLEM,
  nextPendingCartolas,
  pendingAfterFailedSend,
  pendingWithFiled,
  readPendingCartolas,
  recordFiledCartolas,
  waitingPastLimitProblems,
  writePendingCartolas,
  type PendingCartola,
} from "./cartolaPending.js";
import { PENDING_LIMIT_DAYS } from "../pendingLimit.js";

const file = (name: string, status: string, problems: string[] = []) => ({ file: name, period_month: "2026-09", status, movements_parsed: 1, movements_imported: 0, error: null, problems });
const NOW = "2026-11-27T22:00:00.000Z";

describe("pending cartolas", () => {
  it("a refused or unreadable cartola stays pending with its problems; one that imports leaves", () => {
    const prev: PendingCartola[] = [{ document: "2026-08-31 cartola.pdf", since: "2026-11-20T22:00:00.000Z", status: "refused", problems: ["x"] }];
    const next = nextPendingCartolas(prev, () => true, [
      file("pdf:2026-08-31 cartola.pdf", "imported"),
      file("pdf:2026-09-30 cartola.pdf", "refused", ["the ledger at 2026-09-30 reads …"]),
      file("pdf:2026-10-30 cartola.pdf", "parse_error"),
      file("Octubre 2026.xlsx", "skipped_already_imported"),
    ], NOW);
    expect(next.resolved).toEqual(["2026-08-31 cartola.pdf"]);
    expect(next.pending.map((p) => [p.document, p.status, p.since])).toEqual([
      ["2026-09-30 cartola.pdf", "refused", NOW],
      ["2026-10-30 cartola.pdf", "parse_error", NOW],
    ]);
    expect(next.pending[0]!.problems).toEqual(["the ledger at 2026-09-30 reads …"]);
  });

  it("keeps the first day it stayed pending; a cuenta vista slice names its document", () => {
    expect(documentOfFileLog("pdf:cartola vista 84.pdf|2026-05")).toBe("cartola vista 84.pdf");
    const prev: PendingCartola[] = [{ document: "cartola vista 84.pdf", since: "2026-11-01T00:00:00.000Z", status: "refused", problems: [] }];
    const next = nextPendingCartolas(prev, () => true, [file("pdf:cartola vista 84.pdf|2026-05", "refused", ["p"]), file("pdf:cartola vista 84.pdf|2026-06", "imported")], NOW);
    expect(next.pending).toEqual([{ document: "cartola vista 84.pdf", since: "2026-11-01T00:00:00.000Z", status: "refused", problems: ["p"] }]);
  });

  it("one asked for that no reader found leaves; one not asked for, or a run whose PDF reader failed, keeps it", () => {
    const prev: PendingCartola[] = [{ document: "gone.pdf", since: NOW, status: "refused", problems: [] }];
    expect(nextPendingCartolas(prev, () => true, [], NOW)).toEqual({ pending: [], resolved: [], dropped: ["gone.pdf"] });
    expect(nextPendingCartolas(prev, () => false, [], NOW).pending).toEqual(prev);
    expect(nextPendingCartolas(prev, () => true, [file("pdf", "parse_error")], NOW).pending).toEqual(prev);
  });

  it("a reader that failed as a whole makes every PDF it was asked for pending with its error", () => {
    const prev: PendingCartola[] = [{ document: "old.pdf", since: "2026-11-01T00:00:00.000Z", status: "refused", problems: ["r"] }];
    const failure = { documents: ["filed today.pdf", "old.pdf"], error: "parse-checking-cartola-pdfs.py exited 1: boom" };
    const next = nextPendingCartolas(prev, () => true, [file("pdf", "parse_error"), file("Octubre 2026.xlsx", "imported")], NOW, failure);
    expect(next.dropped).toEqual([]);
    expect(next.pending).toEqual([
      { document: "filed today.pdf", since: NOW, status: "parse_error", problems: [failure.error] },
      { document: "old.pdf", since: "2026-11-01T00:00:00.000Z", status: "parse_error", problems: [failure.error] },
    ]);
  });

  it("a failed send makes every document of the run pending: statements not sent, unreadable ones with their own reason", () => {
    const prev: PendingCartola[] = [{ document: "a.pdf", since: "2026-11-01T00:00:00.000Z", status: "refused", problems: ["r"] }];
    const out = pendingAfterFailedSend(
      prev,
      [
        { document: "a.pdf", status: "not_sent", problem: "server down" },
        { document: "b.xlsx", status: "not_sent", problem: "server down" },
        { document: "c.pdf", status: "parse_error", problem: "no saldo" },
        { document: "pdf", status: "parse_error", problem: "reader died" },
      ],
      NOW
    );
    expect(out).toEqual([
      { document: "a.pdf", since: "2026-11-01T00:00:00.000Z", status: "not_sent", problems: ["server down"] },
      { document: "b.xlsx", since: NOW, status: "not_sent", problems: ["server down"] },
      { document: "c.pdf", since: NOW, status: "parse_error", problems: ["no saldo"] },
    ]);
  });

  it("is kept per account in one state file", () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cartola-pending-")), "state.json");
    writePendingCartolas("checking", [{ document: "a.pdf", since: NOW, status: "refused", problems: [] }], f);
    writePendingCartolas("cuenta-vista", [{ document: "b.pdf", since: NOW, status: "parse_error", problems: [] }], f);
    writePendingCartolas("checking", [], f);
    expect(readPendingCartolas("checking", f)).toEqual([]);
    expect(readPendingCartolas("cuenta-vista", f).map((p) => p.document)).toEqual(["b.pdf"]);
    expect(fs.readdirSync(path.dirname(f))).toEqual(["state.json"]);
  });
  it("a cartola the organizer filed is pending at once, so a run that stops before its import never loses it", () => {
    const prev: PendingCartola[] = [{ document: "old.pdf", since: "2026-11-01T00:00:00.000Z", status: "refused", problems: ["r"] }];
    const filed = pendingWithFiled(prev, ["old.pdf", "2026-10-30 cartola.pdf", "Octubre 2026.xlsx", "pdf"], NOW);
    expect(filed).toEqual([
      prev[0],
      { document: "2026-10-30 cartola.pdf", since: NOW, status: "not_sent", problems: [FILED_NOT_SENT_PROBLEM] },
      { document: "Octubre 2026.xlsx", since: NOW, status: "not_sent", problems: [FILED_NOT_SENT_PROBLEM] },
    ]);

    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cartola-pending-")), "state.json");
    recordFiledCartolas("checking", ["2026-10-30 cartola.pdf"], NOW, f);
    recordFiledCartolas("cuenta-vista", [], NOW, f);
    // The pipeline stopped before the import: the next run still finds it pending.
    const afterStop = readPendingCartolas("checking", f);
    expect(afterStop.map((p) => [p.document, p.status])).toEqual([["2026-10-30 cartola.pdf", "not_sent"]]);
    expect(fs.existsSync(f) && readPendingCartolas("cuenta-vista", f)).toEqual([]);

    // Its import answers: imported or already on file, it leaves as resolved (never «not found on disk»).
    for (const status of ["imported", "skipped_already_imported"]) {
      const next = nextPendingCartolas(afterStop, () => true, [file("pdf:2026-10-30 cartola.pdf", status)], NOW);
      expect(next).toEqual({ pending: [], resolved: ["2026-10-30 cartola.pdf"], dropped: [] });
    }
    // Refused, it stays pending with the server's reason.
    const refused = nextPendingCartolas(afterStop, () => true, [file("pdf:2026-10-30 cartola.pdf", "refused", ["ledger differs"])], NOW);
    expect(refused.pending).toEqual([{ document: "2026-10-30 cartola.pdf", since: NOW, status: "refused", problems: ["ledger differs"] }]);
    // A run that skipped the PDFs (not asked) keeps it.
    expect(nextPendingCartolas(afterStop, () => false, [], NOW).pending).toEqual(afterStop);
  });
});

describe("waitingPastLimitProblems", () => {
  const since = "2036-02-01T10:00:00.000Z";
  const after = (ms: number) => new Date(Date.parse(since) + PENDING_LIMIT_DAYS * 86_400_000 + ms);
  const waiting: PendingCartola = { document: "vitest me.pdf", since, status: "waiting", problems: ["it prints no currency"] };

  it("names the document and what is missing once it has waited past the limit, not before", () => {
    expect(waitingPastLimitProblems([waiting], after(0))).toEqual([]);
    expect(waitingPastLimitProblems([waiting], after(1))).toEqual([expect.stringMatching(/^vitest me\.pdf: waiting since 2036-02-01.*it prints no currency/)]);
  });

  it("says nothing of the other pending ones, whose own failure is reported on every run", () => {
    expect(waitingPastLimitProblems([{ ...waiting, status: "refused" }, { ...waiting, status: "parse_error" }], after(1))).toEqual([]);
  });
});

describe("pendingCartolaNotices", () => {
  it("is one notice per pending document, under its account's prefix, with why it waits", () => {
    const pending = [
      { document: "Cartola 2036-01 (1).pdf", since: "2036-02-03T10:00:00.000Z", status: "refused", problems: ["the ledger does not equal the printed opening", "second"] },
      { document: "cartola-2036-02.pdf", since: "2036-03-03T10:00:00.000Z", status: "not_sent", problems: [] },
    ];
    const notices = pendingCartolaNotices("checking", pending);
    expect(notices.map((n) => n.text)).toEqual([
      "Cartola 2036-01 (1).pdf (checking) is not imported since 2036-02-03 (refused): the ledger does not equal the printed opening",
      "cartola-2036-02.pdf (checking) is not imported since 2036-03-03 (not_sent)",
    ]);
    for (const n of notices) expect(n.subject).toMatch(/^checking-[0-9a-f]{24}$/);
    expect(new Set(notices.map((n) => n.subject)).size).toBe(2);
    // The other account's document of the same name is another subject, outside this account's judgment.
    const vista = pendingCartolaNotices("cuenta-vista", pending)[0]!.subject;
    expect(vista.startsWith(pendingCartolaSubjectPrefix("cuenta-vista"))).toBe(true);
    expect(vista.startsWith(pendingCartolaSubjectPrefix("checking"))).toBe(false);
    expect(pendingCartolaNotices("checking", [])).toEqual([]);
  });
});

describe("pending cartola notices", () => {
  it("every account's notices and scope pass the notice contract", () => {
    const pending: PendingCartola[] = [{ document: "2026-10-30 cartola.pdf", since: NOW, status: "parse_error", problems: ["p"] }];
    const accounts = ["checking", "cuenta-vista", "foreign-checking"] as const;
    for (const account of accounts) {
      const notices = pendingCartolaNotices(account, pending).map((n) => ({ key: ingestNoticeConditionKey("cartola-pending", n.subject), text: n.text }));
      const scope = { family: "cartola-pending" as const, subject_prefixes: [pendingCartolaSubjectPrefix(account)] };
      expect(() => ingestKeyedNoticesSchema.parse({ families: ["cartola-pending"], scopes: [scope], notices })).not.toThrow();
    }
    const prefixes = accounts.map(pendingCartolaSubjectPrefix);
    expect(prefixes.filter((a) => prefixes.some((b) => a !== b && a.startsWith(b)))).toEqual([]);
  });
});

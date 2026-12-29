import type { IngestRunUnit } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import type { MailPollAtomId } from "../mailPoll/routes.js";
import { runMailPoll, type MailPollOptions } from "./mailPoll.js";
import { fakeRunner } from "./testRunner.js";

type Outcome = { atom: MailPollAtomId; ok: boolean; unfinished?: true };

/** Every command due, lanes off (one step after another); `recorded` collects what `recordOutcomes` is handed. */
function mailOptions(over: Partial<MailPollOptions> = {}) {
  const recorded: Outcome[][] = [];
  const options: MailPollOptions = {
    dryRun: false,
    due: new Map(),
    brokersWithMailsWaiting: () => new Set(),
    recordOutcomes: (outcomes) => void recorded.push(outcomes),
    lanes: { parallel: false, parallelBankSessions: false },
    ...over,
  };
  return { options, recorded };
}

const dueOf = (...atoms: MailPollAtomId[]): ReadonlyMap<MailPollAtomId, string> => new Map(atoms.map((a) => [a, `${a} due`] as const));

const SETTLES = ["server-task transfer_notices_settle", "server-task incoming_wires_settle"];

describe("runMailPoll", () => {
  it("runs nothing when no command is due, saying why, and records no outcome", async () => {
    const { x, calls, notes } = fakeRunner();
    const { options, recorded } = mailOptions();
    expect(await runMailPoll(x, options)).toEqual({ santander: null, lider: null, activity: false });
    expect(calls).toEqual([]);
    expect(x.steps).toEqual([]);
    expect(notes).toContain("=== Santander e-mail documents (skipped — no new mail from its senders)");
    expect(notes).toContain("=== fetch broker e-mail (skipped — no new mail from its senders)");
    expect(notes).toContain("=== Shipment check (skipped — no new mail from its senders)");
    // Their imports' gates are closed.
    expect(notes).toContain("=== inbox pipeline (skipped — nothing new staged)");
    expect(notes).toContain("=== Fintual e-mail movements (apply) (skipped — no new broker mail)");
    expect(notes).toContain("=== fetch Racional (skipped — no e-mail said anything moved)");
    expect(recorded).toEqual([[]]);
  });

  it("imports a broker's mails again while some wait, with no new mail, and reads nothing at the broker", async () => {
    const { x, calls, notes } = fakeRunner({ "import:racional-emails": { read_brokers: ["racional"] } });
    await runMailPoll(x, mailOptions({ brokersWithMailsWaiting: () => new Set(["fintual"]) }).options);
    expect(calls).toEqual(["import:fintual-emails --apply"]);
    expect(notes).toContain("=== Racional e-mail movements (apply) (skipped — no new broker mail)");
    const racional = fakeRunner({ "import:racional-emails": { read_brokers: ["racional"] } });
    await runMailPoll(racional.x, mailOptions({ brokersWithMailsWaiting: () => new Set(["racional"]) }).options);
    expect(racional.calls).toEqual(["import:racional-emails --apply"]);
  });

  it("sends Racional's mails again after its list when some waited", async () => {
    for (const [mails_waiting, sends] of [[1, 2], [0, 1]] as const) {
      const { x, calls } = fakeRunner({ "fetch:emails": { staged: 1 }, "import:racional-emails": { read_brokers: ["racional"], mails_waiting } });
      await runMailPoll(x, mailOptions({ due: dueOf("broker-fetch") }).options);
      const racional = calls.filter((c) => c.includes("racional"));
      expect(racional.filter((c) => c === "import:racional-emails --apply")).toHaveLength(sends);
      expect(racional.at(-1)).toBe(mails_waiting > 0 ? "import:racional-emails --apply" : "import:racional-movements --apply");
    }
  });

  it("sends Fintual's mails again after its wallet read sent the list they wait for", async () => {
    const { x, calls } = fakeRunner({ "fetch:emails": { staged: 1, mail_brokers: ["fintual"] }, "import:fintual-wallet": { listed_trades_sent: true } });
    await runMailPoll(x, mailOptions({ due: dueOf("broker-fetch") }).options);
    expect(calls.filter((c) => c.includes("fintual"))).toEqual(["import:fintual-positions --apply", "import:fintual-emails --apply", "import:fintual-cert --automatic --apply", "import:fintual-wallet --apply", "import:fintual-emails --apply"]);
  });

  it("runs only the due commands, each with its reason, and settles what it stored", async () => {
    const { x, calls, notes } = fakeRunner({ "import:transfer-mails": { inserted: 1 } });
    const { options, recorded } = mailOptions({ due: dueOf("transfer-mails") });
    expect((await runMailPoll(x, options)).activity).toBe(true);
    expect(calls).toEqual(["import:transfer-mails", ...SETTLES]);
    expect(notes).toContain("Transfer mails: transfer-mails due");
    expect(notes).toContain("=== Santander e-mail documents (skipped — no new mail from its senders)");
    expect(notes).toContain("=== Utility bill mails (skipped — no new mail from its senders)");
    expect(recorded).toEqual([[{ atom: "transfer-mails", ok: true }]]);
  });

  it("runs every command on a manual run, and none of their imports without something staged", async () => {
    const { x, calls, notes } = fakeRunner();
    const { options, recorded } = mailOptions({ manual: true });
    expect((await runMailPoll(x, options)).activity).toBe(false);
    expect(calls).toEqual([
      "fetch:santander-docs",
      "fetch:lider-statements",
      "fetch:lider-boletas",
      "fetch:fintual-docs",
      "fetch:fintual-certificado",
      "fetch:apple-mail",
      "fetch:emails",
      "import:term-deposits",
      "import:transfer-mails",
      ...SETTLES,
      "import:utility-bills",
      "import:mortgage-simulations",
      "import:metlife-receipts",
      "import:payment-receipt-mails",
      "import:shipment-mails",
    ]);
    expect(notes.some((n) => n.includes("no new mail from its senders"))).toBe(false);
    expect(notes).toContain("=== inbox pipeline (skipped — nothing new staged)");
    expect(notes).toContain("=== Follow utility bills (skipped — no bank lines landed this run)");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.map((o) => o.atom)).toEqual([
      "santander-docs",
      "lider-statements",
      "lider-boletas",
      "fintual-docs",
      "fintual-certificado",
      "apple-mail-fetch",
      "broker-fetch",
      "term-deposit-mails",
      "transfer-mails",
      "utility-bills",
      "mortgage-simulations",
      "metlife-receipts",
      "payment-receipt-mails",
      "shipment-mails",
    ]);
    expect(recorded[0]?.every((o) => o.ok)).toBe(true);
  });

  it("runs a solo unit's commands whatever is due, and a solo imports run imports whatever is staged", async () => {
    const mail = fakeRunner();
    await runMailPoll(mail.x, mailOptions({ solo: "mail" }).options);
    expect(mail.calls).toEqual(["fetch:santander-docs", "fetch:lider-statements", "fetch:lider-boletas", "fetch:fintual-docs", "fetch:fintual-certificado", "fetch:apple-mail", "fetch:emails"]);
    const imports = fakeRunner();
    await runMailPoll(imports.x, mailOptions({ solo: "imports" }).options);
    expect(imports.calls).toEqual(["import:cfraser-inbox", "import:fintual-positions --apply", "import:fintual-emails --apply", "import:racional-emails --apply", "import:fintual-cert --automatic --apply", "import:fintual-acciones --apply", "import:apple-mail"]);
  });

  it("imports what the due fetchers staged: documents through the inbox pipeline, broker mail, Acciones, Apple", async () => {
    const { x, calls, notes } = fakeRunner({ "fetch:santander-docs": { staged: 2 }, "fetch:emails": { staged: 1, mail_brokers: ["fintual"] } });
    const { options } = mailOptions({ due: dueOf("santander-docs", "broker-fetch") });
    expect((await runMailPoll(x, options)).activity).toBe(true);
    expect(calls).toEqual([
      "fetch:santander-docs",
      "fetch:emails",
      "import:cfraser-inbox",
      "import:fintual-positions --apply",
      "import:fintual-emails --apply",
      "import:racional-emails --apply",
      // It completes the rows the Fintual mails wrote.
      "import:fintual-cert --automatic --apply",
      // The inbox pipeline ran: bank lines may have landed, so the deposits and the stored bills are followed.
      "server-task term_deposits_settle",
      "server-task utility_bills_settle --no-alarms",
      // Fintual mail was imported: Fintual's cash and shares are held to the ledger now.
      "import:fintual-wallet --apply",
    ]);
    expect(notes).toContain("=== Fintual Acciones dividend breakdowns (apply) (skipped — no new document)");
    expect(notes).toContain("=== Apple receipts (skipped — no new mail)");
    const acciones = fakeRunner({ "fetch:fintual-docs": { staged: 1 }, "fetch:apple-mail": { staged: 1 } });
    await runMailPoll(acciones.x, mailOptions({ due: dueOf("fintual-docs", "apple-mail-fetch") }).options);
    expect(acciones.calls).toEqual(["fetch:fintual-docs", "fetch:apple-mail", "import:fintual-acciones --apply", "import:apple-mail"]);
    expect(acciones.notes).toContain("=== Fintual wallet interest (apply) (skipped — no Fintual mail imported)");
    const certificado = fakeRunner({ "fetch:fintual-certificado": { staged: 1 } });
    await runMailPoll(certificado.x, mailOptions({ due: dueOf("fintual-certificado") }).options);
    expect(certificado.calls).toEqual(["fetch:fintual-certificado", "import:fintual-cert --automatic --apply"]);
    const racionalOnly = fakeRunner({ "fetch:emails": { staged: 1, mail_brokers: ["racional"] } });
    await runMailPoll(racionalOnly.x, mailOptions({ due: dueOf("broker-fetch") }).options);
    expect(racionalOnly.calls).not.toContain("import:fintual-wallet --apply");
  });

  it("imports the Lider mails' documents through the inbox pipeline too", async () => {
    for (const atom of ["lider-statements", "lider-boletas"] as const) {
      const script = atom === "lider-statements" ? "fetch:lider-statements" : "fetch:lider-boletas";
      const { x, calls } = fakeRunner({ [script]: { staged: 1 } });
      await runMailPoll(x, mailOptions({ due: dueOf(atom) }).options);
      expect(calls).toContain("import:cfraser-inbox");
    }
  });

  it("crawls Racional when its mail import names it, lifting the gap on a manual run", async () => {
    for (const manual of [false, true]) {
      const { x, calls } = fakeRunner({ "fetch:emails": { staged: 1 }, "import:racional-emails": { read_brokers: ["racional"] } });
      await runMailPoll(x, mailOptions({ manual, due: dueOf("broker-fetch") }).options);
      const at = calls.indexOf("import:racional-emails --apply");
      expect(at).toBeGreaterThan(-1);
      expect(calls).toContain(`fetch:racional${manual ? " --min-interval=0" : ""}`);
      expect(calls.indexOf("import:racional-movements --apply")).toBeGreaterThan(calls.indexOf("fetch:racional" + (manual ? " --min-interval=0" : "")));
      expect(calls.indexOf("fetch:racional" + (manual ? " --min-interval=0" : ""))).toBeGreaterThan(at);
    }
    // Broker mail that asks for no crawl: the unit records its skip.
    const quiet = fakeRunner({ "fetch:emails": { staged: 1 }, "import:racional-emails": { read_brokers: ["fintual"] } });
    await runMailPoll(quiet.x, mailOptions({ due: dueOf("broker-fetch") }).options);
    expect(quiet.calls.some((c) => c.startsWith("fetch:racional"))).toBe(false);
    expect(quiet.notes).toContain("=== fetch Racional (skipped — no e-mail said anything moved)");
  });

  it("counts a Racional crawl's rows as activity", async () => {
    const { x } = fakeRunner({ "fetch:emails": { staged: 1 }, "import:racional-emails": { read_brokers: ["racional"] }, "import:racional-movements": { inserted: 2 } });
    expect((await runMailPoll(x, mailOptions({ due: dueOf("broker-fetch") }).options)).activity).toBe(true);
  });

  it("settles the transfer notices and wires only when the transfer mails ran", async () => {
    const quiet = fakeRunner();
    await runMailPoll(quiet.x, mailOptions({ due: dueOf("utility-bills", "shipment-mails") }).options);
    expect(quiet.calls).toEqual(["import:utility-bills", "import:shipment-mails"]);
    expect(quiet.notes).toContain("=== Pair transfer notices (skipped — no new mail from its senders)");
    expect(quiet.notes).toContain("=== Book incoming wires (skipped — no new mail from its senders)");
    const ran = fakeRunner();
    await runMailPoll(ran.x, mailOptions({ due: dueOf("transfer-mails") }).options);
    const labels = ran.x.steps.map((s) => s.label);
    expect(labels).toEqual(["Transfer mails", "Pair transfer notices", "Book incoming wires"]);
  });

  it("settles the term deposits after the inbox pipeline, whether or not any deposit or transfer mail is due", async () => {
    const landed = fakeRunner({ "fetch:santander-docs": { staged: 1 } });
    await runMailPoll(landed.x, mailOptions({ due: dueOf("santander-docs") }).options);
    expect(landed.calls).toEqual(["fetch:santander-docs", "import:cfraser-inbox", "server-task term_deposits_settle", "server-task utility_bills_settle --no-alarms"]);
    // A receipt settles as it is sent: with no document imported there is nothing else to follow.
    const receipt = fakeRunner({ "import:term-deposits": { inserted: 1 } });
    await runMailPoll(receipt.x, mailOptions({ due: dueOf("term-deposit-mails") }).options);
    expect(receipt.calls).toEqual(["import:term-deposits"]);
    expect(receipt.notes).toContain("=== Mark term deposits (skipped — no bank lines landed this run)");
    const solo = fakeRunner();
    await runMailPoll(solo.x, mailOptions({ solo: "transfers" }).options);
    expect(solo.calls).toContain("server-task term_deposits_settle");
  });

  it("counts a movement written from a transfer mail, or by its settles, as activity", async () => {
    const quiet = fakeRunner();
    expect((await runMailPoll(quiet.x, mailOptions({ due: dueOf("transfer-mails") }).options)).activity).toBe(false);
    for (const key of ["import:transfer-mails", "server-task transfer_notices_settle", "server-task incoming_wires_settle"]) {
      const { x } = fakeRunner({ [key]: { inserted: 1 } });
      expect((await runMailPoll(x, mailOptions({ due: dueOf("transfer-mails") }).options)).activity).toBe(true);
    }
  });

  it("reads the bill mails when due and counts a new one as activity; the bills are followed only after the inbox pipeline", async () => {
    const quiet = fakeRunner({ "import:utility-bills": { staged: 0 } });
    expect((await runMailPoll(quiet.x, mailOptions({ due: dueOf("utility-bills") }).options)).activity).toBe(false);
    expect(quiet.calls).toEqual(["import:utility-bills"]);
    const mailed = fakeRunner({ "import:utility-bills": { staged: 1 } });
    expect((await runMailPoll(mailed.x, mailOptions({ due: dueOf("utility-bills") }).options)).activity).toBe(true);
    // A document staged this run ran the inbox pipeline: charges may have landed.
    const filed = fakeRunner({ "fetch:santander-docs": { staged: 1 }, "server-task utility_bills_settle": { inserted: 1 } });
    expect((await runMailPoll(filed.x, mailOptions({ due: dueOf("santander-docs") }).options)).activity).toBe(true);
    expect(filed.calls).toContain("server-task utility_bills_settle --no-alarms");
  });

  it("leaves the lender's mails out on an install with no lender set up", async () => {
    const none = fakeRunner({});
    const { options } = mailOptions({ due: dueOf("metlife-receipts") });
    expect((await runMailPoll(none.x, { ...options, lenderMailsSkip: "no lender here" })).activity).toBe(false);
    expect(none.calls).toEqual([]);
    expect(none.notes).toContain("=== MetLife receipts (skipped — no lender here)");
  });

  it("reads MetLife's receipts when due, and its portal unasked once a receipt was stored", async () => {
    const quiet = fakeRunner({ "import:metlife-receipts": { staged: 0 } });
    expect((await runMailPoll(quiet.x, mailOptions({ due: dueOf("metlife-receipts") }).options)).activity).toBe(false);
    expect(quiet.calls).toEqual(["import:metlife-receipts"]);
    const paid = fakeRunner({ "import:metlife-receipts": { staged: 1, inserted: 1 }, "fetch:metlife": { inserted: 1 } });
    expect((await runMailPoll(paid.x, mailOptions({ due: dueOf("metlife-receipts") }).options)).activity).toBe(true);
    expect(paid.calls).toEqual(["import:metlife-receipts", "fetch:metlife --read"]);
    expect(paid.x.steps.map((s) => s.label)).toContain("MetLife read (posted)");
    // A manual run lifts the fetcher's gap.
    const manual = fakeRunner({ "import:metlife-receipts": { staged: 1 } });
    await runMailPoll(manual.x, mailOptions({ manual: true }).options);
    expect(manual.calls).toContain("fetch:metlife --read --min-interval=0");
    // Receipts not due: nothing stored, no read.
    const none = fakeRunner({ "import:metlife-receipts": { staged: 1 } });
    await runMailPoll(none.x, mailOptions({ due: dueOf("payment-receipt-mails") }).options);
    expect(none.calls).not.toContain("fetch:metlife --read");
  });

  it("reads the payment receipt mails when due and counts a stored one as activity", async () => {
    const quiet = fakeRunner();
    expect((await runMailPoll(quiet.x, mailOptions({ due: dueOf("payment-receipt-mails") }).options)).activity).toBe(false);
    expect(quiet.calls).toEqual(["import:payment-receipt-mails"]);
    const stored = fakeRunner({ "import:payment-receipt-mails": { staged: 1 } });
    expect((await runMailPoll(stored.x, mailOptions({ due: dueOf("payment-receipt-mails") }).options)).activity).toBe(true);
  });

  it("sends the shipment mails when due, without reading the carriers (the hourly poll's)", async () => {
    const quiet = fakeRunner({ "import:shipment-mails": { staged: 0, shipments_due: 2 } });
    expect((await runMailPoll(quiet.x, mailOptions({ due: dueOf("shipment-mails") }).options)).activity).toBe(false);
    expect(quiet.calls).toEqual(["import:shipment-mails"]);
    const mailed = fakeRunner({ "import:shipment-mails": { staged: 1 } });
    expect((await runMailPoll(mailed.x, mailOptions({ due: dueOf("shipment-mails") }).options)).activity).toBe(true);
  });

  it("is quiet when nothing was staged or written", async () => {
    const { x, notes } = fakeRunner({ "fetch:emails": { staged: 0 }, "import:utility-bills": { staged: 0 }, "import:metlife-receipts": { staged: 0 } });
    expect((await runMailPoll(x, mailOptions({ manual: true }).options)).activity).toBe(false);
    expect(notes.some((n) => n.startsWith("activity this run"))).toBe(false);
  });

  it("names what moved in the run's activity note", async () => {
    const { x, notes } = fakeRunner({ "fetch:santander-docs": { staged: 2 } });
    await runMailPoll(x, mailOptions({ due: dueOf("santander-docs") }).options);
    expect(notes.find((n) => n.startsWith("activity this run"))).toContain("santander-docs saved=2");
  });

  describe("recordOutcomes", () => {
    it("says which commands have a first read still to end", async () => {
      const { x } = fakeRunner({ "fetch:santander-docs": { first_read: { done: 3, total: 120 } }, "fetch:lider-boletas": { first_read: { done: 120, total: 120 } } });
      const { options, recorded } = mailOptions({ due: dueOf("santander-docs", "lider-boletas") });
      await runMailPoll(x, options);
      expect(recorded[0]).toEqual(expect.arrayContaining([{ atom: "santander-docs", ok: true, unfinished: true }, { atom: "lider-boletas", ok: true }]));
    });

    it("gets exactly the commands that ran, with their ok flags, once the run is over", async () => {
      const { x } = fakeRunner({}, ["fetch:santander-docs", "import:shipment-mails"]);
      const { options, recorded } = mailOptions({ due: dueOf("santander-docs", "lider-boletas", "shipment-mails") });
      await runMailPoll(x, options);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toEqual(
        expect.arrayContaining([
          { atom: "santander-docs", ok: false },
          { atom: "lider-boletas", ok: true },
          { atom: "shipment-mails", ok: false },
        ])
      );
      expect(recorded[0]).toHaveLength(3);
    });

    it("leaves out a command that was not due, whatever happened to its imports", async () => {
      const { x } = fakeRunner({ "fetch:santander-docs": { staged: 1 } });
      const { options, recorded } = mailOptions({ due: dueOf("santander-docs") });
      await runMailPoll(x, options);
      expect(recorded).toEqual([[{ atom: "santander-docs", ok: true }]]);
    });

    it("is not called in a dry run, which runs the due commands in their dry forms", async () => {
      const { x, calls } = fakeRunner();
      const { options, recorded } = mailOptions({ dryRun: true, due: dueOf("santander-docs", "transfer-mails", "shipment-mails") });
      await runMailPoll(x, options);
      expect(recorded).toEqual([]);
      expect(calls).toEqual([
        "fetch:santander-docs --dry-run",
        "server-task term_deposits_settle --dry-run",
        "import:transfer-mails --dry-run",
        "server-task transfer_notices_settle --dry-run",
        "server-task incoming_wires_settle --dry-run",
        "server-task utility_bills_settle --no-alarms --dry-run",
        "import:shipment-mails --dry-run",
      ]);
    });

    it("runs the broker fetch without marking in a dry run", async () => {
      const { x, calls } = fakeRunner();
      await runMailPoll(x, mailOptions({ dryRun: true, due: dueOf("broker-fetch") }).options);
      expect(calls).toHaveLength(3);
      expect(calls[0]).toMatch(/^fetch:emails .*--no-mark/);
    });
  });

  it("records the skipped commands on the run's units", async () => {
    const units: IngestRunUnit[] = [];
    const { x } = fakeRunner();
    await runMailPoll(x, mailOptions({ units, due: dueOf("shipment-mails") }).options);
    const mail = units.find((u) => u.id === "mail");
    expect(mail?.skipped?.map((k) => k.reason)).toEqual(Array(7).fill("no new mail from its senders"));
    expect(units.find((u) => u.id === "shipments")?.skipped ?? []).toEqual([]);
    expect(units.map((u) => u.id)).toEqual(expect.arrayContaining(["mail", "imports", "transfers", "utility-bills", "metlife-receipts", "shipments", "racional"]));
  });
});

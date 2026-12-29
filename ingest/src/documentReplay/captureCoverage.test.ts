import { expect, it } from "vitest";
import { INGEST_KINDS, SOURCE_IDS, type SourceId } from "nw-tracker-contracts";
import { ATOMS, type Atom } from "../runner/atoms.js";
import { DOCUMENT_RULES, type CapturedDocument } from "./capture.js";
import { captureCoverage, documentMonths, DOCUMENTS_NOT_SENT, KIND_SOURCES, sourcesInUse } from "./captureCoverage.js";
import { REPLAY_STEPS } from "./replaySteps.js";

type AtomKey = keyof typeof ATOMS;
const KEYS = Object.keys(REPLAY_STEPS) as AtomKey[];
const doc = (kind: string, fetchedBy: AtomKey | null, to = `${kind}/x`): CapturedDocument => ({ kind, fetchedBy, day: null, from: to, to });
const onFile = (...sources: SourceId[]) => new Map(sources.map((s) => [s, `${s} is on file in the reference`]));
const nothing: Parameters<typeof captureCoverage>[0] = { captured: [], replayed: [], inUse: new Map(), notBuilt: new Set(), answers: [] };

it("has a document rule for every reader a replay answers, or a reason", () => {
  const kinds = new Set(DOCUMENT_RULES.map((r) => r.kind));
  // A Lider statement is told from the others by its card: its rule is the card statements'.
  const read = new Set<AtomKey | null>([...DOCUMENT_RULES.map((r) => r.fetchedBy), "liderStatements"]);
  const without = KEYS.filter((key) => {
    const step = REPLAY_STEPS[key];
    if (step.how === "staged" || step.how === "stored") return !read.has(key);
    return step.how === "none" && "sameAs" in step && !kinds.has(step.sameAs);
  });
  expect(without).toEqual([]);
});

it("answers every source with a site or a key by one of its readers", () => {
  const readers = KEYS.filter((k) => REPLAY_STEPS[k].how !== "run").map((k): Atom => ATOMS[k]);
  const named = new Set(readers.map((a) => a.source ?? (a.resource === "gmail" ? "mail" : null)));
  expect(SOURCE_IDS.filter((s) => !named.has(s))).toEqual([]);
});

it("makes every kind of the registry from documents a rule takes, or says why not", () => {
  const kinds = new Set(DOCUMENT_RULES.map((r) => r.kind));
  expect(Object.keys(KIND_SOURCES).sort()).toEqual(INGEST_KINDS.map((k) => k.kind).sort());
  expect(Object.values(KIND_SOURCES).flatMap((s) => (typeof s === "string" ? [] : "sources" in s ? s.documents : s.flatMap((f) => f.documents))).filter((k) => !kinds.has(k))).toEqual([]);
});

it("says of every kind of document which kind it is sent as, or why nothing is sent of it, and lists those captured", () => {
  const sent = new Set(Object.values(KIND_SOURCES).flatMap((s) => (typeof s === "string" ? [] : "sources" in s ? s.documents : s.flatMap((f) => f.documents))));
  expect([...new Set(DOCUMENT_RULES.map((r) => r.kind))].filter((k) => !sent.has(k)).sort()).toEqual(Object.keys(DOCUMENTS_NOT_SENT).sort());
  const coverage = captureCoverage({ ...nothing, captured: [doc("credit-line-cartola", "santanderDocs"), doc("payslip", "bukPayslipMails")] });
  expect(coverage.documents_never_sent).toEqual({ "credit-line-cartola": "filed_only" });
  expect(coverage.problems).toEqual([]);
});

it("is silent about a source nobody uses, and a problem when it is on or has accounts", () => {
  const none = captureCoverage(nothing);
  expect(none.sources_with_nothing_captured).toMatchObject({ "metlife/metlife-read": "not_captured", "fintual/fintual-wallet": "not_captured", "sec-issuers": "only_in_database", mail: "not_captured" });
  expect(none.problems).toEqual([]);

  const accounts = captureCoverage({ ...nothing, inUse: onFile("metlife") });
  expect(accounts.problems).toEqual([
    "nothing captured of metlife/metlife-read, and metlife is on file in the reference",
    "mortgage.lender_statement never reached the server (not_captured), and metlife is on file in the reference",
    "mortgage.payment_receipt never reached the server (not_captured), and metlife is on file in the reference",
  ]);
  const on = captureCoverage({ ...nothing, inUse: new Map<SourceId, string>([["buda", "buda is switched on"]]) });
  expect(on.problems).toEqual([
    "nothing captured of buda/buda-api, and buda is switched on",
    "exchange.account_history never reached the server (not_captured), and buda is switched on",
  ]);
});

it("takes a source as in use by its switch, there or in the installation, and by its accounts where no switch is known", () => {
  const use = (o: Partial<Parameters<typeof sourcesInUse>[0]>) => Object.fromEntries(sourcesInUse({ captured: new Map(), reference: {}, onFile: new Set(), ...o }));
  const off = { metlife: false } as const;
  expect(use({ captured: new Map([["metlife", true]]) })).toEqual({ metlife: "metlife is switched on" });
  // A trial's switch is off for what the installation reads.
  expect(use({ captured: new Map([["metlife", false]]), reference: { metlife: true } })).toEqual({ metlife: "metlife is switched on in the reference" });
  // Its person switched it off and keeps its account, or never had it.
  expect(use({ captured: new Map([["metlife", false]]), reference: off, onFile: new Set(["metlife"]) })).toEqual({});
  expect(use({ captured: new Map([["metlife", false]]), reference: off })).toEqual({});
  // The installation never stated this switch.
  expect(use({ onFile: new Set(["buda"]) })).toEqual({ buda: "buda is on file in the reference" });
  // With no setup file every source is on, whoever has it: its accounts say so, and the mail is read.
  expect(use({ captured: null, reference: { mail: true, buda: true, metlife: true }, onFile: new Set(["metlife"]) })).toEqual({
    mail: "mail is read where there is no setup.json",
    metlife: "metlife is on file in the reference",
  });
});

it("tells what was captured and never sent from what was refused, left out or not had", () => {
  const read = doc("metlife-reading", "metlifeRead");
  const use = { ...nothing, captured: [read], inUse: onFile("metlife") };
  const reason = (c: Partial<typeof use>) => captureCoverage({ ...use, ...c }).kinds_not_sent["mortgage.lender_statement"];
  expect(reason({ replayed: [read] })).toBe("captured_not_sent");
  expect(reason({ replayed: [read], answers: [{ kind: "mortgage.lender_statement", source: null, taken: false }] })).toBe("refused");
  expect(reason({ replayed: [read], answers: [{ kind: "mortgage.lender_statement", source: null, taken: false }, { kind: "mortgage.lender_statement", source: null, taken: true }] })).toBeUndefined();
  expect(reason({})).toBe("left_out_by_selection");
  expect(captureCoverage(use).problems.filter((p) => p.startsWith("mortgage.lender_statement"))).toEqual([]);

  // What was kept and lost is one also where its source is off.
  expect(captureCoverage({ ...use, inUse: new Map(), replayed: [read] }).problems).toEqual(["mortgage.lender_statement never reached the server (captured_not_sent), and its documents are in the capture"]);

  // A person may have no such bill; a mail of one that reached nothing is another matter.
  const mail = { ...nothing, inUse: new Map<SourceId, string>([["mail", "mail is switched on"]]) };
  const bill = doc("stream-mail", null, "mail-cache/utility-bill-mails__zz/1.json");
  expect(captureCoverage({ ...mail, captured: [doc("stream-mail", null, "mail-cache/other__zz/1.json")] }).problems).toEqual([]);
  expect(captureCoverage({ ...mail, captured: [bill], replayed: [bill] }).problems).toEqual(["utility.bill never reached the server (captured_not_sent), and mail is switched on"]);
});

it("tells the files of one kind of document apart by what each is sent as", () => {
  const reason = (kind: string, documents: CapturedDocument[], source: SourceId) =>
    captureCoverage({ ...nothing, captured: documents, replayed: documents, inUse: onFile(source) }).kinds_not_sent[kind];
  // A certificate of the whole life builds the AFP's account with no reading of its balance.
  const certificate = doc("afp-uno-reading", "afpUno", "afp-uno-certs/a.pdf");
  expect([reason("pension_account.balance", [certificate], "afp-uno"), reason("pension_account.certificates", [certificate], "afp-uno")]).toEqual(["not_captured", "captured_not_sent"]);
  // The wallet's list is read only when something asks for it.
  const positions = doc("fintual-reading", "fintualPositions", "fintual-readings/positions-x.jsonl");
  const list = doc("fintual-wallet-list", "fintualWallet", "fintual-readings/wallet-list-x.jsonl");
  expect([reason("broker.listed_trades", [positions], "fintual"), reason("broker.listed_trades", [list], "fintual")]).toEqual(["not_everyone_has_it", "captured_not_sent"]);
});

it("asks for no reading of the exchange where its files were put by hand", () => {
  const files = { ...nothing, inUse: onFile("buda"), answers: [{ kind: "exchange.account_history", source: null, taken: true }] };
  expect(captureCoverage({ ...files, captured: [doc("exchange-history", null)] }).problems).toEqual([]);
  expect(captureCoverage({ ...files, captured: [doc("exchange-reading", "budaApi")] }).problems).toEqual([]);
});

it("does not let one source's data stand for the other's of the same kind", () => {
  const read = doc("racional-read", "racionalFetch", "racional-movements/movements-x.json");
  const use = { ...nothing, captured: [read], replayed: [read], inUse: onFile("racional", "fintual"), answers: [{ kind: "broker.movements", source: "fintual" as const, taken: true }] };
  const movements = (c: typeof use) => Object.entries(captureCoverage(c).kinds_not_sent).filter(([k]) => k.startsWith("broker.movements"));
  expect(movements(use)).toEqual([["broker.movements (racional)", "captured_not_sent"]]);
  expect(captureCoverage(use).problems).toContain("broker.movements (racional) never reached the server (captured_not_sent), and racional is on file in the reference");
  // A Lider statement goes in the inbox with the others: whose it was, its fetch says.
  const statement = doc("card-statement", "liderStatements");
  const cards = captureCoverage({ ...nothing, captured: [statement], replayed: [statement] }).kinds_not_sent;
  expect([cards["card.statement (lider)"], cards["card.statement (santander)"]]).toEqual(["captured_not_sent", "not_captured"]);
});

it("calls a source a problem whose documents were read and that left no account, but for one whose account is typed in", () => {
  // The answers to card statements do not say whose they were: the other issuer's stand for them.
  const statement = doc("card-statement", "liderStatements");
  const use = { ...nothing, captured: [statement], replayed: [statement], inUse: onFile("lider", "metlife"), notBuilt: new Set<SourceId>(["lider", "metlife", "santander"]), answers: [{ kind: "card.statement", source: null, taken: true }] };
  const unbuilt = (c: typeof use) => captureCoverage(c).problems.filter((p) => p.includes("built"));
  expect(unbuilt(use)).toEqual(["the replay built nothing of lider, which the reference holds"]);
  expect(unbuilt({ ...use, replayed: [] })).toEqual([]);
  const loan = doc("metlife-reading", "metlifeRead");
  expect(unbuilt({ ...use, captured: [loan], replayed: [loan] })).toEqual([]);
});

it("states the first and last month of each kind of document", () => {
  expect(documentMonths([{ ...doc("a", null), day: "2025-05-12" }, { ...doc("a", null), day: "2024-01-02" }, doc("b", null)])).toEqual({ a: "2024-01 … 2025-05" });
});

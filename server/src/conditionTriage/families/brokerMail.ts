/**
 * `broker-mail:<broker>:<hash>`: a broker mail no template of the feeder's classifier reads
 * (`brokerMailUnclassified.ts`). Tier `rules`. The slice is the stored mail (subject and preview,
 * migration 466) with the figures read off it — amounts by currency, share counts —, the broker's
 * cash-account movements from 5 days before to 5 days after the mail's day, and the broker's open
 * cash and shares differences with their latest read.
 *
 * The rules, first that decides:
 * - R1 booked: a figure of the mail is a booked movement's on the broker's cash (same currency to
 *   the cent, or the same shares to 1e-6) in the window → `code_bug`: the money is in the ledger,
 *   the classifier still needs a template.
 * - R2 explains a difference: a figure equals an open `broker-balance:` difference (its currency,
 *   to the cent) or an open `broker-holding:` one of this broker (shares, to 1e-6) → `code_bug`:
 *   the mail states the movement the difference waits for.
 * - R3 no figure: neither subject nor preview prints an amount or a share count → a by-hand
 *   option, «Resolve it: it moves nothing».
 * - R4 figures, nothing matches → unknown, «Did this mail move money the app does not have?»,
 *   asked once.
 * Both `code_bug` findings point at the classifier's matcher lists: a template there books the mail
 * (or files it as a known non-movement).
 */
import { foldAccents, parseChileanNumber, parseUsNumber } from "nw-tracker-contracts";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { accountOrNull, brokerAdapter } from "../../brokerAdapter.js";
import { HOLDING_SHARES_EPS } from "../../brokerHoldings.js";
import { openAppMessageKeys } from "../../appMessages.js";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { sameQuestion, type FindingDraft, type KeyAnswer, type RulesFinding } from "../investigate/explain.js";
import { mailLeaks, mailPrivacyTerms, scrubBrokerMail, type MailText } from "../investigate/mailScrub.js";
import { ROW_SQL, type Row } from "../investigate/slice.js";
import type { RulesContext, TriageFamilyModule } from "./types.js";

type Broker = "fintual" | "racional";
const PREFIX = "broker-mail:";
/** Movements are looked for this many days either side of the mail's day. */
const WINDOW_DAYS = 5;
const CENT = 0.005;

export const MOVED_MONEY_QUESTION = "Did this mail move money the app does not have?";
const CLASSIFIER_FILE = "ingest/src/brokers/brokerEmail.ts";

export type MailFigures = { amounts: { value: number; currency: string }[]; shares: number[] };

type MailRow = { condition_key: string; broker: Broker; message_id: string; subject: string; snippet: string | null; occurred_at: string };

type SliceMovement = { id: number; occurred_on: string; flow_kind: string | null; amounts: { value: number; currency: string }[]; units: number[] };
type OpenDifference = { key: string; kind: "cash" | "shares"; currency: string | null; symbol: string | null; diff: number; read_id: number };

export type BrokerMailSlice = {
  key: string;
  mail: { broker: Broker; subject: string; snippet: string | null; day: string };
  figures: MailFigures;
  movements: SliceMovement[];
  differences: OpenDifference[];
};

/** Both readings of a printed number that parse («1.234,56» Chilean, «1234.56» US), positive only. */
function readings(raw: string): number[] {
  const out = new Set<number>();
  for (const parse of [parseChileanNumber, parseUsNumber]) {
    try {
      const n = parse(raw);
      if (n > 0) out.add(n);
    } catch {
      // Not this format: the other reading may hold.
    }
  }
  return [...out];
}

/** The amounts and share counts a mail prints, every reading of each. */
export function mailFigures(text: string): MailFigures {
  const t = foldAccents(text);
  const amounts: MailFigures["amounts"] = [];
  for (const m of t.matchAll(/(US\s?\$|USD|CLP|\$)\s*(\d[\d.,]*\d|\d)/gi)) {
    const currency = /^(us|usd)/i.test(m[1] ?? "") ? "usd" : "clp";
    for (const value of readings(m[2] ?? "")) amounts.push({ value, currency });
  }
  const shares: number[] = [];
  for (const m of t.matchAll(/(\d[\d.,]*\d|\d)\s+acciones\b|\bacciones(?:\s+(?:vendidas|compradas))?\s+(\d[\d.,]*\d|\d)/gi)) {
    shares.push(...readings(m[1] ?? m[2] ?? ""));
  }
  const seen = new Set<string>();
  return {
    amounts: amounts.filter((a) => !seen.has(`${a.currency}:${a.value}`) && seen.add(`${a.currency}:${a.value}`)),
    shares: [...new Set(shares)],
  };
}

function mailRow(key: string): MailRow {
  if (!key.startsWith(PREFIX)) throw new Error(`broker-mail family: ${key} is not a broker mail key`);
  const row = db
    .prepare(`SELECT condition_key, broker, message_id, subject, snippet, occurred_at FROM broker_mail_unclassified WHERE condition_key = ?`)
    .get(key) as MailRow | undefined;
  if (row == null) throw new Error(`broker-mail family: broker_mail_unclassified has no row for ${key}`);
  return row;
}

function cashAccounts(broker: Broker): number[] {
  const adapter = brokerAdapter(broker);
  return (["usd", "clp"] as const).flatMap((c) => { // convention-ok: Fintual and Racional hold broker cash in pesos and dollars only
    const id = accountOrNull(() => adapter.cashAccountId(c));
    return id == null ? [] : [id];
  });
}

function sliceMovements(cash: readonly number[], day: string): SliceMovement[] {
  if (cash.length === 0) return [];
  const marks = cash.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `${ROW_SQL} WHERE (account_id IN (${marks}) OR from_account_id IN (${marks}) OR to_account_id IN (${marks}))
         AND occurred_on >= ? AND occurred_on <= ? ORDER BY occurred_on, id`
    )
    .all(...cash, ...cash, ...cash, addDaysIso(day, -WINDOW_DAYS), addDaysIso(day, WINDOW_DAYS)) as Row[];
  return rows.map((r) => ({
    id: r.id,
    occurred_on: r.occurred_on,
    flow_kind: r.flow_kind,
    amounts: [
      { value: Math.abs(r.amount), currency: r.currency },
      ...(r.counter_amount != null && r.counter_currency != null ? [{ value: Math.abs(r.counter_amount), currency: r.counter_currency }] : []),
    ],
    units: [r.units_delta, r.counter_units_delta].flatMap((u) => (u == null || u === 0 ? [] : [Math.abs(u)])),
  }));
}

function openDifferences(broker: Broker, cash: readonly number[]): OpenDifference[] {
  const out: OpenDifference[] = [];
  for (const key of openAppMessageKeys("broker-balance:")) {
    const [, account, currency] = key.split(":");
    if (!cash.includes(Number(account)) || !currency) continue;
    const read = db
      .prepare(`SELECT id, diff FROM broker_balance_reads WHERE account_id = ? AND currency = ? ORDER BY id DESC LIMIT 1`)
      .get(Number(account), currency) as { id: number; diff: number } | undefined;
    if (read != null) out.push({ key, kind: "cash", currency, symbol: null, diff: read.diff, read_id: read.id });
  }
  for (const key of openAppMessageKeys(`broker-holding:${broker}:`)) {
    const symbol = key.slice(`broker-holding:${broker}:`.length);
    const read = db
      .prepare(`SELECT id, diff FROM broker_holding_reads WHERE broker = ? AND symbol = ? ORDER BY id DESC LIMIT 1`)
      .get(broker, symbol) as { id: number; diff: number } | undefined;
    if (read != null) out.push({ key, kind: "shares", currency: null, symbol, diff: read.diff, read_id: read.id });
  }
  return out;
}

export function cutBrokerMailSlice(key: string): BrokerMailSlice {
  const row = mailRow(key);
  const day = chileWallClockAt(new Date(row.occurred_at)).ymd;
  const cash = cashAccounts(row.broker);
  return {
    key,
    mail: { broker: row.broker, subject: row.subject, snippet: row.snippet, day },
    figures: mailFigures(`${row.subject} ${row.snippet ?? ""}`),
    movements: sliceMovements(cash, day),
    differences: openDifferences(row.broker, cash),
  };
}

/**
 * What a prepared template fix is given (docs/condition-triage-plan.md §4.5, §2.6 for mail): the
 * mail's synthetic copy under `seed`, what of the real mail it still holds (empty, or no fix is
 * prepared from it) and the real mail's values the patch must not carry. The real text stays here.
 */
export function brokerMailFixContext(key: string, seed: number): {
  broker: Broker;
  scrubbed: MailText;
  leaks: string[];
  privacy_terms: ReturnType<typeof mailPrivacyTerms>;
} {
  const row = mailRow(key);
  const real: MailText = { subject: row.subject, snippet: row.snippet };
  const names = [
    ...(db.prepare(`SELECT name FROM accounts`).all() as { name: string }[]).map((r) => r.name),
    ...(db.prepare(`SELECT name FROM broker_instruments WHERE broker = ?`).all(row.broker) as { name: string }[]).map((r) => r.name),
  ];
  const scrubbed = scrubBrokerMail(real, seed);
  return { broker: row.broker, scrubbed, leaks: mailLeaks(real, scrubbed, names), privacy_terms: mailPrivacyTerms(real, names) };
}

/* ------------------------------------- rules ------------------------------------- */

const money = (value: number, currency: string): string => `${value} ${currency}`;

function mailEvidence(slice: BrokerMailSlice, note: string): FindingDraft["evidence"][number] {
  return { kind: "row", ref: `broker_mail_unclassified:${slice.key}`.slice(0, 200), note: note.slice(0, 300) };
}

function draft(fields: Pick<FindingDraft, "verdict" | "confidence" | "summary" | "evidence"> & Partial<FindingDraft>): RulesFinding {
  return {
    draft: {
      options: [],
      questions: [],
      missing_evidence: null,
      expect_by: null,
      disclosure: "none",
      reproduced: null,
      reproduction: null,
      model: "rules",
      ...fields,
      summary: fields.summary.slice(0, 800),
      evidence: fields.evidence.slice(0, 20),
    },
    answers_seen: [],
  };
}

function templateOption(slice: BrokerMailSlice, why: string): FindingDraft["options"][number] {
  const list = slice.mail.broker === "fintual" ? "FINTUAL_MATCHERS" : "RACIONAL_MATCHERS";
  return {
    id: "a",
    label: "Add a template for this mail",
    why: why.slice(0, 400),
    actions: [],
    code_pointers: [
      {
        file: CLASSIFIER_FILE,
        change: `A ${list} entry for «${slice.mail.subject}»: a movement matcher reading its figures, with a test from a synthetic copy of the mail.`.slice(0, 400),
      },
    ],
    pattern: null,
    proof: null,
  };
}

const sameShares = (a: number, b: number): boolean => Math.abs(a - b) <= HOLDING_SHARES_EPS;
const sameMoney = (a: number, b: number): boolean => Math.abs(a - b) <= CENT;

function explainBooked(slice: BrokerMailSlice): RulesFinding | null {
  const { figures } = slice;
  const hits = slice.movements.filter(
    (m) =>
      m.amounts.some((a) => figures.amounts.some((f) => f.currency === a.currency && sameMoney(f.value, a.value))) ||
      m.units.some((u) => figures.shares.some((s) => sameShares(s, u)))
  );
  if (hits.length === 0) return null;
  return draft({
    verdict: "code_bug",
    confidence: "high",
    summary: `The money this ${slice.mail.broker} mail of ${slice.mail.day} states is already in the ledger (${hits
      .map((m) => `movement ${m.id}, ${m.occurred_on}`)
      .join("; ")}), booked another way; no template reads the mail, so the next mail of this kind may not be.`,
    evidence: [
      mailEvidence(slice, `«${slice.mail.subject}»`),
      ...hits.map((m) => ({
        kind: "row" as const,
        ref: `movements:${m.id}`,
        note: `${m.occurred_on} ${m.flow_kind ?? "no kind"}: ${m.amounts.map((a) => money(a.value, a.currency)).join(" / ")}${m.units.length > 0 ? `, ${m.units.join(" / ")} shares` : ""}`.slice(0, 300),
      })),
    ],
    options: [templateOption(slice, "Nothing is missing from the ledger. A template keeps the next mail of this kind from waiting on another source; until then, resolve this one.")],
  });
}

function explainDifference(slice: BrokerMailSlice): RulesFinding | null {
  const { figures } = slice;
  const hits = slice.differences.filter((d) =>
    d.kind === "shares"
      ? figures.shares.some((s) => sameShares(s, Math.abs(d.diff)))
      : figures.amounts.some((a) => a.currency === d.currency && sameMoney(a.value, Math.abs(d.diff)))
  );
  if (hits.length === 0) return null;
  return draft({
    verdict: "code_bug",
    confidence: "high",
    summary: `This ${slice.mail.broker} mail of ${slice.mail.day} states the movement the open ${hits
      .map((d) => (d.kind === "shares" ? `shares difference of ${d.symbol} (${d.diff})` : `cash difference (${money(d.diff, d.currency ?? "?")})`))
      .join(" and ")} waits for: no template reads it, so the mail import did not book it.`,
    evidence: [
      mailEvidence(slice, `«${slice.mail.subject}»`),
      ...hits.map((d) => ({
        kind: "read" as const,
        ref: `${d.kind === "shares" ? "broker_holding_reads" : "broker_balance_reads"}:${d.read_id}`,
        note: `${d.key}: app − broker ${d.diff}`.slice(0, 300),
      })),
    ],
    options: [
      templateOption(
        slice,
        "Once a template reads it, the mail import books it and the difference closes. The broker's wallet list may book it first; the difference's own finding says so."
      ),
    ],
  });
}

function answered(answers: readonly KeyAnswer[], question: string): boolean {
  return answers.some((a) => a.question != null && sameQuestion(a.question, question));
}

export function explainBrokerMail(slice: BrokerMailSlice, ctx: Pick<RulesContext, "answers">): RulesFinding | null {
  const booked = explainBooked(slice);
  if (booked != null) return booked;
  const difference = explainDifference(slice);
  if (difference != null) return difference;
  const { figures } = slice;
  if (figures.amounts.length === 0 && figures.shares.length === 0) {
    return draft({
      verdict: "data_fix",
      confidence: slice.mail.snippet == null ? "low" : "medium",
      summary: `Neither the subject nor the preview of this ${slice.mail.broker} mail of ${slice.mail.day} prints an amount or a share count: it likely moves nothing.`,
      evidence: [mailEvidence(slice, slice.mail.snippet == null ? "no preview on file: only the subject was read" : `«${slice.mail.subject}»`)],
      options: [
        {
          id: "a",
          label: "Resolve it: it moves nothing",
          why: "Read the mail; if it moves no money, resolve this condition (it stays resolved). A notice entry in the classifier keeps the next one of this kind quiet.",
          actions: [],
          code_pointers: [],
          pattern: null,
          proof: null,
        },
      ],
    });
  }
  if (answered(ctx.answers, MOVED_MONEY_QUESTION)) return null;
  return draft({
    verdict: "unknown",
    confidence: "medium",
    summary: `This ${slice.mail.broker} mail of ${slice.mail.day} prints ${[
      ...figures.amounts.map((a) => money(a.value, a.currency)),
      ...figures.shares.map((s) => `${s} shares`),
    ]
      .slice(0, 6)
      .join(", ")}, and no booked movement within ${WINDOW_DAYS} days nor any open broker difference carries them.`,
    evidence: [mailEvidence(slice, `«${slice.mail.subject}»`)],
    questions: [{ id: "q1", text: MOVED_MONEY_QUESTION, choices: ["yes", "no"], blocks: true }],
  });
}

export const brokerMailFamily = {
  cutSlice: (key: string) => cutBrokerMailSlice(key),
  explain: (slice: BrokerMailSlice, ctx: RulesContext) => explainBrokerMail(slice, ctx),
  missingEvidence: "Whether the mail moved money: an amount or share count it prints that a movement or an open difference carries, or the person's answer.",
} satisfies TriageFamilyModule<BrokerMailSlice>;

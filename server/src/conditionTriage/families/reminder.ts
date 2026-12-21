/**
 * `reminder:<id>` (`reminders.ts`): a dated reminder the user set. Tier `rules`. A reminder without
 * a check has nothing for a rule to read. With a `dj1929` check (`reminderChecks.ts`) the rules read
 * the año tributario's DJ 1929 and the brokers' stored files:
 *
 * - **R1, facts the files state.** For each `interest_payer_missing` payer `broker:<b>` whose broker's
 *   file has an interest row, a `dj1929_interest_payer_set` action from that row (option a, pattern
 *   `dj1929.interest_payer_from_file`); for each `issuer_missing` ticker a stored dividend row prints
 *   the tax id of, an `instrument_issuer_set` action from it (option b, pattern
 *   `dj1929.issuer_from_file`). Each action guards the value on file (`expect_current`) and names the
 *   year it unblocks. At most five actions an option.
 * - **R2, the rest by hand:** every other problem with the command that sets it, and each broker file
 *   that differs, in one by-hand option.
 * - **R3, nothing to fix:** a built closed year with no file differing is `unknown`: what is left is
 *   the review the reminder asks for (the missing evidence says so).
 *
 * The judge counts what keeps the year from being clear: each blocking problem's subjects plus each
 * broker file that differs — every stored file while the year is blocked, since a blocked year
 * compares none (`within_tolerance` at zero). A fact option closes by making progress
 * (`optionProofCloses`): one payer rarely clears a whole year.
 */
import type { Dj1929Payload } from "nw-tracker-contracts/dto";
import type { TriageAction, TriageOption } from "nw-tracker-contracts/requests/conditionFindings";
import { tickersByTaxId } from "../../brokerDj1929FileApply.js";
import { chileCalendarTodayYmd, chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { brokerOfInterestPayerKey, dj1929InterestPayer } from "../../dj1929InterestPayers.js";
import { instrumentIssuer } from "../../instrumentIssuers.js";
import { dj1929CheckReading, dj1929CheckTaxYear, dj1929ReadingClear } from "../../reminderChecks.js";
import { reminderOfKey, type ReminderRow } from "../../reminders.js";
import type { FindingDraft, RulesFinding } from "../investigate/explain.js";
import type { JudgeReading, TriageFamilyModule } from "./types.js";

/** Most actions one option carries (the finding contract's cap). */
const MAX_ACTIONS = 5;

type FileRow = { broker: string; file_id: number; operation: number; name: string; tax_id: string | null; country: string; domicile: string | null; city: string | null };

export type Dj1929ReminderSlice = {
  reminder: ReminderRow;
  check: {
    tax_year: number;
    payload: Dj1929Payload;
    /** The interest (11) and dividend (10) rows of the year's stored broker files. */
    file_rows: FileRow[];
    /** Registry tickers by the tax id their ISIN prints as. */
    tickers_by_tax_id: Record<string, string[]>;
    /** What is on file now for each fact the rules may set. */
    payers_on_file: Record<string, { name: string; tax_id: string | null; country: string } | null>;
    issuers_on_file: Record<string, { domicile: string; city: string } | null>;
  } | null;
};

function fileRows(taxYear: number): FileRow[] {
  return db
    .prepare(
      `SELECT f.broker, f.id AS file_id, r.operation, r.name, r.tax_id, r.country, r.domicile, r.city
       FROM broker_dj1929_rows r JOIN broker_dj1929_files f ON f.id = r.file_id
       WHERE f.tax_year = ? AND r.operation IN (10, 11) ORDER BY f.broker, r.ordinal`
    )
    .all(taxYear) as FileRow[];
}

function cutReminderSlice(key: string, now: Date): Dj1929ReminderSlice {
  const reminder = reminderOfKey(key);
  if (reminder.check_kind == null || reminder.check_param == null) return { reminder, check: null };
  const taxYear = dj1929CheckTaxYear(reminder.check_param);
  const { payload } = dj1929CheckReading(taxYear, chileWallClockAt(now).ymd);
  const payerKeys = payload.problems.filter((p) => p.code === "interest_payer_missing").flatMap((p) => p.tickers);
  const issuerTickers = payload.problems.filter((p) => p.code === "issuer_missing").flatMap((p) => p.tickers);
  const payers_on_file = Object.fromEntries(
    payerKeys.map((k) => {
      const p = dj1929InterestPayer(k);
      return [k, p ? { name: p.name, tax_id: p.taxId, country: p.country } : null];
    })
  );
  const issuers_on_file = Object.fromEntries(
    issuerTickers.map((t) => {
      const i = instrumentIssuer(t);
      return [t, i ? { domicile: i.domicile, city: i.city } : null];
    })
  );
  return {
    reminder,
    check: {
      tax_year: taxYear,
      payload,
      file_rows: fileRows(taxYear),
      tickers_by_tax_id: Object.fromEntries(tickersByTaxId()),
      payers_on_file,
      issuers_on_file,
    },
  };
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

const BY_HAND: Record<string, string> = {
  isin_missing: "npm run instrument:set-isin -w nw-tracker-server",
  issuer_missing: "npm run instrument:set-issuer -w nw-tracker-server",
  interest_payer_missing: "npm run dj1929:set-interest-payer -w nw-tracker-server",
  name_missing: "the instrument's name in market_symbols (register the instrument again)",
  dividend_detail_pending: "the dividend's gross and withholding detail (movement_dividend_details), from the broker's statement",
  dividend_instrument_missing: "the dividend movement's paying security",
};

/** R1's actions: the facts the stored files state for what blocks the year, and the subjects they cover. */
function factActions(c: NonNullable<Dj1929ReminderSlice["check"]>): { payers: TriageAction[]; issuers: TriageAction[]; covered: Set<string> } {
  const payers: TriageAction[] = [];
  const issuers: TriageAction[] = [];
  const covered = new Set<string>();
  for (const key of c.payload.problems.filter((p) => p.code === "interest_payer_missing").flatMap((p) => p.tickers)) {
    const broker = brokerOfInterestPayerKey(key);
    const row = broker == null ? undefined : c.file_rows.find((r) => r.broker === broker && r.operation === 11);
    if (!row || payers.length >= MAX_ACTIONS) continue;
    payers.push({
      kind: "dj1929_interest_payer_set",
      tax_year: c.tax_year,
      payer_key: key,
      value: { name: row.name, tax_id: row.tax_id, country: row.country },
      expect_current: c.payers_on_file[key] ?? null,
    });
    covered.add(`interest_payer_missing:${key}`);
  }
  for (const ticker of c.payload.problems.filter((p) => p.code === "issuer_missing").flatMap((p) => p.tickers)) {
    const row = c.file_rows.find(
      (r) => r.operation === 10 && r.tax_id != null && r.domicile != null && r.city != null && (c.tickers_by_tax_id[r.tax_id] ?? []).length === 1 && c.tickers_by_tax_id[r.tax_id]?.[0] === ticker
    );
    if (!row || row.domicile == null || row.city == null || issuers.length >= MAX_ACTIONS) continue;
    issuers.push({
      kind: "instrument_issuer_set",
      tax_year: c.tax_year,
      ticker,
      value: { domicile: row.domicile, city: row.city },
      expect_current: c.issuers_on_file[ticker] ?? null,
    });
    covered.add(`issuer_missing:${ticker}`);
  }
  return { payers, issuers, covered };
}

function describeAction(a: TriageAction): string {
  if (a.kind === "dj1929_interest_payer_set") return `${a.payer_key} → ${a.value.name}${a.value.tax_id ? ` (${a.value.tax_id})` : ""}, ${a.value.country}`;
  if (a.kind === "instrument_issuer_set") return `${a.ticker} → ${a.value.domicile} · ${a.value.city}`;
  return a.kind;
}

export function explainReminder(slice: Dj1929ReminderSlice): RulesFinding {
  const r = slice.reminder;
  const c = slice.check;
  if (c == null) {
    return draft({
      verdict: "unknown",
      confidence: "high",
      summary: `Reminder «${r.title}» (due ${r.due_on}) carries no check: it is yours to act on.`,
      evidence: [{ kind: "row", ref: `reminders:${r.id}`, note: r.body.slice(0, 300) }],
      missing_evidence: "Nothing for a rule to read: the reminder carries no check. Resolve it once done.",
    });
  }
  const year = `AT${c.tax_year}`;
  const p = c.payload;
  const evidence: FindingDraft["evidence"] = [{ kind: "row", ref: `reminders:${r.id}`, note: `due ${r.due_on}, check dj1929:${c.tax_year}` }];
  for (const b of p.brokers) {
    const differing = b.rows.filter((row) => row.only != null || row.fields.some((f) => f.differs));
    evidence.push({
      kind: "file",
      ref: `broker_dj1929_files:${b.broker}:${c.tax_year}`,
      note: `${b.broker}: ${b.status}${differing.length ? ` — ${differing.map((row) => `${row.operation} ${row.ticker ?? row.name}${row.only ? ` only ${row.only}` : ""}`).join(", ")}` : ""}`.slice(0, 300),
    });
  }

  if (dj1929ReadingClear(p)) {
    return draft({
      verdict: "unknown",
      confidence: "high",
      summary: `${year}'s DJ 1929 is built and no broker file on file differs from it: nothing to fix. What is left is the review the reminder asks for.`,
      evidence,
      missing_evidence: "Your review: the rates each broker used, the gains frame on any sale, overlap between brokers — docs/dj1929-plan.md «Tax season review».",
    });
  }
  if (p.status !== "built" && p.status !== "blocked") {
    return draft({
      verdict: "unknown",
      confidence: "high",
      summary: `${year}'s DJ 1929 is ${p.status}${p.reason ? ` (${p.reason})` : ""}: the app builds no file for it.`,
      evidence,
      missing_evidence: "A residency the app builds the 1929 for: a non-resident year owes none, a departure year is not built.",
    });
  }
  if (p.status === "built" && p.provisional) {
    return draft({
      verdict: "unknown",
      confidence: "high",
      summary: `${year}'s income year is still open: its DJ 1929 is provisional until 31 December closes it.`,
      evidence,
      missing_evidence: "The year's close: the check reads it again on the next run after 31 December.",
    });
  }

  const { payers, issuers, covered } = factActions(c);
  const options: TriageOption[] = [];
  const next = (): TriageOption["id"] => (["a", "b", "c"] as const)[options.length] ?? "c";
  if (payers.length > 0) {
    options.push({
      id: next(),
      label: "Set the interest payers the brokers' files print",
      why: `From each broker's own file: ${payers.map(describeAction).join("; ")}. Check that the name is the paying entity, not the instrument («SWEEP/cash»).`.slice(0, 400),
      actions: payers,
      code_pointers: [],
      pattern: "dj1929.interest_payer_from_file",
      proof: null,
    });
  }
  if (issuers.length > 0) {
    options.push({
      id: next(),
      label: "Set the issuer addresses the brokers' files print",
      why: `From the dividend rows of the brokers' files: ${issuers.map(describeAction).join("; ")}.`.slice(0, 400),
      actions: issuers,
      code_pointers: [],
      pattern: "dj1929.issuer_from_file",
      proof: null,
    });
  }
  const byHand = p.problems
    .map((pr) => ({ code: pr.code, subjects: pr.tickers.filter((t) => !covered.has(`${pr.code}:${t}`)) }))
    .filter((pr) => pr.subjects.length > 0)
    .map((pr) => `${pr.code} (${pr.subjects.join(", ")}): ${BY_HAND[pr.code] ?? "set it by hand"}`);
  const differs = p.brokers.filter((b) => b.status === "differs").map((b) => `${b.broker}'s file differs: read it beside the app's rows on the tax page`);
  if (byHand.length + differs.length > 0) {
    options.push({
      id: next(),
      label: "By hand",
      why: [...byHand, ...differs].join("; ").slice(0, 400),
      actions: [],
      code_pointers: [],
      pattern: null,
      proof: null,
    });
  }
  const blocking = p.problems.reduce((n, pr) => n + pr.tickers.length, 0);
  return draft({
    verdict: "data_fix",
    confidence: "high",
    summary: `${year}'s DJ 1929 is ${p.status === "blocked" ? `blocked by ${blocking} missing fact(s)` : "built"}${differs.length ? `, ${differs.length} broker file(s) differ` : ""}. ${blocking === 0 ? "" : payers.length + issuers.length > 0 ? `The brokers' files state ${payers.length + issuers.length} of them.` : "No broker file states the missing facts."}`.trim(),
    evidence,
    options,
  });
}

/** What keeps the year from being clear: each blocking problem's subjects plus each broker file that differs. */
export function judgeReminder(key: string): JudgeReading {
  const r = reminderOfKey(key);
  if (r.check_kind == null || r.check_param == null) throw new Error(`judge: reminder ${r.id} carries no check`);
  const taxYear = dj1929CheckTaxYear(r.check_param);
  const { payload } = dj1929CheckReading(taxYear, chileCalendarTodayYmd());
  // A blocked year compares no file: each stored file counts as pending until the year builds, so clearing
  // the last problem never reads as no progress when a file then differs.
  const files = db.prepare(`SELECT COUNT(*) AS n, MAX(id) AS id FROM broker_dj1929_files WHERE tax_year = ?`).get(taxYear) as { n: number; id: number | null };
  const pendingFiles = payload.status === "blocked" ? files.n : payload.brokers.filter((b) => b.status === "differs").length;
  const diff = payload.problems.reduce((n, p) => n + p.tickers.length, 0) + pendingFiles;
  const newest = { id: files.id };
  return { diff, within_tolerance: diff === 0 && dj1929ReadingClear(payload), read_id: newest.id ?? 0 };
}

export const reminderFamily = {
  cutSlice: (key: string, _windowDays: number, now: Date) => cutReminderSlice(key, now),
  explain: (slice: Dj1929ReminderSlice) => explainReminder(slice),
  missingEvidence: "A check the reminder carries that a rule reads (reminderChecks.ts): this one has none the rules know.",
  judge: judgeReminder,
} satisfies TriageFamilyModule<Dj1929ReminderSlice>;

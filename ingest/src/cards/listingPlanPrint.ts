/**
 * What a card listing's import did, as both listing importers print it (the Santander feed, the
 * Lider BCI site): one line of counts per outcome, then only what needs a look — what the planner
 * could not pair, merges refused, rows written beside lines of their amount in an
 * unproved currency, the cupo identity, and the second copies folded into a row's line.
 */
import { ingestNoticeSubject, type CardUnbilledMovementsApplyDetails } from "nw-tracker-contracts";

type CardDetails = CardUnbilledMovementsApplyDetails["cards"][number];

/** «2 a, 1 b» from a list of keys, in first-seen order. */
function tally(keys: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  return [...counts].map(([k, n]) => `${n} ${k}`).join(", ");
}

/** The lines to print for one card's listing plan and the checks around it (indented under the card). */
export function listingPlanLines(card: CardDetails): string[] {
  const out: string[] = [];
  const plan = card.listing_plan;
  if (plan) {
    const restated = plan.restated.length > 0 ? ` (${tally(plan.restated.map((r) => r.rule))})` : "";
    const skipped = plan.skipped.length > 0 ? ` (${tally(plan.skipped.map((s) => s.reason))})` : "";
    out.push(
      `listing plan: ${plan.exact_key} on file by key, ${plan.restated.length} restated${restated}, ${plan.inserted} inserted, ` +
        `${plan.skipped.length} skipped${skipped}, ${plan.unpaired_line_ids.length} line(s) unpaired, ${plan.folds?.length ?? 0} folded`
    );
    for (const a of plan.ambiguous) {
      out.push(`AMBIGUOUS (${a.pass}): row(s) ${a.row_keys.join(", ")} vs line(s) ${a.line_ids.join(", ") || "—"} — nothing paired, rows written`);
    }
    for (const u of plan.unproved_same_amount ?? []) {
      out.push(`unproved listing: a row written beside line(s) ${u.line_ids.join(", ")} of its amount under another name`);
    }
    for (const f of plan.folds ?? []) {
      out.push(`line ${f.from_line_id} (pending «${f.entry}») folded into line ${f.into_line_id}`);
    }
  }
  for (const r of card.refused_plan_merges ?? []) {
    const target = r.kind === "fold_onto_plan" ? `plan ${r.to_plan_id}` : `line ${r.to_line_id}`;
    out.push(`MERGE REFUSED: line ${r.from_line_id} into ${target} would unite cuota plans ${r.plan_ids.join(", ")} — both stay`);
  }
  for (const s of card.listing_short ?? []) {
    out.push(
      `${s.currency.toUpperCase()}: listing short — ${s.unpaired_lines} unpaired line(s) (${s.unpaired_amount}) kept: the bank's cupo (${s.bank_used}) still counts them (app ${s.app_owed})`
    );
  }
  for (const c of card.cupo_identity ?? []) {
    const ccy = c.currency.toUpperCase();
    const terms = `facturado ${c.facturado} + cuotas ${c.cuotas_por_facturar} + listed ${c.listed} vs bank ${c.bank_used}`;
    if (!c.holds) out.push(`${ccy}: listing not proved complete (${terms})`);
    else if (c.fault) out.push(`${ccy}: PLANNER FAULT — proved listing (${terms}) left the app at ${c.app_owed_after} (${c.diff_after})`);
    else out.push(`${ccy}: listing proved complete by the cupo identity; app = bank after the write`);
  }
  return out;
}

/** Prints {@link listingPlanLines} under the card's line. */
export function printListingPlan(card: CardDetails): void {
  for (const line of listingPlanLines(card)) console.log(`    ${line}`);
}

/**
 * One keyed notice per card and currency whose short listing left dropped purchases standing (the
 * bank's cupo still counts them): subject `<last4>-<currency>`, so the notice stays one condition
 * while the listing stays short, and ends with the first listing of the card that is not.
 */
export function listingShortNotices(details: { cards: CardDetails[] }): { subject: string; text: string }[] {
  return details.cards.flatMap((card) =>
    (card.listing_short ?? []).map((s) => ({
      subject: ingestNoticeSubject(listingCardSubject(card), s.currency),
      text: `Listing short: ${s.unpaired_lines} unpaired ${s.currency.toUpperCase()} line(s) on card ${card.account.slice(-4)} kept, the bank's cupo still counts them`,
    }))
  );
}

/** A listed card's part of its notices' subjects: its last four. */
function listingCardSubject(card: Pick<CardDetails, "account">): string {
  return ingestNoticeSubject(card.account.slice(-4));
}

/**
 * The subjects an applied listing judged: each card it lists, whatever the currency (`<last4>-`).
 * The issuer's other cards were not looked at, so their notices stand.
 */
export function listingJudgedSubjectPrefixes(details: { cards: Pick<CardDetails, "account">[] }): string[] {
  return details.cards.map((card) => `${listingCardSubject(card)}-`);
}

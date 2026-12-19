/**
 * The DJ 1929 broker invariant (docs/dj1929-plan.md phase 5, docs/invariants.md «Brokers»): a
 * stored broker file that differs from the app's rows at that broker raises
 * `dj1929-broker:<broker>:<año tributario>` («DJ 1929 differs from <broker>'s file»), once while
 * open; a build that agrees resolves it. A year the app does not build (blocked, open, not
 * required, not built) is not compared: its key is neither raised nor resolved.
 *
 * Run after a broker file is stored (`brokerDj1929FileApply.ts`, inside the receiver's
 * transaction, so a dry run raises nothing) and nightly in `ledger_integrity_check` for every year
 * with a stored file whose F22 is not filed (`sii_f22_filed`): a ledger change after the file
 * arrived can open it.
 */
import type { Dj1929BrokerComparison } from "nw-tracker-contracts/dto/taxReturn";
import { db } from "../db.js";
import { buildF22Draft } from "../f22/draft.js";
import { buildDj1929 } from "./build.js";

export function dj1929BrokerConditionKey(broker: string, taxYear: number): string {
  return `dj1929-broker:${broker}:${String(taxYear)}`;
}

export type Dj1929BrokerVerdict = {
  key: string;
  broker: string;
  taxYear: number;
  /** `differs` raises, `agrees` resolves, `not_compared` leaves the key as it is. */
  status: Dj1929BrokerComparison["status"];
  title: string;
  body: string;
};

function describe(c: Dj1929BrokerComparison, taxYear: number): string {
  const lines: string[] = [];
  for (const r of c.rows) {
    const what = `${r.ticker ?? r.name} (${r.tax_id}, operación ${String(r.operation)})`;
    if (r.only === "app") lines.push(`${what}: the app has it at ${c.broker}, the file does not list it`);
    else if (r.only === "file") lines.push(`${what}: the file lists it, the app has nothing at ${c.broker}`);
    for (const f of r.fields) {
      if (f.differs && r.only == null) lines.push(`${what} ${f.field}: file ${String(f.informed)}, app ${String(f.app_at_broker_basis)}`);
    }
  }
  const basis = [
    c.rate ? `converted at the observado of ${c.rate.date}` : null,
    c.price_date ? `priced at the ${c.price_date} close` : null,
  ].filter((x) => x != null);
  return (
    `AT${String(taxYear)} — ${c.broker}'s DJ 1929 file (${c.file_name}) does not match the app's rows at ${c.broker}` +
    (basis.length > 0 ? ` (compared at the broker's basis: ${basis.join(", ")})` : "") +
    `:\n${lines.join("\n")}`
  );
}

/** Each stored broker file of the año tributario, judged against a fresh build. */
export function judgeDj1929Brokers(taxYear: number, todayYmd: string): Dj1929BrokerVerdict[] {
  const payload = buildDj1929(buildF22Draft(taxYear, todayYmd), todayYmd);
  return payload.brokers.map((c) => ({
    key: dj1929BrokerConditionKey(c.broker, taxYear),
    broker: c.broker,
    taxYear,
    status: c.status,
    title: `DJ 1929 differs from ${c.broker}'s file`,
    body: c.status === "differs" ? describe(c, taxYear) : "",
  }));
}

/** The años tributarios with a stored broker file whose F22 is not filed: the ones the nightly judges. */
export function dj1929YearsToJudge(): number[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT f.tax_year AS y FROM broker_dj1929_files f
         WHERE NOT EXISTS (SELECT 1 FROM sii_f22_filed s WHERE s.tax_year = f.tax_year)
         ORDER BY f.tax_year`
      )
      .all() as { y: number }[]
  ).map((r) => r.y);
}

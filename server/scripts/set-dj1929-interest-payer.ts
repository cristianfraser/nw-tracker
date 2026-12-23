/**
 * Set who pays the interest a DJ 1929 interest row (operación 11) declares, by hand
 * (`dj1929_interest_payers`, `setDj1929InterestPayer`): the paying entity's name, its tax id
 * (optional: the SII asks it only «que tuviera») and its country. Report-first: without --apply it
 * prints the change and rolls back. With no arguments it lists the foreign interest payers behind
 * the accounts (`taxFacts/payers.ts`) and whether each has a payer on file; a year whose F22
 * declares interest from a payer with none is blocked (`interest_payer_missing`).
 *
 *   npm run dj1929:set-interest-payer -w nw-tracker-server
 *   npm run dj1929:set-interest-payer -w nw-tracker-server -- --payer=broker:<slug> --name="..." [--tax-id="..."] --country=US [--apply]
 *
 * The broker's own DJ 1929 file (`import:dj1929-broker-files`) names its payer but never writes it:
 * a missing one is offered as a fix to approve. Read a bank's off its statements.
 */
import { db } from "../src/db.js";
import { dj1929InterestPayer, interestPayerKey, setDj1929InterestPayer } from "../src/dj1929InterestPayers.js";
import { isForeignInterestPayerForChile } from "../src/f22/foreignIncome.js";
import { loadAccountPayers } from "../src/taxFacts/payers.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

class Rollback extends Error {}

function main(): void {
  const payer = arg("payer");
  const name = arg("name");
  const taxId = arg("tax-id");
  const country = arg("country");
  if (!payer && !name && !country) {
    const keys = new Set<string>();
    for (const ps of loadAccountPayers().values()) for (const p of ps) if (isForeignInterestPayerForChile(p)) keys.add(interestPayerKey(p));
    if (keys.size === 0) {
      console.log("No account has a foreign interest payer.");
      return;
    }
    for (const k of [...keys].sort()) {
      const f = dj1929InterestPayer(k);
      console.log(`  ${k}: ${f ? `${f.name}${f.taxId ? ` (${f.taxId})` : ""}, ${f.country}` : "(none on file)"}`);
    }
    return;
  }
  if (!payer || name == null || country == null) {
    throw new Error('usage: --payer=broker:<slug>|bank:<issuer> --name="..." [--tax-id="..."] --country=US [--apply]');
  }
  const apply = process.argv.includes("--apply");
  let out: ReturnType<typeof setDj1929InterestPayer> | null = null;
  try {
    db.transaction(() => {
      out = setDj1929InterestPayer(payer, { name, taxId: taxId ?? null, country });
      if (!apply) throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  const r = out as ReturnType<typeof setDj1929InterestPayer> | null;
  if (!r) throw new Error("nothing set");
  const show = (p: { name: string; taxId: string | null; country: string } | null) =>
    p ? `${p.name}${p.taxId ? ` (${p.taxId})` : ""}, ${p.country}` : "(none)";
  console.log(`${apply ? "" : "[report only] "}${r.after.payerKey}: ${show(r.before)} → ${show(r.after)}`);
  if (!apply) console.log("Re-run with --apply to write.");
}

main();

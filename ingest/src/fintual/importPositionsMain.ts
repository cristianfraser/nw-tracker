/**
 * Read Fintual's positions with its session and send them (`broker.positions`): the names it prints
 * beside its symbols, by which a buy mail that names only the fund finds its symbol, registered
 * before the buy books. Run before `import:fintual-emails`.
 *
 *   npm run import:fintual-positions -w nw-tracker-ingest              # report only
 *   npm run import:fintual-positions -w nw-tracker-ingest -- --apply   # write
 *   … -- --stored                                                      # the newest reading kept, no site asked
 *
 * Where Fintual is switched off in `cfraser/setup.json` or nobody ever signed in
 * (`fintualReadLeftOut`) it reads nothing, says why and exits 0: the mail import does not need it.
 * The runner does not start it at all for a switched-off source (the atom's `source`), and records
 * the no-session case as a step that found nothing, with that reason. A session that is there and
 * refused, or a send the server refuses, exits 1.
 */
import { sendBrokerPositions } from "../brokers/brokerPositionsStep.js";
import { reportStepResult } from "../stepResult.js";
import { fintualReadLeftOut } from "./gql.js";

async function main(): Promise<number> {
  const stored = process.argv.includes("--stored");
  const leftOut = stored ? null : fintualReadLeftOut();
  if (leftOut !== null) {
    console.log(`Fintual positions: skipped — ${leftOut}`);
    reportStepResult({ nothing_to_do: leftOut });
    return 0;
  }
  const problem = await sendBrokerPositions("fintual", { apply: process.argv.includes("--apply"), stored });
  if (problem === null) return 0;
  reportStepResult({ problems: [problem] });
  return 1;
}

process.exitCode = await main();

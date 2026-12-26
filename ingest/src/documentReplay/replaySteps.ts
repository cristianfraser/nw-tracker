/**
 * What a document replay does with each step of a poll. The polls run whole, with their own order,
 * gates and labels (`sourcesPoll.ts`); only the steps whose work is reading a site are answered here.
 */
import fs from "node:fs";
import path from "node:path";
import { ATOMS } from "../runner/atoms.js";
import { runStepRecord, skipLine, type IngestCommand, type StepOutcome, type StepRunner } from "../runner/steps.js";
import { AFC_CERTIFICATE } from "./capture.js";

type AtomKey = keyof typeof ATOMS;

type ReplayStep =
  /** The product's command as it is. A mail command reads the captured mails (`stepPreload.ts`). */
  | { how: "run"; args?: readonly string[] }
  /** It only fetches: its documents are staged already, and it answers how many. */
  | { how: "staged" }
  /** Its command cannot run without the site, and another one imports the document it kept. */
  | { how: "import"; command: (cfraser: string) => Pick<IngestCommand, "script" | "args"> | null; missing: string }
  /** Nothing it reads is kept outside the database. */
  | { how: "none"; why: string };

const RUN = { how: "run" } as const;
const STAGED = { how: "staged" } as const;
const none = (why: string) => ({ how: "none", why }) as const;

function afcCertificateImport(cfraser: string): Pick<IngestCommand, "script" | "args"> | null {
  const dir = path.join(cfraser, "afc-certs");
  const cert = path.join(dir, AFC_CERTIFICATE);
  if (!fs.existsSync(cert)) return null;
  const cartolas = path.join(dir, "cartolas");
  const pdfs = fs.existsSync(cartolas) ? fs.readdirSync(cartolas).filter((n) => /\.pdf$/i.test(n)).sort() : [];
  return { script: "import:afc-cert", args: [`--cert=${cert}`, ...pdfs.map((n) => `--cartola=${path.join(cartolas, n)}`), "--apply"] };
}

/** Every atom of the polls: a new one does not compile until it says how a replay answers it. */
export const REPLAY_STEPS: Record<AtomKey, ReplayStep> = {
  santanderDocs: STAGED,
  liderStatements: STAGED,
  liderBoletas: STAGED,
  fintualDocs: STAGED,
  appleMailFetch: STAGED,
  afcCartolas: STAGED,
  bukPayslipMails: STAGED,
  brokerFetch: STAGED,
  santanderSession: STAGED,
  liderSession: STAGED,
  racionalFetch: STAGED,

  brokerCheck: RUN,
  santanderMovements: RUN,
  checkingUsdMovements: RUN,
  liderMovements: RUN,
  inbox: RUN,
  ccPaymentMirrors: RUN,
  contribucionesBills: RUN,
  ccBankCupoCheck: RUN,
  mortgageCardMatch: RUN,
  ledgerIntegrity: RUN,
  transferNoticesSettle: RUN,
  incomingWiresSettle: RUN,
  termDepositsSettle: RUN,
  utilityBillsSettle: RUN,
  transferMails: RUN,
  paymentReceiptMails: RUN,
  shipmentMails: RUN,
  utilityBills: RUN,
  metlifeReceipts: RUN,
  mortgageSimulations: RUN,
  termDepositMails: RUN,
  appleMailImport: RUN,
  fintualEmails: RUN,
  racionalEmails: RUN,
  fintualAcciones: RUN,
  dj1929Waiting: RUN,
  racionalMovements: RUN,
  afcMailedCartolas: RUN,
  holidayCalendars: RUN,
  marketSessions: RUN,
  parsePayslips: RUN,
  previredIndicators: { how: "run", args: ["--no-fetch"] },
  importPayslips: RUN,
  santanderStatements: RUN,

  afc: { how: "import", command: afcCertificateImport, missing: "no AFC certificate was kept" },

  trackShipments: none("a carrier's reading is only in the database"),
  metlifeRead: none("the lender's portal answers are only in the database"),
  fintualPositions: none("Fintual's positions are only in the database"),
  fintualWallet: none("Fintual's wallet is only in the database"),
  fintualCatalog: none("Fintual's catalog is only in the database"),
  afpUno: none("AFP UNO's stated account is not kept, and its certificates cannot be sent without it"),
  santanderPromos: none("the bank's promotions page is not kept"),
  secIssuers: none("the SEC's records are only in the database"),
  dbBackupMail: none("a replay makes no backup"),
  cfraserBackup: none("a replay makes no backup"),
  bukPayslips: none("the portal's payslips are staged with the mailed ones"),
};

const KEY_BY_SCRIPT = new Map(
  (Object.keys(ATOMS) as AtomKey[]).filter((key) => ATOMS[key].script !== "server-task").map((key) => [ATOMS[key].script as string, key])
);

function replayStepOf(script: string): { key: AtomKey | null; step: ReplayStep } {
  if (script === "server-task") return { key: null, step: RUN };
  const key = KEY_BY_SCRIPT.get(script);
  if (key === undefined) throw new Error(`document replay: the step script «${script}» is no atom's`);
  return { key, step: REPLAY_STEPS[key] };
}

/** The ingest's scripts as a replay runs them: every TypeScript command loads `stepPreload.ts` first. */
export function replayScripts(scripts: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(scripts).map(([name, body]) => [name, body.replace(/^tsx /, "tsx --import ./src/documentReplay/stepPreload.ts ")]));
}

/**
 * `real` with the site steps answered. `staged`: what the replay put down per atom; an atom's count
 * is answered once, as a fetch finds its documents new once.
 */
export function replayStepRunner(real: StepRunner, staged: Map<AtomKey, number>, cfraser: string): StepRunner {
  const left = (label: string, why: string): StepOutcome => {
    // A step for the run's report all the same: its unit counts one for every command it asked for.
    const record = runStepRecord(label, true, 0, {});
    real.note(skipLine(label, `document replay: ${why}`));
    real.steps.push(record);
    return { ok: true, code: 0, timedOut: false, result: {}, record, skipped: true };
  };
  return {
    steps: real.steps,
    note: (m) => real.note(m),
    skip: (label, reason, source) => real.skip(label, reason, source),
    async step(label, command) {
      const { key, step } = replayStepOf(command.script);
      if (step.how === "none") return left(label, step.why);
      if (step.how === "run") return real.step(label, { ...command, args: [...command.args, ...(step.args ?? [])] });
      if (step.how === "import") {
        const instead = step.command(cfraser);
        return instead === null ? left(label, step.missing) : real.step(label, { ...command, ...instead });
      }
      const count = staged.get(key!) ?? 0;
      staged.delete(key!);
      const result = { staged: count };
      const record = runStepRecord(label, true, 0, result);
      real.note(`=== ${label} (document replay: ${count} document(s) staged)`);
      real.steps.push(record);
      return { ok: true, code: 0, timedOut: false, result, record };
    },
  };
}

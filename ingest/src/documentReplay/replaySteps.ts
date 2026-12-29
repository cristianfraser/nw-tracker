/**
 * What a document replay does with each step of a poll. The polls run whole, with their own order,
 * gates and labels (`sourcesPoll.ts`); only the steps whose work is reading a site are answered here.
 */
import { ATOMS } from "../runner/atoms.js";
import { runStepRecord, type StepOutcome, type StepRunner } from "../runner/steps.js";
import { holdsDocumentOf } from "./capture.js";

type AtomKey = keyof typeof ATOMS;

/** Gaps that are never a problem, each with why. */
export type AcceptedGap =
  /** What the source answered is kept in the database only. */
  | "only_in_database"
  /** It states no figure of the person's, and is not kept. */
  | "no_figure_of_the_person"
  /** A replay makes no backup. */
  | "no_backup_made"
  /** Asked for during a sign-in, and not kept. */
  | "read_in_the_session_only"
  /** No command sends it. */
  | "not_sent_by_ingest"
  /** A person fetches and sends it, once a year. */
  | "sent_by_hand"
  /** A public fact, read again when it is due. */
  | "public_data"
  /** It is filed and nothing reads it. */
  | "filed_only"
  /** It only answers what another document leaves open. */
  | "read_beside_others"
  /** None was kept, and a person may have none. */
  | "not_everyone_has_it";

type ReplayStep =
  /** The product's command as it is. A mail command reads the captured mails (`stepPreload.ts`). */
  | { how: "run"; args?: readonly string[] }
  /** It only fetches: its documents are staged already, and it answers how many. */
  | { how: "staged" }
  /**
   * Its command sends what earlier reads kept (`--stored`) and signs in nowhere; left out when none is there.
   * `sameAs`: another kind of document (`DOCUMENT_RULES`) that states the same, so that none of its own is no gap.
   */
  | { how: "stored"; sameAs?: string }
  /** It has nothing of its own to send: an accepted gap, or its documents are another reader's (`sameAs`, a `DOCUMENT_RULES` kind). */
  | { how: "none"; why: string; accepted: AcceptedGap }
  | { how: "none"; why: string; sameAs: string };

const RUN = { how: "run" } as const;
const STAGED = { how: "staged" } as const;
const STORED = { how: "stored" } as const;
const none = (accepted: AcceptedGap, why: string) => ({ how: "none", accepted, why }) as const;
const same = (sameAs: string, why: string) => ({ how: "none", sameAs, why }) as const;

/** Every atom of the polls: a new one does not compile until it says how a replay answers it. */
export const REPLAY_STEPS: Record<AtomKey, ReplayStep> = {
  santanderDocs: STAGED,
  liderStatements: STAGED,
  liderBoletas: STAGED,
  fintualDocs: STAGED,
  fintualCertificadoMail: same("fintual-transactions-certificate", "the CSV it installs is captured where it was installed"),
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
  fintualCertificado: RUN,
  racionalEmails: RUN,
  fintualAcciones: RUN,
  dj1929Waiting: RUN,
  budaHistory: RUN,
  racionalMovements: RUN,
  afcMailedCartolas: RUN,
  holidayCalendars: RUN,
  marketSessions: RUN,
  parsePayslips: RUN,
  previredIndicators: { how: "run", args: ["--no-fetch"] },
  importPayslips: RUN,
  santanderStatements: RUN,

  afc: STORED,
  afpUno: STORED,
  budaApi: { how: "stored", sameAs: "exchange-history" },
  metlifeRead: STORED,
  fintualGoals: STORED,
  fintualPositions: STORED,
  fintualWallet: STORED,
  fintualCatalog: STORED,

  trackShipments: none("only_in_database", "a carrier's reading is only in the database"),
  santanderPromos: none("no_figure_of_the_person", "the bank's promotions page is not kept"),
  secIssuers: none("only_in_database", "the SEC's records are only in the database"),
  dbBackupMail: none("no_backup_made", "a replay makes no backup"),
  cfraserBackup: none("no_backup_made", "a replay makes no backup"),
  bukPayslips: same("payslip", "the portal's payslips are staged with the mailed ones"),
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
    const reason = `document replay: ${why}`;
    real.skip(label, reason);
    return { ok: true, code: 0, timedOut: false, result: {}, record: runStepRecord(label, true, 0, {}), skipped: reason };
  };
  return {
    steps: real.steps,
    note: (m) => real.note(m),
    skip: (label, reason, source) => real.skip(label, reason, source),
    async step(label, command) {
      const { key, step } = replayStepOf(command.script);
      if (step.how === "none") return left(label, step.why);
      if (step.how === "run") return real.step(label, { ...command, args: [...command.args, ...(step.args ?? [])] });
      if (step.how === "stored") {
        return holdsDocumentOf(key!, cfraser) ? real.step(label, { ...command, args: [...command.args, "--stored"] }) : left(label, "no reading of the site was kept");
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

/**
 * The mails that carry a mortgage lender's prepayment simulations, by lender: each entry is a sender,
 * the subjects its documents come under, and the reader of their PDFs. A new lender is an entry here
 * (and its id in `mortgageLenders.ts`).
 */
import type { MortgagePrepaymentSimulationPayload } from "nw-tracker-contracts";
import type { ArchivedMail } from "../email/mailFetcher.js";
import type { MailStreamSpec } from "../email/mailCursor.js";
import { decodeMetlifePrepaymentSimulation } from "../metlife/prepaymentSimulation.js";
import type { AutomaticLenderId } from "../mortgageLenders.js";

export type PrepaymentSimulationSource = {
  lender: AutomaticLenderId;
  from: string;
  /** The stream's name under `mortgage-simulations/`. */
  slug: string;
  wantSubject: (subject: string) => boolean;
  /** One PDF's figures; null for another document. */
  decode: (pdfText: string) => MortgagePrepaymentSimulationPayload | null;
};

/** MetLife answers a request by hand («RE: prepago») or closes it with a form mail; its other mails are not read. */
const metlifeSubject = (subject: string): boolean => /prepago|cierre requerimiento/i.test(subject);

export const PREPAYMENT_SIMULATION_SOURCES: readonly PrepaymentSimulationSource[] = [
  { lender: "metlife", from: "serviciomh@metlife.cl", slug: "metlife-service", wantSubject: metlifeSubject, decode: decodeMetlifePrepaymentSimulation },
  { lender: "metlife", from: "no-reply@metlife.cl", slug: "metlife-notices", wantSubject: metlifeSubject, decode: decodeMetlifePrepaymentSimulation },
];

export function prepaymentSimulationStreamSpec(s: PrepaymentSimulationSource, bootstrapDays: number): MailStreamSpec {
  return {
    from: s.from,
    label: `${s.slug} prepayment simulations`,
    wantSubject: s.wantSubject,
    pdfAttachment: (filename) => /\.pdf\s*$/i.test(filename),
    dir: "mortgage-simulation-mails",
    stream: `mortgage-simulations/${s.slug}`,
    bootstrapDays,
  };
}

/** One simulation of a mail. `ref`: its message id, numbered from the second on (a file's name may be the client's). */
export type MailedSimulation = { ref: string; payload: MortgagePrepaymentSimulationPayload };

/** Every simulation a mail carries; null when it carries none. */
export function simulationsOfMail(mail: Pick<ArchivedMail, "message_id" | "attachments">, source: PrepaymentSimulationSource): MailedSimulation[] | null {
  const payloads = (mail.attachments ?? []).flatMap((a) => source.decode(a.text) ?? []);
  return payloads.length === 0 ? null : payloads.map((payload, i) => ({ ref: i === 0 ? mail.message_id : `${mail.message_id}#${i + 1}`, payload }));
}

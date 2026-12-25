/**
 * The mortgage lenders the code reads by itself: the receipts and prepayment simulations they
 * mail, and their portal. A loan at any other lender is kept by hand in the app (its property and
 * loan added there, its cuotas tied to the bank's lines by the loan's own matcher). The setup
 * wizard builds its list from here, `setup.json` names one of these ids, and the runner's skip of
 * a lender's mails asks by id. A leaf.
 *
 * A lender's id is its sign-in source and the name of its `cfraser/<id>-fetch.json`.
 */
import type { SourceId } from "nw-tracker-contracts";
import type { BankName } from "./bankName.js";

type AutomaticLender = {
  id: BankName & SourceId;
  name: string;
  /** What is read from it, in the wizard's words. */
  about: readonly string[];
  /** What the portal's password is called. */
  password: string;
};

export const AUTOMATIC_LENDERS = [
  {
    id: "metlife",
    name: "MetLife",
    about: [
      "MetLife Hipotecario: the payment receipts and prepayment simulations it mails are read with your",
      "mail, and each payment is found by itself on the card or account that made it. Signing in to its",
      "portal adds the mortgage's balance and the detail of the last payments. It signs in with your RUT,",
      "and the portal mails a sign-in code each time, which the tracker reads from your inbox.",
    ],
    password: "MetLife portal password (clave)",
  },
] as const satisfies readonly AutomaticLender[];

export type AutomaticLenderId = (typeof AUTOMATIC_LENDERS)[number]["id"];

export const AUTOMATIC_LENDER_IDS = AUTOMATIC_LENDERS.map((lender) => lender.id) as [AutomaticLenderId, ...AutomaticLenderId[]];

export function automaticLender(id: AutomaticLenderId): (typeof AUTOMATIC_LENDERS)[number] {
  const lender = AUTOMATIC_LENDERS.find((l) => l.id === id);
  if (!lender) throw new Error(`no automatic mortgage lender ${JSON.stringify(id)}`);
  return lender;
}

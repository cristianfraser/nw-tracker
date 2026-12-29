/**
 * The pension fund managers (AFP) whose certificates are known: how each prints itself and what its movement codes
 * mean. One not listed is refused by its printed name. No manager publishes its codes: these are the ones seen on
 * real certificates, so a manager without a sample has none (`movement_codes: null`), and its movements
 * certificate is refused until there is one.
 */
export type PensionMovementCodes = {
  contribution: string;
  /** A contribution the unemployment insurance paid. */
  insurance: string;
  /** The whole balance reaching this manager from another, and leaving it for another. */
  arrival: string;
  departure: string;
  withdrawals: readonly string[];
  /** The debit and credit a withdrawal is set aside with: they cancel. */
  withdrawal_provisions: readonly string[];
  /** Commissions and their reversals, returns, rezagos: movements within one fund. */
  others: readonly string[];
};

export type PensionIssuer = {
  /** As the Superintendencia names it, in lowercase (`pensionManagerSchema`). */
  manager: string;
  /** For a message to a person. */
  name: string;
  /** Its name as its certificates print it, before «certifica». */
  printed: string;
  /** What the certificate's number is printed after. */
  folio_label: string;
  movement_codes: PensionMovementCodes | null;
};

const UNO = {
  manager: "uno",
  name: "AFP UNO",
  printed: "AFP UNO",
  folio_label: "Folio de Certificación Nº",
  movement_codes: {
    contribution: "110101",
    insurance: "111138",
    arrival: "110710",
    departure: "120700",
    withdrawals: ["122774", "122974", "122874"],
    withdrawal_provisions: ["112777", "122776", "112877", "122876", "112977", "122976"],
    others: [
      "110194", "110250", "110350", "110351", "110460", "110850", "110974", "111200", "111201", "111274", "111275", "111290", "111291", "111415",
      "120481", "120506", "120524", "120806", "120976",
    ],
  },
} as const satisfies PensionIssuer;

const MODELO = {
  manager: "modelo",
  name: "AFP Modelo",
  printed: "A.F.P. Modelo S.A.",
  folio_label: "Folio Nº",
  movement_codes: null,
} as const satisfies PensionIssuer;

export const PENSION_ISSUERS: readonly PensionIssuer[] = [UNO, MODELO];

/** The only codes known so far; every manager's rows on an AFP UNO certificate carry them. */
export const UNO_MOVEMENT_CODES: PensionMovementCodes = UNO.movement_codes;

export const pensionIssuerOf = (manager: string): PensionIssuer | undefined => PENSION_ISSUERS.find((i) => i.manager === manager);

export const knownMovementCodes = (c: PensionMovementCodes): ReadonlySet<string> =>
  new Set([c.contribution, c.insurance, c.arrival, c.departure, ...c.withdrawals, ...c.withdrawal_provisions, ...c.others]);

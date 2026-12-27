/**
 * What a bank line says of the account at the other end of a transfer: it names that account, it names
 * someone else, or it says nothing. The one reading for the pairs the mirrors panel offers
 * (`movementMirrorPairs.ts`) and the ones that convert by themselves (`automaticMirrorSettle.ts`).
 *
 * In this order: the bank prints the line as the client's own traspaso, the line prints a RUT
 * (`bankCounterpart.ts`), its transfer mail names who the money went to (`bankTransferNotices.ts`). A mail
 * is paired by amount and day, so it may sit on the wrong line: it never overrides the bank's print, and it says nothing
 * of a pair unless it can only be that line's (`NoticeCounterpart.certain`), neither that the two are one nor that they are not.
 *
 * An account is named by its own number, or by the RUT of the institution that holds it, which all of that
 * institution's accounts share. The owner's RUT names no account, not even when only one could be meant: it rules out an
 * institution's, whose lines print the institution's own RUT. Money sent to a number no account carries went to an
 * account the app does not hold.
 *
 * A RUT that is neither side's is someone else's, with two exceptions that say nothing: while the owner's is unknown
 * (`ownerRut.ts`), any but a person's the vendor catalog names, and a company's against an account at an institution, since a broker may be paid
 * through a processor and pay from another company (`brokerBankLines.ts`).
 */
import { normalizeAccountNumber, normalizeRut, rutDigitsWithoutVerifier } from "nw-tracker-contracts/formats/identifiers";
import { UNEMPLOYMENT_FUND_KIND } from "./accountProfile.js";
import { CARTOLA_CHECKING_KIND_SLUGS } from "./accountRoles.js";
import { printedCounterpart } from "./bankCounterpart.js";
import { isBankListedRow, bankRowText } from "./bankRowFacts.js";
import { noticeCounterpartsByMovementSide, type NoticeCounterpart } from "./bankTransferNotices.js";
import { brokerByAccount, brokerPrintedIn } from "./brokerBankLines.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { isCheckingOwnTraspasoInflow, isCheckingOwnTraspasoOutflow } from "./checkingDescriptionPredicates.js";
import { db } from "./db.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { ownerRuts } from "./ownerRut.js";
import { loadVendorCatalog } from "./vendorCatalog.js";

/** One side of a possible transfer. */
export type CounterpartLeg = {
  /** The movement its mail is paired with: the row, or the transfer it already became. */
  movement_id: number;
  account_id: number;
  side: "out" | "in";
  /** The bank's text for the line; null when no bank document lists it. */
  printed: string | null;
};

export type CounterpartVerdict = "names" | "someone_else" | "silent";

/** Chilean companies' RUTs start here; a person's is below. */
const COMPANY_RUT_FROM = 50_000_000;

type Party = { own_traspaso: true } | { own_traspaso: false; rut: string | null; number: string | null; broker: BrokerSlug | null; unsure?: true };
const SILENT: Party = { own_traspaso: false, rut: null, number: null, broker: null };

/** The bank's text for a movement: its listing's, or the one that confirmed a row written from a mail. */
export function bankPrintedText(movementId: number): string | null {
  if (isBankListedRow(movementId)) return bankRowText(movementId).description;
  const confirmed = db.prepare(`SELECT bank_description FROM transfer_notice_movements WHERE movement_id = ? AND confirmed_on IS NOT NULL`).get(movementId) as
    | { bank_description: string | null }
    | undefined;
  return confirmed?.bank_description ?? null;
}

export type CounterpartReader = {
  /** What the two lines together say of being one transfer. */
  verdict: (out: CounterpartLeg, inn: CounterpartLeg) => CounterpartVerdict;
  /** What a line says of its other end, as text that is equal for lines that say the same. */
  statedBy: (leg: CounterpartLeg) => string;
  /** Whether a broker or another institution known by its RUT holds the account, rather than a bank by its number. */
  atInstitution: (accountId: number) => boolean;
  /**
   * What a line says of its other end being the owner's: the accounts it may be, or null when it does not say so. An
   * empty list is an own account the app does not hold. A line that names a broker is `brokerNamedLines.ts`'s.
   */
  ownAccountNamed: (leg: CounterpartLeg) => number[] | null;
  /** Whether one bank holds both accounts. */
  sameBank: (a: number, b: number) => boolean;
};

export function counterpartReader(kindSlugFor: (accountId: number) => string | null): CounterpartReader {
  const mails = noticeCounterpartsByMovementSide();
  const owner = ownerRuts();
  const otherPerson = otherPersonTest(owner);
  const brokers = brokerByAccount();
  const brokerOfRut = new Map(
    (db.prepare(`SELECT broker, value FROM broker_bank_identities WHERE kind = 'rut'`).all() as { broker: BrokerSlug; value: string }[]).map((r) => [r.value, r.broker])
  );
  const fundRuts = new Set(db.prepare(`SELECT rut FROM unemployment_fund_bank_identities`).pluck().all() as string[]);
  const issuers = new Map<number, string>();
  const byNumber = new Map<string, Set<number>>();
  const byRut = new Map<string, Set<number>>();
  const numbered = new Set<number>();
  const add = (map: Map<string, Set<number>>, key: string, accountId: number) => void (map.get(key) ?? map.set(key, new Set()).get(key)!).add(accountId);
  for (const r of db.prepare(`SELECT account_id, issuer, number FROM bank_account_numbers`).all() as { account_id: number; issuer: string; number: string }[]) {
    issuers.set(r.account_id, r.issuer);
    numbered.add(r.account_id);
    add(byNumber, normalizeAccountNumber(r.number), r.account_id);
  }
  for (const r of db.prepare(`SELECT account_id, rut, account_number FROM transfer_counterparty_accounts`).all() as {
    account_id: number;
    rut: string | null;
    account_number: string | null;
  }[]) {
    if (r.rut != null) {
      if (!owner?.has(normalizeRut(r.rut))) add(byRut, normalizeRut(r.rut), r.account_id);
    } else {
      numbered.add(r.account_id);
      add(byNumber, normalizeAccountNumber(r.account_number), r.account_id);
    }
  }
  const atInstitution = new Set([...brokers.keys(), ...[...byRut.values()].flatMap((ids) => [...ids])]);
  const isCartolaChecking = (accountId: number) => CARTOLA_CHECKING_KIND_SLUGS.has(kindSlugFor(accountId) ?? "");
  const checkingAccounts = listMovementBalanceCashAccountIds();
  const isMonthPrecision = (accountId: number) => MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(kindSlugFor(accountId) ?? "");
  const sameBank = (a: number, b: number) => issuers.has(a) && issuers.get(a) === issuers.get(b);

  const parties = new Map<string, Party>();
  const partyOf = (leg: CounterpartLeg): Party => {
    const key = `${leg.movement_id}|${leg.account_id}`;
    let party = parties.get(key);
    if (party == null) parties.set(key, (party = readParty(leg, mails.get(key))));
    return party;
  };
  const readParty = (leg: CounterpartLeg, mail: NoticeCounterpart | undefined): Party => {
    if (leg.printed != null) {
      if (leg.side === "out" ? isCheckingOwnTraspasoOutflow(leg.printed) : isCheckingOwnTraspasoInflow(leg.printed)) return { own_traspaso: true };
      const rut = printedCounterpart(leg.printed)?.rut ?? null;
      const broker = brokerPrintedIn(leg.printed);
      // The mail of a line that prints the same RUT adds the account number.
      if (rut != null || broker != null) return { own_traspaso: false, rut, broker, number: mail != null && mail.certain && mail.rut === rut ? mail.account_number : null };
    }
    if (mail == null) return SILENT;
    return { own_traspaso: false, rut: mail.rut, number: mail.account_number, broker: mail.rut == null ? null : (brokerOfRut.get(mail.rut) ?? null), ...(mail.certain ? {} : { unsure: true as const }) };
  };

  /** What `leg` says of `other` being its other end. */
  const says = (leg: CounterpartLeg, other: number): CounterpartVerdict => {
    const party = partyOf(leg);
    // Which of the bank's own accounts it is, `ownTraspasoEvidence.ts` reads.
    if (party.own_traspaso) return sameBank(leg.account_id, other) && isCartolaChecking(other) ? "silent" : "someone_else";
    if (party.unsure) return "silent";
    const holders = party.number == null ? undefined : byNumber.get(party.number);
    if (holders != null) return holders.has(other) ? "names" : "someone_else";
    if (party.broker != null) {
      const broker = brokers.get(other);
      if (broker != null) return broker === party.broker ? "names" : "someone_else";
    }
    if (party.rut == null) return "silent";
    const { rut } = party;
    if (byRut.get(rut)?.has(other)) return "names";
    if (owner?.has(rut)) {
      if (atInstitution.has(other)) return "someone_else";
      return party.number != null && numbered.has(other) ? "someone_else" : "silent";
    }
    if (fundRuts.has(rut) && kindSlugFor(other) === UNEMPLOYMENT_FUND_KIND) return "silent";
    if (owner == null) return otherPerson(rut) ? "someone_else" : "silent";
    const known = byRut.has(rut) || party.broker != null;
    if (known && atInstitution.has(other)) return "someone_else";
    if (numbered.has(other) || isCartolaChecking(other) || isMonthPrecision(other)) return "someone_else";
    return otherPerson(rut) ? "someone_else" : "silent";
  };

  const otherChecking = (leg: CounterpartLeg, of: (accountId: number) => boolean) =>
    checkingAccounts.filter((id) => id !== leg.account_id && isCartolaChecking(id) && of(id));
  const ownAccountNamed = (leg: CounterpartLeg): number[] | null => {
    const party = partyOf(leg);
    if (party.own_traspaso) {
      // With no other account at the bank, what the line says is a move the app was never told the other side of.
      const others = otherChecking(leg, (id) => sameBank(leg.account_id, id));
      return others.length > 0 ? others : null;
    }
    if (party.broker != null) return null;
    const holders = party.number == null ? undefined : byNumber.get(party.number);
    if (holders != null) return [...holders].filter((id) => id !== leg.account_id);
    if (party.rut == null || owner?.has(party.rut) !== true) return null;
    return party.number != null ? [] : otherChecking(leg, () => true);
  };

  return {
    ownAccountNamed,
    atInstitution: (accountId) => atInstitution.has(accountId),
    sameBank,
    statedBy: (leg) => JSON.stringify(partyOf(leg)),
    verdict: (out, inn) => {
      const both = [says(out, inn.account_id), says(inn, out.account_id)];
      return both.includes("someone_else") ? "someone_else" : both.includes("names") ? "names" : "silent";
    },
  };
}

/**
 * Whether a printed RUT is a person's who is not the owner. A company's says nothing (a broker may pay through
 * another), and neither does one an account of the app goes by. While the owner's is unknown, only a person the vendor
 * catalog names is known to be somebody else.
 */
function otherPersonTest(owner: ReadonlySet<string> | null): (rut: string) => boolean {
  const contacts = loadVendorCatalog();
  const own = new Set((db.prepare(`SELECT rut FROM transfer_counterparty_accounts WHERE rut IS NOT NULL`).pluck().all() as string[]).map(normalizeRut));
  return (printed) => {
    const rut = normalizeRut(printed);
    if (own.has(rut) || Number(rutDigitsWithoutVerifier(rut)) >= COMPANY_RUT_FROM) return false;
    return owner != null ? !owner.has(rut) : contacts.lookupRut(rut) != null;
  };
}

/**
 * The bank credits another person sent: a gift, a debt paid, a rent. No search by amount and day may take one for the
 * owner's own money.
 */
export function creditsOfOtherPeople(): ReadonlySet<number> {
  const otherPerson = otherPersonTest(ownerRuts());
  const rows = db.prepare(`SELECT movement_id, rut FROM bank_row_counterparts WHERE rut IS NOT NULL`).all() as { movement_id: number; rut: string }[];
  return new Set(rows.filter((r) => otherPerson(r.rut)).map((r) => r.movement_id));
}

/** Whether a line names a person who is not the owner, by the RUT it prints. */
export function printsAnotherPerson(): (description: string) => boolean {
  const otherPerson = otherPersonTest(ownerRuts());
  return (description) => {
    const rut = printedCounterpart(description)?.rut;
    return rut != null && otherPerson(rut);
  };
}

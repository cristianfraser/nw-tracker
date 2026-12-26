/**
 * Fintual's whole dollar-wallet list (`broker.movements` broker `fintual` with `wallet_balance`),
 * read when the wallet's stated balance differs from the Fintual USD ledger (`brokerBalances.ts`):
 * each listed movement is paired with the ledger row that stands for it, and what the mails never
 * booked is booked from the list, in the shapes the mail planner writes, so a mail that arrives
 * later finds the row on file (`markFintualDuplicates`).
 *
 * Pairing is one to one across the whole list (`claimLedgerRows`), nearest day first, by the legs
 * and the dollars (a dollar purchase by both its dollars and its pesos), within the broker's
 * settlement window (`BROKER_SETTLEMENT_WINDOW_DAYS`); a withdrawal pairs with the transfer that
 * left the wallet for its net, plus the `cash_fee` of the rest, up to {@link WITHDRAWAL_WIRE_DAYS}
 * later (the wire's value day).
 *
 * What may be written:
 * - only interest, dividends, dollar purchases, buys and sells — a withdrawal is booked from the
 *   wire mails (`incomingWires.ts`), which know the destination and the fee; one not booked yet is
 *   `open` while Fintual's request mail is on file unbooked, else a problem;
 * - only movements Fintual dated after the last read whose balance agreed with the ledger: a gap
 *   older than that is a problem for a person (the ledger agreed with it once, so it is something
 *   else), and with no agreeing read on file nothing is written;
 * - with the shares Fintual stated beside the list (`holdings`), a buy, sell or dividend of a symbol
 *   the cash gate holds back is written when Fintual dated it after the earlier of the last agreeing
 *   cash read and the last agreeing shares read of that symbol (a dividend and its reinvestment net
 *   to zero dollars, so cash kept agreeing while the shares did not). Those writes are kept only
 *   when the symbol's units at Fintual then equal the shares stated (a symbol Fintual does not list
 *   holds none); otherwise that symbol's relaxed writes roll back, a savepoint each, and are
 *   reported. A symbol whose relaxed movements hold no buy or sell is not relaxed: a dividend alone
 *   moves no shares, so the proof would say nothing about it.
 *
 * Ledger rows of the wallet no listed movement stands for are reported (`ledger_only`) as problems:
 * in the app, not at Fintual. A paired buy or sell whose shares differ from the fill's by more than
 * `HOLDING_SHARES_EPS` is a problem too (pairing is by dollars).
 *
 * The one thing restated on a row on file is a buy's shares ({@link roundedFillOf}): Fintual's older
 * mails print them to {@link MAIL_SHARE_DECIMALS} decimals and the list states the whole fill. The
 * row keeps its id, day and dollars, so its tax lot is the same purchase with its exact shares.
 *
 * Applying a list stamps the latest dollar-cash and holdings differences as compared
 * (`stampBrokerListCompared`), so the feeder reads the list again only for a new difference,
 * or when the compare no longer answers for the old one (`brokerListCompareStands`).
 */
import { minorAmountSql } from "./moneySql.js";
import { roundToMinorIn } from "./displayUnits.js";
import type { BrokerMovement, BrokerMovementsApplyDetails, BrokerMovementsPayload } from "nw-tracker-contracts";
import { daysBetweenIso, type CashCheckedBroker } from "nw-tracker-contracts";
import { db } from "./db.js";
import { insertMovement, setMovementUnits, type MovementInsert } from "./movementWrites.js";
import { settlePositionOpening } from "./positionOpeningHoldings.js";
import { BROKER_SETTLEMENT_WINDOW_DAYS, fintualClpBalanceAccountId, fintualUsdAccountId } from "./brokerAdapter.js";
import { accountsWithEquityTicker, accountsWithEquityTickerAtBroker, equityTickerForAccount } from "./accountEquityTicker.js";
import { SAVINGS_EARNINGS_FLOW_KIND } from "./cashAccountInterest.js";
import { claimLedgerRows, type LedgerCandidate } from "./matching/ledgerClaims.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { signedNativeDeltaForAccountMovement } from "./movementTransfer.js";
import { HOLDING_SHARES_EPS, stampBrokerListCompared, stockUnitsAtBroker } from "./brokerHoldings.js";
import { bookedTradeUnits, recordBrokerListCompare, type BrokerListProblem, type BrokerListedMovement } from "./conditionTriage/brokerListCompares.js";
import { chileWallClockAt } from "./chileDate.js";

/** A withdrawal's wire lands on its value day, a few business days after Fintual executes it. */
const WITHDRAWAL_WIRE_DAYS = 10;

/** The decimals Fintual's older buy mails round the shares to. */
const MAIL_SHARE_DECIMALS = 4;
const MAIL_SHARE_SCALE = 10 ** MAIL_SHARE_DECIMALS;

/**
 * The fill's exact shares when `booked` is that fill as a mail rounds it, else null (pure): booked
 * at the mail's decimals, the fill rounding to the same count, and the fill stating more.
 */
export function roundedFillOf(booked: number, fill: number): number | null {
  const count = Math.round(booked * MAIL_SHARE_SCALE);
  if (count / MAIL_SHARE_SCALE !== booked || Math.round(fill * MAIL_SHARE_SCALE) !== count) return null;
  return fill === booked ? null : fill;
}

type LedgerRow = {
  id: number;
  occurred_on: string;
  account_id: number | null;
  from_account_id: number | null;
  to_account_id: number | null;
  amount: number;
  currency: string;
  counter_amount: number | null;
  counter_currency: string | null;
  flow_kind: string | null;
  units_delta: number | null;
  counter_units_delta: number | null;
};

type Row = BrokerMovementsApplyDetails["movements"][number];

const cents = (usd: number): number => roundToMinorIn(usd, "usd"); // convention-ok: the broker's dollar wallet and wires are dollars by source

/** The dollars a ledger row moves on the wallet, signed: + into it, − out of it (the balance reader's rule). */
function walletDollars(r: LedgerRow, walletId: number): number {
  return signedNativeDeltaForAccountMovement(r, walletId, "usd");
}

function withinDays(listDay: string, ledgerDay: string, before: number, after: number): number | null {
  const d = daysBetweenIso(listDay, ledgerDay);
  return d >= -before && d <= after ? Math.abs(d) : null;
}

/**
 * The accounts a listed movement is booked between: the broker's dollar wallet, its peso balance
 * (Fintual's; null for a broker with none), the symbol's stock account. `broker` names the list in
 * the row's note.
 */
export type ListedAccounts = { broker: CashCheckedBroker; wallet: number; pesoBalance: number | null; stock: number | null };

/** The provenance tag a row booked from a broker's movement list carries in its note. */
const LIST_NOTE_SOURCE: Record<CashCheckedBroker, string> = {
  fintual: "fintual-wallet",
  racional: "racional-list",
  ibkr: "ibkr-list",
};

/**
 * The ledger row a movement of a broker's dollar list is booked as, in the shapes Fintual's mail
 * planner writes (pure): interest a single-leg `savings_earnings` on the wallet; a dollar purchase
 * the pesos → dollars `fx_exchange`; a dividend, buy or sell a transfer between the wallet and the
 * stock account, with the fill's shares on a trade. The note carries the list's title and id.
 * Fintual's wallet list writes and the condition triage's `broker.listed_missing` rule build the row
 * here, so a fix is the row the list would have written.
 */
export function listedMovementInsert(
  m: Pick<BrokerMovement, "movement_id" | "ticker" | "occurred_on" | "amount" | "title"> & {
    /** A list kind (`BrokerMovement["kind"]`, or the same text as a compare stored it). */
    kind: string;
    units: string | number | null;
    counter?: { amount: number; currency: string } | null;
  },
  accounts: ListedAccounts
): MovementInsert {
  const { broker, wallet, pesoBalance, stock } = accounts;
  const note = `${m.title} — import:${LIST_NOTE_SOURCE[broker]}|${m.movement_id}`.slice(0, 300);
  switch (m.kind) {
    case "interest":
      return { accountId: wallet, amount: m.amount, currency: "usd", occurredOn: m.occurred_on, note, flowKind: SAVINGS_EARNINGS_FLOW_KIND }; // convention-ok: the wallet is the broker's dollar account
    case "deposit": {
      if (m.counter == null) throw new Error(`${broker} list movement ${m.movement_id}: a dollar purchase without its pesos`);
      if (pesoBalance == null) throw new Error(`${broker} list movement ${m.movement_id}: a dollar purchase with no peso balance account`);
      return {
        fromAccountId: pesoBalance,
        toAccountId: wallet,
        amount: m.counter.amount,
        currency: m.counter.currency,
        counterAmount: m.amount,
        counterCurrency: "usd", // convention-ok: the wallet is the broker's dollar account
        occurredOn: m.occurred_on,
        note,
        flowKind: "fx_exchange",
      };
    }
    case "dividend":
    case "buy":
    case "sell": {
      if (stock == null) throw new Error(`${broker} list movement ${m.movement_id}: ${m.kind} of ${m.ticker} with no stock account`);
      const into = m.kind === "buy";
      return {
        fromAccountId: into ? wallet : stock,
        toAccountId: into ? stock : wallet,
        amount: m.amount,
        currency: "usd", // convention-ok: the wallet is the broker's dollar account
        occurredOn: m.occurred_on,
        note,
        unitsDelta: m.kind === "dividend" ? null : m.units,
        flowKind: m.kind === "dividend" ? "dividend_payout" : into ? "stock_buy" : "stock_sell",
      };
    }
    default:
      throw new Error(`${broker} list movement ${m.movement_id}: kind ${m.kind} is not booked from the list`);
  }
}

export function applyFintualWalletList(payload: BrokerMovementsPayload): BrokerMovementsApplyDetails {
  if (payload.wallet_balance == null) throw new Error("applyFintualWalletList: a list without its wallet balance");
  const wallet = fintualUsdAccountId();
  const pesoBalance = fintualClpBalanceAccountId();
  const problems: string[] = [];
  /** The same problems, structured, kept as the condition triage's evidence (`broker_list_compares`). */
  const structured: BrokerListProblem[] = [];
  const movements = payload.movements;
  const listed = (m: (typeof movements)[number]): BrokerListedMovement => ({
    list_id: String(m.movement_id),
    occurred_on: m.occurred_on,
    occurred_at: m.occurred_at,
    kind: m.kind,
    ticker: m.ticker ?? null,
    amount: m.amount,
    currency: m.currency,
    units: m.units == null ? null : Number(m.units),
    counter_amount: m.counter?.amount ?? null,
    counter_currency: m.counter?.currency ?? null,
    title: m.title,
  });
  const problem = (text: string, p: Omit<BrokerListProblem, "booked_units" | "gate" | "movement_id" | "listed"> & Partial<BrokerListProblem>): void => {
    problems.push(text);
    structured.push({ movement_id: null, listed: null, booked_units: null, gate: null, ...p });
  };

  const ledger = db
    .prepare(
      `SELECT id, occurred_on, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency,
              ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, flow_kind, units_delta, counter_units_delta
       FROM movements WHERE (account_id = ? OR from_account_id = ? OR to_account_id = ?)
         AND COALESCE(flow_kind, '') <> '${FLOW_KIND_OPENING_BALANCE}'
       ORDER BY occurred_on, id`
    )
    .all(wallet, wallet, wallet) as LedgerRow[];
  const lastAgreeing = db
    .prepare(
      `SELECT read_at FROM broker_balance_reads
       WHERE account_id = ? AND currency = 'usd' AND status = 'ok' ORDER BY id DESC LIMIT 1`
    )
    .get(wallet) as { read_at: string } | undefined;
  const writableAfterMs = lastAgreeing ? Date.parse(lastAgreeing.read_at) : null;

  // The shares gate: per symbol, the earlier of the last agreeing cash and shares reads.
  const statedShares = payload.holdings == null ? null : new Map(payload.holdings.map((h) => [h.symbol, Number(h.shares)]));
  const lastAgreeingShares = db.prepare(
    `SELECT read_at FROM broker_holding_reads WHERE broker = 'fintual' AND symbol = ? AND status = 'ok' ORDER BY id DESC LIMIT 1`
  );
  const relaxedAfterMs = (ticker: string): number | null => {
    if (statedShares == null || writableAfterMs == null) return null;
    const ok = lastAgreeingShares.get(ticker) as { read_at: string } | undefined;
    return ok == null ? null : Math.min(writableAfterMs, Date.parse(ok.read_at));
  };

  const holders = new Map<string, number[]>();
  const holdersOf = (ticker: string): number[] => {
    let ids = holders.get(ticker);
    if (!ids) holders.set(ticker, (ids = accountsWithEquityTicker(ticker)));
    return ids;
  };
  const isStock = (id: number | null): boolean => id != null && equityTickerForAccount(id) != null;

  const candidatesOf = (m: BrokerMovement): LedgerCandidate[] => {
    const out: LedgerCandidate[] = [];
    for (const r of ledger) {
      let distance: number | null = null;
      const dollars = walletDollars(r, wallet);
      switch (m.kind) {
        case "interest":
          if (r.account_id === wallet && r.flow_kind === SAVINGS_EARNINGS_FLOW_KIND && cents(dollars) === cents(m.amount)) {
            distance = withinDays(m.occurred_on, r.occurred_on, BROKER_SETTLEMENT_WINDOW_DAYS, BROKER_SETTLEMENT_WINDOW_DAYS);
          }
          break;
        case "dividend":
        case "sell":
          if (r.to_account_id === wallet && r.from_account_id != null && holdersOf(m.ticker ?? "").includes(r.from_account_id) && cents(dollars) === cents(m.amount)) {
            distance = withinDays(m.occurred_on, r.occurred_on, BROKER_SETTLEMENT_WINDOW_DAYS, BROKER_SETTLEMENT_WINDOW_DAYS);
          }
          break;
        case "buy":
          if (r.from_account_id === wallet && r.to_account_id != null && holdersOf(m.ticker ?? "").includes(r.to_account_id) && cents(-dollars) === cents(m.amount)) {
            distance = withinDays(m.occurred_on, r.occurred_on, BROKER_SETTLEMENT_WINDOW_DAYS, BROKER_SETTLEMENT_WINDOW_DAYS);
          }
          break;
        case "deposit":
          if (
            r.to_account_id === wallet &&
            r.counter_currency === "usd" && // convention-ok: the Fintual wallet is the broker's dollar account
            r.currency === m.counter?.currency &&
            cents(r.counter_amount ?? 0) === cents(m.amount) &&
            Math.round(r.amount) === Math.round(m.counter.amount)
          ) {
            distance = withinDays(m.occurred_on, r.occurred_on, BROKER_SETTLEMENT_WINDOW_DAYS, BROKER_SETTLEMENT_WINDOW_DAYS);
          }
          break;
        case "withdrawal":
          // The net leaves for a bank account; the fee is a `cash_fee` row of its own, paired below.
          if (r.from_account_id === wallet && !isStock(r.to_account_id) && r.to_account_id !== pesoBalance && cents(-dollars) <= cents(m.amount)) {
            distance = withinDays(m.occurred_on, r.occurred_on, 0, WITHDRAWAL_WIRE_DAYS);
          }
          break;
        default:
          throw new Error(`Fintual wallet movement ${m.movement_id}: kind ${m.kind}`);
      }
      if (distance != null) out.push({ id: r.id, distance });
    }
    return out;
  };

  const candidates = movements.map(candidatesOf);
  const claimed = claimLedgerRows(candidates);
  const taken = new Set<number>(claimed.filter((id): id is number => id != null));
  const byId = new Map(ledger.map((r) => [r.id, r]));

  // A withdrawal whose transfer is short of the gross needs the fee row for the rest.
  const feeOf = new Map<number, number>();
  movements.forEach((m, i) => {
    const id = claimed[i];
    if (m.kind !== "withdrawal" || id == null) return;
    const transfer = byId.get(id)!;
    const rest = cents(m.amount) - cents(-walletDollars(transfer, wallet));
    if (rest === 0) return;
    const fee = ledger.find(
      (r) =>
        !taken.has(r.id) &&
        r.account_id === wallet &&
        r.flow_kind === "cash_fee" &&
        cents(-walletDollars(r, wallet)) === rest &&
        withinDays(m.occurred_on, r.occurred_on, 0, WITHDRAWAL_WIRE_DAYS) != null
    );
    if (fee) {
      taken.add(fee.id);
      feeOf.set(i, fee.id);
    } else {
      taken.delete(id);
      claimed[i] = null;
    }
  });

  const openRequests = db
    .prepare(
      `SELECT r.gross_amount FROM broker_withdrawal_requests r
       LEFT JOIN incoming_wire_bookings b ON b.request_message_id = r.message_id
       WHERE r.broker = 'fintual' AND r.currency = 'usd' AND b.request_message_id IS NULL`
    )
    .all() as { gross_amount: number }[];

  // A row a broker's mail booked or matched: only then is a 4-decimal count the mail's rounding.
  const fromMail = db.prepare(`SELECT 1 FROM movement_event_times WHERE movement_id = ? AND source = 'broker_mail'`);
  /** The row and the list movement are each other's only candidate: the same purchase, not one of two alike. */
  const onlyPair = (i: number, id: number): boolean =>
    candidates[i]?.length === 1 && candidates.filter((c) => c.some((x) => x.id === id)).length === 1;
  /** Rows whose shares take the fill's, by list index. */
  const restated = new Map<number, { id: number; stock: number; booked: number; fill: number }>();

  // Pairing is by dollars: a paired trade whose shares differ from the fill's is a problem, unless the mail rounded them.
  movements.forEach((m, i) => {
    const id = claimed[i];
    if ((m.kind !== "buy" && m.kind !== "sell") || id == null || m.units == null) return;
    const r = byId.get(id)!;
    const booked = bookedTradeUnits(m.kind, r);
    const fill = m.kind === "buy" ? roundedFillOf(booked, Number(m.units)) : null;
    const rounding = fill == null ? null : fromMail.get(id) === undefined ? "not_from_mail" : onlyPair(i, id) ? null : "not_only_pair";
    if (fill != null && r.to_account_id != null && rounding == null) {
      restated.set(i, { id, stock: r.to_account_id, booked, fill });
      return;
    }
    if (Math.abs(booked - Number(m.units)) > HOLDING_SHARES_EPS) {
      problem(`movement ${id} (${r.occurred_on} ${m.kind} ${m.ticker} ${m.amount.toFixed(2)} usd) books ${booked} shares, Fintual's fill states ${m.units}`, {
        kind: "units_differ",
        movement_id: id,
        listed: listed(m),
        why: "the paired trade books other shares than the fill",
        booked_units: booked,
        rounding,
      });
    }
  });

  /** `relaxed`: written under the shares gate, kept only by its symbol's proof (`stock`, the account). */
  type Relaxed = { symbol: string; stock: number; why: string; what: string };
  type Write = { index: number; write: () => number; relaxed?: Relaxed };
  const writes: Write[] = [];
  const rows: Row[] = movements.map((m, i) => {
    const base: Row = { occurred_on: m.occurred_on, kind: m.kind, amount: m.amount, currency: "usd", legs: "", units: m.units, state: "", detail: null };
    const id = claimed[i];
    if (id != null) {
      const r = byId.get(id)!;
      const fee = feeOf.get(i);
      const days = daysBetweenIso(m.occurred_on, r.occurred_on);
      const exact = restated.get(i);
      if (exact != null) return { ...base, state: "restated", detail: `movement ${id}: ${exact.booked} shares from the mail, ${exact.fill} in the fill` };
      return {
        ...base,
        state: "duplicate",
        detail: `movement ${id}${fee != null ? ` + fee ${fee}` : ""} (${days === 0 ? "same day" : `${days > 0 ? "+" : ""}${days} d`})`,
      };
    }
    const what = `${m.occurred_on} ${m.kind}${m.ticker ? ` ${m.ticker}` : ""} ${m.amount.toFixed(2)} usd`;
    if (m.kind === "withdrawal") {
      if (openRequests.some((r) => cents(r.gross_amount) === cents(m.amount))) {
        return { ...base, state: "open", detail: "requested at Fintual; booked when the wire mails arrive" };
      }
      problem(`${what} — no transfer out of the wallet for it, and no unbooked withdrawal request mail; enter it by hand`, {
        kind: "listed_missing",
        listed: listed(m),
        why: "no transfer out of the wallet for it, and no unbooked withdrawal request mail",
        gate: "withdrawal",
      });
      return { ...base, state: "manual", detail: "withdrawals are booked from the wire mails" };
    }
    let relaxedWhy: string | null = null;
    if (writableAfterMs == null || Date.parse(m.occurred_at) <= writableAfterMs) {
      const why = writableAfterMs == null
        ? "no read of the wallet balance has agreed with the ledger yet, so nothing is booked from the list"
        : `older than the last read that agreed with the ledger (${lastAgreeing?.read_at})`;
      const sharesAfter = (m.kind === "buy" || m.kind === "sell" || m.kind === "dividend") && m.ticker != null ? relaxedAfterMs(m.ticker) : null;
      if (sharesAfter == null || Date.parse(m.occurred_at) <= sharesAfter) {
        problem(`${what} — not in the ledger, ${why}; enter it by hand`, { kind: "listed_missing", listed: listed(m), why, gate: "cash" });
        return { ...base, state: "manual", detail: why };
      }
      relaxedWhy = why;
    }
    if (m.incomplete) {
      problem(`${what} — not in the ledger and cannot be written: ${m.incomplete}`, { kind: "not_writable", listed: listed(m), why: m.incomplete });
      return { ...base, state: "blocked", detail: m.incomplete };
    }
    let stock: number | null = null;
    if (m.kind === "dividend" || m.kind === "buy" || m.kind === "sell") {
      const atFintual = accountsWithEquityTickerAtBroker(m.ticker!, wallet);
      const all = holdersOf(m.ticker!);
      stock = all.length === 1 ? all[0]! : atFintual.length === 1 ? atFintual[0]! : null;
      if (stock == null) {
        const detail = `ticker ${m.ticker} is held by ${all.length} account(s), ${atFintual.length} traded against Fintual USD`;
        problem(`${what} — not in the ledger; ${detail}`, { kind: "not_writable", listed: listed(m), why: detail, gate: "ticker_holders" });
        return { ...base, state: "manual", detail };
      }
    }
    const insert = listedMovementInsert(m, { broker: "fintual", wallet, pesoBalance, stock });
    const legs = "accountId" in insert ? `→ ${insert.accountId}` : `${insert.fromAccountId} → ${insert.toAccountId}`;
    writes.push({
      index: i,
      write: () => insertMovement(insert),
      ...(relaxedWhy == null || m.ticker == null || stock == null ? {} : { relaxed: { symbol: m.ticker, stock, why: relaxedWhy, what } }),
    });
    return { ...base, legs, state: "new" };
  });

  const readDay = chileWallClockAt(new Date(payload.read_at)).ymd;
  // A row dated after the list was read cannot be in it.
  const ledgerOnly = ledger
    .filter((r) => !taken.has(r.id) && r.occurred_on <= readDay)
    .map((r) => ({ movement_id: r.id, occurred_on: r.occurred_on, amount: walletDollars(r, wallet), flow_kind: r.flow_kind }))
    .filter((r) => cents(r.amount) !== 0);
  for (const r of ledgerOnly) {
    problem(`movement ${r.movement_id} (${r.occurred_on}, ${r.amount.toFixed(2)} usd, ${r.flow_kind ?? "no flow kind"}) is in the app but not in Fintual's list`, {
      kind: "ledger_only",
      movement_id: r.movement_id,
      why: "in the app but not in Fintual's list",
    });
  }

  // A symbol's relaxed movements stand only with a buy or sell among them (see the header).
  const relaxedBySymbol = new Map<string, { relaxed: Relaxed; writes: Write[] }>();
  for (const w of writes) {
    if (w.relaxed == null) continue;
    const g = relaxedBySymbol.get(w.relaxed.symbol);
    if (g) g.writes.push(w);
    else relaxedBySymbol.set(w.relaxed.symbol, { relaxed: w.relaxed, writes: [w] });
  }
  const unproven = new Set<Write>();
  for (const { writes: group } of relaxedBySymbol.values()) {
    if (group.some((w) => movements[w.index]?.kind !== "dividend")) continue;
    for (const w of group) {
      unproven.add(w);
      const r = requireRow(rows, w.index);
      const why = `${w.relaxed?.why}; a dividend alone moves no shares, so the shares gate cannot prove it`;
      problem(`${w.relaxed?.what} — not in the ledger, ${why}; enter it by hand`, { kind: "listed_missing", listed: listed(requireMovement(movements, w.index)), why, gate: "dividend_only" });
      Object.assign(r, { state: "manual", legs: "", detail: why });
    }
  }

  stampBrokerListCompared("fintual", payload.read_at);
  // Before the writes: the shares gate below counts them.
  for (const { id, fill } of restated.values()) setMovementUnits(id, fill);
  for (const stock of new Set([...restated.values()].map((r) => r.stock))) settlePositionOpening(stock, wallet);
  let inserted = 0;
  const cashGated = writes.filter((w) => w.relaxed == null);
  if (cashGated.length > 0) {
    db.transaction(() => {
      for (const w of cashGated) requireRow(rows, w.index).detail = `movement ${w.write()}`;
    })();
    inserted += cashGated.length;
  }
  for (const [symbol, { relaxed, writes: group }] of relaxedBySymbol) {
    if (group.some((w) => unproven.has(w))) continue;
    const stock = relaxed.stock;
    const stated = statedShares?.get(symbol) ?? 0;
    let units = 0;
    try {
      // Nested in the receiver's transaction: a savepoint, rolled back alone by the throw.
      db.transaction(() => {
        for (const w of group) requireRow(rows, w.index).detail = `movement ${w.write()}`;
        units = stockUnitsAtBroker(stock, wallet, readDay);
        if (Math.abs(units - stated) > HOLDING_SHARES_EPS) throw new SharesProofFailed();
      })();
      inserted += group.length;
    } catch (e) {
      if (!(e instanceof SharesProofFailed)) throw e;
      const why = `${relaxed.why}; written under the shares gate, the app would hold ${units} ${symbol} at Fintual, Fintual states ${stated} — rolled back`;
      for (const w of group) {
        problem(`${w.relaxed?.what} — not in the ledger, ${why}; enter it by hand`, {
          kind: "listed_missing",
          listed: listed(requireMovement(movements, w.index)),
          why,
          gate: "shares_rolled_back",
        });
        Object.assign(requireRow(rows, w.index), { state: "manual", legs: "", detail: why });
      }
    }
  }
  recordBrokerListCompare({ broker: "fintual", readAt: payload.read_at, list: payload, problems: structured, written: inserted });
  return {
    movements: rows,
    movements_blocked: false,
    inserted,
    duplicates: rows.filter((r) => r.state === "duplicate").length,
    breakdowns_written: 0,
    problems,
    clean: problems.length === 0,
    clean_through: null,
    ledger_only: ledgerOnly,
  };
}


/** Thrown inside a symbol's savepoint when its units disagree with Fintual's shares: rolls back that symbol alone. */
class SharesProofFailed extends Error {}

function requireMovement<T>(movements: readonly T[], index: number): T {
  const m = movements[index];
  if (m === undefined) throw new Error(`Fintual wallet list: no movement at ${index}`);
  return m;
}

function requireRow(rows: Row[], index: number): Row {
  const r = rows[index];
  if (r == null) throw new Error(`Fintual wallet list: no row ${index}`);
  return r;
}

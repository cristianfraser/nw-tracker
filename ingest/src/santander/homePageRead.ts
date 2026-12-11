/**
 * Santander's home page read beside `cruceProductosOnline` (docs/ingest-diagnostics-plan.md §5.3):
 * the «Disponible» each product box prints, held against what the product summary answered.
 * Evidence for a failed run only — never sent, never a substitute for the answer.
 *
 * Read from the page's HTML text, so the same function reads a saved trace
 * (`cfraser/santander-traces/<stamp>/…-frame0.html.gz`). Written from the saved page of 2026-12-11:
 *
 *   <div class="… box-product …">
 *     <div class="datos …"><p>Cuenta Corriente</p><p>0 000 00 00000 0</p></div>          (an account)
 *     <div class="datos …"><p>NAME</p><div …><img …><p> * 0000 </p></div>…</div>          (a card)
 *     <div class="monto1 …"><p>Disponible</p><span …>
 *       <p class="amount-pipe-4" aria-label="1.234 pesos chilenos">…</p>
 *       <p class="amount-pipe-4" aria-label="1.234,56 dólares">…</p></span></div>
 *     <div class="monto2 …"><p>Línea de Crédito</p>…</div>
 *   </div>
 */
import { parseChileanNumber } from "nw-tracker-contracts";
import { pageRead, type PageRead, type PageReading } from "../pageReads.js";

export type HomeProductBox = {
  /** Digits of the printed account number, or null for a card. */
  accountDigits: string | null;
  /** The four digits after «*», or null for an account. */
  cardLast4: string | null;
  /** The first «Disponible» block's amounts, by currency, as printed in their aria-label. */
  available: { currency: string; printed: string }[];
};

/** The currency each amount's aria-label names (the home page prints pesos and dollars). */
const CURRENCY_OF_LABEL: Record<string, string> = { "pesos chilenos": "clp", "dólares": "usd" };

function textOf(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

/** Every product box of the home page, in page order. */
export function santanderHomeProductBoxes(html: string): HomeProductBox[] {
  const boxes: HomeProductBox[] = [];
  const parts = html.split(/<div\b[^>]*\bclass="[^"]*\bbox-product\b[^"]*"[^>]*>/).slice(1);
  for (const part of parts) {
    const firstMonto = part.search(/<div\b[^>]*\bclass="monto\d*\b/);
    const header = textOf(firstMonto >= 0 ? part.slice(0, firstMonto) : part.slice(0, 2000));
    const card = /\*\s*(\d{4})\b/.exec(header);
    const account = card ? null : /(\d[\d ]{6,}\d)/.exec(header);
    const available: HomeProductBox["available"] = [];
    const montos = firstMonto >= 0 ? part.slice(firstMonto).split(/<div\b[^>]*\bclass="monto\d*\b/).slice(1) : [];
    const block = montos.find((m) => /^[^>]*>\s*(?:<!---->\s*)*<p\b[^>]*>\s*Disponible\s*<\/p>/.test(m));
    if (block) {
      for (const m of block.matchAll(/aria-label="([^"]*?)\s+(pesos chilenos|dólares)"/g)) {
        const currency = CURRENCY_OF_LABEL[m[2] ?? ""];
        if (currency && !available.some((a) => a.currency === currency)) available.push({ currency, printed: m[1] ?? "" });
      }
    }
    boxes.push({ accountDigits: account ? (account[1] ?? "").replace(/\D/g, "") : null, cardLast4: card ? (card[1] ?? null) : null, available });
  }
  return boxes;
}

function reading(printed: string | undefined): PageReading {
  if (printed === undefined) return { status: "not_found" };
  const value = /^\d{1,3}(\.\d{3})*(,\d{1,2})?$/.test(printed) ? parseChileanNumber(printed) : null;
  return value == null || !Number.isFinite(value) ? { status: "unreadable", printed } : { status: "read", printed, value };
}

const digitsKey = (number: string): string => number.replace(/\D/g, "").replace(/^0+/, "");

export type SantanderSummaryFigures = {
  cards: readonly { card_last4: string; currency: string; available: number }[];
  accounts: readonly { number: string; currency: string; balance: number }[];
};

/**
 * Each figure of the product summary beside the page's, then every figure the page prints that the
 * summary did not answer (`api: "missing"`; with no summary at all, that is all of them). Accounts
 * are named by their last four digits.
 */
export function santanderHomePageReads(html: string, api: SantanderSummaryFigures | null): PageRead[] {
  const boxes = santanderHomeProductBoxes(html);
  const reads: PageRead[] = [];
  const taken = new Set<string>();
  const printedOf = (box: HomeProductBox | undefined, currency: string): string | undefined => box?.available.find((a) => a.currency === currency)?.printed;
  for (const card of api?.cards ?? []) {
    const box = boxes.find((b) => b.cardLast4 === card.card_last4);
    taken.add(`card ${card.card_last4} ${card.currency}`);
    reads.push(pageRead(`card ·${card.card_last4} ${card.currency} available`, card.available, reading(printedOf(box, card.currency))));
  }
  for (const account of api?.accounts ?? []) {
    const box = boxes.find((b) => b.accountDigits != null && digitsKey(b.accountDigits) === digitsKey(account.number));
    taken.add(`account ${digitsKey(account.number)} ${account.currency}`);
    reads.push(pageRead(`account ·${account.number.slice(-4)} ${account.currency} available`, account.balance, reading(printedOf(box, account.currency))));
  }
  for (const box of boxes) {
    for (const a of box.available) {
      const key = box.cardLast4 ? `card ${box.cardLast4} ${a.currency}` : `account ${digitsKey(box.accountDigits ?? "")} ${a.currency}`;
      if (taken.has(key)) continue;
      const name = box.cardLast4 ? `card ·${box.cardLast4}` : `account ·${(box.accountDigits ?? "").slice(-4)}`;
      reads.push(pageRead(`${name} ${a.currency} available`, null, reading(a.printed)));
    }
  }
  return reads;
}

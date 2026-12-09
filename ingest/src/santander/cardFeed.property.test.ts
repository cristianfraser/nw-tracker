import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bankAccountBalancesKind, cardUnbilledMovementsKind } from "nw-tracker-contracts";
import { anyJsonObject, decodesOrThrowsOwnError, mutated, satisfiesContract } from "../test/jsonMutation.js";
import {
  santanderAccountBalances,
  santanderCardFeedPayload,
  santanderIssuerBalances,
  santanderMovementRowToLine,
  type SantanderMovementRow,
  type SantanderMovementsFile,
} from "./cardFeed.js";

// Allowed errors: a plain `Error` naming the Santander field. The movements file is staged JSON
// (`card-movements-*.json`), so every decoder is fed values of any shape, cast to its input type.

const ROW = {
  Fecha: "04/08/2026",
  Descripcion: "COMPRA NORMAL",
  Comercio: "VITEST MERCHANT",
  Importe: "29.408",
  DescripcionRubro: null,
  Ciudad: "SANTIAGO",
  TipoBen: "Titular",
  IndicadorDebeHaber: "D",
};
const SALDO_INICIAL = { ...ROW, Descripcion: "SALDO INICIAL", Comercio: null, Importe: "120.000" };
const VALID_FILE = {
  fetchedAt: "2026-09-25T15:56:23.387Z",
  slides: [
    { currency: "CLP", account: "0099001122", rows: [ROW, { ...ROW, Importe: "1.500", Comercio: "VITEST SHOP" }], saldoInicial: [SALDO_INICIAL] },
    { currency: "USD", account: "0099001122", rows: [{ ...ROW, Importe: "18,52" }], saldoInicial: [] },
  ],
  cupos: {
    observedAt: "2026-09-27T12:00:00.000Z",
    rows: [
      {
        NUMEROCONTRATO: "0099001122",
        NUMEROPAN: "1111222233334444",
        CODIGOMONEDA: "CLP",
        CUPO: "000000001000000000",
        MONTOUTILIZADO: "000000000400000000",
        MONTODISPONIBLE: "000000000600000000",
      },
    ],
  },
  accounts: {
    observedAt: "2026-10-05T12:00:00.000Z",
    rows: [
      { NUMEROCONTRATO: "0099003344", AGRUPACIONCOMERCIAL: "CCC", CODIGOMONEDA: "CLP", MONTODISPONIBLE: "000000000123456700", GLOSACORTA: "CTA", GLOSAESTADO: "ACTIVA" },
    ],
  },
};

// Known gaps (findings, production code untouched):
//  - TipoBen of another type than string / null (a number, an array, an object) dies with
//    `TypeError: tipoBen.trim is not a function` in santanderHolder (counterexample
//    `TipoBen: []`). Skipped by TIPO_BEN_GAP.
//  - The timestamps (`fetchedAt`, `cupos.observedAt`, `accounts.observedAt`) are checked with
//    `Date.parse`, which accepts «-1» or «12»; the decoder passes them on and the contract's ISO
//    datetime then refuses the payload (server 400, loud but late). Skipped by TIMESTAMP_GAP.
//  - A row that is `null` (a movement list holding null) dies with `TypeError: Cannot read
//    properties of null (reading 'Fecha')` (row `null`; also inside slides[].rows and
//    slides[].saldoInicial; a saldoInicial that is an object, not a list, reads
//    `undefined`). A `slides` value that is a number or object (`slides: -1`) dies with
//    `number -1 is not iterable`, and a slide that is `null` with `(reading 'account')`; a `cupos.rows` / `accounts.rows` that is not a list dies with
//    `(file.cupos.rows ?? []).map is not a function`. Skipped by FEED_SHAPE_GAP.
const FEED_SHAPE_GAP = [/tipoBen\.trim is not a function/, /Cannot read properties of (null|undefined) \(reading 'Fecha'\)/, /is not iterable/, /Cannot read properties of (null|undefined) \(reading 'account'\)/, /\(file\.(cupos|accounts)\.rows \?\? \[\]\)\.map is not a function/];
//  - A deposit-account list that is empty (`accounts.rows: []`) decodes into a payload with no
//    accounts, which the contract refuses (`accounts` needs one item). Skipped by EMPTY_ACCOUNTS_GAP.
//  - A slide's `account` is only checked for non-blank, not for digits: «a» decodes into a card the
//    contract refuses (`cards.N.account.number` must be digits). Skipped by ACCOUNT_NUMBER_GAP.
const ACCOUNT_NUMBER_GAP = [/^cards\.\d+\.account\.number$/];
const TIMESTAMP_GAP = [/^observed_at$/, /^issuer_balances\.observed_at$/, /^observed_at$/];
const EMPTY_ACCOUNTS_GAP = [/^accounts$/];
const asFile = (doc: unknown): SantanderMovementsFile => doc as SantanderMovementsFile;
const asRow = (doc: unknown): SantanderMovementRow => doc as SantanderMovementRow;

describe("Santander card feed decoders", () => {
  it("decode the valid synthetic file (the properties' starting point)", () => {
    cardUnbilledMovementsKind.payload.parse(santanderCardFeedPayload(asFile(VALID_FILE)));
    expect(santanderAccountBalances(asFile(VALID_FILE)).payload).not.toBeNull();
  });

  it("santanderMovementRowToLine decodes or throws its own error for any JSON row", () => {
    fc.assert(
      fc.property(fc.oneof(fc.jsonValue(), mutated(ROW)), fc.constantFrom("clp", "usd"), (row, currency) =>
        decodesOrThrowsOwnError(
          () => santanderMovementRowToLine(asRow(row), currency),
          (line) => {
            expect(Number.isFinite(line.amount) && line.amount !== 0).toBe(true);
            expect(line.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          },
          FEED_SHAPE_GAP
        )
      )
    );
  });

  it("santanderCardFeedPayload decodes into a contract-valid payload or throws its own error", () => {
    fc.assert(
      fc.property(fc.oneof(anyJsonObject, mutated(VALID_FILE)), (doc) =>
        decodesOrThrowsOwnError(
          () => santanderCardFeedPayload(asFile(doc)),
          satisfiesContract(cardUnbilledMovementsKind.payload, [...TIMESTAMP_GAP, ...ACCOUNT_NUMBER_GAP]),
          FEED_SHAPE_GAP
        )
      )
    );
  });

  it("santanderIssuerBalances decodes or throws its own error", () => {
    fc.assert(
      fc.property(fc.oneof(anyJsonObject, mutated(VALID_FILE)), (doc) =>
        decodesOrThrowsOwnError(
          () => santanderIssuerBalances(asFile(doc)),
          (balances) => {
            if (balances?.status !== "observed") return;
            for (const r of balances.rows) expect(r.limit).toBeCloseTo(r.used + r.available, 2);
          },
          FEED_SHAPE_GAP
        )
      )
    );
  });

  it("santanderAccountBalances decodes into a contract-valid payload or throws its own error", () => {
    fc.assert(
      fc.property(fc.oneof(anyJsonObject, mutated(VALID_FILE)), (doc) =>
        decodesOrThrowsOwnError(
          () => santanderAccountBalances(asFile(doc)),
          ({ payload }) => {
            if (payload) satisfiesContract(bankAccountBalancesKind.payload, [...TIMESTAMP_GAP, ...EMPTY_ACCOUNTS_GAP])(payload);
          },
          FEED_SHAPE_GAP
        )
      )
    );
  });
});

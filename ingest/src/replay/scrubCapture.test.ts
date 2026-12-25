import { describe, expect, it } from "vitest";
import { bankAccountBalancesKind, bankAccountMovementsKind, cardStatementKind, cardUnbilledMovementsKind } from "nw-tracker-contracts";
import { liderCardFeedPayload, type LiderCardFeedFile } from "../lider/cardFeed.js";
import { santanderAccountBalances, santanderCardFeedPayload, type SantanderMovementsFile } from "../santander/cardFeed.js";
import { santanderUsdMovementsPayload } from "../santander/checkingUsdFeed.js";
import { assembleSantanderStatementBatch, parseSantanderStatementBody, statementGroupPayload } from "../santander/statementJson.js";
import { scrubCapture, scrubExemptions, type ScrubKind } from "./scrubCapture.js";
import { findLeaks, isRecord, ScrubAbortError, ScrubLeakError, seededRng } from "./scrubEngine.js";

// Hand-written fake captures shaped like the real ones; every value is invented.

const FEED_ROW = {
  Fecha: "04/08/2026",
  Descripcion: "COMPRA NORMAL",
  Comercio: "VITEST MERCHANT ONE",
  Importe: "31.688",
  DescripcionRubro: "VITEST RUBRO",
  Ciudad: "VITESTVILLE",
  TipoBen: "Titular",
  IndicadorDebeHaber: "D",
};
const FEED_SALDO = { ...FEED_ROW, Descripcion: "SALDO INICIAL", Comercio: null, DescripcionRubro: null, Ciudad: null, TipoBen: null, Importe: "512.000" };

function fakeSantanderFeed(): Record<string, unknown> {
  return {
    fetchedAt: "2026-09-25T15:56:23.387Z",
    slides: [
      {
        index: 0,
        currency: "CLP",
        account: "000099001122",
        rows: [
          FEED_ROW,
          { ...FEED_ROW, Comercio: "VITEST MERCHANT TWO", Importe: "1.500" },
          { ...FEED_ROW, Comercio: "VITEST MERCHANT 7781", Importe: "12.990" },
          { ...FEED_ROW, Descripcion: "CUOTA COMERCIO", Comercio: "VITEST CUOTA SHOP", Importe: "300.000" },
          { ...FEED_ROW, Descripcion: "IMPTO. DECRETO LEY 3475", Comercio: "VITEST CUOTA SHOP", Importe: "1.188" },
          { ...FEED_ROW, Descripcion: "CUOTAS COMERCIO", Comercio: "CUOT: 03 OPER: 445566", Importe: "40.000" },
          { ...FEED_ROW, Descripcion: "NOTA DE CREDITO", Comercio: "VITEST REFUNDER", Importe: "5.000", IndicadorDebeHaber: "H" },
          { ...FEED_ROW, Descripcion: "PAGO", Comercio: null, DescripcionRubro: null, Ciudad: null, Importe: "250.000", IndicadorDebeHaber: "H" },
        ],
        saldoInicial: [FEED_SALDO],
      },
      {
        index: 1,
        currency: "USD",
        account: "000099001122",
        rows: [{ ...FEED_ROW, Descripcion: "COMPRA INTERNACIONAL", Comercio: "VITEST.COM/BILL", Importe: "18,52" }],
        saldoInicial: [{ ...FEED_SALDO, Importe: "1.204,77" }],
      },
    ],
    cupos: {
      observedAt: "2026-09-25T15:56:20.000Z",
      rows: [
        { NUMEROCONTRATO: "000099001122", NUMEROPAN: "1111222233334444", CODIGOMONEDA: "CLP", CUPO: "000000001000000000", MONTOUTILIZADO: "000000000400000000", MONTODISPONIBLE: "000000000600000000", GLOSAESTADO: "VIGENTEX" },
        { NUMEROCONTRATO: "000099001122", NUMEROPAN: "1111222233334444", CODIGOMONEDA: "USD", CUPO: "000000000000500000", MONTOUTILIZADO: "000000000000120000", MONTODISPONIBLE: "000000000000380000", GLOSAESTADO: "VIGENTEX" },
      ],
    },
    accounts: {
      observedAt: "2026-09-25T15:56:20.000Z",
      rows: [
        { NUMEROCONTRATO: "000088003344", AGRUPACIONCOMERCIAL: "CCC", CODIGOMONEDA: "CLP", MONTODISPONIBLE: "000000000123456700", GLOSACORTA: "VITEST CORRIENTE", GLOSAESTADO: "ACTIVA" },
        { NUMEROCONTRATO: "000088005566", AGRUPACIONCOMERCIAL: "CCM", CODIGOMONEDA: "CLP", MONTODISPONIBLE: "000000000000987600", GLOSACORTA: "VITEST VISTA", GLOSAESTADO: "ACTIVA" },
      ],
    },
  };
}

function fakeLiderFeed(): Record<string, unknown> {
  return {
    observed_at: "2026-11-12T10:15:00-03:00",
    card_last4: "4321",
    national: {
      movimiento: [
        { descripcion: "VITEST GROCER, SANTIAGO", fecha: "05/11/2026", monto: 15990, tipo: "CLP", cuota: "" },
        { descripcion: "VITEST DRUGSTORE X", fecha: "07/11/2026", monto: 4590, tipo: "CLP", cuota: "" },
        { descripcion: "PAGO VITEST", fecha: "08/11/2026", monto: -120000, tipo: "CLP", cuota: "" },
      ],
    },
    international: { movimiento: [{ descripcion: "VITEST ABROAD", fecha: "06/11/2026", monto: "12,34", tipo: "USD", cuota: "" }] },
    international_endpoint: "movfacturardolar",
    balances: {
      cupoautpesos: "1500000",
      cupoutilpesos: "320500",
      cupodisppesos: "1179500",
      cupoautdolar: "500,00",
      cupoutildolar: "12,3",
      cupodispdolar: "487,70",
    },
  };
}

const NATIONAL_ROW = {
  Pan: "111111#222223333",
  SegmentoTxs: "01",
  CodComercio: "12345678",
  RutComercio: "           ",
  RubroComercio: "000",
  NombreComercio: "VITEST NATIONAL SHOP",
  TipoTxs: "000",
  CodTxs: "000",
  FechaTxs: "2026-08-03",
  MontoTxs: "0000023270",
  NumeroCuotas: "00",
  TotalCuotas: "00",
  TasaCompraCuotas: "0000000",
  TipoCuota: "00",
  MontoCuota: "0000000000",
  Microfilm: "98765432109876543210123",
  Glosa1: " ",
  Glosa2: " ",
  Ciudad: "VITESTVILLE",
  GlosaRubroCom: "VITEST RUBRO",
};

const INTERNATIONAL_ROW = {
  Pan: "111111#222223333",
  SegmentoTxs: "01",
  TipoTxs: "000",
  FechaTxs: "2026-08-05",
  FechaProceso: "2026-08-06",
  NombreComercio: "VITEST.ABROAD/BILL",
  CodPais: "VTS",
  CiudadComercio: null,
  CodCategoriaComercio: null,
  CodTxs: "2000",
  NumeroReferencia: "74512345678901234567890",
  MontoOrigen: "00000001414+",
  MontoTransaccion: "00000001414+",
  Glosa1: null,
  Glosa2: null,
  TipoMovimiento: null,
  TipoBen: null,
  DesRubro: null,
};

function fakeStatement(): { national: unknown; international: unknown } {
  return {
    national: {
      METADATA: { STATUS: "0", DESCRIPCION: "OK" },
      DATA: {
        AS_TIB_WM02_CONEstCtaNacional_Response: {
          INFO: { CODERR: "00", DESERR: "VITEST OK", MSGUSUARIO: "VITEST OK" },
          OUTPUT: {
            RESPUESTA: {
              Cuenta: "000777888999",
              Pan: "111111#222223333",
              Nombre: "VITEST PERSONA",
              FechaFactAnt: "2026-07-24",
              FechaFactActual: "2026-08-24",
              FechaVenc: "2026-09-08",
              FechaProxFact: "2026-09-24",
              DeudaTotalFact: "00000123456",
              TotalPagos: "00000098765",
              TotalCargos: "00000002140-",
              FechaCargo: "          ",
            },
            Matriz: [
              NATIONAL_ROW,
              { ...NATIONAL_ROW, NombreComercio: "VITEST INTERNET SHOP", CodTxs: "005", MontoTxs: "0000007312" },
              { ...NATIONAL_ROW, NombreComercio: "VITEST CUOTAS", CodTxs: "205", NumeroCuotas: "01", TotalCuotas: "03", MontoTxs: "0000036011", MontoCuota: "0000108034" },
              { ...NATIONAL_ROW, NombreComercio: "MONTO CANCELADO", CodTxs: "067", MontoTxs: "0000098765" },
              { ...NATIONAL_ROW, NombreComercio: "VITEST NOTA", CodTxs: "510", MontoTxs: "0000002140" },
              { ...NATIONAL_ROW, NombreComercio: "IMPTO. DECRETO LEY 3475", CodTxs: "203", MontoTxs: "0000000061" },
            ],
          },
        },
      },
    },
    international: {
      METADATA: { STATUS: "0", DESCRIPCION: "OK" },
      DATA: {
        AS_TIB_WM03_CONEstCtaInternacional_Response: {
          Informacion: { Codigo: "00", Resultado: "VITEST OK", Mensaje: "VITEST OK" },
          OUTPUT: {
            RESPUESTA: { CodEnt: "0035", CentAlt: "0001", Cuenta: "000777888999", Pan: null, Nombre: null, FechaFacAct: null, DeudaTotal: null },
            MATRIZDATOS: [
              INTERNATIONAL_ROW,
              { ...INTERNATIONAL_ROW, NombreComercio: "ABONO DE DIVISAS", CodTxs: "2020", MontoTransaccion: "00000026053-", MontoOrigen: "00000026053-" },
              { ...INTERNATIONAL_ROW, NombreComercio: "MONTO CANCELADO", CodTxs: "0067", MontoTransaccion: "00000004321+", MontoOrigen: "00000004321+" },
            ],
          },
        },
      },
    },
  };
}

function fakeUsdCapture(): Record<string, unknown> {
  return {
    request: {
      url: "https://openbanking.vitest.example/accounts_retail/v1/current-accounts/transactions",
      route: "apigee",
      status: 200,
      receivedAt: "2026-10-10T13:14:15.161Z",
      body: JSON.stringify({ accountId: "0051000077665544", currency: "USD", commercialGroup: "", openingDate: "2026-08-30", closingDate: "2026-10-10" }),
    },
    response: {
      additionalInfo: [
        { key: "code-ms", value: "00" },
        { key: "message-ms", value: "" },
      ],
      movements: [
        { accountingDate: "2026-10-09", transactionDate: "2026-10-09", operationTime: "1132", newBalance: "000000000045000", codeOperationMovement: "1111", movementAmount: "000000000150000-", observation: "                    ", expandedCode: "Giro en Efectivo por Caja", movementNumber: "000000123", chargePaymentFlag: "D" },
        { accountingDate: "2026-10-07", transactionDate: "2026-10-06", operationTime: "1655", newBalance: "000000000195000", codeOperationMovement: "2222", movementAmount: "000000000195000", observation: "REC OR DE PAGO 998877665544", expandedCode: "Rec Or de Pago", movementNumber: "000000121", chargePaymentFlag: "H" },
      ],
    },
    meta: { fetchedAt: "2026-10-10T13:14:20.000Z", slideIndex: 2, carouselLabels: ["VITEST CUENTA"], route: "apigee", status: 200, requestFile: "request.json", responseFile: "response.json", screenshotFile: "slide.png" },
  };
}

const FAKES: Record<ScrubKind, () => unknown> = {
  "santander.card_feed": fakeSantanderFeed,
  "lider.card_feed": fakeLiderFeed,
  "santander.statement_json": fakeStatement,
  "santander.usd_checking": fakeUsdCapture,
};

function obj(v: unknown): Record<string, unknown> {
  if (!isRecord(v)) throw new Error("not an object");
  return v;
}

function arr(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error("not a list");
  return v;
}

function str(v: unknown): string {
  if (typeof v !== "string") throw new Error("not a string");
  return v;
}

const asFeedFile = (v: unknown): SantanderMovementsFile => v as SantanderMovementsFile;
const asLiderFile = (v: unknown): LiderCardFeedFile => v as LiderCardFeedFile;

function decodeStatement(fixture: unknown) {
  const parsed = arr(obj(fixture).files).map((f) => {
    const file = obj(f);
    const statement = parseSantanderStatementBody(str(file.name), obj(file.body));
    if (!statement) throw new Error("not a statement body");
    return statement;
  });
  const [group, ...rest] = assembleSantanderStatementBatch(parsed).groups;
  if (!group || rest.length > 0) throw new Error("want one facturación");
  const payload = statementGroupPayload(group);
  if (!payload) throw new Error("no national statement");
  return cardStatementKind.payload.parse(payload);
}

function decodeUsd(fixture: unknown) {
  const capture = obj(fixture);
  const request = obj(capture.request);
  return bankAccountMovementsKind.payload.parse(
    santanderUsdMovementsPayload(
      { dir: "fixture", stamp: "fixture", request: { url: str(request.url), body: str(request.body) }, response: capture.response, fetchedAt: str(obj(capture.meta).fetchedAt), accountNumber: null },
      str(capture.configured_account_number),
    ),
  );
}

describe("scrubCapture: each kind decodes with its real decoder", () => {
  it("santander.card_feed: one close per card, rows after it, the stamp tax pairs, cupos add up", () => {
    const fixture = scrubCapture("santander.card_feed", fakeSantanderFeed(), seededRng(1));
    const payload = cardUnbilledMovementsKind.payload.parse(santanderCardFeedPayload(asFeedFile(fixture)));
    const [card] = payload.cards;
    if (!card?.close) throw new Error("want a card with a close");
    expect(card.close.billed.clp).not.toBeNull();
    expect(card.close.billed.usd).not.toBeNull();
    for (const line of card.lines) expect(line.date > card.close.date).toBe(true);
    expect(card.lines.some((l) => l.cuota_purchase?.count_source === "stamp_tax")).toBe(true);
    expect(payload.issuer_balances?.status).toBe("observed");
    const balances = santanderAccountBalances(asFeedFile(fixture));
    expect(balances.payload).not.toBeNull();
    bankAccountBalancesKind.payload.parse(balances.payload);
  });

  it("lider.card_feed: dates, signs and balances that add up", () => {
    const fixture = scrubCapture("lider.card_feed", fakeLiderFeed(), seededRng(1));
    const payload = cardUnbilledMovementsKind.payload.parse(liderCardFeedPayload(asLiderFile(fixture)));
    expect(payload.cards[0]?.lines.map((l) => [l.currency, Math.sign(l.amount)])).toEqual([["clp", 1], ["clp", -1], ["usd", 1]]);
  });

  it("santander.statement_json: both sides pair on one account and extracto", () => {
    const fixture = scrubCapture("santander.statement_json", fakeStatement(), seededRng(1));
    const payload = decodeStatement(fixture);
    if (payload.format !== "issuer_statement") throw new Error("want an issuer statement");
    expect(payload.statements.map((s) => s.currency)).toEqual(["clp", "usd"]);
    expect(payload.next_close && payload.close < payload.next_close).toBe(true);
    const installment = payload.statements[0]?.lines.find((l) => l.kind === "installment");
    expect(installment?.installment?.number).toBeLessThanOrEqual(installment?.installment?.count ?? 0);
  });

  it("santander.usd_checking: balances chain, the wire keeps its reference, meta keeps only the fetch time", () => {
    const fixture = scrubCapture("santander.usd_checking", fakeUsdCapture(), seededRng(1));
    const payload = decodeUsd(fixture);
    expect(payload.movements.map((m) => Math.sign(m.amount))).toEqual([1, -1]);
    expect(payload.movements[0]?.wire_reference).toMatch(/^\d{12}$/);
    expect(Object.keys(obj(obj(fixture).meta))).toEqual(["fetchedAt"]);
  });

  it("santander.usd_checking: the bank's no-data answer (BGE0071, no movements) stays an empty listing", () => {
    const capture = fakeUsdCapture();
    capture.response = { additionalInfo: [{ key: "code-ms", value: "BGE0071" }, { key: "message-ms", value: "NO EXISTEN DATOS" }] };
    expect(decodeUsd(scrubCapture("santander.usd_checking", capture, seededRng(1))).movements).toEqual([]);
  });

  it("keeps a zero only where a decoder tells it apart", () => {
    const feed = fakeSantanderFeed();
    const slide = obj(arr(feed.slides)[1]);
    slide.saldoInicial = [{ ...FEED_SALDO, Importe: "0,00" }];
    slide.rows = [{ ...FEED_ROW, Descripcion: "COMPRA INTERNACIONAL", Comercio: "VITEST.COM/BILL", Importe: "0,00" }];
    const fixture = obj(scrubCapture("santander.card_feed", feed, seededRng(1)));
    const out = obj(arr(fixture.slides)[1]);
    expect(obj(arr(out.saldoInicial)[0]).Importe).toBe("0,00");
    expect(obj(arr(out.rows)[0]).Importe).not.toMatch(/^[0,.]+$/);
  });
});

describe("scrubCapture: fail closed, never print a value", () => {
  it("aborts on a key the table does not name, naming the path only", () => {
    const feed = fakeSantanderFeed();
    const slide = obj(arr(feed.slides)[0]);
    arr(slide.rows)[0] = { ...FEED_ROW, Secreto: "VITEST PLANTED 123456789" };
    const run = () => scrubCapture("santander.card_feed", feed, seededRng(1));
    expect(run).toThrow(ScrubAbortError);
    expect(run).toThrow("$.slides[].rows[].Secreto");
    expect(run).not.toThrow(/PLANTED|123456789/);
  });

  it("aborts on an enum value off the allowlist, naming the path only", () => {
    const usd = fakeUsdCapture();
    const movements = arr(obj(usd.response).movements);
    movements[0] = { ...obj(movements[0]), expandedCode: "Vitest Secret Wording" };
    const run = () => scrubCapture("santander.usd_checking", usd, seededRng(1));
    expect(run).toThrow("$.response.movements[].expandedCode: value not on the allowlist");
    expect(run).not.toThrow(/Secret/);
  });

  it("aborts on an amount in a format the class does not know", () => {
    const lider = fakeLiderFeed();
    obj(lider.balances).cupoautpesos = "1,500,000.00";
    expect(() => scrubCapture("lider.card_feed", lider, seededRng(1))).toThrow("$.balances.cupoautpesos: not an amount");
  });

  it("the leak check finds a planted source value, whole or as a token, and names the output path", () => {
    const source = fakeSantanderFeed();
    const fixture = obj(scrubCapture("santander.card_feed", source, seededRng(1)));
    const row = obj(arr(obj(arr(fixture.slides)[0]).rows)[0]);
    row.Comercio = "VITEST MERCHANT ONE";
    row.Ciudad = "ZZ 000099001122 ZZ";
    expect(findLeaks(source, fixture, scrubExemptions("santander.card_feed"))).toEqual(["$.slides[0].rows[0].Comercio", "$.slides[0].rows[0].Ciudad"]);
  });

  it("the scrubber itself refuses an output that repeats a source value", () => {
    // A source whose free text is the synthetic filler: drawn text then repeats a source word.
    const lider = fakeLiderFeed();
    lider.balances_error = "ZZFILLER";
    lider.balances = null;
    obj(lider.national).movimiento = [];
    lider.international_error = "ZZFILLER QWERTAX";
    lider.international = null;
    expect(() => scrubCapture("lider.card_feed", lider, seededRng(1))).toThrow(ScrubLeakError);
  });
});

describe("scrubCapture: determinism and size", () => {
  it.each(Object.keys(FAKES) as ScrubKind[])("%s: the same seed gives the same fixture, another seed another", (kind) => {
    const run = (seed: number) => JSON.stringify(scrubCapture(kind, FAKES[kind](), seededRng(seed)));
    expect(run(5)).toBe(run(5));
    expect(run(5)).not.toBe(run(6));
  });

  it("keeps one row per variant", () => {
    const feed = fakeSantanderFeed();
    const slide = obj(arr(feed.slides)[0]);
    const many = Array.from({ length: 30 }, (_, i) => ({ ...FEED_ROW, Comercio: `VITEST REPEAT SHOP ${String.fromCharCode(65 + (i % 26))}x` }));
    slide.rows = [...many, { ...FEED_ROW, Comercio: null, Descripcion: "PAGO", IndicadorDebeHaber: "H" }];
    const fixture = obj(scrubCapture("santander.card_feed", feed, seededRng(1)));
    expect(arr(obj(arr(fixture.slides)[0]).rows)).toHaveLength(2);
  });
});

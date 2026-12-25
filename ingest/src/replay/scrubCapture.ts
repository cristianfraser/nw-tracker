import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import {
  amountShapeOf,
  assertNoLeak,
  dateFormatOf,
  drawInt,
  exemptionsOf,
  isRecord,
  newScrubContext,
  parseJsonQuietly,
  renderDate,
  renderDecComma,
  renderDotInt,
  renderPadded,
  scrubWithTable,
  WINDOW_START,
  type DateFormat,
  type LeakExemptions,
  type NodeClass,
  type Rng,
  type Table,
} from "./scrubEngine.js";

/**
 * A bank capture → a synthetic replay fixture with the same shape and invented values
 * (docs/verification-layers-plan.md W5.1). One table per kind classifies every key path; a
 * «make consistent» pass then re-establishes what the ingest decoders check (a single close per
 * card, D/H against the sign, chained balances, a request naming the account, ordered closes);
 * the leak check runs last. The decoders read the fixtures in `replay.test.ts`.
 *
 * Kinds: the Santander card feed (`card-movements-<stamp>.json`), the Lider BCI card feed
 * (`lider-card-movements-<stamp>.json`), Santander's statement JSON (a national file and its
 * international twin of one extracto), and the Santander dollar account's capture
 * (`<stamp>-usd/` request, response and meta).
 */

export const SCRUB_KINDS = ["santander.card_feed", "lider.card_feed", "santander.statement_json", "santander.usd_checking"] as const;
export type ScrubKind = (typeof SCRUB_KINDS)[number];

export function isScrubKind(value: string): value is ScrubKind {
  return (SCRUB_KINDS as readonly string[]).includes(value);
}

const OBJECT: NodeClass = { k: "object" };
const LIST: NodeClass = { k: "list" };
const ROWS: NodeClass = { k: "rows", cap: 40 };
const TEXT: NodeClass = { k: "text" };
const DIGITS: NodeClass = { k: "digits" };
const PADDED: NodeClass = { k: "amount", families: ["padded"] };
const DROP: NodeClass = { k: "drop" };
const ISO_DAY: NodeClass = { k: "date", formats: ["iso"] };
const TIMESTAMP: NodeClass = { k: "date", formats: ["isoTimeZ", "isoTimeOffset"] };
const CURRENCY: NodeClass = { k: "enum", values: ["CLP", "USD"] }; // convention-ok: the bank's own currency codes, kept verbatim
const STAMP_TAX = "IMPTO. DECRETO LEY 3475";

/** Every key of `fields` under `prefix`. */
function under(prefix: string, fields: Readonly<Record<string, NodeClass>>): Record<string, NodeClass> {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [`${prefix}.${k}`, v]));
}

// --- Santander card feed -------------------------------------------------------------------------

/**
 * The `Descripcion` values the feed decoder reads or branches on (cuota types, stamp tax, credit
 * note, plan prepayment, SALDO INICIAL); a row with no `Comercio` is named by it.
 */
const SANTANDER_FEED_DESCRIPTIONS = [
  "SALDO INICIAL",
  "COMPRA NORMAL",
  "COMPRA NACIONAL POR INTERNET",
  "COMPRA INTERNACIONAL",
  "COMPRAS P.A.T.",
  "NOTA DE CREDITO",
  "PAGO",
  "ABONO DE DIVISAS",
  "AVANCE EFECTIVO ATM INTERNACIO",
  "CUOTA COMERCIO",
  "CUOTAS COMERCIO",
  "TRES CUOTAS CONTADO",
  "TRES CUOTAS PRECIO CONTADO",
  "N/CUOTAS PRECIO CONTADO",
  "PREPAGO EN CUOTAS",
  STAMP_TAX,
] as const;

const SANTANDER_FEED_ROW: Record<string, NodeClass> = {
  "": OBJECT,
  ".Fecha": { k: "date", formats: ["dmy"] },
  ".Descripcion": { k: "enum", values: SANTANDER_FEED_DESCRIPTIONS },
  ".Comercio": { k: "merchant" },
  ".Importe": { k: "amount", families: ["dotInt", "decComma"] },
  ".DescripcionRubro": TEXT,
  ".Ciudad": TEXT,
  ".TipoBen": { k: "enum", values: ["Titular", "Adicional"] },
  ".IndicadorDebeHaber": { k: "enum", values: ["D", "H"] },
};

function rowTable(prefix: string, row: Readonly<Record<string, NodeClass>>): Record<string, NodeClass> {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [`${prefix}${k}`, v]));
}

const SANTANDER_ACCOUNT: NodeClass = { k: "digits", identity: "santanderContract" };

const SANTANDER_CARD_FEED_TABLE: Table = {
  $: OBJECT,
  "$.fetchedAt": TIMESTAMP,
  "$.slides": LIST,
  "$.slides[]": OBJECT,
  "$.slides[].index": { k: "int", max: 9 },
  "$.slides[].currency": CURRENCY,
  "$.slides[].account": SANTANDER_ACCOUNT,
  "$.slides[].rows": ROWS,
  ...rowTable("$.slides[].rows[]", SANTANDER_FEED_ROW),
  "$.slides[].saldoInicial": ROWS,
  ...rowTable("$.slides[].saldoInicial[]", SANTANDER_FEED_ROW),
  // A zero SALDO INICIAL is a real close with nothing billed in that currency.
  "$.slides[].saldoInicial[].Importe": { k: "amount", families: ["dotInt", "decComma"], keepZero: true },
  "$.slides[].droppedSaldoInicial": { k: "int", max: 1 },
  "$.cupos": OBJECT,
  "$.cupos.observedAt": TIMESTAMP,
  "$.cupos.rows": ROWS,
  "$.cupos.rows[]": OBJECT,
  ...under("$.cupos.rows[]", {
    NUMEROCONTRATO: SANTANDER_ACCOUNT,
    NUMEROPAN: DIGITS,
    CODIGOMONEDA: CURRENCY,
    CUPO: PADDED,
    MONTOUTILIZADO: PADDED,
    MONTODISPONIBLE: PADDED,
    GLOSAESTADO: TEXT,
  }),
  "$.cuposError": TEXT,
  "$.accounts": OBJECT,
  "$.accounts.observedAt": TIMESTAMP,
  "$.accounts.rows": ROWS,
  "$.accounts.rows[]": OBJECT,
  ...under("$.accounts.rows[]", {
    NUMEROCONTRATO: SANTANDER_ACCOUNT,
    AGRUPACIONCOMERCIAL: { k: "enum", values: ["CCC", "CCM"] },
    CODIGOMONEDA: CURRENCY,
    MONTODISPONIBLE: PADDED,
    GLOSACORTA: TEXT,
    GLOSAESTADO: TEXT,
  }),
  "$.accountsError": TEXT,
};

// --- Lider BCI card feed -------------------------------------------------------------------------

const LIDER_ROW: Record<string, NodeClass> = {
  "": OBJECT,
  ".descripcion": { k: "merchant" },
  ".fecha": { k: "date", formats: ["dmy"] },
  ".monto": { k: "amount", families: ["jsonInt", "decComma"] },
  ".tipo": CURRENCY,
  /** Never seen filled; the decoder throws on a filled one, so only the empty value is known. */
  ".cuota": { k: "enum", values: [""] },
};

const LIDER_BALANCE: NodeClass = { k: "amount", families: ["plainInt", "decComma"] };

const LIDER_CARD_FEED_TABLE: Table = {
  $: OBJECT,
  "$.observed_at": TIMESTAMP,
  "$.card_last4": DIGITS,
  "$.national": OBJECT,
  "$.national.movimiento": ROWS,
  ...rowTable("$.national.movimiento[]", LIDER_ROW),
  "$.international": OBJECT,
  "$.international.movimiento": ROWS,
  ...rowTable("$.international.movimiento[]", LIDER_ROW),
  "$.international_endpoint": { k: "enum", values: ["movfacturardolar"] },
  "$.international_error": TEXT,
  "$.balances": OBJECT,
  ...under("$.balances", {
    cupoautpesos: LIDER_BALANCE,
    cupoutilpesos: LIDER_BALANCE,
    cupodisppesos: LIDER_BALANCE,
    cupoautdolar: LIDER_BALANCE,
    cupoutildolar: LIDER_BALANCE,
    cupodispdolar: LIDER_BALANCE,
  }),
  "$.balances_error": TEXT,
};

// --- Santander statement JSON --------------------------------------------------------------------

const NATIONAL_ENVELOPE = "AS_TIB_WM02_CONEstCtaNacional_Response";
const INTERNATIONAL_ENVELOPE = "AS_TIB_WM03_CONEstCtaInternacional_Response";

/** The codes `statementJson.ts` maps (national and international); any other is refused there too. */
const STATEMENT_COD_TXS = ["000", "002", "005", "067", "071", "203", "204", "205", "510", "701", "0067", "2000", "2003", "2020", "2510"] as const;

const STATEMENT_ACCOUNT: NodeClass = { k: "digits", identity: "statementAccount" };
const STATEMENT_PAN: NodeClass = { k: "digits", identity: "statementPan" };

const STATEMENT_METADATA = {
  METADATA: OBJECT,
  "METADATA.STATUS": { k: "enum", values: ["0"] },
  "METADATA.DESCRIPCION": { k: "enum", values: ["OK"] },
} satisfies Record<string, NodeClass>;

const NATIONAL_HEADER: Record<string, NodeClass> = {
  CodEnt: DIGITS,
  CentAlta: DIGITS,
  Cuenta: STATEMENT_ACCOUNT,
  Pan: STATEMENT_PAN,
  Nombre: TEXT,
  Direccion: TEXT,
  Comuna: TEXT,
  CodOficina: DIGITS,
  TipoTarjeta: DIGITS,
  TasaIntPeriodo: PADDED,
  TasaIntCuotas: PADDED,
  CupoPesos: PADDED,
  LineaCredito: PADDED,
  MontoUtilizado: PADDED,
  CupoDisponible: PADDED,
  FechaFactAnt: ISO_DAY,
  FechaFactActual: ISO_DAY,
  FechaVenc: ISO_DAY,
  FechaProxFact: ISO_DAY,
  DeudaTotalFact: PADDED,
  PagoMinimo: PADDED,
  TipoCobro: DIGITS,
  MontoCobro: PADDED,
  FechaCargo: ISO_DAY,
  PorcentajeDesc: PADDED,
  TotalComision: PADDED,
  SaldoAnterior: PADDED,
  TotalPagos: PADDED,
  TotalCargosAut: PADDED,
  TotalCompras: PADDED,
  TotalCargos: PADDED,
  SaldoCapitalCuota: PADDED,
  CuotasMes1: PADDED,
  CuotasMes2: PADDED,
  CuotasMes3: PADDED,
  CuotasMes4: PADDED,
  CodAfinidad: DIGITS,
  CodLogo: DIGITS,
  LineaMensaje1: TEXT,
  LineaMensaje2: TEXT,
  LineaMensaje3: TEXT,
  LineaMensaje4: TEXT,
  Frase1: TEXT,
  Frase2: TEXT,
  Frase3: TEXT,
  NombreProductoBen: TEXT,
  NombreProductoAdm: TEXT,
  ...Object.fromEntries([1, 2, 3, 4, 5].flatMap((n) => [[`LineaBen${n}`, TEXT], [`ValorBen${n}`, TEXT], [`LineaAdm${n}`, TEXT], [`ValorAdm${n}`, TEXT]])),
};

const NATIONAL_ROW: Record<string, NodeClass> = {
  Pan: STATEMENT_PAN,
  SegmentoTxs: { k: "enum", values: ["01", "03", "04"] },
  CodComercio: DIGITS,
  RutComercio: { k: "rut" },
  RubroComercio: DIGITS,
  NombreComercio: { k: "merchant" },
  TipoTxs: { k: "enum", values: ["000", "002"] },
  CodTxs: { k: "enum", values: STATEMENT_COD_TXS },
  FechaTxs: ISO_DAY,
  MontoTxs: PADDED,
  NumeroCuotas: { k: "counter" },
  TotalCuotas: { k: "counter" },
  TasaCompraCuotas: PADDED,
  TipoCuota: { k: "enum", values: ["00"] },
  /** The installment total, zero on a row that is no installment. */
  MontoCuota: { k: "amount", families: ["padded"], keepZero: true },
  Microfilm: DIGITS,
  Glosa1: TEXT,
  Glosa2: TEXT,
  Ciudad: TEXT,
  GlosaRubroCom: TEXT,
};

const INTERNATIONAL_HEADER: Record<string, NodeClass> = {
  CodEnt: DIGITS,
  CentAlt: DIGITS,
  Cuenta: STATEMENT_ACCOUNT,
  Pan: STATEMENT_PAN,
  Nombre: TEXT,
  Direccion: TEXT,
  Comuna: TEXT,
  CodOficina: DIGITS,
  CupoDolares: PADDED,
  MontoUtilizado: PADDED,
  CupoDisponible: PADDED,
  FechaFacAnt: ISO_DAY,
  FechaFacAct: ISO_DAY,
  FechaFacProx: ISO_DAY,
  FechaVencimiento: ISO_DAY,
  SaldoAnterior: PADDED,
  Abonos: PADDED,
  TraspasoMonedaNac: PADDED,
  DeudaTotal: PADDED,
  CodAfinidad: DIGITS,
  CodLogo: DIGITS,
};

const INTERNATIONAL_ROW: Record<string, NodeClass> = {
  Pan: STATEMENT_PAN,
  SegmentoTxs: { k: "enum", values: ["01", "03", "04"] },
  TipoTxs: { k: "enum", values: ["000", "002"] },
  FechaTxs: ISO_DAY,
  FechaProceso: ISO_DAY,
  NombreComercio: { k: "merchant" },
  CodPais: { k: "pick", values: ["XAA", "XBB", "XCC"] },
  CiudadComercio: TEXT,
  CodCategoriaComercio: DIGITS,
  CodTxs: { k: "enum", values: STATEMENT_COD_TXS },
  NumeroReferencia: DIGITS,
  MontoOrigen: PADDED,
  MontoTransaccion: PADDED,
  Glosa1: TEXT,
  Glosa2: TEXT,
  TipoMovimiento: TEXT,
  TipoBen: TEXT,
  DesRubro: TEXT,
};

function statementTable(side: "national" | "international"): Record<string, NodeClass> {
  const root = `$.${side}`;
  const national = side === "national";
  const envelope = `${root}.DATA.${national ? NATIONAL_ENVELOPE : INTERNATIONAL_ENVELOPE}`;
  const info = national
    ? under(envelope, { INFO: OBJECT, "INFO.CODERR": { k: "enum", values: ["00"] }, "INFO.DESERR": TEXT, "INFO.MSGUSUARIO": TEXT })
    : under(envelope, { Informacion: OBJECT, "Informacion.Codigo": { k: "enum", values: ["00"] }, "Informacion.Resultado": TEXT, "Informacion.Mensaje": TEXT });
  const rows = `${envelope}.OUTPUT.${national ? "Matriz" : "MATRIZDATOS"}`;
  return {
    [root]: OBJECT,
    ...under(root, STATEMENT_METADATA),
    [`${root}.DATA`]: OBJECT,
    [envelope]: OBJECT,
    ...info,
    [`${envelope}.OUTPUT`]: OBJECT,
    [`${envelope}.OUTPUT.RESPUESTA`]: OBJECT,
    ...under(`${envelope}.OUTPUT.RESPUESTA`, national ? NATIONAL_HEADER : INTERNATIONAL_HEADER),
    [rows]: ROWS,
    [`${rows}[]`]: OBJECT,
    ...under(`${rows}[]`, national ? NATIONAL_ROW : INTERNATIONAL_ROW),
  };
}

const STATEMENT_TABLE: Table = { $: OBJECT, ...statementTable("national"), ...statementTable("international") };

// --- Santander dollar account capture ------------------------------------------------------------

const USD_REQUEST_BODY_TABLE: Table = {
  $: OBJECT,
  "$.accountId": { k: "digits", identity: "usdAccount" },
  "$.currency": { k: "enum", values: ["USD"] }, // convention-ok: the request names the dollar account's currency
  "$.commercialGroup": { k: "enum", values: [""] },
  "$.openingDate": ISO_DAY,
  "$.closingDate": ISO_DAY,
};

const USD_TABLE: Table = {
  $: OBJECT,
  "$.request": OBJECT,
  "$.request.url": { k: "template", name: "usdTransactionsUrl" },
  "$.request.route": { k: "enum", values: ["apigee", "tibco"] },
  "$.request.status": { k: "enumNumber", values: [200] },
  "$.request.receivedAt": TIMESTAMP,
  "$.request.body": { k: "json", table: USD_REQUEST_BODY_TABLE },
  "$.response": OBJECT,
  "$.response.additionalInfo": LIST,
  "$.response.additionalInfo[]": OBJECT,
  "$.response.additionalInfo[].key": { k: "enum", values: ["code-ms", "message-ms"] },
  /** The decoder branches on the code: «00» ok, «BGE0071» no data (message «NO EXISTEN DATOS»). */
  "$.response.additionalInfo[].value": { k: "enum", values: ["00", "", "BGE0071", "NO EXISTEN DATOS"] },
  "$.response.movements": ROWS,
  "$.response.movements[]": OBJECT,
  ...under("$.response.movements[]", {
    accountingDate: ISO_DAY,
    transactionDate: ISO_DAY,
    operationTime: { k: "template", name: "hhmm" },
    newBalance: PADDED,
    codeOperationMovement: DIGITS,
    movementAmount: PADDED,
    observation: { k: "template", name: "usdObservation" },
    /** The wording; the decoder branches on «Rec Or de Pago» (an incoming wire). */
    expandedCode: { k: "enum", values: ["Rec Or de Pago", "Giro en Efectivo por Caja"] },
    movementNumber: DIGITS,
    chargePaymentFlag: { k: "enum", values: ["D", "H"] },
  }),
  "$.meta": OBJECT,
  "$.meta.fetchedAt": TIMESTAMP,
  "$.meta.accountNumber": DROP,
  "$.meta.slideIndex": DROP,
  "$.meta.carouselLabels": DROP,
  "$.meta.route": DROP,
  "$.meta.status": DROP,
  "$.meta.requestFile": DROP,
  "$.meta.responseFile": DROP,
  "$.meta.screenshotFile": DROP,
};

// --- make consistent -----------------------------------------------------------------------------

function rec(v: unknown, where: string): Record<string, unknown> {
  if (!isRecord(v)) throw new Error(`scrub output ${where} is not an object`);
  return v;
}

function list(v: unknown, where: string): unknown[] {
  if (!Array.isArray(v)) throw new Error(`scrub output ${where} is not a list`);
  return v;
}

function optionalList(v: unknown, where: string): unknown[] {
  return v === undefined || v === null ? [] : list(v, where);
}

function str(v: unknown, where: string): string {
  if (typeof v !== "string") throw new Error(`scrub output ${where} is not a string`);
  return v;
}

const dayDiff = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/** Re-date a drawn date leaf to `iso`, in the format it was drawn in; blanks, sentinels and nulls stay. */
function redate(rng: Rng, holder: Record<string, unknown>, key: string, iso: string, formats: readonly DateFormat[]): void {
  const v = holder[key];
  if (typeof v !== "string" || !v.trim() || v.startsWith("0001-01-01")) return;
  holder[key] = renderDate(rng, iso, dateFormatOf(v, formats, key));
}

/** A drawn day far enough into the window for a month of history before it. */
const drawObservationDay = (rng: Rng) => addDaysIso(WINDOW_START, drawInt(rng, 60, 330));

/** A drawn padded amount's width and sign character. */
function paddedShape(v: unknown, where: string): { width: number; sign: "" | "+" | "-" } {
  const shape = amountShapeOf(v, ["padded"], where);
  if (shape.family !== "padded") throw new Error(`${where}: not padded`);
  return shape;
}

function paddedMagnitude(v: unknown, where: string): number {
  const m = /^(\d+)/.exec(str(v, where));
  if (!m) throw new Error(`${where}: not padded`);
  return Number(m[1]);
}

function consistentSantanderCardFeed(rng: Rng, out: unknown): unknown {
  const file = rec(out, "$");
  const fetchedDay = drawObservationDay(rng);
  redate(rng, file, "fetchedAt", fetchedDay, ["isoTimeZ", "isoTimeOffset"]);
  // One close per account, shared by its peso and dollar slides; rows fall after it.
  const closes = new Map<string, string>();
  list(file.slides, "$.slides").forEach((rawSlide, i) => {
    const slide = rec(rawSlide, `$.slides[${i}]`);
    if (typeof slide.index === "number") slide.index = i;
    const account = str(slide.account, `$.slides[${i}].account`);
    const close = closes.get(account) ?? addDaysIso(fetchedDay, -drawInt(rng, 3, 25));
    closes.set(account, close);
    for (const row of optionalList(slide.saldoInicial, "saldoInicial")) redate(rng, rec(row, "saldoInicial[]"), "Fecha", close, ["dmy"]);
    const rows = optionalList(slide.rows, "rows").map((r) => rec(r, "rows[]"));
    for (const row of rows) redate(rng, row, "Fecha", addDaysIso(close, drawInt(rng, 1, Math.max(1, dayDiff(close, fetchedDay)))), ["dmy"]);
    if (slide.currency === "CLP") pairStampTaxes(rng, rows); // convention-ok: the feed's peso slide, where cuota purchases live
  });
  for (const key of ["cupos", "accounts"] as const) {
    const block = file[key];
    if (!isRecord(block)) continue;
    redate(rng, block, "observedAt", fetchedDay, ["isoTimeZ", "isoTimeOffset"]);
  }
  if (isRecord(file.cupos)) {
    for (const raw of optionalList(file.cupos.rows, "$.cupos.rows")) {
      const row = rec(raw, "$.cupos.rows[]");
      // CUPO = utilizado + disponible, in cents (the decoder checks it).
      const used = drawInt(rng, 0, 400_000_000);
      const available = drawInt(rng, 0, 900_000_000);
      const { width } = paddedShape(row.CUPO, "CUPO");
      row.MONTOUTILIZADO = renderPadded(used, paddedShape(row.MONTOUTILIZADO, "MONTOUTILIZADO").width, "");
      row.MONTODISPONIBLE = renderPadded(available, paddedShape(row.MONTODISPONIBLE, "MONTODISPONIBLE").width, "");
      row.CUPO = renderPadded(used + available, width, "");
    }
  }
  return file;
}

/**
 * A «cuota comercio» purchase and its stamp-tax row share day and merchant; the tax is the one
 * the decree's rate gives for a drawn count, so the decoder's count path is exercised.
 */
function pairStampTaxes(rng: Rng, rows: Record<string, unknown>[]): void {
  const taxes = rows.filter((r) => r.Descripcion === STAMP_TAX);
  const purchases = rows.filter((r) => /^CUOTAS? COMERCIO$/.test(String(r.Descripcion)) && typeof r.Comercio === "string" && !/^CUOT:/i.test(r.Comercio));
  taxes.forEach((tax, i) => {
    const purchase = purchases[i];
    if (!purchase) return;
    tax.Fecha = purchase.Fecha;
    tax.Comercio = purchase.Comercio;
    const principal = drawInt(rng, 100_000, 900_000);
    purchase.Importe = renderDotInt(principal, false);
    tax.Importe = renderDotInt(Math.round(principal * 0.00066 * (drawInt(rng, 2, 10) + 1)), false);
  });
}

function consistentLiderCardFeed(rng: Rng, out: unknown): unknown {
  const file = rec(out, "$");
  const observedDay = drawObservationDay(rng);
  redate(rng, file, "observed_at", observedDay, ["isoTimeOffset", "isoTimeZ"]);
  for (const side of ["national", "international"] as const) {
    const block = file[side];
    if (!isRecord(block)) continue;
    for (const row of list(block.movimiento, `$.${side}.movimiento`)) {
      redate(rng, rec(row, "movimiento[]"), "fecha", addDaysIso(observedDay, -drawInt(rng, 0, 30)), ["dmy"]);
    }
  }
  if (isRecord(file.balances)) {
    const b = file.balances;
    // The contract holds limit = used + available to the cent.
    for (const [aut, util, disp] of [["cupoautpesos", "cupoutilpesos", "cupodisppesos"], ["cupoautdolar", "cupoutildolar", "cupodispdolar"]] as const) {
      // The bank prints each figure with its own count of decimals («123,45» beside «9,9»): draw in
      // units of the finest one, as multiples the coarsest one renders exactly.
      const decimalsOf = (key: string): number => {
        const shape = amountShapeOf(b[key], ["plainInt", "decComma"], key);
        return shape.family === "decComma" ? shape.decimals : 0;
      };
      const keys = [aut, util, disp];
      const finest = Math.max(...keys.map(decimalsOf));
      const step = 10 ** (finest - Math.min(...keys.map(decimalsOf)));
      const render = (key: string, units: number): string => {
        const d = decimalsOf(key);
        const own = units / 10 ** (finest - d);
        return d > 0 ? renderDecComma(own, d, false) : String(own);
      };
      const used = drawInt(rng, 0, 200_000) * step;
      const available = drawInt(rng, 0, 200_000) * step;
      b[util] = render(util, used);
      b[disp] = render(disp, available);
      b[aut] = render(aut, used + available);
    }
  }
  return file;
}

/** Codes whose rows never carry cuotas (`nationalRowToLine` throws on one that does). */
const NO_CUOTA_CODES = new Set(["067", "510", "204"]);

function consistentStatement(rng: Rng, out: unknown): unknown {
  const pair = rec(out, "$");
  const close = addDaysIso(WINDOW_START, drawInt(rng, 60, 300));
  const files: { name: string; body: unknown }[] = [];
  const extracto = String(drawInt(rng, 100, 999));
  let account: string | null = null;
  for (const side of ["national", "international"] as const) {
    const body = pair[side];
    if (body === null || body === undefined) continue;
    const national = side === "national";
    const envelope = rec(rec(rec(body, side).DATA, "DATA")[national ? NATIONAL_ENVELOPE : INTERNATIONAL_ENVELOPE], "envelope");
    const output = rec(envelope.OUTPUT, "OUTPUT");
    const header = rec(output.RESPUESTA, "RESPUESTA");
    const dates: [string, number][] = national
      ? [["FechaFactAnt", -30], ["FechaFactActual", 0], ["FechaVenc", 15], ["FechaProxFact", 30]]
      : [["FechaFacAnt", -30], ["FechaFacAct", 0], ["FechaVencimiento", 15], ["FechaFacProx", 30]];
    for (const [key, offset] of dates) redate(rng, header, key, addDaysIso(close, offset), ["iso"]);
    const cuenta = str(header.Cuenta, "Cuenta");
    if (account !== null && account !== cuenta) throw new Error("the national and international statements name two accounts");
    account = cuenta;
    for (const raw of optionalList(output[national ? "Matriz" : "MATRIZDATOS"], "rows")) {
      const row = rec(raw, "row");
      const day = addDaysIso(close, -drawInt(rng, 0, 29));
      redate(rng, row, "FechaTxs", day, ["iso"]);
      if (!national) redate(rng, row, "FechaProceso", addDaysIso(day, drawInt(rng, 0, 3)), ["iso"]);
      if (national) consistentCuotas(rng, row);
    }
    files.push({ name: `${cuenta}-extracto-${extracto}-estadoCuenta${national ? "Nacional" : "Internacional"}.json`, body });
  }
  if (files.length === 0) throw new Error("no statement to scrub");
  return { files };
}

/** NumeroCuotas ≤ TotalCuotas, none on the codes that carry none, and a total that is count × cuota. */
function consistentCuotas(rng: Rng, row: Record<string, unknown>): void {
  const total = str(row.TotalCuotas, "TotalCuotas");
  const number = str(row.NumeroCuotas, "NumeroCuotas");
  if (NO_CUOTA_CODES.has(str(row.CodTxs, "CodTxs")) || /^0+$/.test(total)) {
    row.TotalCuotas = "0".repeat(total.length);
    row.NumeroCuotas = "0".repeat(number.length);
    return;
  }
  const count = Number(total);
  if (!/^0+$/.test(number)) row.NumeroCuotas = String(drawInt(rng, 1, count)).padStart(number.length, "0");
  const cuota = paddedMagnitude(row.MontoTxs, "MontoTxs");
  const shape = paddedShape(row.MontoCuota, "MontoCuota");
  row.MontoCuota = renderPadded(cuota * count, shape.width, shape.sign);
}

/** The balance after each row chains to the next older row's; D rows are negative, H positive. */
function consistentUsd(rng: Rng, out: unknown): unknown {
  const capture = rec(out, "$");
  const request = rec(capture.request, "$.request");
  const fetchedDay = drawObservationDay(rng);
  redate(rng, request, "receivedAt", fetchedDay, ["isoTimeZ", "isoTimeOffset"]);
  if (isRecord(capture.meta)) redate(rng, capture.meta, "fetchedAt", fetchedDay, ["isoTimeZ", "isoTimeOffset"]);
  const body = rec(parseJsonQuietly(str(request.body, "$.request.body"), "$.request.body"), "$.request.body");
  redate(rng, body, "closingDate", fetchedDay, ["iso"]);
  redate(rng, body, "openingDate", addDaysIso(fetchedDay, -41), ["iso"]);
  request.body = JSON.stringify(body);
  const response = rec(capture.response, "$.response");
  const rows = optionalList(response.movements, "$.response.movements").map((r) => rec(r, "movements[]"));
  let day = addDaysIso(fetchedDay, -drawInt(rng, 0, 3));
  let number = drawInt(rng, 100_000_000, 900_000_000);
  const signed: number[] = [];
  for (const row of rows) {
    redate(rng, row, "accountingDate", day, ["iso"]);
    redate(rng, row, "transactionDate", addDaysIso(day, -drawInt(rng, 0, 1)), ["iso"]);
    const width = str(row.movementNumber, "movementNumber").length;
    row.movementNumber = String(number).padStart(width, "0");
    const magnitude = drawInt(rng, 1_000, 500_000);
    const debit = row.chargePaymentFlag === "D";
    row.movementAmount = renderPadded(magnitude, paddedShape(row.movementAmount, "movementAmount").width, debit ? "-" : "");
    signed.push(debit ? -magnitude : magnitude);
    day = addDaysIso(day, -drawInt(rng, 0, 5));
    number -= drawInt(rng, 1, 5);
  }
  // Newest first: the oldest row's balance is drawn, each newer one adds its own amount.
  let balance = signed.reduce((a, b) => a + Math.abs(b), 0) + drawInt(rng, 1_000, 1_000_000);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const amount = signed[i];
    if (row === undefined || amount === undefined) throw new Error(`movements[${i}] missing`);
    if (i < rows.length - 1) balance += amount;
    row.newBalance = renderPadded(balance, paddedShape(row.newBalance, "newBalance").width, "");
  }
  return { ...capture, configured_account_number: str(body.accountId, "accountId") };
}

type KindSpec = { table: Table; consistent: (rng: Rng, out: unknown) => unknown };

const SPECS: Record<ScrubKind, KindSpec> = {
  "santander.card_feed": { table: SANTANDER_CARD_FEED_TABLE, consistent: consistentSantanderCardFeed },
  "lider.card_feed": { table: LIDER_CARD_FEED_TABLE, consistent: consistentLiderCardFeed },
  "santander.statement_json": { table: STATEMENT_TABLE, consistent: consistentStatement },
  "santander.usd_checking": { table: USD_TABLE, consistent: consistentUsd },
};

/** What a kind's output may repeat from its source (its allowlisted enums and template words). */
export function scrubExemptions(kind: ScrubKind): LeakExemptions {
  return exemptionsOf([SPECS[kind].table]);
}

/**
 * Scrub one capture into a fixture. Inputs: a card feed's parsed file; for statement JSON
 * `{national, international}` (the two bodies of one extracto, international may be null); for
 * the dollar account `{request, response, meta}`. Throws `ScrubAbortError` on anything the table
 * does not classify and `ScrubLeakError` when the output repeats a source value.
 */
export function scrubCapture(kind: ScrubKind, source: unknown, rng: Rng): unknown {
  const spec = SPECS[kind];
  const fixture = spec.consistent(rng, scrubWithTable(newScrubContext(rng), spec.table, source));
  assertNoLeak(source, fixture, scrubExemptions(kind));
  return fixture;
}

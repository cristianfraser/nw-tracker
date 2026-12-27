import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { partialMovementNote } from "./checkingPartialMovementsImport.js";
import {
  buildFlowsCheckingIncomePayload,
  loadCapitalReturnClaimsAndOffers,
} from "./flowsCheckingInflows.js";
import {
  isExcludedCheckingInflow,
} from "./checkingDescriptionPredicates.js";

function insertCheckingCartolaCredit(
  accountId: number,
  occurredOn: string,
  amountClp: number,
  description: string,
  opts: { cartolaMonth: string; branch?: string; doc?: string; idx: number }
): number {
  const branch = opts.branch ?? "Agustinas";
  const docPart = opts.doc ? `|doc:${opts.doc}` : "";
  const note =
    `import:cartola|${opts.cartolaMonth}|${branch}|${description}` +
    `${docPart}|on:${occurredOn}|amt:${amountClp}|idx:${opts.idx}`;
  const ins = db
    .prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
       VALUES (?, ?, 'clp', ?, ?, NULL)`
    )
    .run(accountId, amountClp, occurredOn, note);
  stateListingFactsOfFixtures();
  return Number(ins.lastInsertRowid);
}

function insertCheckingCartolaWithdrawal(
  accountId: number,
  occurredOn: string,
  amountClp: number,
  description: string,
  opts: { cartolaMonth: string; branch?: string; doc?: string; idx: number }
): number {
  const branch = opts.branch ?? "Agustinas";
  const docPart = opts.doc ? `|doc:${opts.doc}` : "";
  const note =
    `import:cartola|${opts.cartolaMonth}|${branch}|${description}` +
    `${docPart}|on:${occurredOn}|amt:${amountClp}|idx:${opts.idx}`;
  const ins = db
    .prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
       VALUES (?, ?, 'clp', ?, ?, NULL)`
    )
    .run(accountId, amountClp, occurredOn, note);
  stateListingFactsOfFixtures();
  return Number(ins.lastInsertRowid);
}

function deleteCheckingMovements(ids: readonly number[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  db.prepare(`DELETE FROM movements WHERE id IN (${placeholders})`).run(...ids);
}

function deleteManualIncome(ids: readonly number[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  db.prepare(`DELETE FROM income_entries WHERE id IN (${placeholders})`).run(...ids);
}

describe("flowsCheckingInflows", () => {
  it("excludes DAP ABONADO credits paired with Mercado Capitales cargo", () => {
    const corrienteId = checkingAccountId();
    const cargoId = insertCheckingCartolaWithdrawal(
      corrienteId,
      "2099-08-01",
      -10_000_000,
      "00350323026401111111",
      { cartolaMonth: "2099-08", doc: "3381144", idx: 9998701 }
    );
    const abonoId = insertCheckingCartolaCredit(
      corrienteId,
      "2099-08-05",
      10_050_000,
      "DAP 026401111111 ABONADO",
      { cartolaMonth: "2099-08", doc: "1111111", idx: 9998702 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.lines.some((l) => l.movement_id === abonoId)).toBe(false);

    deleteCheckingMovements([cargoId, abonoId]);
  });

  it("excludes corriente↔vista internet traspaso credits by description", () => {
    expect(
      isExcludedCheckingInflow("TRASPASO INTERNET DESDE CTA. CT.")
    ).toBe(true);
    expect(isExcludedCheckingInflow("TRASPASO INTERNET A CTA. CTE.")).toBe(true);
    expect(isExcludedCheckingInflow("Traspaso Internet de Cuenta Vista")).toBe(true);
    expect(isExcludedCheckingInflow("Traspaso Internet a Cuenta Vista")).toBe(true);
  });

  it("excludes Buda.com crypto exchange transfer credits by description", () => {
    expect(isExcludedCheckingInflow("0123456785 Transf. BUDA COM SPA")).toBe(true);
    expect(isExcludedCheckingInflow("Transf. BUDA COM SPA")).toBe(true);
    expect(isExcludedCheckingInflow("TRANSFERENCIA REMUNERACIONES EMPRESA SA")).toBe(false);
  });

  it("excludes AFP 10% retiro checking abonos by description", () => {
    expect(isExcludedCheckingInflow("Abono 10% AFP")).toBe(true);
    expect(isExcludedCheckingInflow("0769604243 RET O ANTI PREV AFP UNO")).toBe(true);
  });

  it("excludes checking credits paired with AFP retiro ledger rows (bidirectional date lag)", () => {
    const corrienteId = checkingAccountId();
    const afpId = db
      .prepare(
        `SELECT a.id FROM accounts a
         JOIN asset_groups g ON g.id = a.asset_group_id
         WHERE g.slug LIKE '%__afp' OR g.slug = 'afp'
         LIMIT 1`
      )
      .get() as { id: number } | undefined;
    if (afpId == null) return;

    const retiroId = Number(
      db
        .prepare(
          `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, units_delta)
           VALUES (?, ?, 'clp', ?, ?, NULL)`
        )
        .run(
          afpId.id,
          -1_292_108,
          "2099-03-29",
          "import:excel|retiro-10pct|UNO-Fondo-A|209903|vitest-retiro",
        ).lastInsertRowid
    );
    const creditId = insertCheckingCartolaCredit(
      corrienteId,
      "2099-03-17",
      1_292_108,
      "ABONO TRANSFERENCIA ELECTRONICA",
      { cartolaMonth: "2099-03", idx: 9998301 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.lines.some((l) => l.movement_id === creditId)).toBe(false);

    deleteCheckingMovements([retiroId, creditId]);
  });

  it("includes generic salary-like abonos", () => {
    const corrienteId = checkingAccountId();
    const creditId = insertCheckingCartolaCredit(
      corrienteId,
      "2099-06-15",
      3_500_000,
      "TRANSFERENCIA REMUNERACIONES EMPRESA SA",
      { cartolaMonth: "2099-06", idx: 9998601 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    const line = payload.lines.find((l) => l.movement_id === creditId);
    expect(line).toBeDefined();
    expect(line?.amount_clp).toBe(3_500_000);
    expect(line?.description).toContain("REMUNERACIONES");

    deleteCheckingMovements([creditId]);
  });

  it("lists a daily-feed credit as income before its cartola, and once only after it", () => {
    const corrienteId = checkingAccountId();
    const partialNote = partialMovementNote({
      occurred_on: "2099-07-31",
      amount_clp: 2_222_222,
      description: "0076000000K REMUNERACIONES JULIO 2099",
      document_no: "",
    });
    const partialId = Number(
      db
        .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, 2222222, 'clp', '2099-07-31', ?)`)
        .run(corrienteId, partialNote).lastInsertRowid
    );
    stateListingFactsOfFixtures();
    try {
      const before = buildFlowsCheckingIncomePayload().lines.filter((l) => l.amount_clp === 2_222_222);
      expect(before.map((l) => [l.movement_id, l.description])).toEqual([[partialId, "0076000000K REMUNERACIONES JULIO 2099"]]);

      // The cartola row lands but the daily row was not pruned (a re-import that skipped the month).
      const cartolaId = insertCheckingCartolaCredit(corrienteId, "2099-07-31", 2_222_222, "0076000000K REMUNERACIONES JULIO 2099", {
        cartolaMonth: "2099-07",
        idx: 9998701,
      });
      const after = buildFlowsCheckingIncomePayload().lines.filter((l) => l.amount_clp === 2_222_222);
      expect(after.map((l) => l.movement_id)).toEqual([cartolaId]);
      deleteCheckingMovements([cartolaId]);
    } finally {
      deleteCheckingMovements([partialId]);
    }
  });

  it("includes REMUNERACION abono even when same-day traspaso to vista pairs by amount", () => {
    const corrienteId = checkingAccountId();
    const creditId = insertCheckingCartolaCredit(
      corrienteId,
      "2099-02-28",
      1_222_214,
      "EJEMPLOSOFT",
      { cartolaMonth: "2099-02", branch: "G.Finanzas 0795794751 REMUNERACION", idx: 9998801 }
    );
    const withdrawalId = insertCheckingCartolaWithdrawal(
      corrienteId,
      "2099-02-28",
      -1_222_214,
      "Traspaso Internet a Cuentamática",
      { cartolaMonth: "2099-02", idx: 9998802 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.lines.some((l) => l.movement_id === creditId)).toBe(true);

    deleteCheckingMovements([creditId, withdrawalId]);
  });

  it("keeps corriente REMUNERACION as income while corriente→vista traspaso legs cancel", () => {
    const corrienteId = checkingAccountId();
    const vistaId = cartolaCashAccountIdOptional("cuenta_vista");
    if (vistaId == null) return;

    const salaryId = insertCheckingCartolaCredit(
      corrienteId,
      "2099-02-28",
      1_222_214,
      "EJEMPLOSOFT",
      { cartolaMonth: "2099-02", branch: "G.Finanzas 0795794751 REMUNERACION", idx: 9998810 }
    );
    const traspasoOutId = insertCheckingCartolaWithdrawal(
      corrienteId,
      "2099-02-28",
      -1_222_214,
      "Traspaso Internet a Cuentamática",
      { cartolaMonth: "2099-02", idx: 9998811 }
    );
    const traspasoInId = insertCheckingCartolaCredit(
      vistaId,
      "2099-02-28",
      1_222_214,
      "Traspaso Internet desde Cta.Ct",
      { cartolaMonth: "2099-02", branch: "401", idx: 9998812 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.lines.some((l) => l.movement_id === salaryId)).toBe(true);
    expect(payload.lines.some((l) => l.movement_id === traspasoInId)).toBe(false);

    deleteCheckingMovements([salaryId, traspasoOutId, traspasoInId]);
  });

  it("excludes Fintual and reserva incoming transfers by description", () => {
    expect(isExcludedCheckingInflow("0768106274 Transf a FINTUAL ADMINISTRADORA G")).toBe(
      true
    );
    expect(isExcludedCheckingInflow("0768106274 Transf. Fintual AGF")).toBe(true);
    expect(isExcludedCheckingInflow("TRASPASO A FONDO RESERVA")).toBe(true);
  });

  it("keeps as income a credit that may be a Fintual wire sent back, until a person says so", () => {
    const corrienteId = checkingAccountId();
    const amountClp = 4_401_337;

    const withdrawalId = insertCheckingCartolaWithdrawal(
      corrienteId,
      "2099-03-06",
      -amountClp,
      "0768106274 Transf a FINTUAL ADMINISTRADORA G",
      { cartolaMonth: "2099-03", idx: 9998400 }
    );
    const creditId = insertCheckingCartolaCredit(
      corrienteId,
      "2099-03-09",
      amountClp,
      "ABONO TRANSFERENCIA ELECTRONICA",
      { cartolaMonth: "2099-03", idx: 9998401 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.lines.some((l) => l.movement_id === creditId)).toBe(true);
    expect(loadCapitalReturnClaimsAndOffers().offers.wires.get(withdrawalId)).toEqual([[creditId]]);

    deleteCheckingMovements([withdrawalId, creditId]);
  });

  it("excludes credits paired with internal checking withdrawals", () => {
    const corrienteId = checkingAccountId();
    const vistaId = cartolaCashAccountIdOptional("cuenta_vista");
    if (vistaId == null) return;

    const withdrawalId = insertCheckingCartolaWithdrawal(
      corrienteId,
      "2099-07-01",
      -500_000,
      "Traspaso Internet a Cuenta Vista",
      { cartolaMonth: "2099-07", idx: 9998501 }
    );
    const creditId = insertCheckingCartolaCredit(
      vistaId,
      "2099-07-01",
      500_000,
      "Traspaso Internet desde Cta.Ct",
      { cartolaMonth: "2099-07", idx: 9998502 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.lines.some((l) => l.movement_id === creditId)).toBe(false);

    deleteCheckingMovements([withdrawalId, creditId]);
  });

  it("keeps a third party's transfer in income beside a same-day wire to another bank", () => {
    const corrienteId = checkingAccountId();
    const vistaId = cartolaCashAccountIdOptional("cuenta_vista");
    if (vistaId == null) return;

    const withdrawalId = insertCheckingCartolaWithdrawal(
      corrienteId,
      "2099-07-02",
      -500_000,
      "Transf. Internet a otro Bancos",
      { cartolaMonth: "2099-07", idx: 9998503 }
    );
    const creditId = insertCheckingCartolaCredit(
      vistaId,
      "2099-07-02",
      500_000,
      "0012345678 Transf. Ana P",
      { cartolaMonth: "2099-07", idx: 9998504 }
    );

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.lines.some((l) => l.movement_id === creditId)).toBe(true);

    deleteCheckingMovements([withdrawalId, creditId]);
  });

  it("returns manual income_entries alongside cartola lines", () => {
    const ins = db
      .prepare(
        `INSERT INTO income_entries (amount_minor, received_on, source, note)
         VALUES (?, ?, ?, ?)`
      )
      .run(250_000, "2099-05-01", "Bono", "vitest-manual-income");
    const manualId = Number(ins.lastInsertRowid);

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.manual.some((m) => m.id === manualId)).toBe(true);
    expect(payload.manual.find((m) => m.id === manualId)?.origin).toBe("manual");

    deleteManualIncome([manualId]);
  });

  it("lists every income entry: the note is provenance, never a filter", () => {
    const ins = db
      .prepare(
        `INSERT INTO income_entries (amount_minor, received_on, source, note)
         VALUES (?, ?, ?, ?)`
      )
      .run(1, "2099-04-01", "Vitest", "import:excel|vitest provenance text");
    const entryId = Number(ins.lastInsertRowid);

    const payload = buildFlowsCheckingIncomePayload();
    expect(payload.manual.some((m) => m.id === entryId)).toBe(true);

    deleteManualIncome([entryId]);
  });
});

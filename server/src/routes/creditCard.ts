/** Credit-card installments, purchases, statement lines, web-paste/PDF imports, config. Split verbatim from index.ts; paths unchanged. */
import express from "express";
import {
  deleteManualCcInstallmentPurchase,
  setStatementLineCuotas,
  updateManualCcInstallmentPurchase,
} from "../ccInstallmentManual.js";
import { deleteCcWebPasteStatementLine } from "../ccStatementLineDelete.js";
import {
  AnnulmentConflictError,
  markAnnulledPurchaseManually,
  undoManualAnnulledPurchase,
} from "../ccAnnulledPurchaseManual.js";
import { recomputeCcBillingMonthBalances } from "../ccBillingMonthBalancesRecompute.js";
import {
  applyCreditCardConfigPatch,
  getCreditCardAccountConfig,
  isCreditCardAccountId,
  parseCreditCardConfigPatch,
} from "../ccAccountConfig.js";
import { confirmOneCard, confirmTwoCards } from "../cards/cardAccountSplit.js";
import { cardClosingDto, markCardClosed } from "../cards/cardClosedByHand.js";
import { loadCreditCardBillingConfig } from "../cards/config.js";
import {
  accountImportSpecs,
  importCcStatementPdfUpload,
  importCcWebPaste,
  importCuentaVistaWebPaste,
  importCheckingCartolaXlsx,
  assertCheckingUploadAccount,
  importCheckingCartolaFromRecentXlsxUpload,
} from "../accountImports.js";
import { bankAccountMovementsKind } from "nw-tracker-contracts";
import type { CardUnverifiedStatementsResponse } from "nw-tracker-contracts/dto";
import { applyBankAccountMovements } from "../bankAccountMovementsApply.js";
import { retryPaidWithdrawals } from "../fintualPaidWithdrawals.js";
import { movementWrite } from "../movementWrites.js";
import { requestFeederParse } from "../ingestFeeder.js";
import { uploadFields, uploadSingle } from "../uploadMiddleware.js";
import { uploadDepositCertificate } from "../depositCertificateUpload.js";
import { uploadPensionCertificates } from "../pensionCertificateUpload.js";
import { accountIdFromReq, answeringUnavailable, parseBody } from "./shared.js";
import {
  annulledPurchaseCreateSchema,
  cardAccountsJoinSchema,
  cardClosedPutSchema,
  ccPurchasePatchSchema,
  lineCuotasSchema,
  statementAcceptanceSchema,
  webPasteSchema,
} from "nw-tracker-contracts/requests/creditCard";
import { InputError, writeHandler } from "../inputError.js";
import { acceptUnverifiedStatement, unverifiedStatementsOf, withdrawStatementAcceptance } from "../cards/statementAcceptance.js";

/** The path's account id, or a 400: a bad one never reads as «every card». */
function cardIdFromReq(req: express.Request): number {
  const id = accountIdFromReq({ params: { id: String(req.params.id) } });
  if (!Number.isInteger(id) || id <= 0) throw new InputError("invalid account id");
  return id;
}

function statementIdFromReq(req: express.Request): number {
  const id = Number(req.params.statementId);
  if (!Number.isInteger(id) || id <= 0) throw new InputError("invalid statement id");
  return id;
}

export function registerCreditCardRoutes(app: express.Express): void {
app.patch("/api/accounts/:id/cc-purchases/:purchaseId", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const purchaseId = Number(req.params.purchaseId);
  if (!Number.isFinite(purchaseId) || purchaseId <= 0) {
    res.status(400).json({ error: "invalid purchase id" });
    return;
  }
  const body = parseBody(ccPurchasePatchSchema, req);
  updateManualCcInstallmentPurchase(id, purchaseId, {
    purchase_date: body.purchase_date ?? undefined,
    total_amount: body.total_amount ?? undefined,
    cuotas_totales: body.cuotas_totales ?? undefined,
    merchant: body.merchant ?? undefined,
    description: body.description ?? undefined,
  });
  res.json({ ok: true });
}));

app.delete("/api/accounts/:id/cc-purchases/:purchaseId", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const purchaseId = Number(req.params.purchaseId);
  if (!Number.isFinite(purchaseId) || purchaseId <= 0) {
    res.status(400).json({ error: "invalid purchase id" });
    return;
  }
  deleteManualCcInstallmentPurchase(id, purchaseId);
  res.json({ ok: true });
}));

// The card's statements no check verified, and the owner's acceptance of one as it stands (`cards/statementAcceptance.ts`).
app.get("/api/accounts/:id/cc-unverified-statements", writeHandler((req, res) => {
  const body: CardUnverifiedStatementsResponse = { statements: unverifiedStatementsOf(cardIdFromReq(req)) };
  res.json(body);
}));
app.put("/api/accounts/:id/cc-statements/:statementId/acceptance", writeHandler((req, res) => {
  res.json(acceptUnverifiedStatement(cardIdFromReq(req), statementIdFromReq(req), parseBody(statementAcceptanceSchema, req).basis));
}));
app.delete("/api/accounts/:id/cc-statements/:statementId/acceptance", writeHandler((req, res) => {
  res.json(withdrawStatementAcceptance(cardIdFromReq(req), statementIdFromReq(req)));
}));

app.delete("/api/accounts/:id/cc-statement-lines/:lineId", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const lineId = Number(req.params.lineId);
  if (!Number.isFinite(lineId) || lineId <= 0) {
    res.status(400).json({ error: "invalid statement line id" });
    return;
  }
  deleteCcWebPasteStatementLine(id, lineId);
  res.json({ ok: true });
}));

app.post("/api/accounts/:id/annulled-purchases", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const body = parseBody(annulledPurchaseCreateSchema, req);
  const annulled = markAnnulledPurchaseManually(id, body.line_id, body.annulled_on);
  res.json({ ok: true, annulled_purchase_id: annulled.id });
}));

app.delete("/api/accounts/:id/annulled-purchases/:annulId", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const annulId = Number(req.params.annulId);
  if (!Number.isInteger(annulId) || annulId <= 0) {
    res.status(400).json({ error: "invalid annulled purchase id" });
    return;
  }
  try {
    undoManualAnnulledPurchase(id, annulId);
  } catch (err) {
    if (err instanceof AnnulmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    throw err;
  }
  res.json({ ok: true });
}));

app.put("/api/accounts/:id/cc-statement-lines/:lineId/cuotas", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const lineId = Number(req.params.lineId);
  if (!Number.isFinite(lineId) || lineId <= 0) {
    res.status(400).json({ error: "invalid statement line id" });
    return;
  }
  const { cuotas_totales: cuotas } = parseBody(lineCuotasSchema, req);
  const purchaseId = setStatementLineCuotas(id, lineId, cuotas);
  res.json({ ok: true, purchase_id: purchaseId });
}));

app.get("/api/accounts/:id/import-specs", (req, res) => {
  const id = accountIdFromReq(req);
  if (!Number.isFinite(id) || id <= 0) {
    res.status(400).json({ error: "invalid account id" });
    return;
  }
  res.json(accountImportSpecs(id));
});

app.post(
  "/api/accounts/:id/imports/cc-web-paste",
  writeHandler(async (req, res) => {
    const id = accountIdFromReq(req);
    const { text } = parseBody(webPasteSchema, req);
    res.json(await importCcWebPaste(id, text));
  })
);

app.post("/api/accounts/:id/imports/cuenta-vista-web-paste", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const { text } = parseBody(webPasteSchema, req);
  // The pasted rows were read now: a row the bank dated after today is stored today.
  res.json(movementWrite(() => importCuentaVistaWebPaste(id, text, new Date())));
}));

app.post(
  "/api/accounts/:id/imports/cc-statement-pdf",
  uploadFields([
    { name: "clp", maxCount: 1 },
    { name: "usd", maxCount: 1 },
    { name: "file", maxCount: 2 },
  ]) as unknown as express.RequestHandler,
  writeHandler(async (req, res) => {
    const id = accountIdFromReq(req);
    const files = req.files as Record<string, { originalname: string; buffer: Buffer }[]> | undefined;
    const uploads: { originalname: string; buffer: Buffer }[] = [];
    for (const key of ["clp", "usd", "file"] as const) {
      for (const f of files?.[key] ?? []) {
        uploads.push({ originalname: f.originalname, buffer: f.buffer });
      }
    }
    if (!uploads.length) {
      res.status(400).json({ error: "Upload at least one PDF (field clp, usd, or file)" });
      return;
    }
    res.json(await importCcStatementPdfUpload(id, uploads));
  })
);

app.post(
  "/api/accounts/:id/imports/checking-recent-xlsx",
  uploadSingle("file") as unknown as express.RequestHandler,
  // The ingest service decodes the workbook (`/parse/santander.checking_xlsx`); a monthly cartola
  // uploaded here instead (not an «últimos movimientos» workbook) stays on the server's own path
  // until the cartolas move to ingest.
  writeHandler(async (req, res) => {
    // The listing was read when the user uploaded it: a row the bank dated after that day is a
    // post-cutoff movement and is stored on it.
    const uploadedAt = new Date();
    const id = accountIdFromReq(req);
    const f = req.file;
    if (!f) {
      res.status(400).json({ error: "file is required" });
      return;
    }
    assertCheckingUploadAccount(id);
    const parsed = await requestFeederParse("santander.checking_xlsx", f.buffer, f.originalname);
    if (parsed.status === "unavailable") {
      res.status(503).json({ error: `The file could not be read: ${parsed.message}` });
      return;
    }
    if (parsed.status === "unreadable") {
      res.status(400).json({ error: parsed.message });
      return;
    }
    if (parsed.status === "not_this_format") {
      res.json(await importCheckingCartolaFromRecentXlsxUpload(id, f.buffer, f.originalname));
      return;
    }
    if (parsed.result.kind !== bankAccountMovementsKind.kind || parsed.result.schema_version !== bankAccountMovementsKind.schema_version) {
      throw new Error(`ingest answered ${parsed.result.kind} v${parsed.result.schema_version}, not ${bankAccountMovementsKind.kind}`);
    }
    const payload = bankAccountMovementsKind.payload.parse(parsed.result.payload);
    const { account_id: _accountId, ...applied } = movementWrite(() => {
      const details = applyBankAccountMovements(payload, f.originalname, uploadedAt);
      retryPaidWithdrawals();
      return details;
    });
    res.json({ format: "ultimos_movimientos" as const, ...applied, parse_errors: payload.rejected_rows });
  })
);

app.post(
  "/api/accounts/:id/imports/checking-cartola-xlsx",
  uploadSingle("file") as unknown as express.RequestHandler,
  writeHandler(async (req, res) => {
    const id = accountIdFromReq(req);
    const f = req.file;
    if (!f) {
      res.status(400).json({ error: "file is required" });
      return;
    }
    const replaceMonth =
      typeof req.query.replaceMonth === "string" ? req.query.replaceMonth : undefined;
    res.json(await importCheckingCartolaXlsx(id, f.buffer, f.originalname, { replaceMonth }));
  })
);

app.post(
  "/api/accounts/:id/imports/deposit-certificate-pdf",
  uploadSingle("file") as unknown as express.RequestHandler,
  writeHandler(answeringUnavailable(async (req, res) => {
    if (!req.file) throw new InputError("file is required");
    res.json(await uploadDepositCertificate(accountIdFromReq(req), req.file.buffer));
  }))
);

const pensionCertificateFiles = uploadFields([
  { name: "contributions", maxCount: 1 },
  { name: "movements", maxCount: 1 },
]) as unknown as express.RequestHandler;

const pensionCertificatesOf = (req: express.Request): (Buffer | undefined)[] => {
  const files = req.files as Record<string, { buffer: Buffer }[]> | undefined;
  return ["contributions", "movements"].map((name) => files?.[name]?.[0]?.buffer);
};

app.post(
  "/api/accounts/:id/imports/pension-certificates-pdf",
  pensionCertificateFiles,
  writeHandler(answeringUnavailable(async (req, res) => {
    res.json(await uploadPensionCertificates(accountIdFromReq(req), pensionCertificatesOf(req)));
  }))
);

app.post(
  "/api/imports/pension-certificates-pdf",
  pensionCertificateFiles,
  writeHandler(answeringUnavailable(async (req, res) => {
    res.json(await uploadPensionCertificates(null, pensionCertificatesOf(req)));
  }))
);

app.get("/api/accounts/:id/credit-card-config", (req, res) => {
  const id = accountIdFromReq(req);
  if (!isCreditCardAccountId(id)) {
    res.status(404).json({ error: "not a credit-card account" });
    return;
  }
  res.json({ config: getCreditCardAccountConfig(id) });
});

app.patch("/api/accounts/:id/credit-card-config", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  if (!isCreditCardAccountId(id)) {
    res.status(404).json({ error: "not a credit-card account" });
    return;
  }
  // A body the parser refuses is an `InputError` → 400 (`writeHandler`).
  const patch = parseCreditCardConfigPatch(req.body);
  const result = movementWrite(() => {
    const applied = applyCreditCardConfigPatch(id, patch);
    if (applied.billingCycleChanged) recomputeCcBillingMonthBalances(id);
    return applied;
  });
  res.json({
    config: result.config,
    billing_config: loadCreditCardBillingConfig(id),
  });
}));


app.put("/api/accounts/:id/card-closed", writeHandler((req, res) => {
  const id = cardIdFromReq(req);
  if (!isCreditCardAccountId(id)) throw new InputError("not a credit-card account", 404);
  markCardClosed(id, parseBody(cardClosedPutSchema, req).closed_on);
  res.json({ card_closing: cardClosingDto(id) });
}));

app.post("/api/credit-cards/join", writeHandler((req, res) => {
  const { older_last4, newer_last4 } = parseBody(cardAccountsJoinSchema, req);
  res.json(confirmOneCard(older_last4, newer_last4));
}));

app.post("/api/credit-cards/two-cards", writeHandler((req, res) => {
  const { older_last4, newer_last4 } = parseBody(cardAccountsJoinSchema, req);
  confirmTwoCards(older_last4, newer_last4);
  res.json({ ok: true });
}));
}

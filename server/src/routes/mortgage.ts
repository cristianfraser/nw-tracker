/** Mortgage payment preview/commit + UF reminder. Split verbatim from index.ts; paths unchanged. */
import { movementWrite } from "../movementWrites.js";
import express from "express";
import {
  commitMortgagePayment,
  parseMortgagePaymentBody,
  previewMortgagePayment,
} from "../mortgagePaymentCreate.js";
import { mortgageLedgerRowDto } from "../mortgageLedgerDto.js";
import { editMortgagePaymentMinimum } from "../mortgagePaymentMinimumEdit.js";
import {
  loanCapitalAnswerBodySchema,
  loanCapitalUnlinkBodySchema,
  loanCapitalFigureBodySchema,
  loanLenderCreditBodySchema,
  loanPrepaymentBodySchema,
  loanPrepaymentSettleBodySchema,
  loanCuotaLinkBodySchema,
  loanCuotaPickBodySchema,
  loanCuotaMatcherBodySchema,
  mortgageMinimumEditBodySchema,
  loanFieldsBodySchema,
  propertyCreateBodySchema,
} from "nw-tracker-contracts/requests/mortgage";
import { addLoanPrepayment, answerCapitalProposal, answerLenderCredit, answerLoanCapitalSuggestion, changeRecordedPrepayment, changeWaitingPrepayment, settleLoanPrepayment, unlinkLoanCapitalDebit } from "../loanCapitalPaymentsPayload.js";
import {
  bankLines,
  declareLoanCuotaMatcherFromLine,
  loanCuotaCandidates,
  loanCuotaLinksResponse,
  previewLoanCuotaMatcher,
  removeLoanCuotaMatcherOfLoan,
  pickLoanCuotaLine,
  setLoanCuotaLinkOfLine,
} from "../loanCuotaLinksPayload.js";
import { buildMortgageCompleteness, setLoanFields } from "../mortgageCompleteness.js";
import { applyWaitingLenderReadings } from "../mortgageLenderReadings.js";
import { createPropertyByHand } from "../realEstateSetup.js";
import { buildMortgageUfReminder, mortgageUfReminderOff } from "../mortgageUfReminder.js";
import { deploymentProfile } from "../config.js";
import { InputError, writeHandler } from "../inputError.js";
import { buildMortgageGroupGlance, mortgageGroupPrepayBlock } from "../mortgageGroupGlance.js";
import { buildLiabilitiesGlance } from "../liabilitiesGlance.js";
import { buildRealEstateGroupGlance } from "../realEstateGroupGlance.js";
import { requestDisplayUnit } from "../displayUnits.js";
import { timeHeavyAsync } from "../heavyWork.js";
import { accountIdFromReq, parseBody } from "./shared.js";

export function registerMortgageRoutes(app: express.Express): void {
  // UF-timing reminder for the CC-paid Depto mortgage cuota (global toast). Cheap indexed
  // lookups only — no aggregation cache. Sync handler (better-sqlite3 is synchronous).
  app.get("/api/reminders/mortgage-uf", (_req, res) => {
    res.json(deploymentProfile().showsMortgageUfReminder ? buildMortgageUfReminder() : mortgageUfReminderOff());
  });

// The mortgage group page (`mortgageGroupGlance.ts`): every loan of the group, summed in `unit`.
app.get("/api/portfolio-groups/:slug/mortgage-glance", async (req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  const unit = requestDisplayUnit(req.query, { surface: "/api/portfolio-groups/:slug/mortgage-glance" });
  const payload = await timeHeavyAsync(`mortgage.group_glance ${slug} ${unit}`, () => buildMortgageGroupGlance(slug, unit));
  if (!payload) {
    res.status(404).json({ error: "not a mortgage group" });
    return;
  }
  res.json(payload);
});

// The real-estate group page (`realEstateGroupGlance.ts`): every property's own page block, one
// passed through or several added up in `unit`.
app.get("/api/portfolio-groups/:slug/real-estate-glance", async (req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  const unit = requestDisplayUnit(req.query, { surface: "/api/portfolio-groups/:slug/real-estate-glance" });
  const payload = await timeHeavyAsync(`real_estate.group_glance ${slug} ${unit}`, () => buildRealEstateGroupGlance(slug, unit));
  if (!payload) {
    res.status(404).json({ error: "not the real-estate group" });
    return;
  }
  res.json(payload);
});

// The Liabilities page (`liabilitiesGlance.ts`): the card and mortgage groups' totals in `unit`.
app.get("/api/portfolio-groups/:slug/liabilities-glance", async (req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  const unit = requestDisplayUnit(req.query, { surface: "/api/portfolio-groups/:slug/liabilities-glance" });
  const payload = await timeHeavyAsync(`liabilities.glance ${slug} ${unit}`, () => buildLiabilitiesGlance(slug, unit));
  if (!payload) {
    res.status(404).json({ error: "not the liabilities root" });
    return;
  }
  res.json(payload);
});

// `?benchmark=<slug>&unit=`: the merged payments list's prepaid-vs-invested column (`null`: no
// payment above the minimum). Apart from the page payload, as on the loan page.
app.get("/api/portfolio-groups/:slug/mortgage-prepayments", (req, res) => {
  const slug = String(req.params.slug ?? "").trim();
  const benchmark = typeof req.query.benchmark === "string" ? req.query.benchmark : "";
  const unit = requestDisplayUnit(req.query, { surface: "/api/portfolio-groups/:slug/mortgage-prepayments" });
  const block = mortgageGroupPrepayBlock(slug, benchmark, unit);
  if (block === undefined) {
    res.status(400).json({ error: "not a mortgage group or unknown benchmark" });
    return;
  }
  res.json(block);
});

// A payment the form can fix (a missing figure, components that do not add up, a cuota already
// logged, an account that is no loan) is an `InputError` → 400; a ledger or rate the payment
// cannot be computed from (no UF for the day, a prior row without its appraisal) is a 500.
app.post("/api/accounts/:id/mortgage-payments/preview", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const input = parseMortgagePaymentBody(req.body);
  res.json(previewMortgagePayment(id, input));
}));

app.post("/api/accounts/:id/mortgage-payments", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const input = parseMortgagePaymentBody(req.body);
  const committed = commitMortgagePayment(id, input);
  // A ledger that reaches the lender's first cuota takes the readings that waited for it.
  applyWaitingLenderReadings();
  res.status(201).json({ ...committed, sheet_row: mortgageLedgerRowDto(committed.sheet_row) });
}));

// A stored cuota's minimum corrected (`mortgagePaymentMinimumEdit.ts`): a hand-logged cuota's
// principal split is done again with it; a prepago or an unknown cuota is a 400.
app.patch("/api/accounts/:id/mortgage-payments/:cuota/minimum", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const body = parseBody(mortgageMinimumEditBodySchema, req);
  res.json(movementWrite(() => editMortgagePaymentMinimum(id, String(req.params.cuota ?? ""), body.min_loan)));
}));

// A property, and its mortgage when it has one, entered by hand (`realEstateSetup.ts`).
app.post("/api/real-estate/properties", writeHandler((req, res) => {
  res.status(201).json(createPropertyByHand(parseBody(propertyCreateBodySchema, req)));
}));

// Which fields of the mortgage field set each property and loan has, and what is missing
// (`mortgageCompleteness.ts`); the ones a person states of a loan.
app.get("/api/real-estate/completeness", (_req, res) => {
  res.json(buildMortgageCompleteness());
});

app.put("/api/accounts/:id/loan-fields", writeHandler((req, res) => {
  const id = accountIdFromReq(req);
  const body = parseBody(loanFieldsBodySchema, req);
  movementWrite(() => {
    setLoanFields(id, body);
    applyWaitingLenderReadings();
  });
  res.json({ ok: true });
}));

// How a loan's cuotas show at the bank (`loanCuotaLinks.ts`): the declared matchers and the bank
// movements tied to the loan; the movements a matcher can be taken from; a matcher previewed,
// declared and removed; one movement tied or untied by hand. An account that is no loan is a 400.
app.get("/api/accounts/:id/loan-cuota-links", writeHandler((req, res) => {
  res.json(loanCuotaLinksResponse(accountIdFromReq(req)));
}));

app.get("/api/accounts/:id/loan-cuota-candidates", writeHandler((req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q : "";
  res.json({ lines: loanCuotaCandidates(accountIdFromReq(req), q) });
}));

app.post("/api/accounts/:id/loan-cuota-matchers/preview", writeHandler((req, res) => {
  const body = parseBody(loanCuotaMatcherBodySchema, req);
  res.json(previewLoanCuotaMatcher(accountIdFromReq(req), body.purchase_key, body.pattern));
}));

app.post("/api/accounts/:id/loan-cuota-matchers", writeHandler((req, res) => {
  const body = parseBody(loanCuotaMatcherBodySchema, req);
  res.status(201).json(declareLoanCuotaMatcherFromLine(accountIdFromReq(req), body.purchase_key, body.pattern));
}));

app.delete("/api/accounts/:id/loan-cuota-matchers/:matcherId", writeHandler((req, res) => {
  const matcherId = Number(req.params.matcherId);
  if (!Number.isInteger(matcherId)) {
    res.status(400).json({ error: "matcher id must be a whole number" });
    return;
  }
  removeLoanCuotaMatcherOfLoan(accountIdFromReq(req), matcherId);
  res.json({ ok: true });
}));

app.put("/api/accounts/:id/loan-cuota-links", writeHandler((req, res) => {
  const body = parseBody(loanCuotaLinkBodySchema, req);
  setLoanCuotaLinkOfLine(accountIdFromReq(req), body.purchase_key, body.status);
  res.json({ ok: true });
}));

app.post("/api/accounts/:id/loan-cuota-picks", writeHandler((req, res) => {
  const body = parseBody(loanCuotaPickBodySchema, req);
  pickLoanCuotaLine(accountIdFromReq(req), body.cuota, body.purchase_key);
  res.json({ ok: true });
}));

// The down payment and the prepayments at the bank (`loanCapitalPayments.ts`): a suggestion
// answered, a confirmed prepayment settled, a debit's link taken back. Each can let the lender's cuotas
// that wait go further (`loanFillForward.ts`), so they are tried again.
app.post("/api/accounts/:id/loan-capital-answers", writeHandler((req, res) => {
  const body = parseBody(loanCapitalAnswerBodySchema, req);
  answerLoanCapitalSuggestion(accountIdFromReq(req), body.id, body.answer, bankLines());
  applyWaitingLenderReadings();
  res.json({ ok: true });
}));

app.post("/api/accounts/:id/loan-prepayment-settlements", writeHandler((req, res) => {
  const body = parseBody(loanPrepaymentSettleBodySchema, req);
  const split = body.split ? { capital: body.split.capital_pay, interest: body.split.interest_pay, charge: body.split.charge_pay } : null;
  settleLoanPrepayment(accountIdFromReq(req), body.purchase_key, body.balance_after_loan ?? null, split);
  applyWaitingLenderReadings();
  res.json({ ok: true });
}));

app.post("/api/accounts/:id/loan-capital-figures", writeHandler((req, res) => {
  answerCapitalProposal(accountIdFromReq(req), parseBody(loanCapitalFigureBodySchema, req));
  res.json({ ok: true });
}));

app.post("/api/accounts/:id/loan-lender-credits", writeHandler((req, res) => {
  answerLenderCredit(accountIdFromReq(req), parseBody(loanLenderCreditBodySchema, req));
  res.json({ ok: true });
}));

app.post("/api/accounts/:id/loan-capital-unlinks", writeHandler((req, res) => {
  unlinkLoanCapitalDebit(accountIdFromReq(req), parseBody(loanCapitalUnlinkBodySchema, req).purchase_key);
  applyWaitingLenderReadings();
  res.json({ ok: true });
}));

// A prepayment typed with no bank debit confirmed: added, then corrected or removed while it waits
// (by its id) or once it is in the ledger (by its movement).
app.post("/api/accounts/:id/loan-prepayments", writeHandler((req, res) => {
  addLoanPrepayment(accountIdFromReq(req), parseBody(loanPrepaymentBodySchema, req));
  res.status(201).json({ ok: true });
}));

const TYPED_PREPAYMENTS = [
  ["/api/accounts/:id/loan-prepayments/:key", changeWaitingPrepayment],
  ["/api/accounts/:id/loan-ledger-prepayments/:key", changeRecordedPrepayment],
] as const;
for (const [path, change] of TYPED_PREPAYMENTS) {
  const answer = (withBody: boolean) =>
    writeHandler((req, res) => {
      const key = Number(req.params.key);
      if (!Number.isInteger(key)) throw new InputError("the prepayment's id must be a whole number");
      change(accountIdFromReq(req), key, withBody ? parseBody(loanPrepaymentBodySchema, req) : null);
      res.json({ ok: true });
    });
  app.put(path, answer(true));
  app.delete(path, answer(false));
}

/** Tarjeta de crédito: cupos desde SQLite (`cc_installment_*` o estados PDF); sin lectura runtime del CSV. */
}

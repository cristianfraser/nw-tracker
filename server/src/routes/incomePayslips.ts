/** Payslips handed in on the income page (`payslipUpload.ts`): upload a PDF, answer a draft or type one, the drafts, leave one out. */
import type express from "express";
import { payslipConfirmSchema, payslipDiscardSchema } from "nw-tracker-contracts";
import { demoModeEnabled } from "../demoModeFlag.js";
import { InputError, writeHandler } from "../inputError.js";
import { confirmPayslip, discardPayslip, uploadPayslip, waitingPayslips } from "../payslipUpload.js";
import { uploadSingle } from "../uploadMiddleware.js";
import { answeringUnavailable, parseBody } from "./shared.js";

export function registerIncomePayslipRoutes(app: express.Express): void {
  app.get(
    "/api/income/payslips/waiting",
    writeHandler(answeringUnavailable(async (_req, res) => {
      // The hosted demo has no ingest service and takes no payslip.
      res.json(demoModeEnabled() ? { drafts: [] } : await waitingPayslips());
    }))
  );

  app.post(
    "/api/income/payslips/upload",
    uploadSingle("file") as unknown as express.RequestHandler,
    writeHandler(answeringUnavailable(async (req, res) => {
      if (!req.file) throw new InputError("file is required");
      const password = (req.body as { password?: unknown } | undefined)?.password;
      res.json(await uploadPayslip({ content_base64: req.file.buffer.toString("base64"), ...(typeof password === "string" && password !== "" ? { password: password.slice(0, 200) } : {}) }));
    }))
  );

  app.post(
    "/api/income/payslips",
    writeHandler(answeringUnavailable(async (req, res) => {
      res.json(await confirmPayslip(parseBody(payslipConfirmSchema, req)));
    }))
  );

  app.post(
    "/api/income/payslips/discard",
    writeHandler(answeringUnavailable(async (req, res) => {
      await discardPayslip(parseBody(payslipDiscardSchema, req).id);
      res.status(204).end();
    }))
  );
}

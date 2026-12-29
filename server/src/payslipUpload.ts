/**
 * A payslip handed in on the income page. The ingest service reads, keeps and sends it
 * (`ingest/src/payroll/payslipIntake.ts`), so its rows arrive through `POST /api/ingest/employment.payslips` while
 * this request waits; here the one bank deposit of its net pay is added, for the person to compare.
 */
import {
  PAYSLIPS_FEEDER_PATH,
  payslipRefusalSchema,
  payslipsWaitingAnswerSchema,
  payslipUploadAnswerSchema,
  type PayslipConfirm,
  type PayslipDraft,
  type PayslipPageAnswer,
  type PayslipPageDraft,
  type PayslipsWaitingResponse,
  type PayslipUploadRequest,
} from "nw-tracker-contracts";
import { feederAnswerJson, feederFetch } from "./ingestFeeder.js";
import { payslipDoubts } from "./payslipDoubts.js";
import { onlyDepositOf } from "./payrollWorkEarningsLinking.js";

const TIMEOUT_MS = 120_000;

async function ask(route: string, method: "GET" | "POST", body?: unknown): Promise<unknown> {
  const path = `${PAYSLIPS_FEEDER_PATH}${route}`;
  return feederAnswerJson(await feederFetch(path, { method, body, timeoutMs: TIMEOUT_MS }), path, payslipRefusalSchema);
}

const withDeposit = (draft: PayslipDraft): PayslipPageDraft => {
  const { net_pay, period_month } = draft.form;
  // A person who looks at it for another reason sees these too.
  const doubts = period_month === null || draft.problems.some((p) => p.code === "sums") ? [] : payslipDoubts({ ...draft.form, period_month });
  const problems = [...draft.problems, ...doubts.filter((d) => !draft.problems.some((p) => p.code === d.code))];
  return { ...draft, problems, deposit: net_pay === null || period_month === null ? null : onlyDepositOf(net_pay, period_month, draft.same_month?.document ?? null) };
};

function pageAnswer(answer: unknown): PayslipPageAnswer {
  const parsed = payslipUploadAnswerSchema.parse(answer);
  return parsed.status === "review" ? { status: "review", draft: withDeposit(parsed.draft) } : parsed;
}

export const uploadPayslip = async (request: PayslipUploadRequest): Promise<PayslipPageAnswer> => pageAnswer(await ask("/upload", "POST", request));
export const confirmPayslip = async (request: PayslipConfirm): Promise<PayslipPageAnswer> => pageAnswer(await ask("", "POST", request));

export async function waitingPayslips(): Promise<PayslipsWaitingResponse> {
  return { drafts: payslipsWaitingAnswerSchema.parse(await ask("/waiting", "GET")).drafts.map(withDeposit) };
}

export async function discardPayslip(id: string): Promise<void> {
  await ask("/discard", "POST", { id });
}

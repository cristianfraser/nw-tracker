/** What names a pension fund: its manager and the fund's code, both as printed, never from a list. */
import { z } from "zod";

/** A fund's code as a certificate or a site prints it (`A`, `G1`): capitals and digits, one word. */
const PENSION_FUND_CODE = /^[A-Z0-9]{1,12}$/;

/** The code, or null when the text is not one. */
export function parsePensionFundCode(raw: string): string | null {
  return PENSION_FUND_CODE.test(raw) ? raw : null;
}

export const pensionFundCodeSchema = z.string().regex(PENSION_FUND_CODE, { message: "not a pension fund code" });

/** A fund manager as the Superintendencia's files name it, in lowercase (`uno`, `planvital`, `santa_maria`). */
export const pensionManagerSchema = z.string().regex(/^[a-z]+(?:_[a-z]+)*$/, { message: "not a fund manager's slug" });

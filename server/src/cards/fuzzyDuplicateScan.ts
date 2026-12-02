import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";

/**
 * The currencies the fuzzy duplicate scan reads (the statement planner's, and a listing row a
 * statement line already holds): peso lines only (the national listings' cut merchant names, which
 * it catches); a line in any other currency is never a fuzzy duplicate.
 */
export function fuzzyDuplicateScanCovers(currency: string): boolean {
  return isHomeCurrency(currency);
}

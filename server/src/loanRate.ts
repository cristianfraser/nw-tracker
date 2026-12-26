/**
 * A loan's yearly rate and the rate of one month, both ways. A loan states its rate for a whole year
 * (`loan.annual_rate`) and a month is charged the one that compounds to it, not a twelfth: the ledger's
 * interest and the lender's minimum cuotas come out of the compound one. Nothing converts a loan's rate otherwise.
 */
export function monthlyRateOfAnnual(annualRate: number): number {
  return (1 + annualRate) ** (1 / 12) - 1;
}

export function annualRateOfMonthly(monthlyRate: number): number {
  return (1 + monthlyRate) ** 12 - 1;
}

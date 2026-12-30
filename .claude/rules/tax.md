---
paths:
  - "server/src/f22/**"
  - "server/src/us1040/**"
  - "server/src/taxFacts/**"
  - "server/src/tax*"
  - "server/src/legalParameters.ts"
  - "server/src/usLegalParameters.ts"
  - "server/src/usEstate*"
  - "server/src/projections.ts"
  - "server/src/wealth*"
  - "client/src/components/tax/**"
  - "client/src/components/panel/TaxResidencySection.tsx"
  - "client/src/pages/TaxReturnPage.tsx"
  - "client/src/pages/ProjectionsPage.tsx"
  - "client/src/pages/WealthPercentilePage.tsx"
  - "client/src/projectionsOverrides.ts"
---

# Tax returns, projections, wealth percentile (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why. A section
> named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Wealth percentile (/wealth-percentile)

- **The distribution table is static and refreshed by hand** (`server/src/wealthDistributions.ts`). Follow
  `docs/wealth-percentile-data-refresh.md`, which also says what to generalize before adding a newer anchor.
- **UBS editions are not comparable.** Medians never mix across them: bridge or reconstructed years stay flagged.
- **The page compares at the Banco Central's year-end observado,** not the app's usual `fx_daily`, because UBS uses
  official end-of-period rates.

## Tax return (/tax-return)

**The page's year picker and Chile / US switch** come from `/api/tax-return/years` (`taxReturnYears.ts`), which
drafts nothing: a year whose return fails shows its error and no figures, and the other years stay reachable.

**The year-end dólar observado** (`observadoRule.ts`)

- **A year closes at the first observado of the next January,** which is what the SII prints as «31.12». Only
  `dollarObservadoAtYearEnd` reads it. No source publishes 31 December, so a stored row of that day is never official
  and never preferred.
- **Until that row is out the year is provisional,** although 31 December has passed: no DJ 1929 file is offered.

**Facts and law** (`server/src/taxFacts/`, `server/src/f22/`, `legalParameters.ts`, `siiOfficialIpc.ts`)

- **Tax-year facts carry no law.** `taxFacts/` states what happened, in its own currency, with no conversion,
  reajuste or code; each return applies its own rules. A new reader of tax-year ledger data adds a fact there,
  not SQL inside a return.
- **Who paid an income, and from which country, comes only from `taxFacts/payers.ts`,** never a name match. The
  F22 reads `interestCountry` for broker interest (a Chilean broker's dollars are swept in the US); the 1040 and
  the estate meter read the broker's own `country`.
- **One legal source, one reajuste, one set of F22 identities:** `legalParameters.ts`, `ipcReajuste`,
  `f22/identities.ts`. Taxable pay, legal health and the impuesto único base are decided in
  `payslipLineKinds.ts`. No caller keeps a copy.
- **Bank interest (DJ 1890) has one computation, `f22/bankInterest.ts`,** for the draft's estimate, the check against the
  SII and the demo. A bank rounds a month's sum, never each period. A filed form or the DJ always wins over the estimate.
- **A savings credit is income only when `movement_interest_parts` says `interest`;** the inflation adjustment is not.
  **Every row of a savings account states its kind** (`savingsRows.ts`): a new writer goes through
  `insertSavingsRow`, never defaults it, and leaves a row its source does not explain to a person.
- **Refresh `legalParameters.ts` each January.** An unlisted year throws, and the demo needs next year's pension
  caps and minimum wage.
- **An INE base change needs its link in `IPC_BASE_CHANGES`** (next due January 2029), or every reajuste across it throws.
  `ipc_daily` never supplies the figure: an install with no Banco Central account has none. Where it is stored it must
  agree, or the reajuste throws naming the month.
- **The F22 chain must reproduce the filed return before it adds anything** (`buildF22Draft` throws otherwise).
  That is what makes its additions trustworthy.
- **Unknown is listed, never guessed:** unparsed payslip months are named; a dividend without its gross and
  withholding is pending and left out of 1104 / 748 / 1018. An old one a broker's document prints and the ledger lacks is
  in no figure: both returns name it (`taxFacts/missingDividends.ts`), and it is never estimated in.
- **Accepted gaps:** contributions on fees (900) are not drafted (rates not on file); the payment section is shown
  as filed; the lender's reported 2024 mortgage interest disagrees with the ledger (open).
- **The art. 107 caja's `cash_fee` stays out of the return.**
- **A dollar a resident spends abroad stays a dollar-lot disposal** (the user's decision).

**F22 readings** (quoted in the headers of `f22/draft.ts`, `foreignShares.ts`, `art107.ts`, `foreignIncome.ts`)

- **A code the app states replaces the filed or informed figure, never adds to it.** A crypto loss is the
  exception: it is added to the filed 169.
- **A code 169 loss is deducted only from line 17's gains of its own year,** never from salary.
- **A foreign share loss is not a 169 loss** (art. 41 B). It nets only against the year's other foreign share gains,
  and a negative total is declared as zero.
- **Foreign share gains have two published SII frames.** The default is the lower result; both are reported.
- **Art. 107 is decided by the `art107_instruments` table, never the `.SN` suffix.** The regime follows the sale
  date (`art107RegimeForSale`); move `ART107_INR_FROM` if the law's publication slips past year end.
- **A fund sale's tax day is the day of the row that carries its cuotas,** never the payment's: two rows for one retiro
  (`fintualFundSales.ts`). A sale with `fund_sales.basis = 'payment'` is dated by its payment, which proves neither its year
  nor its price.
- **An art. 107 cost option is irrevocable once filed,** so both are computed and reported. A non-resident may
  use only `cost_paid`. Art. 107 losses deduct only from art. 107 gains.
- **An art. 107 fund's distributions are not art. 107 income:** they are dividends in línea 2, code 105.
- **DJ 1922's section B4 credit (610) is not read;** a DJ that informs one throws.
- **Foreign-currency lots are FIFO or LIFO, never average** (Oficio 233/2018), priced at the Banco Central's
  observado, never a market rate. Crypto lots default to weighted average, commissions excluded from cost.
- **A US salary is code 1030: gross less US income tax only,** at the year-end observado with no IPC reajuste.
  Social Security, Medicare, 401(k), HSA and premiums stay in. A US salary before the treaty year throws.
- **Code 746 is a Chilean company's pass-through credit, never drafted.** A person's own foreign dividends are
  1104 / 748 / 1018.
- **Dividends inside a Roth IRA are income to neither return,** decided by the account's identity, never its name.
- **A third DFL-2 place with rent in a year throws:** the law exempts the two acquired first, and the app does not
  know the order.

**Residency** (`taxResidency.ts`)

- **Residency is declared, never inferred** from pay stubs, days abroad or accounts. Every return built on it
  states the assumption; undeclared means Chile-resident.
- **A non-resident item that does not enter a return is listed with its reason,** never silently dropped. The
  readings marked UNVERIFIED in `f22/draft.ts` stay marked until a source settles them.
- **A departure year is two parts, with two gaps.** Yearly DJ figures stay whole in the resident part (only the
  lender's DJ 1898 is replaced by ledger interest), and LIR art. 103's departure return is not built.
- **What is not modelled throws:** a return to Chile or two changes in one year, a Chilean salary or boleta after
  departure, an option movement in a resident window (Ley 20.544).

**Form 1040** (`server/src/us1040/`; spec `docs/us-1040-readings.md`)

- **One pure module per form, from facts and law to lines.** Each uncertain reading is a named constant with its
  alternative beside it, and what is not modelled is said in the return's notes.
- **The 1040 converts each item at its own day's `fx_daily` mid** (`us1040/fx.ts`), never the F22's observado.
  The one exception is an accrued foreign tax on Form 1116, at the year's average.
- **A 1040 dollar dividend without its broker document throws** (the F22 only holds it as pending).
- **The APV is assumed to be a treaty pension** (`us1040/pfic.ts`): no IRS position was found.
- **A filed 1040 is write-once;** an amended return is not modelled.
- **The two returns read each other only through readers that assert `taxReturnOrder`,** and
  `f22/foreignIncome.ts` and `f22/year.ts` import no 1040 module, so neither can recurse into the other.

**The US estate-tax exposure meter** (`usEstateExposure.ts`, `usEstateTaxLaw.ts`, `issuerSitus.ts`)

- **It is a meter, not a return:** today's holdings, no debts, deductions or gifts, and no condition is raised
  past the filing threshold.
- **Situs comes from the ISIN and the SEC's facts on the issuer, never the ticker or name.** A missing ISIN or
  missing facts throws: an unsponsored OTC ADR has a US ISIN, files nothing and must not count.
- **The page asks for it in its own query,** so a held stock without an ISIN never breaks the F22 or the 1040.

**The DJ 1929, Sección B (operaciones en el exterior), from the ledger** (`dj1929/`, `brokerDj1929FileApply.ts`)

- **It is built over the F22 draft, never beside it,** and throws when its rows disagree with what the F22
  declares.
- **A sworn statement takes no estimate:** a missing fact blocks the build and the page names the command that
  fixes it. The CSV is refused for an open year, a year not built and a year with no rows.
- **A broker's file never writes a movement, an issuer address or an interest payer.** A missing fact is offered
  by the triage as a fix to approve; a differing one is reported, never overwritten.
- **A broker's own rate and price date are a basis note, never a difference;** `dj1929/brokerCompare.ts` finds
  that basis before comparing.

## Projections (/projections)

- **One real (today's-money) trajectory for every display unit;** the nominal line is that path times the unit's
  inflation (`projections.ts`). Two independent nominal paths would drift apart.
- **The inflation defaults are assumptions, one per core currency.** A new core currency needs its row in
  `PROJECTION_INFLATION_DEFAULT_PCT`, or the request fails.
- **The input bounds and retirement age are contracts constants** (`dto/apiConstants.ts`), shared by the
  server's parser and the form.

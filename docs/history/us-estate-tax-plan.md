# US estate-tax exposure on the tax page

Plan of 2026-12-18 (wave E of `docs/next-wave-plan.md`). Built 2026-12-18 on `claude/wave-e-estate-509217` (E0–E3); the current rules are in `.claude/rules/tax.md` «The US estate-tax exposure meter».

## Why

A person neither a US citizen nor domiciled in the US pays US estate tax on **US-situs** assets
above an exemption of effectively **US$60,000** (a US$13,000 unified credit), at the ordinary
§2001(c) rates up to 40 %. US-domiciled stocks and ETFs held at Alpaca (through Fintual), Racional
or any broker count, wherever the account is. The amount is not indexed. The app holds every input
(holdings, prices, the instrument registry, tax residency) and shows none of it.

## Facts to pin before building (E0)

Each becomes a named constant with its source in a header comment, like `usLegalParameters.ts`:

- The US$60,000 filing threshold and US$13,000 credit for nonresidents not citizens (IRS,
  «Some nonresidents with U.S. assets must file estate tax returns»; Form 706-NA instructions).
- The §2001(c) rate table (read from the IRC text, not a secondary source).
- Whether a US–Chile estate or gift tax treaty exists (Treasury's treaty table; believed none).
- Situs rules: US corporation stock and US-domiciled funds are US-situs; bank deposits not
  effectively connected (§2105(b)(1)), portfolio-interest debt (§2105(b)(3)) and foreign-corporation
  stock (Irish UCITS ETFs, ADRs of foreign issuers) are not. Money-market funds, broker sweep cash
  and options on US stock are judgment calls — shown apart, never silently counted or dropped.

**ISIN coverage (first step of the build).** Only SPY's seeded ISIN has been seen;
`registerInstrument` stores `facts.isin ?? null` (`marketSymbols.ts:153`), and whether each provider
path (Yahoo, `registerInstrumentFrom`) fills it is not checked. Count the held stock and option
tickers with and without an ISIN (on a snapshot copy, never the live database) and read the
registration paths. Decision 2 below holds if coverage is full; otherwise an ISIN backfill (a
registration pass and a migration or script filling the gaps) comes first.

## Decisions (2026-12-18)

1. **Where it shows:** a folded `TaxSection` on the tax page (`client/src/pages/TaxReturnPage.tsx`,
   `client/src/components/tax/`). No condition when the threshold is crossed (it would stay open
   for good).
2. **Situs from the registry:** the two-letter prefix of `market_symbols.isin`
   (`schemaBaseline.ts:215`, written by `registerInstrument`, `marketSymbols.ts:120`), plus a short
   server-side exception set for ADRs (US ISIN, foreign issuer). Instrument facts come from the
   registry, never the ticker (instruments.md). A held instrument with no ISIN **throws**, naming the
   ticker and how to register it — no guess.
3. **Currency fixed to dollars** (the statute's): each holding's value via
   `accountValueAt(id, today, "usd")`; `// convention-ok: US estate tax is stated in dollars`.
4. **Residency modes** from `taxResidencyOn(today)` (`taxResidency.ts:101`): no period or a Chile
   period → the meter; a US period open today → no number, a note that domicile may make the whole
   estate taxable with the citizen's exclusion (not modelled). Income-tax residency is only a proxy
   for domicile, and the section says so.

## E1. Server

`server/src/usEstateExposure.ts`, payload built server-side:

- Every account whose holding today is a **stock or an option** (`accountHolding`, `holdings.ts:23`;
  fund cuotas, AFP, AFC and coins are not instruments with an ISIN and are not US-situs): classify by ISIN
  prefix and the exception set into `counted`, `ambiguous` (money-market funds, options on US stock),
  `excluded` (non-US ISIN, ADRs). Cash: a dollar cash account at a US bank (`US_BANK_ISSUERS`,
  `taxFacts/payers.ts:24`) is `excluded` (deposit); broker cash (`account_roles` `broker_cash`) is
  `ambiguous` (sweep vs deposit depends on the broker).
- Totals: counted value, ambiguous value, the estimated tax on counted (table minus the credit), and
  the same with ambiguous included. Rows: instrument, account, value, class, reason key.
- Route `GET /api/tax/us-estate-exposure` (no `?unit=`: dollars by law). Typed DTO in the contracts.

## E2. Client

A `TaxSection` «US estate tax exposure»: headline counted value against US$60,000 (a bar), the
estimated tax with and without the ambiguous rows, the rows grouped by class with their reason, and a
«not advice» line. Desktop table and mobile cards together (client-ui.md). Copy in `master.json`.

## E3. Demo

The demo's US chapter (IBKR: SPY, SGOV; a Roth IRA; a US bank) must carry ISINs for every held
ticker, or the section throws. Check which residency the demo person has today: if US, the demo shows
the domicile note, and the meter needs a demo period that shows it (decide at build time).

## Tests

Classification per class (US stock, Irish ETF, ADR exception, money-market fund, option, US bank
cash, broker cash), a held ticker without ISIN throws, the tax table at its brackets, the three
residency modes — all on synthetic fixtures.

## Out of scope (v1)

Gift tax and adjusted taxable gifts, Form 706-NA, US real estate and tangible property, a treaty
credit, planning advice beyond naming the non-US-situs alternatives.

# Any card pays any card, in cuotas or not — plan

Status: **built** (b0bf357dc, 2026-12-16): the second proof (a payment line no account paid) in
the matcher, the «Financiamiento en cuotas…» dialog removed (`API_VERSION` 10), and
`.claude/rules/cards.md` «Financing links declare themselves» rewritten for the two proofs in the
same commit. The Lider-only gate is gone: `ccFacturadoFinancingAuto.ts` reads each paid card's
issuer places (`facturado_paid_at_merchant_prefixes`) and any card's unpaid payment line. Results
below; the rest of this file is the plan as written.

## Where we are

A facturado of card A paid with purchases on card B (one-shot or cuotas) is a **payment record**:
`cc_facturado_financing_links` + its one-shot charges (`cc_facturado_payment_charges`) + its plans
(`flow_links` kind `finances_facturado`). From the record follow: the card-to-card `pago_tarjeta`
transfer (`cardToCardPayments.ts`), the paying line filed as an internal transfer, a planted PAGO on
the paid card when none is on file, and in «Por cuota» the financed purchases spread over the
cuota months (`ccFacturadoFinancingProjectionLines.ts`).

Two ways write a record:

1. **The matcher** (`ccFacturadoFinancingAuto.ts`, after every card write). Converting the paying
   line to cuotas afterwards moves the record onto the plan in place (`charges_to_plans`). This is
   the path the user expects, and it already works: live link 15 (Lider 2026-11, plan
   `installment:180`, a converted line) was written this way.
2. **The «Financiamiento en cuotas…» dialog** on the Expenses page
   (`CreditCardFacturadoFinancingManager.tsx`, `GET|POST|DELETE /api/flows/expenses/financing-links`,
   `GET /api/flows/expenses/financing-candidates`). Picks a facturado and the plans that paid it.

Live records (home server, 2026-12-16): 15, every one the Lider card paid from a Santander card.
Links 4–14 are matcher records with one charge; 1–3 are plans only (paid at a Lider store,
probably made in the dialog before the matcher existed); 15 is the
converted line.

### Why only Lider is matched

The matcher has nothing card-specific in its search except **one gate**
(`ccFacturadoFinancingAuto.ts:372–380`): a candidate purchase must open like a place where the
**paid** card's issuer takes payments (`facturado_paid_at_merchant_prefixes` on `CC_ISSUERS`). Only
BCI Lider declares any («RECAUDACION», «EXPRESS», «LIDER»…). Santander, CMR and the demo issuers
declare none, so `continue`: a facturado of those cards is never even looked at.

The gate is the matcher's only proof that a charge **is a payment** and not a purchase that happens
to add up to the facturado. Removing it without a replacement would turn any exact-sum purchase into
a payment. So the gate is right in purpose and wrong in being the only proof.

Everything after the match is already card-agnostic: the record, the transfer, the planted PAGO
(any card with open buckets), the projection, the conversion follow-up. The other limits are
deliberate and stay:

- same currency only: the paid card's frame (`requireFrameCurrency`, card-billing-frame decision 7);
- one paying card and one day per combination, fewest payments win, ties and >10 candidates write
  nothing.

## Target

Any card master can pay any other card master's facturado in the same frame currency, in one
charge or in cuotas, and the app picks it up with no issuer-specific setup. Cuotas are set on the
paying line («Cuotas»), as today; the record follows. No separate dialog.

## Design

### 1. Two proofs that a charge is a payment

A facturado of card A gets candidates from card B when **any** proof holds:

| Proof | Evidence | Card-specific? |
|---|---|---|
| **P1 paid at the issuer's place** (today's gate) | the charge's merchant opens like a place A's issuer is paid at | issuer data, kept for BCI Lider |
| **P2 the paid card shows the payment** (new) | A has a payment of exactly the combination's sum (a PAGO line within `MATCH_WINDOWS.financing_payment` of the charge day, or a statement header naming it) that no checking or cash movement explains (no `pago_tarjeta` mirror, no payment evidence key from a divisas purchase or receipt) | none |

P2 works for every issuer whose payments reach the app (the Santander feed lists PAGO lines; any
statement prints them). It needs no merchant name: a payment made through a gateway (Servipag,
Khipu, Flow, «PAGO FACIL») matches. The combination search, fewest-payments rule, tie handling and
the «a purchase fitting two facturados decides neither» rule are the same for every proof.
Under P2 nothing is planted (the PAGO is the proof). Under P1 the PAGO is planted when missing,
as today. P2 is tried only when P1 finds no combination (and P1 did not call the facturado
ambiguous), so every P1 verdict stays as it is.

First build, deliberately narrow: P2 needs **one** payment line on the paid card for the whole
facturado (a statement header carries no day and is not used); payments in several parts are not
matched. No line-level declaration: when the matcher cannot decide, nothing is written (a line
menu can come later if a real case needs it).

Open point to settle in the build: ordering against the checking↔card mirror. A PAGO the mirror
would pair with a checking debit is not a P2 candidate. The matcher runs after the card write, so
it reads mirror pairings as stored; a PAGO whose checking debit arrives later (a cartola) could be
taken first. Rule: P2 needs the paid card's PAGO **and** no checking `pago_tarjeta` candidate of
that amount within the mirror window (`listCcPaymentMirrorCandidates`). If both could explain it,
it is ambiguous and reported, never written.

### 2. Remove the dialog

Once P2 ships:

- client: `CreditCardFacturadoFinancingManager.tsx`, the button in `ExpensesPage.tsx:148`, the
  api/hooks/mutations/keys/resources for financing-candidates and financing-links,
  `creditCard.financing.*` in `master.json`;
- server: the four routes in `routes/flows.ts`, `cachedFlowsExpensesFinancingCandidates`
  (`flowsExpenseLineLists.ts`) and its uses in tests and `test/liveTickParity.ts`,
  `upsertCcFacturadoFinancingLink` (only the route and one test use it; the test moves to
  `recordCcFacturadoPayment`), contracts `financingLinkUpsertSchema` and
  `FlowsExpensesFinancingCandidatesResponse`, the two routes in `scripts/dump-api-payloads.mjs`;
- `API_VERSION` bump (routes removed);
- rules: cards.md «Facturado financing links» / «Financing links declare themselves» rewritten for
  the two proofs; «A hand-made link replaces the record's charges; the
  manager lists only records with plans» goes.

Links 1–3 stay as they are: a recorded facturado is never matched again and a record naming plans
is never stale, so no migration is needed.

## Before / after comparison

The change must not move a single figure on today's data, except where the plan says it does.
Three checks, all on a **copy of the live database** (a fresh `db:snapshot` from the home server,
copied to the laptop; never the live file, never `cfraser/`). Scripts that import `db.ts` run with
`NW_TRACKER_TEST_DB=<abs path of the copy>`.

### C1. Every payload, unchanged

`PAYLOAD_DIFF_DB=<copy> npm run payload-diff -- <base sha>` serves the copy from the base commit and
from the head and diffs every GET payload in every core unit.

- Expected: identical (exit 0). The dump list drops the two removed routes in the same commit, so
  neither side asks for them.

### C2. The matcher's verdict, before and after

A dry-run script (`server/scripts/report-facturado-financing.ts`, new, report-only:
`planFacturadoFinancingLinks()` as JSON — matches, ambiguous, near misses, stale ids,
charges_to_plans) run on the copy at the base and at the head, outputs diffed:

- **every match, ambiguity and near miss the base finds, the head finds identically** (P1 is
  unchanged);
- anything the head adds is listed with its proof (P2), card, month, payments and amount, and is
  read by the user before deploy. On today's data the expectation is **nothing new** (no non-Lider
  facturado has been paid by card); any new entry is either a real missed payment (wanted) or a
  false positive (fix the rule before shipping).

### C3. Stored state after a full write pass

On two copies of the snapshot, run the card follow-up once at base and once at head
(`runFinancingLinks()`: matcher apply + transfer sync), then dump and diff:
`cc_facturado_financing_links`, `cc_facturado_payment_charges`, `flow_links` where
`kind = 'finances_facturado'`, `card_to_card_payments` + their movements,
`cc_planted_payment_lines`, the «Único» rows the matcher writes, and `mark_input_changes` /
change-log head. Expected: identical, or exactly the C2 additions.

Then C1 again on the post-pass copies (both trees served their own written copy) to see the
payload effect of any addition.

### Tests (synthetic, in the gate)

- P2: a peso card paid in full by a one-shot on another card through a gateway merchant, the paid
  card's PAGO in its listing → matched, no PAGO planted; the same with a checking debit of that
  amount in the mirror window → ambiguous, nothing written; an exact-sum purchase with no PAGO
  and no P1 merchant → nothing.
- P2 in cuotas: two plans the same day summing the facturado → one record with two plans; the
  «Por cuota» spread equals today's for an equivalent P1 case.
- P2 never decides a facturado P1 decides or calls ambiguous; a PAGO a hand-entered payment
  accounts for is no proof.
- Existing `ccFacturadoFinancingAuto.test.ts` and `cardToCardPayments.test.ts` pass unchanged
  (the P1 path).

## Order

1. P2 in the matcher + the report script (`server/scripts/report-facturado-financing.ts`). C2 and C3
   on the snapshot; the user reads any C2 addition.
2. Remove the dialog (section 2), `API_VERSION` bump. C1.
3. cards.md rewritten for the two proofs in the same commits as the code.

## Results (2026-12-16, on the home server's `before-deploy-f93874c0` snapshot, copied)

- **C2** (matcher verdict, base `f93874c0` vs this change): identical — no match, ambiguity, near
  miss, stale record or charge-to-plan in either. 12 payment lines on Santander cards are
  unpaid by any account (P2 inputs); no purchase on another card adds up to any of them, so P2
  adds nothing on today's data.
- **C3** (stored state after one full `runFinancingLinks()` pass): identical — 15 links, 11 charges,
  5 plan links, 16 card-to-card transfers, 0 planted PAGOs, same change-log head.
- **C1** (`payload-diff` against `ec46a6d9b`, every GET in CLP/USD/EUR): 1508 files, 0 differ, with
  `NW_TRACKER_CC_CARDS` pointing both sides at the same `cfraser/cc-cards.json`. Without it, 40
  files differ only in the additional-card flag (`origin.additional`, `additional_cards`): the
  base worktree has no `cfraser/`, so it reads no additional plastics — an artifact of the run, not
  of the change.

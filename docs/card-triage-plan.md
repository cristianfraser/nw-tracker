# Card conditions in the triage, and the shadow bundle (2026-12-18)

Follows `docs/condition-triage-plan.md` §5, slices 3 and 4, and `docs/everything-attention-plan.md` §4.
It covers what the shadow period keeps for review, and moves the card conditions from coded rules
to synthetic reproduction.

## 1. The shadow bundle

With `CONDITION_TRIAGE_SEND` off, a verified reproduction is only a one-line outcome today
(«shadow: reproduced (seed n), would have been sent»). Nothing is left to say whether the bundle
was right to send.

- **What is kept.** The call folder the worker would have handed the model, built by the same
  function as the send path (`writeCallFiles`): `prompt.md`, `schema.json` and `deny.json`, plus
  `bundle.json` (the bundle alone, for reading) and `outcome.json` (key, family, seed, widened,
  signature, the leak check's result, the reproduction file's name, size and sha256). The
  reproduction database is not kept: it is a copy of the synthetic person, already leak-checked,
  and it goes with the work folder.
- **Where.** `<triage dir>/shadow/<job id>/<name>/`, where `<name>` is the reproduction's file
  name. It is outside `work/`, which every snapshot empties, and outside the triage user's handoff
  folder. Only conditions at disclosure `synthetic` are kept. A target at disclosure `real` is
  never written: it would hold real figures, and with sending off it is not built.
- **Leak check, again.** Before the folder is written, the prompt is searched for the real slice's
  values with the code-fix privacy scan (`privacyHits`, real slice's `privacyTerms`). Row ids are
  left out: a reproduction's own ids are not real data, and they may collide. A hit writes no
  folder and records the hit in the outcome. In the send path the same hit sends nothing and is
  logged as a failed condition.
- **Review.** `GET /api/conditions/triage/shadow` lists the records, newest first: job, name, key,
  family, written at, and the files. `GET /api/conditions/triage/shadow/:job/:name/:file` serves
  one file from the fixed list. There are read-only routes and no page; the Activity page can link
  them later.
- **Pruned** with the fix reviews: folders older than `REVIEW_KEEP_DAYS` (14) go in
  `pruneConditionTriage`.

Two small fixes ride along:

- **The work folder.** The snapshot and its work copies are removed when the job completes or is
  lost (`onConditionTriageJobComplete`, `recordLostTriageJob`), not left until the next snapshot.
- **The job's reason.** A queued job's reason is the last caller's, so a hand-queued key coalesced
  with the 07:40 pick reads «07:40 pick: n condition(s)». The reason is now built from the merged
  payload: `manual: investigate <keys>` and/or `07:40 pick: n condition(s)`.

## 2. The pipeline, per family

The slice pipeline names brokers end to end. Every piece below now asks the slice's family module
instead of branching on `broker-holding:`:

- the slice types and the signature;
- `sliceNumbers`, `sliceTexts`, `plantedValues` and `privacyTerms`;
- `sliceRefs`, the judge text and the read table;
- the explanation;
- the worker's slice check (`"reads" in v`);
- the prompt template, renamed per family.

The broker families keep their exact behaviour; their tests are the proof. This change alters no
behaviour.

The model's map back stays broker-only for actions. A card finding from the model carries
evidence and options with no actions (the plan's «verdicts only»: actions need the card-line
write routes).

## 3. The card families

| Family | Tier | Slice | Coded hypotheses (explanation classes) |
|---|---|---|---|
| `bank-balance:<account>:<currency>` | synthetic | the account's last 20 bank balance snapshots with their checks, and its movements from 30 days before the last agreeing snapshot | `ledger_movement`: one movement equals the difference (booked twice, or not at the bank). `read_day`: the movements of the read's own day sum to the difference (posted after the login). `none` |
| `bank-cupo:<account>:<currency>` | synthetic | the card's last 20 cupo snapshots with their verdicts; the app's terms at the newest one (facturado, cuotas por facturar, later lines); the open cycle's lines in that currency | `indeterminate`: the close differs. `open_line`: one open-cycle line equals the difference (dropped or annulled by the bank). `none` |
| `card-history:<account>:<month>[:<currency>]` | rules | the facturación's identity row (billed, the plans' cuota a pagar, the nota-cancelled ones, the residual), its printed cuota lines with the plan each is paid against, and its plan payments no printed line stands for | `line_without_plan`: one printed cuota line no plan is paid against equals the residual. `plan_not_billed`: one plan payment no printed line stands for equals −residual. `none` |

- **Verdicts only.** A card finding carries no action. A coded rule that decides one gives an
  `unknown` or `transient` verdict with the rows as evidence, so these families have no judge (a
  judge guards a fix that writes): `bank-balance:` `read_day` is transient until the next login
  (`expect_by` = read day + 2, never before tomorrow); `bank-cupo:` `indeterminate` is transient
  (read day + 3), `open_line` with the app above the bank asks once whether the bank annulled that
  purchase (annulling stays the owner's «Anulada por el banco»); `card-history:` names the line or
  the plan payment.
- **The signature** carries:
  - the family and the status sequence of the reads (with `indeterminate`);
  - the sign of the difference and the explanation class;
  - the shape of each row: its kind, its sign, and for a line whether it is the explaining one;
  - not the cupo terms: the reproduction plants no closed bill and no plan (below), so the terms
    are context in the bundle and no part of the signature.
- **The reproduction** is planted through the app's own writers on a card or account the
  synthetic person already has:
  - **bank-balance:** a new peso or foreign cash account with invented movements
    (`insertMovement`), and balance snapshots with their checks, judged by the check itself.
  - **bank-cupo:** a new card master of an issuer that names its card by its plastic (`bci`, so no
    contract-number table is needed) with an invented plastic; its open lines go in through the
    listing writer (`applyCardUnbilledMovements`) under invented merchants (a payment or credit by
    the bank's wording), days moved back 1–30 days onto no real day. Each cupo snapshot states the
    planted card's owed less the class's difference (the explaining line's planted amount for
    `open_line`; another close for `indeterminate`), judged by `judgeLatestBankCupoCapture`.
    A real card's closed bills and plans are not planted, and there is no `cuota` class: a plan
    cuota as the difference is a billing-timing question the open lines cannot show.
  - **Invented values.** Merchants map one-to-one onto invented tokens. Amounts are drawn in the
    currency's coin, never with a decimal pesos cannot hold. Last fours, plastic numbers and
    account numbers are invented and added to the leak lists, since they are shorter than the
    6-character text rule.
- **`card-history:` stays `rules`.** Planting it means writing a whole closed facturación (a
  statement with its cuota lines and the plans it pays) through the statement import on a synthetic
  card. That is the heaviest write in the app, and most of these findings are `code_bug` (slice 4:
  pointers only). It gets its slice and its coded rules now; its synthesizer comes later.
- **`checking-anchor:` stays `rules`.** The cause, the first cartola month whose ledger no longer
  matches its printed balance, is found by a coded rule over the checking history and the
  `checking_cartola_imports`. A reproduction would have to plant cartolas and payee texts, the most
  personal rows in the app, to show the model what a rule finds.
- **Picking.** With sending off, a reproduced condition stores no finding and is picked again each
  day, as `broker-holding:` is now. The model cap (5 per job, newest notification first) keeps the
  card keys from growing the job. Only two families move to `synthetic`, each with one key per card
  and currency.

## 4. Order

1. The shadow bundle and the two small fixes (one commit).
2. The per-family pipeline (no change in behaviour).
3. `bank-balance:`, then `bank-cupo:` (each with its slice, rules, signature, synthesizer, leak
   check, registry tier and tests), then `card-history:`'s slice and rules.

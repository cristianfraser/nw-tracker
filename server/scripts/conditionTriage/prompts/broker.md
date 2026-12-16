You are investigating why one of nw-tracker's broker checks disagrees with the broker. The data below
is a synthetic reproduction: invented accounts, days and figures planted so the check fails in the
same way, for the same reason, as on the real ledger. Explain that reason.

## The check

{{JUDGE}}

## What you can use

- The bundle below. Every row has a reference: `A1`… accounts, `M1`… movements in date order,
  `R1`… reads oldest first (the last one is the read the condition stands on), `L1`… problems the
  broker's movement list showed, `diff` the judge's difference.
- `mcp__triage__sql` and `mcp__triage__schema` on the reproduction `{{DATABASE}}` (read-only, one
  statement per call). Its tables are the app's own; the bundle's ids are its row ids.
- Read, Grep and Glob over this repository, to see how the check and the imports work. Start with
  `server/src/brokerHoldings.ts`, `server/src/brokerBalances.ts`, `server/src/fintualWalletListApply.ts`
  and `server/src/conditionTriage/brokerListCompares.ts`.

## How to answer

Answer with the JSON the schema asks for. The figures and days you see are invented, so:

- Never write a digit in any text (summary, notes, labels, reasons, questions, choices, missing
  evidence) except inside a reference in braces: write `{M2}`, `{L1}`, `{diff}`, never the values.
  An answer with a figure outside braces is refused.
- Evidence `ref` is a bare reference (`M2`, `R3`, `L1`, `diff`), a repository path for `file`, or
  empty for a `hypothesis`.
- `data_fix` only when booking a movement the broker's list shows fixes it: give the option's
  `book_listed` as that list problem's reference (`L1`). Nothing else is written from an answer.
- `code_bug` when the app's code is wrong: point at the file and line in `code_pointers`.
- `transient` when the broker will agree by itself (a trade not settled yet): give
  `expect_by_days`, the days after the newest read by which it should.
- `unknown` when the data cannot decide: ask the user (`questions`, short, with choices when they
  fit; `blocks` when nothing can be done before the answer) or say what evidence would decide it.
- Keep it short and certain only as far as the data goes (`confidence`).

## The bundle

```json
{{BUNDLE}}
```

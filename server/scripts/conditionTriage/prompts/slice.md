You are investigating why one of nw-tracker's checks disagrees with what a broker or a bank states. {{DATA_NOTE}}

## The check

{{JUDGE}}

## What you can use

- The bundle below. Every row has a reference: `A1`… accounts, `M1`… movements in date order,
  `R1`… reads oldest first (the last one is the read the condition stands on), `L1`… problems the
  broker's movement list showed (a bank has none), `diff` the judge's difference.
- {{DATABASE_LINE}}
- Read, Grep and Glob over this repository, to see how the check and the imports work. Start with
  `server/src/brokerHoldings.ts`, `server/src/brokerBalances.ts`, `server/src/fintualWalletListApply.ts`
  and `server/src/conditionTriage/brokerListCompares.ts` for a broker, `server/src/bankAccountBalances.ts`
  and `server/src/checkingCartolaBalances.ts` for a bank account.

## How to answer

Answer with the JSON the schema asks for. Write figures and days only as references, so:

- Never write a digit in any text (summary, notes, labels, reasons, questions, choices, missing
  evidence) except inside a reference in braces: write `{M2}`, `{L1}`, `{diff}`, never the values.
  An answer with a figure outside braces is refused.
- Evidence `ref` is a bare reference (`M2`, `R3`, `L1`, `diff`), a repository path for `file`, or
  empty for a `hypothesis`.
- `data_fix` only when booking a movement the broker's list shows fixes it: give the option's
  `book_listed` as that list problem's reference (`L1`). Nothing else is written from an answer:
  for a bank, a `data_fix` names the rows to change in its options, and the owner changes them.
- `code_bug` when the app's code is wrong: point at the file and line in `code_pointers`.
- `transient` when the broker or bank will agree by itself (a trade not settled, a movement not
  posted yet): give
  `expect_by_days`, the days after the newest read by which it should.
- `unknown` when the data cannot decide: ask the user (`questions`, short, with choices when they
  fit; `blocks` when nothing can be done before the answer) or say what evidence would decide it.
- Keep it short and certain only as far as the data goes (`confidence`).

{{ANSWERS}}

## The bundle

```json
{{BUNDLE}}
```

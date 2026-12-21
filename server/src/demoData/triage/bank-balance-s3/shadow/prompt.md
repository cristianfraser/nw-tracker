You are investigating why one of nw-tracker's checks disagrees with what a broker or a bank states. The data below is a synthetic reproduction: invented accounts, days and figures planted so the check fails in the same way, for the same reason, as on the real ledger. Explain that reason.

## The check

diff = the bank account's ledger balance in its currency on the newest read's Chile day (a movement dated that day counts) minus the balance the bank stated at that login; equal to the coin, else a mismatch.

## What you can use

- The bundle below. Every row has a reference: `A1`… accounts, `M1`… movements in date order,
  `R1`… reads oldest first (the last one is the read the condition stands on), `L1`… problems the
  broker's movement list showed (a bank has none), `diff` the judge's difference.
- `mcp__triage__sql` and `mcp__triage__schema` on the reproduction `repro-110701.db` (read-only, one statement per call). Its tables are the app's own; the bundle's ids are its row ids.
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



## The bundle

```json
{
  "database": "repro-110701.db",
  "condition": {
    "family": "bank-balance:",
    "key": "bank-balance:15:clp",
    "judge": "diff = the bank account's ledger balance in its currency on the newest read's Chile day (a movement dated that day counts) minus the balance the bank stated at that login; equal to the coin, else a mismatch."
  },
  "diff": -34682,
  "tolerance": 0.5,
  "window": {
    "since": "2026-08-24",
    "days": 30
  },
  "accounts": [
    {
      "ref": "A1",
      "id": 15,
      "role": "bank_cash",
      "name": "triage synthetic santander clp account",
      "ticker": null,
      "group": "cash_eqs__cuenta_corriente"
    },
    {
      "ref": "A2",
      "id": 16,
      "role": "other_cash",
      "name": "triage synthetic counterpart",
      "ticker": null,
      "group": "cash_eqs__cuenta_usd__usd"
    }
  ],
  "movements": [
    {
      "ref": "M1",
      "id": 315,
      "occurred_on": "2026-08-28",
      "flow_kind": "withdrawal",
      "effect": 864755,
      "amount": 1205,
      "currency": "usd",
      "units_delta": null,
      "from": "A2",
      "to": "A1",
      "account": null
    },
    {
      "ref": "M2",
      "id": 316,
      "occurred_on": "2026-08-28",
      "flow_kind": null,
      "effect": -11396,
      "amount": -11396,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    },
    {
      "ref": "M3",
      "id": 317,
      "occurred_on": "2026-08-29",
      "flow_kind": null,
      "effect": -92625,
      "amount": -92625,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    },
    {
      "ref": "M4",
      "id": 318,
      "occurred_on": "2026-09-14",
      "flow_kind": null,
      "effect": 579149,
      "amount": 579149,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    },
    {
      "ref": "M5",
      "id": 319,
      "occurred_on": "2026-09-14",
      "flow_kind": null,
      "effect": -34682,
      "amount": -34682,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    },
    {
      "ref": "M6",
      "id": 320,
      "occurred_on": "2026-09-14",
      "flow_kind": "pago_tarjeta",
      "effect": -1389620,
      "amount": 1389620,
      "currency": "clp",
      "units_delta": null,
      "from": "A1",
      "to": "A2",
      "account": null
    },
    {
      "ref": "M7",
      "id": 321,
      "occurred_on": "2026-09-14",
      "flow_kind": "pago_tarjeta",
      "effect": -465309,
      "amount": 465309,
      "currency": "clp",
      "units_delta": null,
      "from": "A1",
      "to": "A2",
      "account": null
    },
    {
      "ref": "M8",
      "id": 322,
      "occurred_on": "2026-09-16",
      "flow_kind": null,
      "effect": 1136258,
      "amount": 1136258,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    },
    {
      "ref": "M9",
      "id": 323,
      "occurred_on": "2026-09-16",
      "flow_kind": null,
      "effect": -87122,
      "amount": -87122,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    },
    {
      "ref": "M10",
      "id": 324,
      "occurred_on": "2026-09-17",
      "flow_kind": null,
      "effect": -61746,
      "amount": -61746,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    },
    {
      "ref": "M11",
      "id": 325,
      "occurred_on": "2026-09-19",
      "flow_kind": null,
      "effect": -337559,
      "amount": -337559,
      "currency": "clp",
      "units_delta": null,
      "from": null,
      "to": null,
      "account": "A1"
    }
  ],
  "reads": [
    {
      "ref": "R1",
      "id": 5,
      "read_at": "2026-09-05T01:32:16.000Z",
      "day": "2026-09-04",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R2",
      "id": 6,
      "read_at": "2026-09-06T01:32:18.000Z",
      "day": "2026-09-05",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R3",
      "id": 7,
      "read_at": "2026-09-07T01:32:27.000Z",
      "day": "2026-09-06",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R4",
      "id": 8,
      "read_at": "2026-09-08T01:32:17.000Z",
      "day": "2026-09-07",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R5",
      "id": 9,
      "read_at": "2026-09-09T01:32:13.000Z",
      "day": "2026-09-08",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R6",
      "id": 10,
      "read_at": "2026-09-10T01:32:25.000Z",
      "day": "2026-09-09",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R7",
      "id": 11,
      "read_at": "2026-09-11T01:32:18.000Z",
      "day": "2026-09-10",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R8",
      "id": 12,
      "read_at": "2026-09-12T01:32:24.000Z",
      "day": "2026-09-11",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R9",
      "id": 13,
      "read_at": "2026-09-13T01:32:11.000Z",
      "day": "2026-09-12",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R10",
      "id": 14,
      "read_at": "2026-09-14T01:32:23.000Z",
      "day": "2026-09-13",
      "stated": 7914733,
      "app": 7914733,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R11",
      "id": 15,
      "read_at": "2026-09-15T01:32:14.000Z",
      "day": "2026-09-14",
      "stated": 6604271,
      "app": 6604271,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R12",
      "id": 16,
      "read_at": "2026-09-16T01:32:10.000Z",
      "day": "2026-09-15",
      "stated": 6604271,
      "app": 6604271,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R13",
      "id": 17,
      "read_at": "2026-09-17T01:32:09.000Z",
      "day": "2026-09-16",
      "stated": 7653407,
      "app": 7653407,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R14",
      "id": 18,
      "read_at": "2026-09-18T01:32:11.000Z",
      "day": "2026-09-17",
      "stated": 7591661,
      "app": 7591661,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R15",
      "id": 19,
      "read_at": "2026-09-19T01:32:22.000Z",
      "day": "2026-09-18",
      "stated": 7591661,
      "app": 7591661,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R16",
      "id": 20,
      "read_at": "2026-09-20T01:32:27.000Z",
      "day": "2026-09-19",
      "stated": 7254102,
      "app": 7254102,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R17",
      "id": 21,
      "read_at": "2026-09-21T01:32:15.000Z",
      "day": "2026-09-20",
      "stated": 7254102,
      "app": 7254102,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R18",
      "id": 22,
      "read_at": "2026-09-23T01:32:12.000Z",
      "day": "2026-09-22",
      "stated": 7254102,
      "app": 7254102,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R19",
      "id": 23,
      "read_at": "2026-09-24T01:32:25.000Z",
      "day": "2026-09-23",
      "stated": 7254102,
      "app": 7254102,
      "diff": 0,
      "status": "ok",
      "streak": 0,
      "list_compared_at": null
    },
    {
      "ref": "R20",
      "id": 24,
      "read_at": "2026-09-25T01:32:19.000Z",
      "day": "2026-09-24",
      "stated": 7288784,
      "app": 7254102,
      "diff": -34682,
      "status": "mismatch",
      "streak": 1,
      "list_compared_at": null
    }
  ],
  "list_problems": [],
  "hypotheses": {
    "class": "ledger_movement",
    "explaining_listed": [],
    "explaining_ledger": [
      "M5"
    ]
  },
  "signature": {
    "family": "bank-balance:",
    "within_tolerance": false,
    "diff_sign": -1,
    "reads": [
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "ok/0",
      "mismatch/1="
    ],
    "list_compared": false,
    "explanation": "ledger_movement",
    "explaining_listed": 0,
    "explaining_ledger": 1,
    "movements": [
      "withdrawal:other_cash>bank_cash:1",
      "-:bank_cash>-:-1",
      "-:bank_cash>-:-1",
      "-:bank_cash>-:1",
      "-:bank_cash>-:-1",
      "pago_tarjeta:bank_cash>other_cash:-1",
      "pago_tarjeta:bank_cash>other_cash:-1",
      "-:bank_cash>-:1",
      "-:bank_cash>-:-1",
      "-:bank_cash>-:-1",
      "-:bank_cash>-:-1"
    ],
    "list_problems": [],
    "split_hint": false
  }
}
```

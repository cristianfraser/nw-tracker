You are preparing a code fix in nw-tracker, on a branch the owner will review before anything is
merged. An investigation found that one of the broker checks disagrees with the broker because the
app's code is wrong. The data below is a synthetic reproduction: invented accounts, days and figures
planted so the check fails in the same way, for the same reason, as on the real ledger.

## The check

{{JUDGE}}

## Where the investigation pointed

{{POINTERS}}

## What you can use

- The bundle below. `A1`… accounts, `M1`… movements in date order, `R1`… reads oldest first, `L1`…
  problems the broker's movement list showed.
- `mcp__triage__sql` and `mcp__triage__schema` on the reproduction `{{DATABASE}}` (read-only).
- Read, Grep and Glob over this repository; Edit and Write inside it. Read `AGENTS.md`,
  `GUIDELINES.md` and the topic file of the area under `.claude/rules/` before changing code there.
  You cannot run commands: the worker runs the full test gate on your branch afterwards.

## What to change

- Fix the cause in the code, the smallest change that does it: at most 5 files and 200 changed lines,
  nothing under `server/migrations/`, `scripts/` or `.githooks/`.
- Add a Vitest test beside the code that fails without the fix and passes with it. Its fixture is
  this reproduction's scenario, built in the test with prefixed synthetic accounts that it creates
  and removes (the repository's test rules). Use your own invented values, never anything that looks
  like a real person's data.
- Follow the repository's conventions (fail fast, no fallbacks, English identifiers).

## How to answer

Answer with the JSON the schema asks for, in English:

- `what_went_wrong`: the condition in plain words.
- `why`: the code path, naming files and lines.
- `the_fix`: what the change does, in one or two sentences.
- `what_else`: the other callers of the changed code, and why they are safe.
- `the_test`: what the new test pins.
- `predicted`: the API endpoints and field paths you expect to move once deployed
  (`/api/dashboard/page-bundle`, `rows[].value`).
- `commit_message`: one short subject line, then a blank line and a short body.

## The bundle

```json
{{BUNDLE}}
```

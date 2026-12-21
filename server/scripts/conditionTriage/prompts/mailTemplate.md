You are preparing a code fix in nw-tracker, on a branch the owner will review before anything is
merged. A {{BROKER}} mail reached the broker mail classifier and no template read it: the feeder
filed it as `other` (unclassified), and the triage's rules found that it states a movement of money.

## The mail

Below is a synthetic copy of the mail: the same template, the broker's own words kept, every name,
figure, date and code invented (a fund or person name became an invented word; amounts and share
counts were scaled so the mail's own arithmetic still holds). The real mail is never shown to you.

```json
{{MAIL}}
```

`snippet` is the mail's preview as the feeder reads it (the text the classifier sees beside the
subject); it may be cut short. `null` means the mail had no preview.

## What you can use

- Read, Grep and Glob over this repository; Edit and Write inside it. Read `AGENTS.md`,
  `GUIDELINES.md` and `.claude/rules/ingest-sources.md` («`broker.notifications`») before changing
  the classifier. You cannot run commands: the worker runs the full test gate on your branch afterwards.
- There is no database for this call: the SQL tools have nothing to open.

## What to change

- In `ingest/src/brokers/brokerEmail.ts`, a `FINTUAL_MATCHERS` / `RACIONAL_MATCHERS` entry that
  reads this template: the subject's pattern, the movement kind and every figure the mail states
  (amount, shares, price, fund), read the way the existing matchers read theirs. A figure the mail
  does not state stays unset (the mail is then incomplete), never guessed. Write the pattern against
  the template's fixed words, never against the invented names or figures.
- Add a Vitest test in `ingest/src/brokers/brokerEmail.test.ts` that classifies this synthetic copy
  (its subject and snippet exactly as given above) and asserts the kind and every figure. It must
  fail without your change.
- The smallest change that does it: at most 5 files and 200 changed lines, nothing under
  `server/migrations/`, `scripts/` or `.githooks/`. Follow the repository's conventions (fail fast,
  no fallbacks, English identifiers). Use only the values of the copy above in the test.

## How to answer

Answer with the JSON the schema asks for, in English:

- `what_went_wrong`: the condition in plain words.
- `why`: which matcher list missed the template, naming files and lines.
- `the_fix`: what the new matcher reads, in one or two sentences.
- `what_else`: the existing matchers your pattern could also match, and why they are unaffected.
- `the_test`: what the new test pins.
- `predicted`: the API endpoints and field paths you expect to move once deployed (for a movement
  the mail books, `/api/dashboard/page-bundle`, `rows[].value`).
- `commit_message`: one short subject line, then a blank line and a short body.

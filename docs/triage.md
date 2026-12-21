# How the triage works

A short account of nw-tracker's condition triage, for a reader coming from the demo. The full design
is `docs/condition-triage-plan.md`; the demo's part is `docs/demo-triage-plan.md`.

## What it answers

nw-tracker checks itself against its sources every night: a bank's stated balance against the
ledger, a broker's cash and its list of movements, a card's credit limit, each statement's printed
totals, the ingest runs themselves, the server's own errors. A check that fails opens a
**condition**: a notification that stays open until the check passes again or someone resolves it.

Every morning at 07:40 the server picks the open conditions worth a look: new ones, ones notified
again, ones whose question was answered or whose expected recovery date passed. A worker claims
them as a queue job and writes one **finding** per condition: what happened, the evidence, and
what would fix it. A finding is one of:

- **transient**: the difference should clear by itself by a stated day (a statement not yet
  posted, a bank login that timed out);
- **data fix**: one or more options, each a set of movements or facts to write, proved before it is
  shown;
- **code bug**: a stack or a rule points at code, with file pointers;
- **unknown**: nothing decides it, often with a question for the person.

## Rules first, a model second

Every condition family has a tier. Most have **coded rules only**: a rule reads the stored state
and decides, or the finding says no rule fits. A few families (a bank or broker balance that
differs, a card limit that differs) also get a **model**, when no rule decides.

The model never sees the person's data. The worker builds a **synthetic reproduction**: a fresh
copy of the generated test person with new accounts, invented amounts and dates, in which the same
check fails the same way. Amounts are drawn fresh, never derived from the real ones; free text is
never copied; a leak check runs last and refuses to send anything that matches the real slice. The
model answers only in references (`{M5}`, the fifth movement it was shown), which the worker maps
back to the real rows locally, so a finding's text cannot carry a figure the model made up.

The model runs as its own macOS user, from a worktree with no personal files, with read-only SQL
on the reproduction databases only. Real figures go out only when the person clicks for it, one
finding at a time.

## Shadow mode

Until sending is switched on, the worker runs in **shadow mode**: each reproduction is built and
checked, and the exact call (prompt, schema, bundle, outcome) is saved as a record of what would
have been sent, without sending it; only coded-rule findings are written. The demo's model finding links to such a record: «What
the model was shown».

## Proof, approval and the ladder

A data-fix option is applied to a copy of the database first; it is shown only when the check
passes on the copy (or the problems it counts go down, for facts). The person then sees
**Preview** (the difference before and after), **Apply** and, once applied, **Undo**. A fix is
**confirmed** when the next reading from the source agrees.

Each coded kind of fix keeps a record. After **five confirmed fixes in a row** the person can
switch that kind to **automatic**, with caps (an amount in a currency, a number of shares) and at
most three a day. An undo, a fix that is not confirmed or a proof that fails sends the kind back to
asking.

## On the demo

The demo's history is generated, triage included: each morning's pick ran with the real rules
while the data was built, and the model finding is an answer recorded once and replayed. Preview,
Apply, Undo and «Not right» are live for every visitor; the database is restored after 30 idle
minutes and every night.

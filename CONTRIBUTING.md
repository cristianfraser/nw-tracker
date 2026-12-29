# Reporting a problem and sending a fix

For a person running their own tracker, and for the AI assistant helping them. This repository is **public**, and the
app reads your bank: most of this file is about keeping the two apart.

## Something fails

Send the report first; a fix can come later, from either side.

```bash
npm run report
```

It writes `problem-report.txt` in the repository's folder and sends nothing. It works with the app stopped, before the
setup and without a database. It holds counts, codes, times of runs and places in the published code; it is made to hold no name,
amount, account, document or message. **Read it anyway before you send it**, and add in your own words what you did and
what you expected.

- **Send it privately to the maintainer you know.** That is the first choice.
- **A GitHub issue is public**, to everyone and for good. Use one only if you have no private way, and paste into it nothing but
  the report and a description without a bank document, a figure, a name or a log line.
- If `npm ci` did not end, or was not run since the last update, the report cannot run and says so: run `npm ci`. If that fails, say which step of the setup stopped and copy the error's last lines, with
  your user name and folders taken out.

An assistant: show the person the report and let them send it. Do not open an issue or a pull request for them unless they
asked for that one, and do not attach logs, `cfraser/`, the database or `.env` to anything.

## Sending a fix

### Work on another copy

The folder your tracker runs from holds your data. Fork the repository on GitHub and clone the fork **somewhere else**:

```bash
git clone https://github.com/<your user>/nw-tracker.git ~/nw-tracker-dev && cd ~/nw-tracker-dev
nvm install && nvm use && npm ci
(cd ingest/python && uv sync --frozen)
git switch -c my-fix
```

- In that copy never run `npm run setup`, `npm start` or a `fetch:` command: every copy on the Mac shares the same
  Keychain passwords, so it would sign in to your real bank, and store or replace them.
- Do not copy your database or documents into it. The tests make their own invented person. To look at a change in the
  app, stop your tracker (both use the same port), then `BACKGROUND_JOBS_ENABLED=0 npm run dev:server` and
  `npm run dev:client`: that copy starts with an empty database.
- Do not run your branch in the folder your tracker runs from. A new migration changes the database at the first start, and
  the published version may then refuse it: there is no way back but a snapshot (`server/data/snapshots/`).
- Git writes your name and e-mail into every commit, and they become public. GitHub gives a private address for it
  (Settings, Emails); set it in that copy with `git config user.email`.

### Never in a commit, test, message, pull request, issue or screenshot

Real documents or pieces of them, amounts, names, RUT, account or card numbers, e-mail addresses, merchants with their
dates, log lines, or your home folder's path. Not «changed a little» either: a test uses invented data, as the fixtures beside
it do. To say what a real document looked like, describe its layout and write an invented one with that layout.

**What was pushed to a public repository stays public even if you delete it.** Read `git diff origin/main` whole before the first
push. If something slipped out, say so at once to the maintainer, and treat it as known: change the password, tell the bank.

### What must pass

```bash
npm run gate
```

It is every check a commit needs (`scripts/gate.sh`): types, conventions, lint, unused code, and the tests of each
part. It takes long and a lot of memory. While you work, run one part's tests from its own folder:

```bash
cd server && npm run test:related -- src/yourFile.ts
```

**Never run `npx vitest` from the repository's root or without the workspace's command**: the server's names the test
database. `CLAUDE.md`, `GUIDELINES.md` and `AGENTS.md` hold the rest of the rules; read the file under `.claude/rules/` that
covers what you change. The pre-push hook is part of them: fix what it reports, do not skip it.

GitHub runs no checks on this repository, so the pull request must say what you ran: the commit, and the gate's last line
(`gate: passed in … s`, or the step that failed and why you think it is not yours). Only those lines: the full output has your folders in it.

### What happens then

`main` is what the maintainer's own tracker, a live server with their data, installs by itself once the gate passes. And
running the gate runs the pull request's code on the maintainer's computer. So the maintainer first reads the whole diff,
then runs the gate, and only then merges. One fix per pull request,
as small as it can be, is read soonest. It may be merged with changes, or done another way.

What you send comes under the repository's licence, the GNU AGPL version 3 ([LICENSE](LICENSE)): anyone may use, change and
share it, also for money, and whoever shares a changed version or offers one over a network must give its users the source
under the same licence.

## Back to the published version

In the folder your tracker runs from, with the app stopped (Ctrl+C):

```bash
git status
git switch main
git pull --ff-only
nvm install && nvm use && npm ci
(cd ingest/python && uv sync --frozen)
npm start
```

- `git status` lists files you changed: keep them on a branch first (`git switch -c mine`, then `git commit -am "my changes"`).
- If `git pull` says the branches diverged, you committed on `main`: `git branch mine` keeps those commits, and
  `git reset --keep origin/main` goes back to the published ones.
- **Never `git clean -x`, and never delete the folder to start again**: your database, documents and settings
  (`server/data/`, `cfraser/`) are in it and git does not have them.

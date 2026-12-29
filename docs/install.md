# Installing nw-tracker

For using the tracker with your own accounts, on your own Mac. You do not need to be a developer. Follow the
checklist yourself, or tell an AI assistant that can run commands on your Mac:

> Clone https://github.com/cristianfraser/nw-tracker and install it on this Mac by following its docs/install.md.
> I'll type my passwords myself.

**Before you start.** It runs on a Mac only, with a recent macOS and a Mac user that is an administrator. Read
[what it can read](#what-it-can-read) first: it is made for Chile, and for a short list of banks and funds.

## Checklist

Type the commands in the Terminal app (press Cmd+Space, type `Terminal`, press Return): paste one line, press Return,
wait until the prompt is back. "Check" says whether a step is already done: skip it if so. Once step 5 is done,
`scripts/install.sh` does steps 6 to 8 for you and says what is left; `scripts/install.sh --check` only looks and changes
nothing. Both can be run again at any time.

| # | What, and what it is for | Check | Install | Who |
|---|---|---|---|---|
| 1 | **Apple's command line tools:** `git`, which downloads the app, and a compiler it needs | `xcode-select -p` prints a folder | `xcode-select --install` | You: press Install in Apple's window |
| 2 | **[Homebrew](https://brew.sh):** installs the tools of step 6 | `brew --version` | The command on <https://brew.sh>, then the "Next steps" lines it prints at the end | You: it asks for your Mac's password |
| 3 | **[nvm](https://github.com/nvm-sh/nvm#installing-and-updating):** installs Node, the program the app runs on, in the exact version it needs | `command -v nvm` prints `nvm` | `touch ~/.zshrc`, then the command on its page; then open a new terminal window | You, or the assistant once you say yes: it adds lines to `~/.zshrc` |
| 4 | **Google Chrome:** only to sign in to Santander, Fintual, Racional, AFP UNO, the AFC, Buk or MetLife. Mail alone does not need it | It is in Applications | <https://www.google.com/chrome/>, or `brew install --cask google-chrome` | You |
| 5 | **The app itself.** Keep it out of Desktop and Documents: iCloud may upload those, and your data will be in this folder | `ls ~/nw-tracker` | `git clone https://github.com/cristianfraser/nw-tracker.git ~/nw-tracker`, then `cd ~/nw-tracker` | Assistant |
| 6 | **The PDF tools and uv:** poppler (its `pdftotext` takes the text out of a PDF) and qpdf (opens locked ones) read your statements; uv installs the Python that parses them | `scripts/install.sh --check` | `scripts/install.sh`, or `brew install poppler qpdf uv` | Assistant |
| 7 | **Node and the app's packages** | same | `scripts/install.sh`, or `nvm install && npm ci` | Assistant |
| 8 | **The Python environment** | same | `scripts/install.sh`, or `(cd ingest/python && uv sync --frozen)` | Assistant |
| 9 | **The setup:** asks which banks, funds and mailboxes you use, and for their passwords, which go to your Mac's Keychain | `npm start -- --check` lists your sources | `npm run setup` | **You only** |
| 10 | **Start it** | `curl -s http://127.0.0.1:3001/api/health` answers `"ok":true` | `npm start`, and leave that window open | You, in your own window |
| 11 | **Open it:** <http://127.0.0.1:3001> in your browser. Only this Mac can open it | | | You |

- From step 9 on, in every new terminal window first type `cd ~/nw-tracker && nvm use`.
- For the setup, have at hand: a Gmail **app password** (not your own password; the setup says how to make one), your
  RUT, and the web password of each site you want read. Every source can be skipped and added later.
- `npm ci` ends with a count of vulnerabilities and offers `npm audit fix`. Do not run it: it changes the versions the
  app was tested with.

## The first import

It starts by itself with the first `npm start`, and the terminal prints a line whenever what it does changes. Exchange
rates come first (a minute or two), then your mail and the sites. Expect from ten minutes to well over an hour. The app
is empty at first and fills in as documents are read; you can use it meanwhile.

It has finished when the terminal says `idle, the next run starts on schedule` and no longer says `first import` or
`first read of your mail: … months done`. A large mailbox takes several runs, minutes apart, so `idle` beside that
count means it goes on by itself. Stopping loses nothing: Ctrl+C stops everything, `npm start` goes on.

Nothing runs while the terminal window is closed (closing it stops everything) or while the Mac sleeps. For the first
import keep the Mac plugged in and awake. A scheduled run that was missed is made when the Mac wakes or at the next
`npm start`.

## When something is wrong

- **It does not start:** `scripts/install.sh --check`, then `npm start -- --check`. Each problem comes with the command
  that fixes it.
- **A bank, a mailbox or a document:** the Activity page of the app, under "Needs attention", with what to do. One source
  failing does not stop the others. A wrong password is fixed with `npm run setup`.
- **To ask for help:** `npm run report` writes `problem-report.txt`, which says what is wrong and is made to hold nothing
  personal. Read it, then send it privately to the maintainer you know ([CONTRIBUTING.md](../CONTRIBUTING.md)). It sends nothing by itself.
- **The logs** are `server.log`, `ingest-service.log` and `client-build.log` in `cfraser/`. They hold personal data: do
  not post them.

**Updating:** press Ctrl+C in the window of `npm start`, then run there:
`cd ~/nw-tracker && git pull && scripts/install.sh && nvm use && npm start`

README, "Setting up your own tracker", explains each source, where your data is and how to turn on backups.

## What it can read

| | Read by itself | Not read |
|---|---|---|
| Mailbox | Gmail; Proton, with a paid plan and its Bridge app | Outlook, iCloud, Yahoo and others |
| Bank | Santander: accounts, term deposits and cards | Every other bank. Of Banco de Chile, only its notices of transfers to you |
| Credit card | Santander, Lider BCI | Every other issuer |
| Broker and funds | Fintual, Racional | Every other one |
| Crypto | Buda | Every other exchange |
| Pension fund | AFP UNO | Every other AFP |
| Unemployment fund | AFC | |
| Mortgage | MetLife | Every other lender |
| Payslips | Buk; any other employer's, uploaded as PDF or typed on the Income page | Scanned images: they are typed |
| Bills | Enel, Metrogas | Every other company |

**By hand, in the app:** stocks, crypto, option contracts, and cash in pesos or dollars ("New account" in the Control
panel) with their movements; a property and its mortgage, with any lender; single expenses. A Santander or Lider BCI
statement you downloaded can be uploaded on its account's page. "New account" has no type for another issuer's credit
card or for another AFP.

## For AI assistants

You were asked to install this for someone to **use**, not to develop it. If you were asked to change its code, this
section is not for you: read `AGENTS.md`. If you cannot tell which, ask.

**Installing is not developing.** Ignore the development rules in `CLAUDE.md`, `AGENTS.md`, `GUIDELINES.md` and
`.claude/rules/`. Run no tests and no migrations, edit no file, commit nothing, and create no `.env`: none is needed. Use
this repository's own documents, not a recipe from elsewhere.

**You run:** steps 5 to 8, that is the clone and `scripts/install.sh`. The clone needs `git`, so step 1 comes first: where
`xcode-select -p` fails, have the person do it. Your shell may not load their profile, so judge steps 2 to 8 by the script,
not by `brew` or `nvm` not being found. It says what it installs, and stops with the exact command at whatever the person
must do. Tell them what it is for, wait until they say it is done, and run it again. Homebrew and nvm are installed by
the official command: the person runs it, or for nvm you do, once they said yes.

**The person does, in their own terminal window and not through you:**

- anything that asks for the Mac's password, and Apple's install window;
- the whole of `npm run setup`. It asks for passwords and codes, and refuses to run without a real terminal;
- `npm start`, in a window they can see and leave open. Its lines name their accounts, so do not run it in a hidden shell.

**Never** ask for, accept, read, type or store a password, code, RUT, API key or Keychain item: not in the chat, a
command or a file. If the person offers one, tell them to type it into the setup. Do not write the setup's answers
(`cfraser/setup.json`, `cfraser/*-fetch.json`) for them.

**Do not open** `cfraser/`, `server/data/` or the app's pages and other API addresses: they hold the person's finances.
To see whether it is up, `curl -s http://127.0.0.1:3001/api/health` returns nothing personal. For how the
import goes, ask the person what the last line in their terminal says.

**Expect, and do not "fix":** an app that is empty at first; a first import of over an hour; items under "Needs
attention"; a site that asks the person for a code, a passkey or a sign-in. Do not retry a sign-in: banks block a
password after a few wrong tries. Never pass or work around a site's check that the visitor is human. The app handles
Lider BCI's by itself, unless the person chose otherwise; leave that setting to them. Any other is the person's to pass.

**If a step fails,** give the person the step, the command and the error's first line, with names, numbers, addresses and
paths of theirs taken out. Do not paste a log, in the chat or in a GitHub issue. Do not change code, versions or the
lock files to get past it.

You are done when `scripts/install.sh --check` ends with "This Mac is ready", the health address answers, and the person
sees the app in their browser.

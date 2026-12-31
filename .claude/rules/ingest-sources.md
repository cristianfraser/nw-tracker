---
paths:
  - "ingest/src/**"
  - "ingest/python/**"
  - "server/src/*Apply.ts"
  - "server/src/santander*"
  - "server/src/fintual*"
  - "server/src/racional*"
  - "server/src/broker*"
  - "server/src/bank*"
  - "server/src/payslip*"
  - "server/src/payroll*"
  - "server/src/pension*"
  - "server/src/incomingWires*"
  - "server/src/lider*"
  - "server/src/merchant*"
  - "server/src/receipt*"
  - "server/src/transfer*"
  - "server/src/afc*"
  - "server/src/mortgageLender*"
  - "server/src/mortgagePayment*"
  - "server/src/mortgagePrepayment*"
  - "server/src/loanC*"
  - "server/src/loanPrepayment*"
  - "server/src/utilityBills*"
  - "server/src/unemployment*"
  - "server/src/store*"
  - "server/src/paymentProcessor*"
  - "server/src/dailyRunLog.ts"
---

# Ingest sources and the bank runs (nw-tracker)

> Moved verbatim from `AGENTS.md`, whose «Topic rules» index lists the sections of every file under
> `.claude/rules/`. A section named in «…» that is not in this file is in `AGENTS.md` or in the file
> that index names for it.

## Ingest kinds, one per source (protocol in `ingest-protocol.md`)

> A kind's payload is its schema in `server/contracts/src/kinds/`; how a source is read is in its module's header. An entry
> here holds what a change must keep, and why.

**Every fetcher**

- **Every browser fetcher writes a trace of each run** (`cfraser/<site>-traces/<stamp>/`; kept 7 days, a failed run 60), and
  a failure's message names its folder: read it before opening the site again. A trace only observes: nothing in it may
  throw into a fetch or wait without a bound. Its network log never holds a header, a body or a query string, but its
  recorded calls do hold bodies and real bank data, so mute the recorder where a call carries a token.
- **An address can carry the person's RUT or account**: it reaches a log line, a file name or an error message only
  through `redactUrl.ts` (Lider's Python: `mask_path`), one rule with one case file.
  The run log and the run report redact once more (`steps.ts`); text put in a payload does not pass there.
- **A page read stands beside an API answer, never in its place** (`pageReads.ts`): nothing is sent from it and it satisfies
  no check. A difference is a notice. A reader is written from a saved page.
- **A page load that times out is loaded once more** (`loadOnceMore`, `navigation.ts`), only when the load submits nothing.
  A click, a typed form or an answer waited for never goes through it.
- **A mail session that loses its connection is rerun** (`imapSession.ts`), so running it twice must be safe: write and
  record each document before reading the next, and start a read-only list empty. A command reading several senders shares
  one `MailSession`.

**Bank listings and receipts**

- **`bank_account.movements`: recent movements, a partial listing.** A row the bank dated after the fetch day is stored on
  the fetch day, the latest day the money can have moved, and so is a row another document wrote first, unless a mail, a
  receipt or a person dated it. The bank's date stays as its posting day, and everything that identifies or matches the
  row reads that one. A peso listing without its fetch time is refused. A row that cannot be read
  fails the step, after the file is archived.
- **The daily listing restates its own row only with a longer text**; a shorter or equal one writes nothing. N identical rows
  of one listing are N movements.
- **Uploads and pasted text are read by the ingest service**, never by the server (`requestFeederParse`), so they fail while
  it is down. A workbook answered `not_this_format` goes on to the cartola path.
- **`card.payment_receipt`: Santander's card-payment mails.** The mail's id keys the payment it creates, so a resend never
  writes a second one. An ambiguous receipt stays staged. The rest is under «Payments known before the bank lists them».
  - **The account number the receipt prints says which account paid**, since a cuenta vista pays a card too. A number
    that no account declares (`bank_account_numbers`), or a card not on file, makes the receipt wait staged until a
    statement creates it: a notice after five days while it is recent, never a failure. The old ones are one standing
    notice, somebody else's receipt among them, and are sent again only when the accounts on file change
    (`heldDocuments.ts`, whose list is beside the files: moving or renaming one sends it again). Any other refusal, or a conflict, fails only that receipt, which stays staged.
  - **A payment is written from its receipt unless the paying account's bank documents settle every day it can have
    posted on** (the payment day through the next business day; `bankDocumentsSettledThrough`, `lastPostingDayOf`), or
    when the account has none. A cartola settles through its closing day, a listing only through the day before it was
    read, so a payment made today, or on the closing day of a cartola on file, is written at once. Past that, the
    documents already say what the ledger holds, so a debit they lack comes with a missing one, and later balances on
    file already include it: written, it would show twice. The receipt then waits staged and is sent on every run; a
    wait of over five days is a notice per payment month, never a failure. A receipt whose statement will never come is
    moved to `imported/` by hand.
  - **A payment dated inside an open history gap is written from its receipt** and recorded as the gap's
    (`bank_history_gap_movements`): the balances printed around the gap already hold it, so it counts as bank-listed
    (`bankListedSql`) and comes off the gap's entry. Any other mail-written movement dated in a gap is treated alike.
  - **A receipt and a movement pair one to one** (`card_payment_receipt_claims`, by the movement's flow, written when
    the receipt is applied). A movement another receipt stands for is never a candidate, and several unclaimed ones are
    `ambiguous`: of two equal payments a day apart with one movement on file, both receipts once took it and the second
    payment was lost. What receipts re-dated before the table existed is unclaimed.
  - **A claimed debit becomes the payment at once** (`cards/receiptDebitPayments.ts`), as if the receipt had come first,
    or when its card's first statement creates the account: the claim keeps what the receipt paid for that. Never one
    something else explains (`cardPaymentDebitConflict`). Who announced a payment is read from its claim, which every
    order leaves, never from `santander_synthetic_cc_payment_transfers`, which only the receipt-first order writes in full.
  - **A payment already on file as a transfer to the receipt's card is that payment** (`paymentTransfersOnFile`): the
    mirror converter may have taken its debit first, under a statement header's day. The receipt then writes nothing
    new and does not wait: it moves the transfer to the payment day, a converted pair included. Only a hand-entered
    payment keeps the day its record states. Without this it waited for ever, or wrote the payment a second time on an
    account with no bank document.
  - **A day a mail states is held to the bank's day by one window, whichever side looks** (`postingWindowStartOf`): a
    receipt looking for its bank row, and a bank row looking for a movement written from mail. In a year before the
    holiday calendar starts it is six calendar days, since an unlisted holiday reads as a working day; with two rules
    the cartola added a second debit beside a payment written before Good Friday. Other transfers keep the business
    day window there. Ingest sends holidays from 2015, so this is for older years and for a database whose calendar
    has not been read yet.
  - **A payment written from a receipt is overdue only once the paying account's bank documents cover its two business
    days** (`bankDocumentsCover`, which does count a listing's read day): an account with no daily listing waits
    for its cartola, and a missing cartola raises nothing here.

**What a broker says moved**

- **`broker.notifications`: Fintual and Racional money mails** (`brokerEmail.ts`). Ingest says what the mail states; the
  server decides what it means and whether it can be booked. The whole staged set is sent on every run, so everything
  downstream must stay idempotent.
  - **Every mail is a movement, a known non-movement or unclassified.** List a template that moves no money by name, never
    through a catch-all: a new sale template once went unbooked that way. Unclassified mails are counted by subject
    pattern in the broker's one notice (below), never a condition each: a first import holds hundreds.
  - **A broker's cash account is created from the first notification that states it** (`brokerAccountsFromMail.ts`),
    empty, with the import key whose trigger gives the role; a position from a buy, a sale or a dividend Fintual books.
  - **A sale or dividend of shares no purchase on file accounts for is booked, and the earlier shares are recorded as
    missing** (`positionOpeningHoldings.ts`): never refused, never a guessed share count. `settlePositionOpening`
    derives the row, its one `opening_units` entry and its evidence from the ledger on every apply, so the order mails
    arrive in cannot matter: keep every new writer of a stock's movements calling it. Only what a document states sizes
    the entry (a sale's shortfall, the broker's stated shares, a person's entry), never market data;
    a recorded split's ratio only restates that count in the shares of the entry's day. A person's entry states its
    purchase day; the condition asks for the day of an older undated one, which beside a split past by the day it was typed (`manual_stated_on`) is of either side and sizes nothing until then. A split of shares no account holds is still refused (`position_history_missing`): a ratio alone sizes nothing.
  - **A broker's cash that spends more than its documents brought in keeps a recorded opening balance**
    (`cashOpeningBalances.ts`), the same way: `settleCashOpening` derives the row and its one `opening_balance` entry
    from the ledger (a person's entry of foreign money states its purchase day and pesos), so keep every new writer of a broker cash account's movements calling it. The entry is capital of
    its day (like the checking anchor), never income, P/L or a listed movement, and the broker's list comparison leaves
    it out.
    An overdraft that money waiting in the broker's documents explains is no money from before: whoever refuses or holds a
    row that moves broker cash states it (`recordUnbookedCash`, `brokerUnbookedCash.ts`), or the settle invents a balance.
  - **A mail of a Fintual goal no account carries creates that goal's account by its name** (`fintualNamedGoals.ts`),
    with no fund series and so no value; an APV goal only when the mail states its régimen. A name two goal accounts carry is refused (`goal_name_ambiguous`) with a
    condition: the name is matched exactly, by its key. One goal's other names are rows (`fintual_goal_names`), written
    only from a source that prints the name beside the goal's id or from the person (`fintual:goal-name`). A name that
    looks like a tracked goal's waits for that answer (`goal_name_unconfirmed`): likeness only proposes. Declaring a goal
    waits the same way while an account a mail created may be it, and a certificado row whose pesos and cuotas stand on
    such an account is held. Only the certificado joins two names' ledgers by itself: when every movement of the
    account is, one to one, a row of one investment.
  - **What stays unbooked is a recorded state, never a failed step** (`brokerMailReview.ts`): a row for a person, a
    row that waits for the install (`BROKER_PLAN_WAITING_CODES`) and the unclassified mails are one notice per broker,
    `ingest-notice:broker-mail-review:<broker>`, raised only by an applying run. The step fails on a template that
    misreads, a refused send, a `conflict` and an overdue dollar withdrawal. A new refusal a person cannot
    settle gets a code in the waiting list, or the notice asks for someone for ever.
  - A mail waiting for what the install may get later, or for the ticker of a company name, is imported again by every mail poll
    (`brokers/mailsWaiting.ts`), which then asks the broker nothing. Never count another row only a person settles.
  - **A company name with no ticker is booked only when the broker's own list states that very trade, its dividend mails
    print the name beside one ticker, or a public lookup is certain, else asked in the app**
    (`brokerFundNames.ts`, whose header states the rule): shares on the wrong holding cannot be undone, so never loosen it to
    a likeness or a pick. The feeder sends what Yahoo states (`fund_name_lookups`) and the server decides. No company goes
    in code or a seed (`FUND_NAME_TICKERS` holds funds only). A read never changes a ticker on file, only contradicts it.
    Yahoo's search returns 7 quotes at most whatever is asked and does not say it cut: a full answer is never proof.
  - **The broker's list is evidence of a name, never a booker** (`broker.listed_trades`, `brokerListedTrades.ts`): one mail,
    one listed trade, and every waiting trade of the name on one ticker. It outranks what is printed beside a name, because
    that speaks of a company and two share classes may print one, but not the ticker on file. A mail's shares are the
    listed ones rounded, never cut, to its own decimals (4 at least: a printed count drops its last zeros).
  - **A trade mail that is booked stays its row, whatever its name resolves to later** (`brokerBookedTrades.ts`): the
    importer finds a trade by its accounts, so a name that comes to mean another ticker would book the mail twice.
  - **A deposit that checking already lists is that line, made the transfer in place** (`brokerDepositCheckingLines.ts`):
    same pesos to the coin, the mirror pairs' day rule or the bank's posting window, one line per mail
    (`broker_deposit_mail_claims`, which is how a mail sent again is known). Several lines or mails that fit are
    `checking_line_ambiguous`, never a pick. With no checking account the deposit waits (`undeclared_account`); with
    one and no line it is written from the mail, as before.
  - **Money on file by another route is that money** (`brokerMoneyOnFile.ts`): each mail is compared by its own end of it,
    so one row may stand for a deposit (pesos leaving checking) and for the funding or investment it paid, and the two
    ends must not share one «taken» set. It runs before the plain checking lines: an unrelated line of the same pesos
    was once taken for a deposit whose transfer sat a day later. A row of another day needs to be the only thing that fits.
  - A deposit or wire to Fintual goes through Fintual CLP; older deposits went from checking straight to a goal and stay so.
  - **Fintual's fund mails** (`fintualFundMail.ts`, `fintualGoalMails.ts`): where the pesos came from is the template's to
    say (`funded_from`), never the year's. Cuotas are booked as printed and never solved for: «Movimos» prints none for
    the goal it went to, so that goal's cuotas are short until its certificado. An old goal name is not guessed to be a
    renamed goal. An announcement is covered by the investment or arrival of the same pesos, else it is a person's.
  - **Of several bank lines that fit a broker's money, the one that prints the broker is it** (`brokerBankLines.ts`), and
    a line that prints another broker never is. Anybody else's RUT
    decides nothing (deposits go through payment processors), so without the broker's it stays a person's. A broker's
    RUT and printed name live only in `broker_bank_identities`, and a new broker adds its rows there.
  - **A mail looking for its line and a bank document looking for the transfer a mail wrote get one verdict**
    (`matching/brokerLineVerdicts.ts`), or the ledger depends on which arrived first. So a bank document that brings
    several lines that fit withdraws the mail-written transfer (`transferLegAssignment.ts`), and the mail, sent again,
    is a person's. A matched transfer is judged again when a later document lists another line that fits, until the
    documents answer for all its days (`broker_transfer_lines`). A new writer of a transfer from a broker's mail records
    it (`brokerMailTransfers.ts`): one not recorded is never judged, so a re-import re-points no older transfer.
  - **Each send of a broker's mails judges again every mail with no line, against the lines earlier mails took too**
    (`brokerLineRelease.ts`): a match the whole set would not make is taken back before the plan. So a mail may never
    be «done» because its goal's row is on file: a deposit on its goals alone, split over several included, still
    looks for its line. Several that fit are a person's on the reconciliation page (`depositLineTies.ts`; a recent one
    is `deposit-line-tie:<movement>` too), or the split's own mail waits for a person.
  - **What makes a line no candidate must hold for a line on file and for one a document is bringing**, so it reads what
    the bank printed (`brokerMoneyLines.ts`), never a pair the line has or not yet, as a card's payment. Only a person's
    answer may say more, and none is taken back: a category (`set_by`), a link, a confirmed or a refused pair. The
    capital-markets desk's charges are all left out, its money orders too: one that paid a broker is a person's to pair.
  - **Equal rows of one listing are as many movements**, so a reader that joins pages must not repeat a row.
  - **Equals are ordered by what they state** (mail day and Message-ID, line day), never by id or by their place in a batch.
  - **A retiro is written with no bank credit only while the bank's documents do not cover its days**: past that it is
    several credits of one day that add up to it, or a person's. The bank listing it later in parts matches no
    transfer leg, so `fintualSplitRetiros.ts` runs after every import of a bank document and in the pipeline's
    `synthetic_retiros_check`; it waits for those same days to be covered, as the one whole credit may still come.
    What it cannot settle is `retiro-unlisted:<movement>` (a deposit's, `deposit-unlisted:<movement>`), never a failed
    step: it stays until a person acts.
  - A Racional sale counts its dollars from the trade day, though they arrive a day later: the ledger has no receivable.
- **`broker.movements`: the Racional crawl** (`ingest/src/racional/`). It reads the answers of the app's own server functions,
  recognised by shape because their addresses change with every build.
  - Move only inside the app. A page opened by its address comes already rendered and gives no answer to read.
  - A new session asks for this device's passkey, which needs a person at the screen: any fetch run in a terminal waits for it.
  - A staged row keeps the key the old app printed (`racionalListRowKey`), or the stored cursor stops matching and the
    whole window is read again.
  - **A row that does not decode or was not opened sets aside its whole day, never the list**, since movements on file
    are recognised by their day's sum. The read stays staged, the cursor does not move past it, and
    `ingest-notice:racional-unread:racional` stands until a later read lists that day whole (`decodeStagedRacionalReads`);
    each crawl asks again for such days below the cursor (`rowsAskedAgain`), and leaves out one still not whole, or its own
    read would be held too. The ledger ends it as well: an unopened «Retiro» is on file as the portfolio sale and caja of its
    day that add up to it, or as the one bank payment of its day and amount (`unopenedWithdrawalOnFile`): never the latter
    while the wallet lacks the money, for a sale that arrived and left again is two «Retiro» of one amount. Until it ends,
    no opening balance of Racional's cash is inferred from an overdraft after that day.
    A list of which no row decodes fails the step: its shape changed.
  - A deposit or withdrawal to a bank is never written from here. The mails usually booked it already
    (`markCashLegDuplicate`); otherwise it waits for mirror pairs.
  - **The list creates the positions and the caja it states** (`racionalPortfolio.ts`): a fund a managed portfolio bought
    and sold is in no trade mail and in no holdings read. Racional prints a Bolsa symbol bare, so the row's currency
    decides the listing. A row nothing resolves is `held` with the rest of its «Retiro», never a problem: the others are
    written, the read stays staged and the daily poll sends it again without a crawl, and
    `ingest-notice:racional-held:racional` stands until it books.
  - **A commission creates no caja**: its row names no portfolio. The purchase mail or the liquidation does.
  - **A commission on file within three days of its listed day is that one** (`commissionsOnFile`): one entered
    by hand, or booked while its date was read as an instant, may be a day off, and a whole list read again would book it
    twice.
  - **A portfolio's purchase mail states pesos, never shares** (`racionalPortfolioPurchase.ts`). A fund's pesos book only with
    the shares its whole liquidation sold, when the caja ending at exactly zero proves nothing else was traded and the
    list read clean a commission month later shows nothing followed (no document says a sale was of everything). Never
    size them from a price. Until then Racional CLP reads too high by those pesos, and
    `ingest-notice:racional-portfolio-shares:racional` says by how much. The runners send the mails again after the
    list, or a first poll ends without the purchase.
  - A portfolio liquidation looks like cash sent to a bank in the list, so every «Retiro» is opened. One that could not be
    opened blocks its read. 
- **`broker.movements`: Fintual's dollar wallet** (`import:fintual-wallet`). No mail announces its monthly interest. Same day
  and cents is a duplicate; another amount that day is a problem, never overwritten. An expired session fails the step
  («The Fintual session»).
  - It runs after the mail imports of the same run, and in the mail poll only when Fintual mail was imported. A read taken
    before a movement's mail is in would count toward the two reads that notify a difference.
  - **When cash or shares differ, the whole wallet list is compared once** (`fintualWalletListApply.ts`) and books what the
    mails missed, only if dated after the last read that agreed: an older gap has another cause and is for a person.
    A compare answers only for the shares it judged (`brokerListCompareStands`): a new question asked of a paired trade
    must be stored in its problem, or older compares stand for it.
  - It never books a withdrawal, whose destination and fee only the wire mails know, and restates one thing on a row on
    file: a buy's shares, when a mail booked them rounded to 4 decimals and the list states the whole fill.
  - An unread kind of movement with rows in it throws, because the list must add up to the balance. Anything pending
    puts the comparison off to a later run, never the sending of its executed trades; a failure of that sending never
    puts the comparison off.
  - The list is also read while a waiting trade mail wants it (`listed_trades_wanted`): the server stops wanting it once a
    read an hour later than the mail did not settle the name, or every poll would read it for a name only a person knows.
    Where Fintual just answered, a name is looked up only after that list, or a wrong lookup would be booked before the
    list says so; after two hours without it the lookup goes ahead (`listedTradesComing`).
  - `--holdings` also lets it book a symbol's trades by their stated shares. The scheduled runs do not pass it yet. `--reconcile` compares the list even when
    everything agrees, and only reports without `--apply`.

**What a broker says is there**

- **`broker.positions`: the names a broker gives its holdings** (`brokerInstruments.ts`), read before the mails so that a
  first buy books on its own. A name matches exactly, never fuzzily; two symbols sharing it are for a person. A new broker
  is a reader in `READERS`, the contract's enum and the table's CHECK.
  - It is its own step (`import:fintual-positions`). The mail import reads no session, so it runs on an install that
    never signed in to Fintual; there the positions step passes having done nothing, and says so.
- **`broker.goals`: Fintual's goals and what each is worth** (`import:fintual-goals`). It runs in every full poll and,
  alone, whenever the server's sync asks (market-data.md, «Fintual»). A goal whose balance failed is sent as not read:
  only the server knows whether it is tracked, and refuses the whole read if so.
- **`broker.catalog`: every asset a broker offers** (`brokerCatalog.ts`), asked only when no position carries the name. A
  row a later read omits is kept, since the name is still evidence of its symbol. Read about every 28 days by walking
  search prefixes. Racional's search carries the session token in its address, so the call stays inside the page and the
  recorder is muted during the walk; a failed walk never fails the crawl. Its search box is unproven until a supervised
  `npm run fetch:racional -- --capture --only=catalog` on the home server.
- **`broker.balances` and `broker.holdings`: stated cash and shares, held to the ledger** (`brokerBalances.ts`,
  `brokerHoldings.ts`).
  - A difference never fails the step, and notifies once it stood unchanged for two reads, since mails trail the broker.
    A read or send that fails does fail it.
  - Never send the read taken before the mails as `broker.holdings`: it would judge a buy whose mail is still staged.
  - An unbooked withdrawal is named in the verdict, never subtracted: the broker drops at the request, the ledger at the
    wire.
  - A peso balance printed with three decimals («125.000») is ambiguous and throws. A failed peso read still leaves the
    dollar balance, the shares check and the list to run, and a peso difference never asks for the dollar list.
  - A whole ratio between the two share counts is named as a possible split, never booked.
  - Racional's Bolsa ETFs are not judged: whether its answer lists them has not been seen.
- **`security.issuers`: what the SEC states about each issuer** (`ingest/src/sec/`, `issuerSitus.ts`), for the US estate tax.
  It names a contact, as the SEC asks (`.env`'s `SEC_USER_AGENT`, else the e-mail given in setup), and stays under 10
  requests a second. With none set it reads nothing and `ingest-notice:sec-contact-missing:email` stands; an e-mail
  declined in setup raises nothing. A correction by hand
  (`npm run instrument:set-situs -w nw-tracker-server`) always wins and a read never touches it.
- **The tables of these reads are unlogged** (`UNLOGGED_TABLES`, `markInputTriggers.ts`), so a write drops no cache: a cached
  payload that shows one must log it first.

**Rules shared by the brokers**

- **A broker adapter** (`brokerAdapter.ts`) is the one place for a broker's accounts, windows, deposit rule and dividend
  pairing; an importer never keeps its own,
  and finds checking through `checkingAccountId`, never an import key. Two accounts may hold one ticker: the one traded against the broker's cash
  account is meant, and none or several at that broker throws.
- **Broker resolvers report absence with `AccountNotFoundError`**, the only error `accountOrNull` reads as absent. Several
  matches or a database error must propagate.

**Bank statements and transfers**

- **`bank_account.statements`: Santander's monthly cartolas** (`checkingCartolaPlan.ts` and the modules beside it).
  - **The xlsx and the PDF of a month must read alike.** Every cell is stored in one shared reading, written twice
    (`cartolaText.ts`, `cartola_text.py`) against one case file: change both. In the PDF, a number that starts the
    description (a RUT) belongs to the description, as the xlsx prints it.
  - **A cartola restates the rows on file, never deletes and writes them again**, because the category, notes, links and
    payslip a person filed hang on the row's id and flow.
  - **It is imported only into a ledger that agrees with it** (`checkingCartolaLedgerGuard.ts`): the ledger must equal the
    printed opening before, and the printed closing after. Printed figures that agree with each other prove nothing about
    the ledger. A ledger already off its earlier cartolas is `ledger_drift`, never blamed on the new one.
  - A refusal rolls back that cartola alone; the others of the payload are imported. **A missing statement must never cost
    the present**: the months that reach today are imported first (`checkingCartolaImportOrder.ts`).
  - **A month with no cartola between two on file is a history gap, never a refusal** (`bankHistoryGaps.ts`): missing
    history is expected. The gap is a `bank_history_gaps` row with one `history_gap` movement worth the printed net less
    what the rows on file explain; no movement is invented. Gaps are derived from the months on file on every import, so
    a cartola that arrives closes or shrinks its gap in any order. Only a hole whose two balances are printed is a gap,
    and a balance that does not follow between consecutive months is still refused: never widen the rule to absorb
    drift. **A month whose every day the daily listings answer for (`bankDocumentsCover`) opens no gap**: a row the
    listing missed or doubled must still refuse the next cartola. A writer of rows on a cartola account that is no
    cartola import calls `resettleOpenBankHistoryGaps`, or the gap's entry counts them twice.
  - **History before an account's first document is a gap only when something else on file proves it**
    (`accountEarlyHistorySettle.ts`), or every account would carry one: a printed opening balance is no proof, and a card
    payment names no card, so one that the statements of those days do not list marks none.
  - **A reader of money that moved leaves the gap's entry out by its kind** (`movementNotHistoryGapSql`); a balance
    reader counts it like any row.
  - **The account is the one whose number the statement prints** (`bankAccountNumbers.ts`), created when none declares it.
  - **A month on file is written again only when forced or when a fuller cartola replaces a partial one, by count alone.** An
    annual cartola prints «sin movimientos» for its empty months, so that text decides nothing.
  - **A replaced month keeps what the pages showed** (`checkingRestatementCarry.ts`): a category or shown name the new text
    would lose is carried over, or the cartola is refused. A payslip or tax settlement naming a
    row moves to the row that keeps its money. With no such row, the payslip's row stays and is reported, and a tax
    settlement refuses the cartola.
  - **A second document of a whole month is a cross-check**: it confirms the month or is refused, on the exact stored text.
    The tolerant match (`partialDescriptionsMatch`) only pairs a cartola row with a daily listing's, or a re-read row with
    its older copy; it never decides that two documents agree.
  - A month stored before the shared reading refuses its other format until it is imported again.
  - **A filed cartola stays pending until its import answers for it** (`cartolaPending.ts`), since it has already left the
    inbox. Each pending document is a `cartola-pending` notice, read off that list, which ends when the list drops it. The pipeline sends only filed and pending ones; the whole history is `npm run import:cfraser-inbox -- --checking`
    or `--cuenta-vista`.
- **`bank_account.foreign_statements`: Santander's «CUENTA CORRIENTE ME» cartolas** (`foreignAccountStatements.ts`), the
  only document that inserts a foreign checking account's rows.
  - **It prints no currency and no year**, and its period can span years, so DD/MM may be two dates. Both come from
    evidence on file (the declared number, a wire notice, a row of the same money) or the statement is `waiting` and stays
    pending: never default to dollars or to the latest year. A wait fails no step, since the mail that ends it is read
    after the inbox and the next inbox run takes it up, until the limit a stuck mail has too (`pendingLimit.ts`). Evidence that contradicts itself is a refusal: waiting mends nothing.
  - A missing statement refuses the ones after it (its reason names the span): there is no history gap here, unlike pesos.
  - **Its lines become a transfer in place, never a second movement**: a broker's wire (`incomingWires.ts`), a card's debt
    paid in its own currency (`foreignCardPayments.ts`). The bank files a card payment made at a branch as a cash
    withdrawal, so only the card's documents, to the coin and one to one, make it one.
- **`bank_account.transfer_notices`: who each transfer was with** (`bankTransferNotices.ts`), which no cartola prints.
  - Every pairing is rebuilt from the stored notices on each settle, so nothing may depend on what a send carried. The mail
    step only prints what the settle finds; the settle step is the one that fails.
  - **A fresh transfer the bank has not listed is written from its mail**, once per mail even if the row is deleted later.
    The bank's row then confirms it instead of adding a second one; it fails the step only once the account's bank documents cover its two
    bank days and do not list it («Payments known before the bank lists them»).
  - Such a row's note names the sender, not the RUT, so `propose-card-reimbursements.ts --payer-note-token` must use the
    name.
  - A card payment is never written from here: payment receipts do that.
  - A paired row moves to the mail's day only inside the bank's posting window, and never over a day another document set: that is a
    conflict. The fetch day a listing row was stored on is no such evidence, so an earlier mail day replaces it.
    A broker's deposit is the exception: the bank's mail of its line always dates it. Of equal lines the broker's mail picks
    first and the bank's mail follows it, or two deposits of consecutive days end on one day.
  - Two lines of a day that differ, with nothing that says which is the mail's, stay unpaired: the pairing also dates the
    row and may choose a bill's payment. One already paired stays, so an install does not change.
  - Account numbers and counterparties (`bank_account_numbers`, `transfer_counterparty_accounts`) are personal data: live
    database only.
- **`bank_account.incoming_wires`: a broker's dollar withdrawal, booked from mail** (`incomingWires.ts`). The broker's own
  confirmation books nothing, because it can still be cancelled; only a bank's notice, or its statement's line, proves the money moved. Each request
  is booked once, even if its movements are deleted later. A notice read after the booking joins it, else a later request
  of the same money could take it.

**Cards** (the write rules are in cards.md)

- **Every card source converts into the canonical line once, at its boundary** (`canonicalLine.ts`). A change to its shape
  means ingest and server deploy together.
- **`card.statement`: one facturación, or a batch of canonical statements** (`cardStatementApply.ts`).
  - A JSON names its card by contract number. One whose card is not on file waits staged, a notice only once its mailed
    statement is late (`statementsWaiting.ts`), the old ones held as the receipts are; it holds back no other card's.
  - The JSON leads and the PDF owns: a close a PDF holds is never rewritten from the JSON, only cross-checked.
  - The JSON is resent every night until the PDF arrives, so an unchanged one must write nothing. A changed one rewrites
    both currencies, since a traspaso links them.
  - **A code gives the direction, never the printed sign**, which the bank has got wrong. An unknown code is refused.
- **The PDF parser's statements travel as `card.statement` too** (`import:cc-statements`). A line no account takes is a
  problem and nothing is written.
- **A statement's issuer comes from its source, never from its text**: the folder it is filed in, or the account it was
  uploaded to. An issuer the parser does not read is never offered the upload.
- **The parser fails on an empty source folder.** Never fall back to `~/Downloads`: it renames what it reads.
- **A paste names no card**, so it is a parse result (`card.pasted_listing`), not a kind; the server applies the issuer's sign
  rule.
- **`card.unbilled_movements`: the unbilled list, from Santander and from Lider BCI.** Rows are planned before anything is
  written (`listingLinePlan.ts`), and the file is archived only once applied.
  - Santander's list states its close (SALDO INICIAL). **Lider's does not, so it proves itself complete per currency by the
    cupo identity** (`ccListingCupoIdentity.ts`). In a currency not proved, nothing is annulled and a row under another
    name is inserted and reported. The fetch must therefore wait for `consultasaldos`.
  - Lider lists the cuotas of existing plans again at their purchase day: the plan already counts them.
  - **Planted charges** (`ccPlantedCharges.ts`): a boleta writes its line before the bank lists it, and the
    bank may date it up to three days later. Inside that window it is never annulled, and a receipt never restates a line
    the bank already listed.
  - Each issuer's cupo is judged on its own latest capture.
- **The Lider BCI session** (`lider_bci_fetch.py`): the bank blocks the clave after three failures.
  - The form is sent once per run. A stall or a blank page is waited for or reopened in the same session, never answered
    with a second login.
  - **The RUT field gets one long wait, then one fresh one, never short retries** (`FORM_WAITS_SECONDS`): on a slow
    machine the driver can need over 30 s to see a field already there, and each new wait starts over. A form not seen
    is a stall (exit 4), not a failed check.
  - Only a page that states a wrong credential latches logins off, until the Keychain item changes. That wording is still a
    guess: add the real one to `lider_login_failure.py` when it is seen.
  - **The program passes the site's bot check by itself** (owner's decision), and signs in on any run whose session
    ended. A failed check latches for 20 hours (`--retry-turnstile`, the nightly's one retry, never overrides a
    rejected clave).
  - **`"solve_bot_check": false` in `cfraser/lider-fetch.json` leaves the check to a person**: only `--hand-check`,
    by hand at the screen, opens the sign-in form. Any other run reads with the saved session; one that ended, or a
    check on the page, stops the run and latches `hand_check` (`bank-login:lider`) until someone signs in: no run
    signs in by itself, even when the page holds a token.
  - Its browser profile keeps the sign-in and never the HTTP cache: after the site publishes a new build, a cached page
    stays blank.
  - Its Python environment (`ingest/src/lider/readerEnv.ts`, exact versions in `ingest/python/lider-reader.lock`) is
    built by the wizard when Lider is answered yes and by `npm start` when it is not built from that lock, never by the
    fetch: a scheduled run must not download a browser, and reads with what is there. The home server runs neither, so
    there `npm run build:lider-reader -w nw-tracker-ingest` is run by hand, also after the lock changes.
- **Server tests never import `ingest/`.** They use canonical payloads (`server/src/test/cardListingPayloads.ts`); a bank's
  decoding is tested in `ingest/`.

**Arrivals, deliveries and calendars**

- **Pending arrivals** (`pendingArrivals.ts`): money requested that has not landed is a promise, never a movement, so it
  is in no balance, flow, valuation or P/L. It lands on the movement that pays it, never by text, and one a person or a mail closed
  never reopens. Requests and payments are paired again whole on every import, the ones filed as history too, so a late
  mail corrects an earlier pairing: never land one on what a single send happens to carry. When it matters which of several pays which, none lands: a
  recent one is named in the broker's mail notice, for a person to cancel the one that was not paid. A cancellation that fits none or several requests changes nothing and is reported.
- **Deliveries** (`shipments.ts`, docs/deliveries-plan.md): a record of goods, never money. Cancelling one touches
  neither the order's charge nor anything else.
  - Every stated date is kept as a reading and the latest one shows, so a date set by hand stands until the carrier
    changes its own.
  - **An open delivery is listed until something closes it, or its last stated day (news or promise) is
    `TRACKING_WINDOW_DAYS` behind today**: its outcome is unknown then (`outcomeUnknown`). Judged from stated days, never
    from the day it was filed, so an install made later reads the same, and never stored, so a newer mail lists it again.
    One nobody dated stays listed.
  - A courier mail can come before the store's; it stays pending until the order is on file.
  - A printed date goes through `readDeliveryDate`; one that does not read throws. EDEN's shop prints mm/dd/yyyy.
  - Mercado Libre's mails print no order number: the purchase id is in their links, so its archive must keep links
    (`ArchiveSpec.link`). A purchase is one shipment, and one from several sellers closes on the first delivered
    package.
  - Amazon's mails print no tracking number or carrier, and a shipped mail names no shipment: one order is one shipment, found by being the order's only one. A split order is a conflict on purpose, not a guess.
  - **Amazon's number and carrier come from its track page** (`ingest/src/amazon/`, `npm run fetch:amazon-tracking`): the server lists in-transit Amazon shipments with no number (`shipments_to_look_up`, each at most every two hours), the fetcher signs in with Keychain `nw-tracker-amazon` (account = the e-mail; the link asks for a fresh sign-in whatever the session), reads the page, and answers by `purchase.shipments` (number and the printed carrier). A shipment with a number leaves the list and its carrier is read from then on; Amazon is asked for nothing else, not even the arrival day. A code, confirmation or bot check stops the run (`login_challenge`): never solve one. «Chilexpress» maps to 17TRACK's code, so no carrier question.
  - **A new shipment stream's first read is 45 days, not the mailbox's history** (`SHIPMENT_FIRST_READ_DAYS`): Amazon has no mail that closes a shipment, so an order it read from before that would stay listed until a person closes it (one past the 90-day window is on file and never listed). Amazon sends no «Delivered» mail; a carrier read closes it.
  - Senders nothing reads are step notices on purpose, with no ignore list: a sender is named while it writes, until a
    source reads it.
  - A new store or carrier needs its row (`purchase_stores`, `shipment_carriers`) and its contract slug: a test holds
    them equal.
- **`shipment.tracking`: the carriers' own reads** (`ingest/src/carriers/`). Names, addresses and event texts never
  leave the reader. An unknown code or shape throws.
  - **Registering a number with 17TRACK spends the account's quota** (`SHIPMENT_TRACKING_17TRACK_ENABLED`, off by
    default, never on the demo; key in Keychain `nw-tracker-17track`, account `api`). Ask first; register only a number
    it says it does not know.
  - Only the carrier's «Official» estimate is a date; 17TRACK's own model is not.
  - 17TRACK is a reader, never a shipment's carrier. When it cannot place a carrier, map the name the mail prints in
    `track17_printed_carriers`; it helps only a number not registered yet. A mapped name is never asked about, even
    with 17TRACK off. A carrier with no reader of its own goes there, not in `shipment_carriers`.
- **`calendar.holidays`: Chile and NYSE from the `holidays` library** (`holidayCalendarsApply.ts`).
  - The library has no Chilean election days: `ingest/data/chileElectionDays.json` is the only hand-kept holiday data.
    Extend it when Servel sets a date; a runoff enters once confirmed.
  - 31 December is `bank_only`: a bank holiday, not a public one, so `isChileBankHoliday` sees it and `isChileHoliday`
    does not.
  - A new library name fails the step until it has a key (`holidayNames.ts`) and its text in `master.json`.
  - The monthly check against feriados.cl reports a difference and never changes a holiday.
  - `calendar/holidaysOn.ts` is the one reader of a day's holidays; which calendars show is `person_holiday_calendars`.
    The demo's NYSE days are a committed fixture (`demoData/nyseHolidays.json`): regenerate it when its window moves.
- **`calendar.sessions`: the exchanges' sessions from `exchange_calendars`**, a step of its own after the holidays
  (`fetch:market-sessions`), so neither read fails the other. The NYSE's closed weekdays must equal its holidays on
  file, from the other library; a disagreement writes nothing.
- **`card.promotions`: the bank's «cuotas sin interés» promotion**, a calendar fact, never money.
  - It is read once a day, and again once the stored promotion has ended, from one page only. It has its own Chrome
    profile and waits for both bank units, so its Chrome never runs beside a bank session's.
  - A bot wall or an unreadable date fails without a retry. The failure is quiet, logged only.
  - The page lingers after a promotion ends, so an ended one is sent as none, and a yearless date takes the year nearest
    the read day.
  - The same wording keeps the dates it was first read with. `last_seen_at` moves once a day at most, because each write
    drops page caches.

**Receipts: who a charge paid and for what**

- **`payment.processor_receipts`: processors' receipts and shops' confirmations** (`paymentProcessorReceipts.ts`,
  decoders in `ingest/src/payments/`). A mail that is no receipt decodes to null; a receipt that does not read throws.
  - **Pairing is derived when the expense lines are built, never stored**: a card line's id changes when its statement
    is imported again.
  - **A receipt pairs on an amount it states, never on a converted one**: a dollar or foreign receipt matches the line's
    own or original amount to the cent, because within a few percent of a day's rate any purchase of the week fits. The
    exceptions are named in `PESO_RECEIPT_CHARGED_IN_DOLLARS`, and the line must also name the sender.
  - Identical lines are twins and pair in order; any other tie stays unpaired.
  - An order charged in parts pairs all its lines or none.
  - **A receipt with no amount pairs last, by the store's or seller's name**, never with a bare «MERPAGO*», which
    in-person MercadoPago payments print too. A lone MercadoPago-prefixed charge in the window is taken, so an in-person
    payment alone there can be linked by mistake: accepted.
  - Amazon charges per shipment, so its shipping mails are the receipts and an order confirmation is read only when none
    of them paired. Uber's trip summaries follow the same rule (`ORDER_SUMMARY_OF`).
  - Booking mails an order again when it changes, and its latest mail counts; Paylogic repeats itself, and its first
    counts (`ONE_MAIL_PER_ORDER`).
  - A stay whose charge has another amount is linked by the property's name as a guess, shown «≈».
  - A subscription's charge moves to «Suscripciones» only when its category came from the bank's name (a merchant rule,
    or none); a category set on the line and an «Único» stay.
  - **An event or a permit is the link's label, never a category rule of its own**; the merchant stays the vendor. Bar
    charges inside an event («TUU*…») stay unpaired on purpose.
  - Eventbrite's paid layout has not been tried on a real mail.
- **`merchant.purchase_document`: which app an App Store charge paid for** (`merchantExpenseNotes.ts`). It is a link on
  the line, derived like the receipts above; the note is the person's own and is never written. A receipt may pair by
  the day's rate, on the card it names, when the line has only dollars. A guess («≈») waits until a late receipt could
  no longer claim the charge.
  - **A receipt no statement on file can bill is final, not waiting** (`merchant_receipt_coverage`,
    `merchantReceiptCoverage.ts`): its card is not on file, or it predates everything the card's statements hold. The
    table is rewritten after every merchant document and every statement import, so a statement that covers it reopens
    it; nothing else may write it, and the pairing never reads it.
- **`store.receipt`: a grocery receipt** (`storeReceiptApply.ts`; ingest owns the documents, the server the identity,
  ownership and the card line).
  - **A receipt that does not parse or is refused fails only itself.** Its `parse-error.json` stands until it is deleted
    (the page's retry) or a newer `ocr.corrected.txt` is beside it; after a parser fix, run the import with `--reparse`.
    A machine that cannot read receipts at all fails the step.
  - A receipt waiting for its card line is not stamped, so every run sends it again. After a wiped database, send
    everything: `npm run import:grocery-receipts -w nw-tracker-ingest -- --full`.
  - **A printed date must be a real day and time**: a misread one is refused, never repaired by guess. An uploaded
    photo's file date is never the purchase date.
  - Removing an upload sets it aside in `grocery-receipts/removed/`; nothing is deleted.
- **`store.receipt_backlog`: every document not done, sent whole at the end of each run** (`storeReceiptBacklog.ts`),
  since a document missing from it counts as no longer stuck. When the server stops answering, none is sent.
  - The triage rules read its structured facts only, never the error text, and it carries no card digits. A new failure
    code is added to both lists, the contract's and the parsers'.

**Payslips and payroll**

- **`employment.payslips`: every payslip read, in one request** (`payslipsApply.ts`), because pairing them with deposits
  is decided over the whole set. A pairing made by hand is never overwritten.
  - Pairing reads the income lines, which include the daily feed's credits, so a payslip pairs the night the salary
    lands. The nightly imports with `--no-strict`: an unpaired payslip is normal until then.
  - **A payslip that is not read, does not add up or prints a line of no known kind holds back only itself**, and is
    named in a `payslip-unread` notice, one per kind of fault. So a request may lack payslips that are on file: the
    deposit of one it does not carry stays taken.
- **Any employer's payslip is read by where its words are printed** (`ingest/python/payslip_columns.py`); a known
  layout's own reader wins. No OCR and no model.
  - **It is booked with nobody's word only when nothing is in doubt** (`payslipJudge.ts`): sums that agree with two
    printed figures, every line known, and amounts the law allows, the month's income tax among them
    (`server/src/payslipDoubts.ts`: the UTM and the tables are the server's). The last is there because two exchanged
    amounts of one side add up. Loosening any of it books wrong lines in silence.
  - A RUT is the employer's only by its label or the payslip's head: an AFP, a bank or the payroll program prints its
    own. The worker's is told from the representative's the same way.
  - **A total the payslip does not print is computed and named** in `computed_totals`; it is never shown as printed.
  - What a person says of a label is kept per employer (`payslip-answers.json`), never added to the shared table
    (`contracts/src/payslipLineKinds.ts`): another employer may use the word otherwise.
  - Uploads, typed ones and inbox PDFs go through `payslipIntake.ts`. It files a payslip after the server took it,
    never before. A corrected one keeps the first one's `document`, so its row, deposit and links stay.
  - Another person's RUT refuses it. An install that names no RUT asks whose it is, once.
  - The printed AFP line holds two things: 10 % of the taxable base is savings, the rest is the AFP's commission.
  - A finiquito is a payslip too, `<YYYY-MM>-finiquito.pdf` beside the month's.
  - A contribution's payroll month is `pension_contribution_periods`, never the movement's date: one payment may cover
    several months.
  - A payslip rebuilt from other records is marked `origin = 'rebuilt'`; there is no document behind it.
- **Payroll deductions that are spending are expense lines** (`payslipExpenseLines.ts`); savings, advances and a
  finiquito's combined contributions are not. That money never reached the account, so the Expenses page leaves the
  lines out unless asked, and **the flows overview counts them on both sides, as expense and as income**.
- **`payslipChecks.ts` records differences and never refuses**: what was paid is what was paid. The figures they use
  come from Previred's document for the month (`payroll.parameters`, `import:previred-indicators`), never from a
  constant: the AFP rates, the employer's share into the account and the minimum wage all change inside a year. A month
  older than the newest published one with no parameters throws.
- **Two sources per Buk month, held to each other** (`payslipCopies.ts`): the mail and the portal bring different PDF
  files, compared by what they print. A copy that reads differently holds back the month.
  - When only a newer parser makes a copy read differently, read the payslip again: it re-reads its copies too (the
    command is under «A new document a parser misread»).
  - Each employer has its own Buk address, so it is the install's (`"site"` in `buk-fetch.json`, `buk/site.ts`), never
    in code. Only the portal's read needs it: the mailed payslips are read without it.
  - The portal signs in with the work e-mail. Its table must be opened without `?source_request=Shortcuts`, which lists
    only three months.
- **F22 settlements are linked by a person's run, never matched at runtime** (`server/scripts/link-f22-settlements.ts`,
  report first, then `--apply`). A refund arrives adjusted for inflation, up to 6 % above the form. One kept to pay
  another year's debt is an `--offset`. Linked evidence that is gone throws.

**Brokers' documents**

- **`broker.dividend_statement`: Fintual's «Acciones» documents** (`brokerDividendStatementApply.ts`) add the gross and
  the withholding to dividends already in the ledger, and never create a movement. A ledger row that
  disagrees with a printed dividend, several that match, or the same net booked under another account (a ticker spelled
  otherwise) is a conflict at any age. **No ledger row at all** (no wallet account
  included) waits for its mail while the dividend is recent (`LATE_DOCUMENT_RECENT_DAYS`): the document is sent again on
  every run, and one that has waited past `PENDING_LIMIT_DAYS` fails the step (`waitingSince.ts`). Older, it is a history gap: nothing is booked, the step passes, and the broker's
  one notice (`ingest-notice:broker-dividend-gap:<broker>`) lists it until a run finds its row, and the tax pages name it
  (`broker_dividend_gaps`), also once the notice is closed by hand. A document with a gap is never recorded as done, or
  the late mail would not be seen. An unknown line in a parsed section throws.
- **`broker.dj1929_file`: a broker's own DJ 1929 file** (`brokerDj1929FileApply.ts`), stored and compared with the app's
  (tax.md «The DJ 1929»).
  - **It writes no issuer address, interest payer or movement**: those facts are the owner's. A missing one is offered
    as a fix to approve.
  - An interest payer that differs is printed, not a failure: a broker may name its sweep instrument there.
  - The tax year is the mail subject's, never the attachment name's, which is the income year.
  - A file sent before the install has a dólar observado waits: the server answers 409 `series_not_synced`, the command
    passes saying what it waits for and records the file (`dj1929Waiting.ts`), and the nightly sends it again
    (`--waiting`) only while one is recorded. Never make that wait a failure.
  - No run fetches it. It is mailed once a year, in late March:
    `npm run fetch:fintual-dj1929 -w nw-tracker-ingest -- --days=400`, then
    `npm run import:dj1929-broker-files -w nw-tracker-ingest -- --apply`.
- **`exchange.account_history`: Buda's history** (`exchangeHistoryApply.ts`, `ingest/src/buda/`), sent whole every night by
  two routes: files put by hand in `cfraser/buda/`, and its API with a read-only key (`fetch:buda`, source `buda`).
  - **A kept reading is sent without `unattended`** (`--stored`): after the files, a replay would otherwise wait for a person.
  - **The API client makes GET requests only** (`apiClient.ts`): never give it a method or a body. Its errors name the
    endpoint and the status, never the request, its cause or an answer's body.
  - **The nightly API read (`--scheduled`) writes nothing until a person applied that route once** where the crypto accounts
    already hold movements (`app_settings`, `exchangeHistoryApply.ts`). A dry run is no answer, nor is a send of the files.
  - **The two routes name one trade by different ids**, so a trade is also known by its facts. An event beside a row that no
    event explains is not written, whatever their amounts: a person settles it.
  - **A fee is on top of the API's amount** (`feeReadings.ts`, the one place, with what proved it): the documentation does not
    say. A balance that does not close is a notice, never a reason to read a fee another way.
  - **One item the app cannot read is held by name and stops no other.** What is known of it is looked for on file
    (`held`), and one that is there is not open; no text may tell a person to enter one without looking first. A recent
    one fails the step; an old one, and a balance the history does not make, are notices, so an old gap never fails
    every night.
  - **A trade needs its detail panel**: the list alone states no commission, and none is estimated, so the import fails.
  - **An event with no id of its own (pesos, sends, receipts) is on file only when its row can be no other's**
    (`exchangeHistoryRecognition.ts`). One a person's row may be, or not, is not written and is named in the notice: never
    widen a match to clear one. A send whose only row is a fee needs the return that proves its coins came back.
  - **A send or a swap waits for the dollar and the coin's close of its day** (409): an older rate would store a value that
    another order of arrival would not.
  - **What the history does not say is one standing notice per route** (`exchange-history-gap`): a send's network fee, a
    receipt's cost. Each route judges the subjects that start with its own, so neither may start with the other's.
  - **A fee stated later is a row beside its send**, with the send's arrival, only where an import wrote the send and no fee
    of the coin is unexplained: a person's may hold it already. A fee on file that differs is reported, never changed.
- **`fund_account.transactions`: the Fintual certificado**, mailed when the person asks for it in the app
  (`fintualCertificadoMail.ts`; nothing here can ask); see «The certificado only adds».

**AFC and AFP**

- **Neither site's captcha is ever worked around.** The page makes its own token, so the AFC's certificate must be
  downloaded by the page (its API refuses a direct call), and a refused sign-in is reloaded once.
- **`unemployment_fund.documents`: the AFC certificate and cartolas** (`afcCertImport.ts`), sent together and
  idempotent. The ledger's rules are in market-data.md. **A cartola's true-up is keyed on its saldo day**, because one
  period's closing is the next one's opening.
  - **Two cartolas of one period are ranked by the PDF's creation day** (`issued_on`): the fund mails a corrected one and
    prints no date of issue. Two that disagree without one are refused, never guessed.
  - **The 2019 table layout prints no credited amount**: its net of the solidarity share is within a thousandth of it.
    It is marked `contributions_derived` and never checked against the certificate.
  - **A bank import that brings an AFC payment derives the account again** (`settleUnemploymentFundPayments`). With no
    account the credit stays as it is under `unemployment-fund-payments-waiting`: never create one from a bank row.
- **`unemployment_fund.balance`: the stated balance against the app's** (`unemploymentFundBalanceApply.ts`). It is
  compared in cuotas, at the valor cuota of two Chilean business days before the read: the page prices it there and
  states no date.
  - The fund charges its commission in cuotas between cartolas. A gap two reads agree on is booked as a provisional
    `cash_fee` (`unemploymentFundProvisionalFees.ts`), and the next cartola deletes the rows through its closing. The
    check counts the ledger without them, so they never hide a gap past `AFC_CUOTAS_BAND_REL`.
  - A difference is a verdict, notified when it stands two reads, never a step failure. The home page's occasional 500
    is an unavailable balance, never 0.
  - The read runs from the 14th until the month's contribution is in (`decideAfcFetch`), and on a night a cartola was
    mailed.
- **ClaveÚnica** (`ingest/src/claveUnica/`; `"login"` in `afc-fetch.json`, or `--clave-unica`) is the AFC's second way in and serves any site that takes
  it. It re-uses a code that is still valid instead of mailing a new one.
- **`pension_account.balance`, then `pension_account.certificates`: an AFP's mandatory account**, one read for all its
  funds (`pensionAccountCertificatesApply.ts`; the ledger's shape is in market-data.md «The AFP account's ledger and
  price»). Only UNO has a fetcher. **What an AFP prints is data** (`server/contracts/src/pensionIssuers.ts`): its printed
  name, its name in the SP's file, its folio label, its movement codes. One whose codes are null is refused (Modelo, until
  somebody has a real movements certificate); an unknown title, column, code or fund is refused by name, never guessed.
  The certificates are read only when the stated cuotas differ from the ledger's.
  - **Missing rows are written only when nothing disagrees, in every fund**; anything else writes nothing and fails the
    step. A withdrawal is written as the money leaving, and its bank credit is paired on the mirror-pairs page.
  - **Certificates with no reading of their day are sent alone** (`balance_source: "certificate"`): by a replay, which
    finds them by what they print, under any file name, and by the upload in the app. The server takes them only when
    they state the whole life, or list a row the account already holds; it never calls their own sum the AFP's balance.
    Nothing else would tell a total that is short, so a lost page, a last period before the month of issue, and a RUT
    other than `setup.json`'s are refused when they are read.
    The next reading of the account checks them, and the replay's AFP step fails when the ledger does not reach it.
  - **A fund with no ledger is read in full, one with a ledger only by hand** (`--whole-history`, refused to a scheduled
    run): the server checks a full read against the ledger and writes nothing when they disagree. Its two PDFs are kept
    whatever the server answers, for a document replay, which **must send them before any year's certificates**: once
    something is filed on the opening those write, the whole life no longer replaces it. A refused read, or one with a row still pending, is not
    recorded as received (`retry`), so kept files can be sent again. No answer read so far lists the períodos there are: what the site did
    not serve is told by holding each certificate to the other and to the home page's movements.
  - The site returns the years at earlier managers too, with no manager printed: a row belongs to the manager whose
    official price it carries (`pensionCertificateRows.ts`). They are written only as a proven whole life (market-data.md);
    otherwise they are counted, and `pension-history:<account>` says why.
  - **UNO's movements certificate holds every fund's rows whatever fund it is asked for**: it is read once and split by
    the fund each row prints (`movementsByFund`).
  - **Money in another account than CCO (APV, cuenta 2) fails the run by name**: the app does not model it.
  - **What the account held before its first row is one opening row** (`pension_opening_movements`), an
    `opening_balance` like a broker's, derived only while the ledger holds nothing older and no unmatched arrival is
    listed. Never derive it again to make a later total fit: only an earlier
    certificate changes it.
  - The certificates are the source, never the home page's list, which omits contributions the unemployment insurance
    paid.
  - The app's value on the day of that valor cuota must equal UNO's pesos to 1 peso, once that price is on file.
  - The sign-in answer takes 24–43 s, so its wait starts at «Enter», not before the form is filled.

**Utility bills**

- **`utility.bill`: utility bills and gastos comunes** (`utilityBillsApply.ts`).
  - **A bill row appears on the page only once the charge that paid it is in.** Until then the bill is stored and
    followed. The nightly fails on a conflict or an overdue bill, the other runs only on a conflict.
  - It is followed inside the change that brings the charge, so «Upcoming» never shows a bill unpaid beside its payment.
  - What a person filed is never overwritten: a difference is a conflict, and a bill row deleted by hand is not written
    back.
  - ENEL prints the next period, not its own: a bill's period is the one its predecessor announced
    (`announcedPeriodFor`, one rule for ingest and server).
  - Metrogas's m³ are only in a PDF nothing fetches, so they stay empty.
  - Gastos comunes: the due day is the one «COMENTARIOS.pdf» prints, and only without it the term in the unit's PDF. The
    header's year is not read, because it has been misprinted.
  - A building payment with no statement is listed, never filed.
  - The supplies' places (`utility_service_accounts`) and the building's senders (`cfraser/hoa-mail.json`) are personal
    data: live database and untracked file only.

**Term deposits (DAP)**

- **`term_deposit.receipt`: Santander's receipt mails** (`termDeposits.ts`). The ledger is derived from every stored
  receipt, so a row under `term_deposit_movements` is never edited by hand: `term_deposits_settle` restates it.
  - The bank mails nothing when a deposit renews or when a fixed one ends. **A renewable deposit with no payout mail
    stays open until the account statement that credits it is imported**, so import the statements before trusting the
    account of a new database. So every poll that imports statements runs `term_deposits_settle` after them.
  - An opening and a payout become one transfer with the checking line that names the deposit (`termDepositPairs.ts`),
    judged again after the deposit's documents and after every statement. **Only the deposit's number pairs them**, never
    pesos and day: the same desk charges money orders. Read the account's rows through `depositMovements`, since a
    transfer is dated on the paying side's day.
  - **A renewal has rows of its own only where the documents state both its sides**: one period's end and the next one's
    start. The opening mail alone states the first end, which is no proof of a renewal: until a document splits them, the
    interest of several months is one row.
  - **A renewal with money added or taken out has one bank line, of the difference**, which names either deposit
    (`termDepositDifferences.ts`). The row it came off keeps its id and the rest. The pair is made only when payout, opening and line add up exactly;
    a line that does not is offered in the mirrors panel. With no line the rows stand as stated and are listed
    (`open_differences`); a certificate that brings one is a conflict only while the cartola may still arrive. Never throw
    on it in the settle or the plan: a line that goes later would break every poll and the tax page.
  - **A charge that names a deposit on file is no other account's money**, even one that is only a difference still waiting:
    neither a broker's mail nor the expenses' matcher may take it by its pesos. Only a person's link does: the line is then
    that deposit's, and no evidence of the term deposit's.
  - Rows the account already had win: a deposit from their days is reported as covered, never booked beside them.
  - The first run reads five years of mail, because a deposit open today may be old. Do not shorten it to the usual weeks.
- **`term_deposit.certificate`: the bank's yearly certificate** (DJ 1890), the second source of the same deposits, by their
  number. It lists the renewals nobody mails. What both state must agree, whichever came first: a difference is a conflict,
  which stands as a `deposit-certificate-pending` notice, and the file is sent again on every run until it is settled.
  - **One downloaded by hand enters through «Import» on the deposit account's page**, never the inbox folder
    (`termDeposits/certificateUpload.ts`): the night's parser, folder and send. Once imported, and never before, its year
    is recorded under a ledger kind of its own, so the session stops asking for it while the site's kind still means «the
    bank answered».
  - A receipt states calendar days and the certificate the bank day each falls on: compare them as bank days.
  - The certificate does not say that a deposit renewed or was paid out. Its last period is final only when the certificate
    of the year its renewal would end in is on file too.
  - A deposit the mails state and the certificate of its year does not list is a notice, not a conflict.
  - Certified periods from before the account's own first row for a deposit are booked as a deposit paid out into that
    row: never restate the row itself, or every later balance and mark moves.
  - Its real interest and totals only check the app's own figures (`f22/bankInterestCheck.ts`). The tax return reads the
    SII's totals, which add up every bank's.

**Mortgage**

- **`mortgage.payment_receipt`: the lender's receipt for a cuota paid online never adds a charge**
  (`mortgageReceiptCharges.ts`). The mail names neither card nor account, so every link sync looks for its line on all of
  them (exact pesos, a few days, the lender's name in the bank's text) and pairs one to one; several candidates, or one
  that does not name the lender, ask a person. A receipt with no line yet waits. Never ask which card pays: it changes.
- **`mortgage.lender_statement`: MetLife's portal** (`mortgageLenderStatementApply.ts`).
  - **A cuota on file is only cross-checked**, one logged by hand too: any difference is a conflict and nothing is
    written, the quote included. The one exception: of a `fixed` loan's cuota typed by hand, principal and extra are
    compared as one sum, and the lender's split is taken. The same day and pesos make it the same cuota, whatever number the person gave it.
  - The portal lists six months of cuotas until its «Fecha inicio» is set. A first read takes them all, a later one what
    the server lacks (`mortgage_history_on_file`). **Set that field in one step, never empty it first**: the page then
    asks for no day and replaces the table with an error.
  - **The portal lists no prepayment**, so a balance worked back past one is false. Only the original debt tells
    (`capitalMissingFromHistory`): while the cuotas do not explain it, no balance is worked back to the loan's start.
  - A month of grace is a paid row of 0 pesos, and a row can be short of its own total: store the lender's parts with
    `parts_difference_reason`, never the rest in the principal.
  - Only the balance after the last paid cuota is stated. Missing cuotas are written when the ledger's balance before
    them, less the lender's principal, arrives at it; otherwise nothing is. A balance the app worked out is marked
    `loan_payments.balance_derived` (a writer of one calls `markBalanceDerived`), one a person typed
    `balance_stated_by = 'person'`, and the lender's replaces either. A NULL there with no `balance_derived` is a row older
    than the mark: treat it as stated.
  - **A reading no loan takes is stored and waits** (`mortgageLenderReadings.ts`), under
    `mortgage-lender-waiting:<lender>:<credit>`: before the loan exists, or while its ledger does not reach the
    lender's first cuota. The first loan the figures fit gets the credit number (`loan_lender_credits`), which names the loan
    from then on. Two that fit get nothing. A person can say the credit is not the loan's: what it wrote goes back, and
    `loan_lender_credit_refusals` keeps any figure from naming that loan again.
  - A cuota with a charge the ledger has no column for is refused.
  - The balance check is a verdict that must stand two reads: the portal may lag behind.
  - The sign-in code may be requested three times at most, so a run asks once and never resends. A refused clave latches
    logins off until the Keychain item changes.
  - The bank posts the new cuota overnight before the loan's cuota day (`loan.cuota_day`), hence that day's extra run at
    07:00. With no day stated the portal is not read on a schedule (`mortgage-cuota-day-missing:<loan>`): never assume one. A run that stores a new
    receipt reads the portal in the same run.
- **What describes a mortgage is one field set** (`server/contracts/src/mortgageFields.ts`), for any lender. A source
  declares there what it always states and what it may (`mortgageSources.ts`); a new lender sends
  `mortgage.loan_facts`, whose envelope refuses a claimed field left out. A typed value never replaces the lender's, nor
  the lender's silently a typed one: `mortgage-field-differs:<loan>:<field>`.
- **A loan is computed by its own data** (`loanTerms.ts`: payment type, cuota day, rate, term, months of grace and
  numbering, what is charged on beyond the balance and whether it is owed, life insurance factor), never by a default: without one, what needs it is null and the completeness names the field
  (`needed_for`). Its yearly rate becomes a month's only in `loanRate.ts`, compounded: a twelfth is above what lenders charge.
- **What a loan's interest and cuotas are worked out on, how many are left and what is owed come from `loanSchedule.ts`
  only.** A lender may charge on more than the balance it states, so a figure ahead is never worked out on the stated
  balance alone. Charged on is not owed: only the answer `loan.outside_balance_owed` puts the amount in the debt and the net
  worth, over the whole history. `credito_restante_uf` is the lender's word, not the debt: a debt or an equity reads `owed_uf`. The life
  insurance is the exception, charged on the stated balance. No lender source states the grace data (`loanGraceProposal.ts`
  proposes it, a person confirms), and 0 is an answer: test for null.
- **A loan's payment type is stated, never inferred** from its cuotas or its rate's kind. A `variable` one has a computed
  minimum, a projection and extra capital; a `fixed` one shows the agreed payment and one path to the term's last cuota, though `loan_payments` keeps
  whatever its lender states.
- **An agreed payment stated before the loan's last prepayment is the old cuota** (`loanAgreedPayment.ts`): the bank lowers
  the cuota and keeps the term. Never show it as the next one («Upcoming» lists it, marked as an estimate) nor write the proposed one by itself: a person or the lender states it.
- **A lender's cuotas are written from the balance the ledger opens with, as far as the stated balances are explained**
  (`loanFillForward.ts`; the rule is in its header). Only a prepayment a person confirmed or typed, or one the lender
  lists, explains a fall: **never write from a simulation there**. What stops it is `mortgage-fill-stopped:<loan>`, and
  every write that can explain more (a confirmed debit, a typed prepayment, a loan field) must call
  `applyWaitingLenderReadings`.
  - **What the debt fell by is never written as a prepayment's capital by itself**: a smaller prepayment nobody listed
    would be hidden in it, even between two stated balances a month apart. It is a proposal on the stop
    (`LoanFillStopDto.proposal`), and a person's yes is kept in `capital_source`. Only a balance the lender states for the end
    of the prepayment's own day needs no yes. Every reading of a loan with a waiting prepayment goes through the walk.
  - **A reading the ledger was written from is kept** (`applied_at`), so its cuotas can be taken back and written again when
    a prepayment before them is corrected, removed or added (`loanLedgerRework.ts`). Every reader of the waiting ones
    filters on it. Never delete one, and never edit a balance after a prepayment by itself.
  - A cuota and a prepayment of one day come in either order, and only a stated balance tells which: never assume one.
- **A cuota and the bank line that paid it are tied by one stored link** (`mortgagePaymentCardMatch.ts`, the
  `funded_deposit` flow link the Expenses page splits the dividendo by). Never pair them again at read time: a second
  rule missed charges and pairings made by hand.
- **A cuota and a bank line pair one to one, and a pair on file stays** while its line still fits
  (`planMortgageCuotaPairs`): the sync clears and rewrites its links, but it reads the pairs first and gives each cuota
  its line back before any new line is looked at. **Several lines that fit one cuota are never a throw**: the sync wraps
  every ingest write, so a throw there fails every import. The cuota stays unpaired under
  `mortgage-cuota-ambiguous:<loan>:<cuota>` until the person picks on the loan's page; the condition is raised and
  resolved after the sync's savepoint, which an unchanged sync rolls back.
- **Which bank lines pay a loan is stored in `loan_cuota_links`, for any lender** (`loanCuotaLinks.ts`), written when a
  line fits a matcher the person declared on the loan (paying account and words) or is tied by hand. The sync never
  touches a person's tie: a `refused` row is their «not a payment» and must survive every run. By rule it ties no line
  older than the ledger's first cuota (`firstCuotaDay`): the lender's name is on what setting the loan up cost too. A `lender_pattern` role is the
  matcher of a loan that has none declared, on card lines only. A line is never tied by a lender's name in
  its text alone: only a receipt of those pesos and days may read it.
- **A link says who was paid, never the cuota's split**: principal, interest and insurance are only what the lender
  states (`loan_payments`). A tied line with no cuota waits for its detail; nothing derives a ledger row from it.
  The nightly check fails only for a loan whose cuotas a lender import writes; one kept by hand gets a notice.
- **`mortgage.prepayment_simulation`: what a lender says a prepayment would cost on a stated day**
  (`mortgagePrepaymentSimulationApply.ts`). It is not a payment: it is stored, with or without a loan on file, and only
  ever suggests a debit. Its split counts for the one debit paid on that day at its total plus the bank's fee. Each PDF has
  its own number style.
- **The down payment and the prepayments are linked by `loanCapitalPayments.ts`, for any lender and bank.** The sync
  links by itself only one combination that adds up to the coin, or to the coin plus a fee this account is known to
  charge; anything else is a suggestion on the loan's page (`loan-capital-to-confirm:<loan>`).
  - The bank's fee is a fixed amount of UF per document, not a share of the money. It is learned from the links a person
    confirmed, never written in code, and stated as a `bank_fee` part: never widen a tolerance to absorb it.
  - **A balance does not give a prepayment's capital**: the drop at the day's rate has missed it by thousands of pesos.
    A prepayment known only by its balance keeps its parts empty until the lender's split is entered.
  - No cuota is written after a confirmed prepayment with no balance: its own balance would be wrong.

## Setup and the source switches

> `npm run setup` (`ingest/src/setup/`) writes `cfraser/setup.json`, the files each fetcher reads and the Keychain items.

- **No `setup.json` means every source is on**: an installation set up by hand has none. **Once the file exists a source
  is on only if answered yes**: one it does not name was never asked about (the wizard was closed half-way) and is off,
  shown as «not set up yet».
- **A source's switch covers its site's sign-in only; everything mailed follows the mail switch**, whatever the source's
  own says. So a step that signs in declares its source on its atom (`Atom.source`), or it runs and fails for someone
  who switched the source off, and a mail step declares none. The bank's public promotions page declares it too.
- **A mail step never calls `loadBankConfig`**, which demands what only the sign-in needs (the login name) and would fail
  the step on an installation that reads the mail and never signs in. It reads the one value it needs
  (`mailDocumentRut`), and only once a document that needs it has arrived.
- **A switched-off step is a skip whose outcome says `skipped`**, with `ok` true and an empty result so the gates find
  nothing. Code that records a bank read from `ok` must look at `skipped` first: no session was opened.
- **The server knows the switches only from what ingest states** (`source_switches`, stored whole in the table of that
  name, `server/src/sourceSwitches.ts`): when the service starts, when the server asks before it requests a run, and in
  every run report. It never reads the file. A statement without the field is an installation with no `setup.json`, stored as every source on, so a feeder that
  stops sending it switches everything back on.
  - **No rows means nothing was stated yet, never «every source on»**: the first market sync of a new installation can
    run before the statement arrives.
  - What a run is asked for is decided after that question, never from the last report: a source just switched on would
    be left out of the first run after it.
  - The polls themselves are always scheduled: they carry the work no switch covers, and the report.
  - A step left out by a switch is a skip that names its `source`. Only such a skip settles a failed step without a
    pass (`resolveSwitchedOffIngestUnits`): any other skip still resolves nothing.
  - A read that signs in from the server itself asks `sourceStatedOn`; a check, or a read asked of ingest, asks
    `sourceSwitchedOff`.
- **The AFC's site is signed in to with its own clave or with ClaveÚnica**, as `"login"` in `afc-fetch.json` says
  (`afcLoginMethod`; absent means its own clave). The clave is that method's Keychain item. Nothing else signs in with
  ClaveÚnica.
- **The mailed AFC cartolas are sent alone where the AFC's sign-in is off** (`import:afc-cartolas`, no certificate). They
  create the account and value it; the certificate turns it into the unit ledger (market-data.md). One the server
  cannot use is answered in `waiting` with why, never a failure of the step, and the server says so under
  `unemployment-fund-statements-waiting` until a send leaves none.
- **The RUT is written into every `<source>-fetch.json` that carries one**, sources left off included: each reader derives
  its PDF password from its own file. Not a mortgage lender's: only the sign-in to its portal writes its file, and
  another answer removes one that holds only the RUT. A file that already holds the same RUT keeps its spelling.
- **The lenders that are read are one list** (`ingest/src/mortgageLenders.ts`): the wizard's choices, the ids
  `setup.json`'s `mortgage.lender` takes beside `none` and `other`, and the runner's skip all come from it. A new
  lender is an entry there, never a branch in the wizard.
- **A lender's mails are left out only by a mortgage answer that says so** (`lenderSkip`): unanswered, they are read and
  kept, and the app asks for the loan. A `setup.json` from before the
  key is read as what its answers meant (`mortgageOfOlderFile`): do not drop that reading while such files exist.
- **A Keychain account is matched by `canonicalAccount`** (contracts `formats/identifiers.ts`), since `security -a` is
  letter for letter and would add a second item. The wizard writes the stored item's spelling into the file, which the
  Python Lider reader depends on. An e-mail stored with capitals is found only as typed, or as its service's first item.
- **The mail password is stored only after the mailbox opened with it**, or when the person keeps it unchecked. One already
  in the Keychain is offered before a new one is asked for, everywhere through `keepStoredPassword`.
- **The wizard never makes a test sign-in at a bank, broker or fund**: a few wrong claves block the account. Only the
  mailbox is checked, read-only.
- **A secret reaches the Keychain on `security -i`'s stdin, in hexadecimal** (`keychainStore`): never an argument, never a
  file. `setup.json` holds none. `-i` cuts a command at 4095 bytes, so a longer one is refused, never stored.
- **A secret is read with `security find-generic-password -g`, never `-w`**, through
  `server/contracts/src/formats/keychainSecret.ts` (Python: `ingest/python/keychain_secret.py`, same case file). `-w`
  prints a secret with an «ñ» or an accent as bare hexadecimal, which cannot be told from a password made of hex digits;
  `-g` marks it (`0x…`), and quotes a plain one.
- **The Fintual session** (`ingest/src/fintual/session.ts`): the login cookies every `/gql/` read needs are kept in one
  Keychain item (`nw-tracker-fintual-session`), by a sign-in in the site's own Chrome profile. Only ingest reads it, and
  renews it as the site does (contracts `fintualSession.ts`): never read or write the item another way.
  `.env`'s `FINTUAL_COOKIE` wins while set and is never renewed.
  - The access token lives 5 minutes and each renewal replaces the refresh token (7 days), so a renewed session is stored
    before it is used, and a refused renewal first looks whether another process (a command by hand) renewed it.
  - The password is sent once per run, never again: a form still shown is a failure, and latches as a refused password.
  - **The one-time code is read from the inboxes, never asked for** (`fintual/codeMail.ts`), and only from a mail newer
    than the sign-in, whose From address is on Fintual's own domain (IMAP's FROM matches a display name too). Where no
    inbox opens, no password is sent and no try is counted. No log or error repeats a word of a code mail.
  - The sign-in follows what the page shows, not a list of steps: a person at the window may do any of them, so the
    wait for the mail ends when the page moves on. A browser driver's error repeats what it typed: keep its first
    line only.
  - Only a request answered as signed in (`me`) proves a session, never a cookie's presence.
  - An ended session is signed in to again by the ingest read that finds it ended (`gql.ts`), never where nobody signed in
    before. Every sign-in goes through `signInGate.ts`, which bounds the unasked ones: each sends the password and a mail.
    A goals read that may not sign in yet raises `fintual-login`; the next one that arrives resolves it.
  - **An API token from when Fintual gave them out cannot be made again**: never delete its file (`fintual/goalsByToken.ts`).
  - The account's e-mail is found by the password item's service alone, so the wizard removes the old item when
    the e-mail changes.
- **`npm start` is a personal installation's whole runtime** (`ingest/src/start/`): the ingest service and the server
  with the built client and the scheduler on, as children it stops and never restarts. What it turns on is set in
  its children's environment (`startPlan.ts`), never as a default the home server's LaunchAgents would inherit.
- **`npm run report` is an allow-list, never a mask** (`ingest/src/report/`): a line holds only what `shown.ts` makes (a
  word of a list in the code, a count, an instant). A text read off the installation is left out or counted as not
  listed; an error's message is replaced by the published source's own sentence. `writtenInCode` is for text the code
  wrote, never for a stored value. Its last check only refuses: a pattern added there is no reason to let text in.
  «Published» is read from git's own copy of the public repository's `main`, never from the files on disk.
  Its database script (`server/scripts/problem-report-db.ts`) imports nothing that reaches `db.ts`, which would
  migrate the database it describes.
- **The first import is the scheduler's own first full poll**, never a run `npm start` asks for: a database with no
  run finds the last daily slot unanswered. It only waits for the dollar history (`server/src/firstImport.ts`).
- **Copies that leave the machine follow `setup.json`'s `backups`** (`backupsSkip`): off unless answered yes, and the
  wizard asks only once a passphrase is stored, or where they are on and it is gone. Enter there and at «SEC contact
  e-mail» keeps the saved answer, and is a no where there is none: going through the wizard never turns off what a
  person turned on. A file without the key is judged by whether a passphrase is stored, or the copies of an
  older installation would end without a word; no file makes them as always.
- **Ingest tests get an empty `cfraser/` unless they name one** (`vitest.fileReset.ts`), or the installation's own switches
  would decide which steps a runner test sees.

## Unattended daily poll

> How each step works is in its header comment; this section holds what a change must keep, and why. Units, order and lanes
> are `server/contracts/src/runUnits.ts` with `ingest/src/runner/sourcesPoll.ts` and `mailPoll.ts`; the run protocol is
> ingest-protocol.md.

**The runs**

- **The sources poll** runs at :30 past every hour, because its sites limit sign-ins. The 22:30 slot is the full profile
  (recorded as `nightly`), the others the regular one (`hourly`). It is a LaunchAgent in the GUI session, since Santander
  blocks headless Chrome.
- **Mail poll** (`mail`): every mail command runs minutes after its mail lands. The probe only speeds it up; the guarantees
  are the 60-minute floor and the full poll, which runs them all again. A new search goes in the command's own source list,
  from which `MAIL_POLL_ROUTES` is built, or its mail waits for the floor.
  A command the runner leaves out for this install is left out of the due probe by the same rule (`mailAtomLeftOut`):
  it records no outcome, so offered as due it starts a mail run at every probe.
- **The full poll skips only right behind another one** (`DAILY_RUN_REPEAT_WINDOW_MINUTES`). Never skip it for an earlier
  run that day: an afternoon run would leave the evening's card movements for the next night.
- **The receipts run after every bank document of the run**, the cuenta vista's cartola included, or a receipt waits a run
  longer than it must.
- **The payment-mirror converter runs twice in the full poll**, after the receipts and after the card feed: a same-day
  payment's card evidence only lands with the feed.
- **Fail-soft, but never silent** (`dailyRunLog.ts`). One failed step never stops the others, so every failure must reach
  the run report; a run with no step recorded is a failure. The message gives the days since the last good run, the only
  sign of runs that never happened. Outcomes are decided from `ingest_runs`, never from messages.
- **A notice is seen, never a failure.** It fails no step and starts no outage, but always reaches a notification: a
  quiet poll's go under their own title.

**Mail**

- **Mail is read by one fetcher** (`mailFetcher.ts`): a new source declares its sender, subjects and documents, and never
  writes its own search. Gmail answers `SINCE` with nothing on a DST day, and a failed search must throw, never read as
  «no mail».
- **The inboxes of `cfraser/email-fetch.json` are read as one stream** (`emailConfig.ts`, `MailSession.runAll`); one mail
  in two of them counts once, by its Message-ID.
  - With several, an unreadable inbox is left out and `withMailSession` throws after its callback returns: write the
    state and the step result inside the callback, or the other inboxes' mail is lost to them.
  - Unreadable is a connection failure or `MailboxUnreadableError`; any other error stops the command, so a mailbox
    command of your own must throw one of the two.
  - **The first inbox takes the database backup mail** and must be Gmail; after a reorder the copies go to another
    mailbox. A mail without a Message-ID is named by UID and inbox address: never by the UID alone.
  - A Gmail search (`gmraw`) must stay in a form `gmailQuery.ts` translates. The test does not see the utility-bill
    queries, which come from the installation's config.
- **How far back a mail step reads is one rule** (`email/firstRun.ts`): a window named by hand, else the full history
  its source allows while the step has never completed in that inbox, else its normal window. A new reader asks
  `mailReadWindowDays` and never adds a flag of its own.
  - «Completed» is a stream's cursor, or a mark under `mail-cursor/completed/` for a reader without one. Deleting
    either reads that inbox's whole history again.
  - **A first read takes as many runs as it needs** (`email/historyRead.ts`): month by month, its progress under
    `mail-first-read/`, which never says «completed». What it hands a reader may come twice.
  - **One mail that fails never holds a first read back**: it is set aside as a `mail-first-read-skipped` notice and
    tried again daily. An old mail no decoder reads is that notice too, or a layout of years ago would fail every run;
    a delivery's old mail is only logged once and let go (`giveUpOnOld`), since nothing of today depends on it.
  - A source bounds its own history with `fullHistoryDays`, with the reason beside it.
  - `STEPS_BEFORE_THE_MARKS` is closed: it is how an installation older than the marks is not read from the start.
- **Mail streams** (`mailCursor.ts`, `pendingSend.ts`): the cursor marks mail as seen, not as settled. A mail leaves
  pending only on a final answer, and one stuck past `PENDING_LIMIT_DAYS` (`pendingLimit.ts`) is a problem on every run (a notice, if a first read brought it), never dropped.
  Each inbox has its own cursor; pending is one.
  - Look at and release by hand: `npm run mail:pending -w nw-tracker-ingest`, then `-- --release --stream=<stream> --id=<message id> --reason=<why>`.
  - After fixing a decoder that had answered null, read a window by hand (`--days=`): those mails already left pending.
- **A document is keyed by its mail, never by month or file name alone.** The facturación comes as two same-day mails, and
  BCI reuses one attachment name every month.
- **The subject gates no Santander document** (`santanderDocs.ts`): any mail of theirs with a PDF is fetched and filed by
  its text, so a renamed subject loses nothing.

**The inbox** (`organize-cfraser-statement-pdfs.py`)

- **Every PDF there comes from a fetcher that knows its source; nothing is dropped by hand.** A `lider-` name means a Lider
  statement; everything else is Santander mail, classified by its text because the names say nothing.
- **A PDF no rule places stays and fails nothing**: it is one `inbox-pdf-unplaced` condition per file, keyed by the
  sha256 of its bytes, which ends when the file is placed, recognised, removed or marked. A step that failed for it
  never passed, so nothing the step resolves ever resolved. The Lider mail's «Inserto Seguros.pdf» must still never be
  fetched: it would stand as a condition every month.
  - The organizer fails only on an error that names no file left in the inbox, or by dying.
  - **A known document that is no statement is a named template** of `ingest/python/non_statement_templates.json`,
    recognised by its own title lines (each a whole line of the text) and filed under `cfraser/documents/<kind>/`.
    Never add a template that matches «anything else»: a file nobody recognises is marked by a person
    (`npm run mark:not-a-statement`, `cfraser/inbox-not-statements.json`, by its bytes) and then stays in the inbox,
    unreported.
- **A PDF is a name ending in `.pdf` in any case** (`isPdfFileName`, `pdf_files.py`): never `glob("*.pdf")` or a
  private regex, which skip a `.PDF` silently.
- **A cartola of any account is filed**, unless `organize-identifiers.json` lists it as ignored; the file is optional.
  The account it names per product has files without a number, so changing that entry renames what is filed next.
- **The organizer adds a new Lider card to `lider_filename_last4s`** in `cc-cards.json`, from the mail that brought its
  first statement, because the parser reads the issuer back from the last4. One last4 cannot be both issuers'.
- **PDF passwords go to qpdf on stdin**, never on argv.

**Statement import**

- **A statement never dedupes against listing lines**: it restates the open bucket's lines in place (cards.md «A statement
  keeps the rows on file»), and a scan would drop the line instead.
- **The import gate holds the parsed lines to the printed figures, to the coin** (`ccStatementImportReconcile.ts`).
  - Printed figures that agree with each other say nothing about the parse, so they never verify a statement.
  - The rule set is the document's layout family, never its currency.
  - **A statement that cannot be imported stops no other** (`importCardStatements`): it is left out, tried again by every
    import, and stands as a `card-statement-held` notice. One waiting for its card's peso statement is a notice only once
    that is late. Refusals that point at the reader (more than five, every one, or a crash) are `problems` and fail the
    step; what could be imported stays. `cc_statement_reconcile.py` makes the same comparisons as the gate: change both together.
  - **What a missing statement leaves unknown is not an error.** A traspaso leg without its other currency's statement
    stays unlinked, and a foreign payment of a facturación not on file is shown at its day's rate (`rate_source: "day"`).
    A closed month with no statement in the card's frame keeps the part known and is served `facturado_incomplete`, as is
    a group or a year that adds it up. Missing means no such statement on file, never a null total: one may state none.
    With both statements on file, a leg missing still refuses.
  - **A statement with no printed total is held to its successor**: its printed opening balance plus its lines must be
    the opening balance the next statement prints, to the coin (`cards/statementChain.ts`, `cc_statement_chain.py`,
    one case file). International statements only (cards.md «The billing frame»). A chain that does not close refuses
    the import that wrote either statement. With no successor on file, or one that prints no opening, it is imported
    unverified and stands as a `card-statement-unverified` notice until a later import or the card feed's close of that day verifies it, or the owner accepts it. The successor is proved by printed periods, never by being next on file.
  - **How a statement was verified is `cc_statement_verifications`**, written by the gate and settled after every
    statement import of the card. A new check records there, and never changes what an earlier check recorded.
    One its reading left unverified is judged again by its lines on file, against the figures the reading found: a person
    may complete it. That only verifies. «Found no printed total» is said of the reading, never of the statement.
  - **The owner's acceptance of an unverified statement is no verification** (`cards/statementAcceptance.ts`). Only the
    standing list that raises the notice reads it: no check, gate or successor rule may, or a chain that breaks would pass.
    Only a statement nothing contradicts can be accepted; one whose figures disagree, or whose reading is known to
    have left something out (`reading_incomplete`), is repaired. The app cannot add a line, so the notice states its
    `facts`: closed by hand, it stays closed.

**Payments known before the bank lists them**

- **A card payment is dated the day it was made** (`santanderCcPaymentReceipts.ts`). The bank dates one made after 14:00 on
  the next workday; that day is kept as its
  posting day, which the cartola checks read. A listing row dated after today is therefore correct data: the decoder sends
  the bank's date as it is, and the server alone decides the stored day (`bank_account.movements`).
- **The receipt's planted card line is byte-identical to the feed's row**, so the two pair by key; a test holds both
  builders together. A payment a statement on file already bills plants nothing; a statement line holds
  one payment, so the card's other payments of that money take their lines first (`cardPaymentPairing.ts`, by the
  transfers into the card). Any other planted payment is restated by
  currency, amount and day, never by wording (`ccPlantedPayments.ts`), and an ambiguous one pairs nothing.
- **A payment with no receipt mail** (a branch, or the dollar account before its cartola pairs it) is entered with `npm run cc:manual-payment -w nw-tracker-ingest -- --from=<id> --card=<id> --amount=<n> --currency=clp|usd --date=YYYY-MM-DD [--transfer=<movement id>]`. Running it twice changes nothing.
- **A movement written from mail counts in the shown balance at once, and in no sum held to a bank document until one
  confirms it** (`bankListedSql`: card payment receipts, Fintual withdrawals, brokers' deposits, transfer notices). The bank may file it in
  the next cartola, and counted on the mail's day it made both cartolas refuse. A new sum compared with a printed
  balance must carry that condition; so one the bank never lists is found by its overdue check, not by a cartola.
- **Before changing a rule of this section, run `server/scripts/report-mail-written-movements.ts` on a copy of the live
  database at both commits** and compare: no test holds real history.
- **A day a bank posts on is `isChileBankDay`, never `isChileBusinessDay`**: the bank day is also closed on the
  calendar's bank-only holidays (31 December), the business day is not, because markets trade and funds publish then.
  Posting windows, the wait rule and the deadlines of unconfirmed movements all count bank days; counted in business
  days, a payment made late on 30 December missed its January row and the cartola added a second debit.
- **An assumed movement the bank does not confirm in time fails its check**: five bank days for a payment entered by
  hand. One written from mail (a card payment's receipt, a Fintual withdrawal, a transfer notice) is overdue only once its
  account's own bank documents cover every day from the event through its two bank days and still do not list it
  (`bankDocumentsCover`): without a daily listing that is the cartola of those days, and an install with no bank feed
  would otherwise fail on every run.

**Bank listings and checks**

- **A listing names its account number, and the server checks it.** The dollar account's workbook downloads under the peso
  one's name, and its rows would land in the peso ledger.
- **The dollar account's feed confirms the ledger and never inserts** (`foreignAccountMovementsConfirm.ts`): its
  cartola does, so an unexplained row is reported until that is imported or a person enters it.
- **A row the listing shows twice is two charges** (`webPasteListingDedupeKeys`). Collapsing them leaves the app one charge
  short until the statement.
- **The hourly Santander balance poll** (`bankProductSummaryApply.ts`) reads only the listings of products that disagree
  with the app. The check after it judges again only the bank it read (`--recheck=santander`): another bank's old reading
  would be held to purchases it had not listed yet.
- **The bank's own cupo is checked with no tolerance** (`ccBankCupoCheck.ts`, `ccOwedByCurrency.ts`): the identity is the
  bank's own, so any difference is a missing or repeated line. A snapshot on another close is `indeterminate`.
  A statement or a plan that lands later judges the card's latest reading again (`rejudgeCardBankCupo`); a new listed
  purchase does not, since the bank's figure may be older than it.
- **The bank's own deposit-account balances are checked too** (`bankAccountBalances.ts`), only for numbers declared in
  `bank_account_numbers`. A foreign cuenta corriente the summary lists is declared from it, and created when the app has
  none: its cartola prints the number but not the currency. The dollar feed takes its account number from the same summary, or
  from the last twelve digits of the sixteen its own request names (`usdAccountNumberOfRequest`).
- **Santander names a card by its contract number, and only its own documents say whose it is** (`card_contracts`,
  `cards/documentAccount.ts`): learned from the balances and the statement headers, which state the plastic too. A
  plastic no card carries is refused, so a card's statement is imported before its first listing.
- **A bank mismatch is a notification, one per product and currency, and never fails the step.** It stays open until a
  check finds the two agreeing.

**The Santander session** (`ingest/src/santander/`)

- **Never submit the clave more often than now.** One relaunch after a crash, one retry after a bounced login (in a fresh
  browser), then the step fails: a burst of logins can get the clave blocked.
- **A rejected clave latches logins off** (`loginLatch.ts`) until the Keychain item changes. A confirmation step latches
  them until a `--force` run logs in with someone there to confirm. No code path may skip the latch.
- **Only a run by hand waits for a person to confirm** (`confirmedByPerson`): a scheduled run shows its window too, so
  «somebody there» is a terminal on stdin (`loginIsAttended`), never the window alone. A scheduled
  one fails once the request has stood 15 s, since the wording is a guess and its latch ends only by hand. After a
  confirmation request no failure is retried, a bounce included: a retry sends the clave and the request again.
- **The homepage panel goes first.** The two-step page is only for a homepage with no login button, since nearly every
  login through it bounced.
- **Wait for the call a view makes, never for `networkidle`:** the bank's analytics never go quiet, so it always times out.
- **A read is complete per card and currency.** A pair the bank says owes money and that was not read fails the step, and
  no file is written; a partial file would show up as a false cupo difference.
- **The checking xlsx is caught in the page, not downloaded** (`browser.ts`): Chrome 152 and later crash on that download.
- **On «page or browser has been closed», read `~/Library/Logs/DiagnosticReports/` before touching selectors.**
- **The facturación PDF endpoint never succeeds**: the web session reads the JSON, the PDF comes by mail.
- **Past cartolas come from the site's Cartolas view** (`siteCartolas.ts`), last in the full session: the months of the open
  history gaps (`bank_statement_gaps`), and the dollar account's closed months (mailed too, in another layout than
  the download; the parser reads both). An answered month is in
  the document ledger and never asked again; «none» is final 15 days after the month ends.
  - An older month than the last closed one that the bank gives no answer for (`NoBankAnswerError`, never the timeout
    class: a selector that is gone is one too) is a `cartola-month-unserved` notice, one per account and step, asked
    again at each full run after every month never left unserved. Any other failure fails the step, after the others
    were asked for. A download that may still arrive ends the asking.
  - The view states cartolas older than the PDFs the bank keeps, and its button then stays disabled: only `DocRecientes`
    says whether there is a document. That list also names accounts the view does not show, which the step states as
    «not offered».
  - Setting the route the page is already on loads nothing, so a step must not wait for a call after it.
- **The site's term-deposit view lists only open and uncollected ones.** `siteTermDeposits.ts` keeps an answer that lists
  one and imports nothing, since none has been seen yet. Past ones are in the tax certificates view
  (`siteTaxCertificates.ts`): the last three income years and every older one asked for and never obtained,
  dropped only when the bank lists no certificate for it (a year the view does not offer stays); last year's «none»
  is final from July.
  - A redirect (302) there is no answer, cause unknown: some calls answered at the next try, one year's list never has.
    Each call is tried twice in a run. The year is asked again at the next run, and fails the step only while it is
    due (until July): after that it is one `deposit-certificate-missing` notice per year, as is one the view does not
    offer.
  - From July a year is not asked for when the SII's DJ 1890 proves no deposit was paid in it (`deposit_certificate_years`).
    The ledger alone never proves it, nor do the cartolas: a deposit older than the first one on file and renewed since
    leaves no line.
  - The file is read from its call's answer, not as a download: a download that never came keeps `downloadTo` listening,
    and it took the next year's file.
- **Context frames are passed explicitly, never through AsyncLocalStorage** (`trace.ts`), which the keep-alive timer would
  inherit. Traces hold real bank data: never commit one or use it as a fixture as it is.
- `SANTANDER_LOGIN_KEYSTROKES` and `SANTANDER_BROWSER_PATCHRIGHT` are experiments, off by default (`experiments.ts`).

**Brokers**

- **Dividends are booked NET** (`movementDividendDetails.ts`): it is what was credited and the one figure every source
  agrees on. Gross and withholding go in `movement_dividend_details`, only as printed, never computed.
- **Trap: Racional's «Recibiste USD $X en dividendos» mail states the GROSS.** It only asks for a crawl; never book it.
- **One Racional read never blocks another.** A row without units or instrument sets aside only its day, and the crawl
  cursor does not move past it (`crawlCursor.ts`). A corporate event with no split on the ledger yet waits by itself, as
  above.

**Copies that leave the machine** (`ingest/src/backup/`; restore: `docs/restore.md`)

- **Nothing is sent that was not first restored and compared**, and each stored copy is read back and hashed before older
  ones are pruned. Pruning moves to the trash and never touches tonight's copy.
- **No snapshot from the last 30 hours fails the step**: an old copy must never pass for a new one.
- **Secrets never reach argv**: the passphrase goes on stdin, the Drive token through `security -i`.
- **`cfraser-backup` stays the last unit**, so nothing writes under `cfraser/` while it is read.
- **Drive access** is given once in a Terminal on the server, not over SSH: `npm run backup:drive-auth -w nw-tracker-ingest`. The OAuth app must be published «In production»; a «Testing» one loses access after 7 days.

## Import rules per source

> How each reader and check works is in its header comment; this section holds what a change must keep, and why.

**Stored readings**

- **A raw document a new source keeps is added to `DOCUMENT_RULES`** (`ingest/src/documentReplay/capture.ts`), and what
  its fetch does in a replay to `REPLAY_STEPS`: without them a document replay (`docs/document-replay.md`) builds an
  installation without it. A path under `cfraser/` honours `CFRASER_CSV_DIR`, in Python too (`cfraser_dir.py`);
  only Lider's reader (`lider_bci_fetch.py`) does not.
- **An answer read from a site's API is stored before it is parsed, and parsed from what was stored**
  (`ingest/src/rawReadings.ts`): the response's body only, never an address, a header, a cookie or a token. Its folder is
  `<source>-readings`, because the nightly copy leaves `*-captures` and `*-traces` out. An answer that cannot be written
  fails the read (`AnswerNotKeptError`): a `catch` around a site's request must let it through. A run sends only the
  reading it just took, never one an earlier failed send left; `--stored` sends the kept ones. Older files are dropped
  only once the server took the newest (Buda's, each the whole history, also while the server has the run wait; one that
  alone holds a list Buda now refuses stays).
- **A mail cache entry is never deleted**: a document replay reads it, and the mailbox may lose the mail. Never list the
  folder in a normal run, and move no entry out of it: one a search returns again would count as new.
- **An AFP UNO certificate goes only when others that can be sent again state all of it** (`certificateRetention.ts`).
- **Stored readings are the record; history is never parsed again.** An accepted card parse
  (`ingest/python/cc_parse_acceptance.py`), a payslip's stored reading and a cartola's `ok` entry
  (`cartola_layout.py`) stand whatever the parser is now, because the parsers no longer read the old layouts. So a parser
  edit reaches only new documents, code that only old layouts needed can go, and
  `cfraser/cc-statements-parsing-output/`, `cfraser/payroll-parsing-output/`, `checking-cartolas-from-pdf.json` and
  `cuenta-vista-cartolas-from-pdf.json` are backed up like the database. A missing accepted entry fails the run: restore
  it from a backup.
- **Old statement PDFs stay in the corpus walk**, although they are not re-read: the cross-statement dedupe flags and
  `canonical_row_id` need every statement.
- **A new document a parser misread:** fix the parser, then re-read that document by name.
  - Card statement: `npm run parse:cc-pdfs -- --reparse=<pdf>`, then the next inbox run, or `import:cc-statements`
    followed by `accept:cc-parses`.
  - Payslip: `npm run parse:payroll-liquidaciones -- --reparse=<path under cfraser/>`, then
    `npm run import:payroll-liquidaciones -- --dry-run` to see what would change, then without the flag.
  - Cartola: `--reparse=<file>` on its parser, then `import:checking-cartolas -w nw-tracker-ingest -- --skip-pdf-parse --force-reimport --only-pdf=<file> --only-xlsx=`, or `import:cuenta-vista-cartolas -- --skip-pdf-parse --force-reimport --only-pdf=<file>`. This replaces the month.
- **Nothing reads scans.** A PDF with no text layer is unreadable, never guessed at.
- **One bad document fails only itself.** A statement that does not reconcile is withheld from the CSV, and an unreadable
  cartola is sent in the payload's `unreadable`: the rest imports, then the step fails naming it. A parser's non-zero exit
  means the run did not finish, so nothing from it is sent.

**Card statements**

- **A statement's file is named by its close, never its pay-by, and one rule builds the name**: `cc_statement_file_name`
  (`cc_statement_header.py`) for the organizer and the parser's `source_pdf`, `ccStatementFileName` (contracts) for an
  upload. Both assert `server/contracts/data/ccStatementFileNameCases.json`: change the rule and its cases together.
  A `source_pdf` that is not a file on disk stops the parse. A dollar statement on file under another name is renamed;
  a peso one keeps its name, which is its rows' key.
- **The close is read from the statement's text only**, never from its file name or its pay-by: a document that prints
  none fails by name and stays where it is. A date behind «PAGAR HASTA» is never a period date.
- **In a card folder only a file with the same bytes is a duplicate.** Two different files that claim one name are an error for that
  document, and nothing is moved.
- **Two copies of one close must not both be in a card slot:** the import would move the statement's row between the two
  file names on every run. Put the extra one in the slot's `duplicates/`.
- **The import fingerprint hashes only what the ledger stores** (`cards/statementStorage.ts`). A parser change to an
  unstored field therefore does not reach statements on file. Storing an existing field in another shape would re-import
  all of history, so hash the old shape, as `fingerprintCardLineDate` does.
- **One facturación has one owner per (close, currency), and the PDF outranks the JSON** (`ccStatementJsonSource.ts`). The
  JSON comes first but is thin; `import:santander-statements` only reports on a close a PDF owns. A JSON statement is
  otherwise a real statement: it counts for the close and settles the open bucket.
- **The international JSON is dated only from the national statement of the same extracto** (`statementJson.ts`), since it
  prints no dates and a dormant card's endpoint serves an older one. Without that twin it stays «unpaired».
- **A peso line's section is the one its parser layout says it was printed in.** Merchant rules place only the layouts in
  `merchant_rule_layouts`, whose readers cannot tell; a line with no layout throws. The rules are one file for both
  languages, `server/contracts/data/ccStatementLineRules.json`; both suites assert `ccStatementLineSectionCases.json`.
- **A charge named «PAGO …» is a charge** when it prints positive («PAGO FACIL», «PAGOS.FLOW.CL (WEB)»): a bill paid with
  the card. Reading them as payments once dropped 13 charges.
- **The parse check has no tolerance band** (`cc_statement_reconcile.py`): totals hold to the coin, as the import does, and
  a band would hide a missing line. «PREPAGO EN CUOTAS» prints in section 3, outside the new plans' total, and is no
  financing cost.
- **Identical lines on one statement are separate charges.** Every merge of two readings pairs the Nth with the Nth and
  never merges two rows of one reading; the planner's fuzzy match ignores lines the same import wrote.
- **`# WARN readings_unpaired`** in the parse output means one line may have been read twice. It fails nothing, so look.
- **PAÍS is the merchant's country, not the charge's currency.** The origin currency is decided by value
  (`ccOriginCurrency.ts`), never by country, and the parser leaves `orig_currency` empty.
- **Per-card behavior is config, never code:** `cfraser/cc-cards.json` (`ccCardRegistry.ts`, `cc_cards.py`). Tests use
  `server/src/test/ccCardsFixture.json`; the repo is public, so never write a real last4. Real values: PARSERS.md.

**Cartolas**

- **A checking row's cells and amounts are placed by word position, never by spacing** (`checking_table_rows`): spacing
  differs per layout and hides amounts under 1.000. One reader takes every layout since 2018: keep it so, since a new
  install reads all of them.
- **A row without a year takes the one date its period allows**, else it fails (`cartolaMovementDateIso`,
  `cartola_row_date`). Only the PDF parsers may use row order to settle an annual cartola.

**Fintual and AFP**

- **The certificado only adds** (`import:fintual-cert`; the inbox run only reports): it never deletes a person's row or changes
  what one states. It gives a movement the cuotas it lacks, and a kind only where its medio names one: some state bonuses
  read as a personal deposit in it.
- **Whether an unnamed deposit of an APV régimen A is the State's bonus is asked, never decided** (`stateBonuses.ts`): no
  document proves it, since another person's money looks the same. The person's answer names the deposit by what the
  documents state, not by its row, and stands over them. A new writer of a goal's deposits ends with `settleStateBonuses`.
  Deposits that come many times in half a year are left out of the asking by a guess, which may never mark one.
- **A run's send of it (`--automatic`, `fintualCertificadoApply.ts`) declares goals and writes their ledgers**, only on
  `import:fintual|goal=` accounts and only when the ledger then closes on the cuotas it prints. A ledger from before the
  goals were declared from documents is a person's: a run reports on it and writes nothing.
  - It declares on proof alone: one public serie with its valor cuota on every day it ever printed
    (one Fintual published nothing for, days from one it did on each side, says nothing). Two that never differ
    prove nothing, and the APV régimen is only the printed name's, since both share a serie. The printed fund may only
    refuse a match, never pick one. A goal on file that it prices otherwise, or on two series, gets a condition and no rows.
  - **A goal is declared with its whole ledger or not at all**: one over part of its movements can hold less than nothing,
    and every page then answers 500 (`fintualGoalUnits.ts`). So the goals read does not declare one either, and a mail's
    sale beyond what the ledger holds waits for a person (`refuseOverdrawnGoals`).
  - **A row only a run's certificado wrote gives way to its mail's** (`fintualCertificadoRows.ts`), whatever the order they
    come in: a new writer of a goal's mail must replace it (`replaces_certificado_row`), or the order decides the ledger.
    Paired with its bank line before that mail was read, it is taken out of the transfer first
    (`fintualCertificadoPairs.ts`), and a transfer a person filed something on stays.
  - The certificado prints no kind of goal: the reserve waits among the ordinary goals until a read of the goals states
    it, which corrects a goal the certificado declared once and never again.
- **Several certificados are one** (`certificadoFile.ts`): the newest, with the days only an older one states. Install one
  only through it: it checks that each day's balance is the last plus the day's cuotas, and joins none that shares no
  investment with the one on file, since it prints no holder.
- **A retiro's sale and its money have a day each** (`fintualFundSales.ts`): two rows, through Fintual's peso balance, once the
  certificado or the published prices prove an earlier sale; else one on the payment's day, recorded as not proven. What
  gives a retiro's bank line back, or deletes it, joins the two first (`joinFundSale`), and what asks which goal a payment came
  from reads `soldFromAccountSql`, not its `from_account_id`. Retiros from before the record wait for a person
  (`npm run fintual:fund-sale-days`), never for a run.
- **A retiro is one ledger row per payment, whichever side arrives first** (`fintualWithdrawalPairing.ts`,
  `fintualSyntheticRetiros.ts`). It is written from the mail because otherwise the NAV drop reads as a loss until the bank
  credit lands.
  - The destination is the account number the mail prints; an unknown one is `requires_manual`. With none, the only credit
    that prints Fintual's name or RUT and fits, over every peso cash account, is it, and only while no other retiro may be
    the one it is of; else a person says. It is never written from the mail alone, nor in parts. A second credit that
    arrives later takes the pairing back. A bank document judges the stored retiros again by itself
    (`fintualPaidWithdrawals.ts`): a new writer of a peso account's lines calls `retryPaidWithdrawals`.
  - The credit is searched from the payment day on, never before: a wire cannot post before it is paid.
  - One the destination account's bank documents cover and do not list fails the step: nothing else would say the
    credit in the shown balance never came («Payments known before the bank lists them»).
  - Paid to the Fintual balance («quedaron disponibles para invertir en Fintual») it goes goal → «Fintual CLP», with no
    synthesis record.
  - «Devolvimos tu saldo» prints no account and is booked from the goal it names to the corriente. When the money had
    been in the Fintual balance that source is wrong: enter it by hand.
- **Every importer that plans writes from mail scans collapses them by Message-ID first**
  (`collapseBrokerEmailEventsByMessageId`): scan files overlap, and a repeated retiro rolls back the whole batch.
- **AFP cuotas are Σ `units_delta` plus transfer legs, never snapped** to the certificate's balance (see «The AFP
  account's ledger and price»).

**Formats**

- **One parser per format, shared with Python through a case file** in `server/contracts/data/`; a source declares its
  number style, which is never guessed from the separators. Copies still to fold in: BCentral, Quetalmi,
  `ingest/src/brokers/brokerEmail.ts` and the Racional crawl.
- **A card line's stored day is always padded `dd/mm/yyyy`**, whatever was printed: the flow trigger reads that shape.
  Test fixtures far in the future use ISO dates, since a dd/mm year past 2038 reads as a jammed token.

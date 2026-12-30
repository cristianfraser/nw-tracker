import { Button } from "@crfrsr/ui";
import type { CardUnverifiedStatementDto, StatementUnverifiedKind } from "../../types";
import { DEMO_BUILD } from "../../dashboardPath";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { formatCardBilling } from "../../formatNative";
import { useTranslation } from "../../i18n";
import { useAcceptStatementMutation, useCardUnverifiedStatements, useWithdrawStatementAcceptanceMutation } from "../../queries/hooks";
import { formatWhen } from "../../storedInstant";
import { PageGridTile } from "../layout/PageGridTile";
import { OpenRow, OpenRows, RowFacts, StatusWord } from "../ui/OpenRows";
import styles from "../messages/TriageBlock.module.css";

/** Literal keys, so the key-integrity test sees each one. */
const KIND_KEY: Record<StatementUnverifiedKind, string> = {
  no_printed_total: "unverifiedStatements.kind.no_printed_total",
  scan_misses_figure: "unverifiedStatements.kind.scan_misses_figure",
  figures_not_reproduced: "unverifiedStatements.kind.figures_not_reproduced",
  successor_differs: "unverifiedStatements.kind.successor_differs",
};

/**
 * One card statement no check verified (server `cards/statementAcceptance.ts`): why, what it prints
 * against its lines on file, and the owner's «its lines stand as they are» with its undo. One
 * rendering at every width, shared by its notice in «Needs attention» and the card's own list.
 */
export function UnverifiedStatementDetail({ statement: s, canWrite }: { statement: CardUnverifiedStatementDto; canWrite: boolean }) {
  const { t } = useTranslation();
  const accept = useAcceptStatementMutation();
  const withdraw = useWithdrawStatementAcceptanceMutation();
  const accepted = s.acceptance?.stands === true;
  const busy = accept.isPending || withdraw.isPending;
  const error = accept.error ?? withdraw.error;
  const printed = (amount: number | null) => (amount == null ? t("unverifiedStatements.notPrinted") : formatCardBilling(amount, s.currency));
  return (
    <>
      <p className={styles.summary}>{t(KIND_KEY[s.kind])}</p>
      <RowFacts
        facts={[
          [t("unverifiedStatements.document"), s.statement],
          [t("unverifiedStatements.printedOpening"), printed(s.printed_opening)],
          [t("unverifiedStatements.printedBilled"), printed(s.printed_billed)],
          [t("unverifiedStatements.parsedLines"), t("unverifiedStatements.parsedLinesValue", { count: s.parsed_lines, amount: formatCardBilling(s.parsed_net, s.currency) })],
          [t("unverifiedStatements.check"), s.reason],
        ]}
      />
      {s.acceptance != null ? (
        <p className={styles.summary}>
          {t(accepted ? "unverifiedStatements.acceptedAt" : "unverifiedStatements.changedSince", { when: formatWhen(s.acceptance.accepted_at) })}
        </p>
      ) : null}
      {!accepted && !s.can_accept ? <p className={styles.hint}>{t(s.reading_incomplete ? "unverifiedStatements.readingIncomplete" : "unverifiedStatements.cannotAccept")}</p> : null}
      {canWrite && !accepted && !s.can_accept ? <p className={styles.hint}>{t("unverifiedStatements.closeAnyway")}</p> : null}
      {canWrite && (accepted || s.can_accept) ? (
        <>
          <div className={styles.buttons}>
            {accepted ? (
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => withdraw.mutate(s)}>
                {withdraw.isPending ? t("unverifiedStatements.undoPending") : t("unverifiedStatements.undo")}
              </Button>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => accept.mutate(s)}>
                {accept.isPending ? t("unverifiedStatements.acceptPending") : t("unverifiedStatements.accept")}
              </Button>
            )}
          </div>
          <p className={styles.hint}>{t(accepted ? "unverifiedStatements.undoHint" : "unverifiedStatements.acceptHint")}</p>
        </>
      ) : null}
      {error ? <p className="error">{error.message}</p> : null}
    </>
  );
}

/** The statements an open «card statement not verified» condition is about: usually one. */
export function UnverifiedStatementQuestion({ statements, canWrite }: { statements: readonly CardUnverifiedStatementDto[]; canWrite: boolean }) {
  const { t } = useTranslation();
  return statements.map((s) => (
    <section key={s.statement_id} className={styles.block}>
      <h4 className={styles.title}>{t("unverifiedStatements.questionTitle", { month: formatYearMonthLabel(s.billing_month) })}</h4>
      <UnverifiedStatementDetail statement={s} canWrite={canWrite} />
    </section>
  ));
}

/**
 * The card's statements no check verified, accepted ones included: where an acceptance is taken back
 * once its notice ended. Only the data says whether there are any, so it is the page's last tile.
 */
export function UnverifiedStatementsTile({ accountId }: { accountId: number }) {
  const { t } = useTranslation();
  const { data } = useCardUnverifiedStatements(accountId);
  if (data == null || data.statements.length === 0) return null;
  return (
    <PageGridTile id="cc-unverified-statements">
      <h2>{t("unverifiedStatements.title")}</h2>
      <p className="muted">{t("unverifiedStatements.intro")}</p>
      <OpenRows>
        {data.statements.map((s) => {
          const accepted = s.acceptance?.stands === true;
          const month = formatYearMonthLabel(s.billing_month);
          const status = t(accepted ? "unverifiedStatements.statusAccepted" : "unverifiedStatements.statusUnverified");
          return (
            <OpenRow
              key={s.statement_id}
              lead={month}
              title={s.statement}
              status={<StatusWord tone={accepted ? "muted" : "bad"}>{status}</StatusWord>}
              first={t(KIND_KEY[s.kind])}
              hideFirstWhenOpen
              copy={[month, s.statement, status]}
            >
              <UnverifiedStatementDetail statement={s} canWrite={!DEMO_BUILD} />
            </OpenRow>
          );
        })}
      </OpenRows>
    </PageGridTile>
  );
}

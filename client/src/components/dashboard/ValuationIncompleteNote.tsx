import { Fragment } from "react";
import { Link } from "react-router-dom";
import type { ValuationIncompleteBlockDto } from "nw-tracker-contracts/dto/valuationIncomplete";
import { useTranslation } from "../../i18n";
import { Tooltip } from "../ui/Tooltip";
import styles from "./ValuationIncompleteNote.module.css";

/**
 * The line beside a return that leaves accounts out: how many, each one named with the reason and
 * linked to its page, where what is missing is entered. The server names them (`valuationIncomplete.ts`).
 */
export function ValuationIncompleteNote({ block }: { block: ValuationIncompleteBlockDto | undefined }) {
  const { t } = useTranslation();
  if (block == null) return null;
  return (
    <p className={styles.note}>
      {t("accountDetail.valuationIncomplete.leftOut", { count: block.accounts.length })}{" "}
      {block.accounts.map((a, i) => (
        <Fragment key={a.account_id}>
          {i > 0 ? ", " : null}
          <Tooltip content={t(`accountDetail.valuationIncomplete.reason.${a.reason}`, { units: a.unknown_cost_units ?? 0 })}>
            <Link to={`/account/${a.account_id}`}>{a.name}</Link>
          </Tooltip>
        </Fragment>
      ))}
    </p>
  );
}

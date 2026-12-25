import { useTranslation } from "react-i18next";
import type { BookLedgerEditSchema } from "../../accountBookLedgerEdit";
import { AccountBookMovementsForm } from "./AccountBookMovementsForm";
import { AccountBookValuationForm } from "./AccountBookValuationForm";
import { SavingsRowKinds } from "./SavingsRowKinds";
import styles from "../../pages/AccountDetailPage.module.css";
import { cn } from "../../cn";
import { PageGridTile } from "../layout/PageGridTile";

type Props = {
  accountId: number;
  schema: BookLedgerEditSchema;
};

export function AccountBookLedgerSection({ accountId, schema }: Props) {
  const { t } = useTranslation();

  return (
    <PageGridTile id="book-ledger">
      <h2>{t("accountDetail.bookLedger.sectionTitle")}</h2>
      <p className={cn("muted", styles.proseMutedXs)}>{t("accountDetail.bookLedger.sectionHint")}</p>
      <AccountBookValuationForm
        accountId={accountId}
      />
      <AccountBookMovementsForm
        accountId={accountId}
        rowKinds={schema.movements.row_kinds}
      />
      {schema.movements.row_kinds != null ? <SavingsRowKinds accountId={accountId} /> : null}
    </PageGridTile>
  );
}

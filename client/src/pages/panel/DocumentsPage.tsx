import { useTranslation } from "react-i18next";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { AvailableDocumentsTable } from "../../components/sync/AvailableDocumentsTable";
import { GenericUniqueMerchantsPanel } from "../../components/sync/GenericUniqueMerchantsPanel";
import { useGenericUniqueMerchants, useImportSyncDocumentCoverage } from "../../queries/hooks";
import { queryLoadError } from "../../queries/pageShapeReady";
import { LoadError } from "../../components/ui/LoadError";

export function DocumentsPage() {
  const { t } = useTranslation();
  const {
    data: coverage,
    error: coverageError,
    isPending: coveragePending,
  } = useImportSyncDocumentCoverage();
  const {
    data: genericMerchants,
    error: genericMerchantsError,
    isPending: genericMerchantsPending,
  } = useGenericUniqueMerchants();

  const coverageLoadError = queryLoadError({ data: coverage, error: coverageError });
  const genericMerchantsLoadError = queryLoadError({ data: genericMerchants, error: genericMerchantsError });
  const err =
    coverageLoadError instanceof Error
      ? coverageLoadError.message
      : genericMerchantsLoadError instanceof Error
        ? genericMerchantsLoadError.message
        : coverageLoadError || genericMerchantsLoadError
          ? t("common.loadFailed")
          : null;

  if (err) {
    return <LoadError error={coverageLoadError || genericMerchantsLoadError} />;
  }

  return (
    <>
      <PageGridTile id="documents">
        <h2 className="flow-section-title">{t("importSync.availableDocumentsTitle")}</h2>
        <AvailableDocumentsTable data={coverage} loading={coveragePending} />
      </PageGridTile>

      <PageGridTile id="unique-merchants">
        <h2 className="flow-section-title">{t("importSync.genericUniqueMerchantsTitle")}</h2>
        <GenericUniqueMerchantsPanel
          merchants={genericMerchants?.merchants ?? []}
          loading={genericMerchantsPending}
        />
      </PageGridTile>
    </>
  );
}

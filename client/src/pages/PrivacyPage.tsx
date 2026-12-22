import { PageTitleRow } from "../components/layout/PageTitleRow";
import { PageGridTile } from "../components/layout/PageGridTile";
import { useTranslation } from "../i18n";

const SECTIONS = ["visits", "pages", "clicks", "cloudflare", "browser", "hosting"] as const;

/** Demo only (routed when VITE_DEMO_MODE): what the public demo records about visits. */
export function PrivacyPage() {
  const { t } = useTranslation();
  return (
    <main className="privacy-page">
      <PageTitleRow title={t("demo.privacy.title")} />
      <p>{t("demo.privacy.intro")}</p>
      {SECTIONS.map((s) => (
        <PageGridTile key={s} id={`privacy-${s}`}>
          <h2>{t(`demo.privacy.${s}Title`)}</h2>
          <p>{t(`demo.privacy.${s}Body`)}</p>
        </PageGridTile>
      ))}
      <p className="muted">{t("demo.privacy.contact")}</p>
    </main>
  );
}

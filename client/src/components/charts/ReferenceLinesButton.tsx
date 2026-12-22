import { useState, type FormEvent } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import { HOME_NET_WORTH_SURFACE } from "nw-tracker-contracts/requests/referenceLines";
import { aboutTraits } from "../../aboutTraits";
import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { formatMoney } from "../../format";
import { useTranslation } from "../../i18n";
import {
  useChartReferenceLines,
  useCreateChartReferenceLine,
  useCurrencies,
  useDeleteChartReferenceLine,
} from "../../queries/hooks";
import { queryLoadError, queryShowsLoading } from "../../queries/pageShapeReady";
import { parseReferenceAmount } from "../../referenceLineInput";
import { loadableClass } from "../ui/Loadable";
import { ModalDrawer } from "../ui/ModalDrawer";
import styles from "./ReferenceLinesButton.module.css";

/** The `--icon-set: pixel` gear: 16 by 16 pixels, in the text's colour. */
function PixelGear() {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" shapeRendering="crispEdges" fill="currentColor" aria-hidden>
      <path d="M7 1h2v2h2V2h2v1h1v2h-1v2h2v2h-2v2h1v2h-1v1h-2v-1H9v2H7v-2H5v1H3v-1H2v-2h1V9H1V7h2V5H2V3h1V2h2v1h2zM6 6v4h4V6z" />
    </svg>
  );
}

function LineGear() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx={12} cy={12} r={3} />
    </svg>
  );
}

const level = (l: { amount: number; currency: string }) => formatMoney({ value: l.amount, currency: l.currency }, { digits: 0 });

/** The net-worth chart's reference lines: the app's own, listed, and the added ones. */
function ReferenceLinesDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const lines = useChartReferenceLines(true);
  const { data: currencies } = useCurrencies();
  const create = useCreateChartReferenceLine();
  const remove = useDeleteChartReferenceLine();
  const [amountText, setAmountText] = useState("");
  const [currency, setCurrency] = useState("usd");

  const amount = parseReferenceAmount(amountText);
  const error =
    (amountText.trim() !== "" && amount == null ? t("charts.referenceLines.amountInvalid") : null) ??
    [queryLoadError(lines), create.error, remove.error].find((e) => e instanceof Error)?.message ??
    null;

  const add = (e: FormEvent) => {
    e.preventDefault();
    if (amount == null) return;
    create.mutate(
      { surface: HOME_NET_WORTH_SURFACE, amount, currency },
      { onSuccess: () => setAmountText("") }
    );
  };

  return (
    <ModalDrawer open onClose={onClose} title={t("charts.referenceLines.title")} closeAriaLabel={t("common.close")}>
      <div className={loadableClass(queryShowsLoading(lines), styles.body)}>
        <p className="muted">{t("charts.referenceLines.what")}</p>
        <h3>{t("charts.referenceLines.defaults")}</h3>
        <ul className={styles.rows}>
          {lines.data?.defaults.map((l) => (
            <li key={`${l.currency}${l.amount}`}>{level(l)}</li>
          ))}
        </ul>
        <h3>{t("charts.referenceLines.custom")}</h3>
        {lines.data && lines.data.custom.length === 0 ? <p className="muted">{t("charts.referenceLines.none")}</p> : null}
        <ul className={styles.rows}>
          {lines.data?.custom.map((l) => (
            <li key={l.id}>
              <span>{level(l)}</span>
              {DEMO_EDITS_LIMITED ? null : (
                <Button variant="secondary" disabled={remove.isPending} onClick={() => remove.mutate(l.id)}>
                  {t("charts.referenceLines.remove")}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {DEMO_EDITS_LIMITED ? (
          <p className="muted">{t("charts.referenceLines.readOnlyDemo")}</p>
        ) : (
          <form className={styles.add} onSubmit={add}>
            <Field label={t("charts.referenceLines.amount")}>
              <Input type="text" inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} />
            </Field>
            <Field label={t("charts.referenceLines.currency")}>
              <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
                {currencies?.currencies
                  .filter((c) => c.tier === "core")
                  .map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code.toUpperCase()}
                    </option>
                  ))}
              </select>
            </Field>
            <Button type="submit" disabled={amount == null || create.isPending}>
              {t("charts.referenceLines.add")}
            </Button>
          </form>
        )}
        {error ? <p className="error">{error}</p> : null}
      </div>
    </ModalDrawer>
  );
}

/** The gear beside the net-worth chart's range buttons, opening {@link ReferenceLinesDialog}. */
export function ReferenceLinesButton() {
  const { t } = useTranslation();
  const pixel = aboutTraits.use().icons === "pixel";
  const [open, setOpen] = useState(false);
  return (
    <span className="surface-controls__set">
      <button
        type="button"
        className={styles.gear}
        aria-label={t("charts.referenceLines.title")}
        aria-haspopup="dialog"
        title={t("charts.referenceLines.title")}
        onClick={() => setOpen(true)}
      >
        {pixel ? <PixelGear /> : <LineGear />}
      </button>
      {open ? <ReferenceLinesDialog onClose={() => setOpen(false)} /> : null}
    </span>
  );
}

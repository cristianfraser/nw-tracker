import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { downloadFile } from "../../downloadFile";
import { ModalDrawer } from "../ui/ModalDrawer";
import { Button, Input } from "@crfrsr/ui";
import { useCurrencies } from "../../queries/hooks";
import { useDialogButtonOrder } from "../ui/MessageActions";
import styles from "./ExportModal.module.css";

const SECTIONS = ["closings", "aportes", "pl", "movements"] as const;
type Section = (typeof SECTIONS)[number];

const FIRST_DATA_YEAR = 2016;

type RangePreset = "all" | "last_month" | "last_6m" | "last_year" | "custom" | `year:${number}`;

function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthsAgo(n: number): string {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - n);
  return monthKey(d);
}

function rangeForPreset(
  preset: RangePreset,
  custom: { from: string; to: string }
): { from?: string; to?: string } {
  switch (preset) {
    case "all":
      return {};
    case "last_month":
      return { from: monthsAgo(1), to: monthsAgo(1) };
    case "last_6m":
      return { from: monthsAgo(5), to: monthKey(new Date()) };
    case "last_year":
      return { from: monthsAgo(11), to: monthKey(new Date()) };
    case "custom":
      return { from: custom.from || undefined, to: custom.to || undefined };
    default: {
      const year = preset.slice(5);
      return { from: `${year}-01`, to: `${year}-12` };
    }
  }
}

/** Toolbar button + modal: pick range/sections/unit, download one XLSX workbook. */
export function ExportToolbarButton({
  exportPath,
  triggerClassName,
}: {
  exportPath: string;
  /** A quiet trigger (a plain button with this class, e.g. a dotted link) in place of the secondary button. */
  triggerClassName?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState<RangePreset>("all");
  const [custom, setCustom] = useState({ from: "", to: "" });
  const [sections, setSections] = useState<Set<Section>>(() => new Set(SECTIONS));
  const [unit, setUnit] = useState<string>("clp");
  const { data: currencies } = useCurrencies();
  // The core currencies the server loads (pesos and dollars until it answers), pesos first.
  const loadedUnits = currencies?.currencies.filter((c) => c.tier === "core").map((c) => c.code);
  const unitOptions =
    loadedUnits && loadedUnits.length > 0
      ? ["clp", ...loadedUnits.filter((c) => c !== "clp").sort((a, b) => a.localeCompare(b))]
      : ["clp", "usd"]; // convention-ok: the picker's options until /api/currencies answers
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const years: number[] = [];
  for (let y = new Date().getFullYear(); y >= FIRST_DATA_YEAR; y--) years.push(y);

  const toggleSection = (s: Section) => {
    setSections((prev) => {
      const next = new Set(prev);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      return next;
    });
  };

  const download = async () => {
    const range = rangeForPreset(preset, custom);
    const qs = new URLSearchParams();
    if (range.from) qs.set("from", range.from);
    if (range.to) qs.set("to", range.to);
    qs.set("sections", [...sections].join(","));
    if (!isHomeCurrency(unit)) qs.set("unit", unit);
    setBusy(true);
    setError(null);
    try {
      await downloadFile(`${exportPath}?${qs.toString()}`);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const okFirst = useDialogButtonOrder() === "ok-first";
  const cancelButton = (
    <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>
      {t("export.cancel")}
    </Button>
  );
  const downloadButton = (
    <Button data-default="" onClick={download} disabled={busy || sections.size === 0}>
      {busy ? t("export.downloading") : t("export.download")}
    </Button>
  );

  return (
    <>
      {triggerClassName ? (
        <button type="button" className={triggerClassName} onClick={() => setOpen(true)}>
          {t("export.button")}
        </button>
      ) : (
        <Button variant="secondary" onClick={() => setOpen(true)}>
          {t("export.button")}
        </Button>
      )}
      <ModalDrawer
        open={open}
        onClose={() => setOpen(false)}
        title={t("export.title")}
        footer={okFirst ? <div data-form-actions="">{downloadButton}{cancelButton}</div> : <>{cancelButton}{" "}{downloadButton}</>}
      >
        {error ? <p className="error">{error}</p> : null}
        <p>
          <label>
            {t("export.rangeLabel")}{" "}
            <select value={preset} onChange={(e) => setPreset(e.target.value as RangePreset)}>
              <option value="all">{t("export.rangeAll")}</option>
              <option value="last_month">{t("export.rangeLastMonth")}</option>
              <option value="last_6m">{t("export.rangeLast6m")}</option>
              <option value="last_year">{t("export.rangeLastYear")}</option>
              {years.map((y) => (
                <option key={y} value={`year:${y}`}>
                  {y}
                </option>
              ))}
              <option value="custom">{t("export.rangeCustom")}</option>
            </select>
          </label>
        </p>
        {preset === "custom" ? (
          <p>
            <label>
              {t("export.customFrom")}{" "}
              <Input
                type="month"
                value={custom.from}
                onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))}
              />
            </label>{" "}
            <label>
              {t("export.customTo")}{" "}
              <Input
                type="month"
                value={custom.to}
                onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))}
              />
            </label>
          </p>
        ) : null}
        <fieldset className={styles.sections}>
          <legend>{t("export.sectionsLabel")}</legend>
          {SECTIONS.map((s) => (
            <label key={s} className={styles.sectionOption}>
              <input type="checkbox" checked={sections.has(s)} onChange={() => toggleSection(s)} />{" "}
              <span data-focus-label="">{t(`export.sections.${s}`)}</span>
            </label>
          ))}
        </fieldset>
        <p>
          <label>
            {t("export.unitLabel")}{" "}
            <select value={unit} onChange={(e) => setUnit(e.target.value)}>
              {unitOptions.map((code) => (
                <option key={code} value={code}>
                  {code.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
        </p>
      </ModalDrawer>
    </>
  );
}

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Input } from "@crfrsr/ui";
import { api } from "../../api";
import { parseNumberInput } from "../../format";
import { useTranslation } from "../../i18n";
import { invalidateResources, resources } from "../../queries/resources";
import type { ObservadoSubstitution } from "../../types";
import styles from "./YearEndObservadoWarning.module.css";

/** One substituted day: what stood in, and the field that enters the day's own value. */
function DayEntry({ substitution }: { substitution: ObservadoSubstitution }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const input = parseNumberInput(value);
    if (!input.ok) {
      setError(input.message);
      return;
    }
    if (input.value == null || input.value <= 0) {
      setError(t("common.yearEndObservado.invalid"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.enterManualObservado(substitution.asked_date, input.value);
      await invalidateResources(queryClient, resources.yearEndObservado());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className={styles.day}>
      <span>{t("common.yearEndObservado.day", { asked: substitution.asked_date, used: substitution.used_date })}</span>
      <Input
        type="text"
        inputMode="decimal"
        aria-label={t("common.yearEndObservado.enterLabel", { asked: substitution.asked_date })}
        placeholder={t("common.yearEndObservado.enterPlaceholder")}
        value={value}
        disabled={saving}
        onChange={(e) => setValue(e.target.value)}
      />
      <Button variant="secondary" size="sm" disabled={saving || value.trim() === ""} onClick={() => void save()}>
        {saving ? t("common.saving") : t("common.save")}
      </Button>
      {error ? (
        <span className="error" role="alert">
          {error}
        </span>
      ) : null}
    </li>
  );
}

/**
 * Shown while a page's figures convert at a year-end dólar observado that is a stand-in: the
 * series holds no row for 31 December, so the last published value was used (the server's
 * `ObservadoSubstitution`). It cannot be dismissed: it goes when the day's own row exists, entered
 * here or synced from Banco Central.
 */
export function YearEndObservadoWarning({ substitutions }: { substitutions: readonly ObservadoSubstitution[] }) {
  const { t } = useTranslation();
  if (substitutions.length === 0) return null;
  return (
    <div className={styles.warning} role="alert">
      <p className={styles.title}>{t("common.yearEndObservado.title")}</p>
      <p className={styles.text}>{t("common.yearEndObservado.explain")}</p>
      <p className={styles.text}>{t("common.yearEndObservado.fix")}</p>
      <ul className={styles.days}>
        {substitutions.map((s) => (
          <DayEntry key={s.asked_date} substitution={s} />
        ))}
      </ul>
    </div>
  );
}

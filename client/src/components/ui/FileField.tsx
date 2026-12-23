import { type ChangeEvent, type InputHTMLAttributes, useState } from "react";
import { useTranslation } from "../../i18n";
import styles from "./FileField.module.css";

/**
 * A file input a theme may draw as a path field and a «Browse…» button (`[data-file-field]`): by
 * default only the browser's input shows. The input stays the control either way (focus, drop, its
 * label); to empty the field, remount it with a new `key`.
 */
export function FileField({ onChange, ...input }: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  return (
    <span className={styles.field} data-file-field="">
      <span className={styles.part} data-file-name="" aria-hidden="true">
        {name}
      </span>
      <span className={styles.part} data-file-browse="" aria-hidden="true">
        {t("common.browse")}
      </span>
      <input
        {...input}
        type="file"
        onChange={(e: ChangeEvent<HTMLInputElement>) => {
          setName(e.target.files?.[0]?.name ?? "");
          onChange?.(e);
        }}
      />
    </span>
  );
}

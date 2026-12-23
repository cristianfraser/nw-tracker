/**
 * Where the message boxes are the app's (`messageBox.tsx`), a form's own constraints are too: the
 * browser's validation bubble is turned off and a warning box names the first field that fails.
 * Spread `noValidate` on the form and return early from `onSubmit` when `check` says no.
 */
import i18n from "../../i18n";
import { alertBox, useMessageBoxStyle } from "./messageBox";

type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function fieldName(field: Field): string {
  const label = field.closest("label");
  const text = label?.querySelector("span")?.textContent ?? label?.textContent ?? "";
  return text.trim().replace(/:$/, "");
}

export function useFormCheck(): { noValidate: boolean; check: (form: HTMLFormElement) => boolean } {
  const app = useMessageBoxStyle() === "app";
  const check = (form: HTMLFormElement): boolean => {
    if (!app) return true;
    const field = form.querySelector<Field>("input:invalid, select:invalid, textarea:invalid");
    if (!field) return true;
    const key = field.validity.valueMissing ? "messageBox.fieldRequired" : "messageBox.fieldInvalid";
    void alertBox({ title: i18n.t("messageBox.appTitle"), message: i18n.t(key, { field: fieldName(field) }), icon: "warning" }).then(() => field.focus());
    return false;
  };
  return { noValidate: app, check };
}

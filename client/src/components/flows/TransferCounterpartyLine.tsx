import type { TransferCounterparty } from "../../types/flows";
import { Tooltip } from "../ui/Tooltip";

const ARROW: Record<TransferCounterparty["direction"], string> = { out: "→", in: "←", own: "⇄" };

/** The full counterparty, one fact per line (name, RUT, account, e-mail, comment, when mailed). */
export function transferCounterpartyDetailLines(c: TransferCounterparty): string[] {
  const account = [c.bank, c.account_type, c.account_number].filter(Boolean).join(" ");
  return [
    c.name,
    c.rut ? `RUT ${c.rut}` : null,
    account || null,
    c.email,
    c.comment ? `«${c.comment}»` : null,
    c.sent_at_chile,
  ].filter((x): x is string => Boolean(x));
}

/**
 * A bank transfer's counterparty under its description: «→ name · bank account». The full detail
 * (RUT, e-mail, comment, when the bank mailed it) is in the tooltip. Data only, nothing to translate.
 */
export function TransferCounterpartyLine({ counterparty }: { counterparty: TransferCounterparty | undefined }) {
  if (!counterparty) return null;
  const c = counterparty;
  const account = [c.bank, c.account_type, c.account_number].filter(Boolean).join(" ");
  const summary = [c.name, account].filter(Boolean).join(" · ");
  const detail = transferCounterpartyDetailLines(c).join("\n");
  return (
    <Tooltip content={detail}>
      <div className="muted" style={{ fontSize: "var(--font-size-em, 0.85em)" }}>
        {ARROW[c.direction]} {summary || "—"}
        {c.comment ? <span style={{ marginLeft: "var(--space-3)", fontStyle: "italic" }}>«{c.comment}»</span> : null}
      </div>
    </Tooltip>
  );
}

/**
 * Whether a run reads Fintual's whole wallet list: a cash or shares verdict that differs and has no
 * list compared for its difference yet. The server keeps that state per difference
 * (`list_compared`), so a list a pending order postponed is read on a later run, and a difference
 * already compared is not read again every hour, unless the compare never judged the quantities on
 * file (`brokerListCompareStands` on the server).
 */
export function walletListNeeded(verdicts: readonly { status: "ok" | "mismatch"; list_compared: boolean }[]): boolean {
  return verdicts.some((v) => v.status === "mismatch" && !v.list_compared);
}

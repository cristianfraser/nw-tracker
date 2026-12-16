import { minorAmountSql } from "../moneySql.js";

/**
 * A card line's kind as SQL decides it, `cc_line_kind_native` (`cardLineKindFunction.ts`) over the row
 * `a`: its flag, merchant, amount in its currency (read from the stored coins) and its statement's
 * currency. One text for the two kind triggers below and the line's flow insert trigger
 * (`flows/flowTriggerSpecs.ts`). `beforeStatement` is the whitespace each trigger places before the
 * statement-currency subquery, kept so the installed texts stay as written.
 */
export function cardLineKindSql(a: string, beforeStatement: string): string {
  return `cc_line_kind_native(${a}.installment_flag, ${a}.merchant, ${minorAmountSql(`${a}.amount_minor`, `${a}.currency`)}, ${a}.currency,${beforeStatement}(SELECT currency FROM cc_statements WHERE id = ${a}.statement_id))`;
}

/**
 * The kind triggers of `cc_statement_lines` (migration 276; their texts last re-created by migration
 * 440): a line written with no kind takes the one the rules decide, and a change of a field the rules
 * read re-decides it.
 */
export const CARD_LINE_KIND_TRIGGERS = {
  cc_statement_lines_kind_ai: `CREATE TRIGGER cc_statement_lines_kind_ai
    AFTER INSERT ON cc_statement_lines WHEN NEW.kind IS NULL
    BEGIN
      UPDATE cc_statement_lines SET kind = ${cardLineKindSql("NEW", "\n  ")} WHERE id = NEW.id;
    END`,
  cc_statement_lines_kind_au: `CREATE TRIGGER cc_statement_lines_kind_au
    AFTER UPDATE OF installment_flag, merchant, amount_minor, currency ON cc_statement_lines
    BEGIN
      UPDATE cc_statement_lines SET kind = ${cardLineKindSql("NEW", "\n  ")} WHERE id = NEW.id;
    END`,
} as const;

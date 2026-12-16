import { LEGACY_FLOW_KIND_MAP } from "nw-tracker-contracts";
import type { FlowSourceTable } from "./flowKeyResolve.js";

/**
 * The flow triggers of the source tables, as the current code specifies them (docs/untangle-flow-identity.md,
 * F9 step 3): the SQL that turns a document row (a movement, a card line, a plan, a manual expense,
 * an income entry) into its flow and its evidence row. Built once per table (`*FlowValues`) and used
 * by the insert triggers (alias `NEW`; migration 279 seeded the rows on file with them), so a row written
 * later gets the same flow a row on file got.
 *
 * {@link FLOW_SOURCES} states the tables as they are now: `currentFlowInsertTriggerSql` and
 * `flowDeleteTriggerSql` give the installed triggers of every source table, text for text
 * (`triggersCurrent.test.ts`; the schema baseline carries them as the migrations left them), and the
 * boot check (`flowTriggerCheck.ts`) holds the movements insert trigger to it. A change here needs a
 * migration that reinstalls the trigger it changes (`migrationHooks/movementFlowTrigger.ts`,
 * `migrationHooks/tableTriggerReinstall.ts`).
 *
 * Pure: no `db` import (it loads with `db.ts`).
 */

const UNKNOWN_PARTY = `(SELECT id FROM outside_parties WHERE source = 'system' AND name_key = 'unknown')`;
const UNRECORDED_PARTY = `(SELECT id FROM outside_parties WHERE source = 'system' AND name_key = 'unrecorded account')`;

/** `dd/mm/yy` / `dd/mm/yyyy` text → ISO, in SQL (NULL otherwise). */
function isoFromDdMmSql(col: string): string {
  return `(CASE WHEN length(${col}) = 8 THEN '20' || substr(${col}, 7, 2) || '-' || substr(${col}, 4, 2) || '-' || substr(${col}, 1, 2)
     WHEN length(${col}) = 10 THEN substr(${col}, 7, 4) || '-' || substr(${col}, 4, 2) || '-' || substr(${col}, 1, 2) END)`;
}

/** The kind a movement maps to (`LEGACY_FLOW_KIND_MAP.MovementFlowType`; a kind-less row by its sign). */
function movementKindSql(a: string): string {
  const cases = Object.entries(LEGACY_FLOW_KIND_MAP.MovementFlowType)
    .map(([from, to]) => `WHEN '${from}' THEN '${to}'`)
    .join(" ");
  return `COALESCE(CASE ${a}.flow_kind ${cases} END,
    CASE WHEN ${a}.account_id IS NULL THEN 'transfer'
         WHEN ${movementOutgoingSql(a)} THEN 'withdrawal'
         WHEN ${a}.amount > 0 THEN 'deposit'
         ELSE 'transfer' END)`;
}

/** A single-leg row that takes money out of its account (`signedNativeDeltaForAccountMovement`'s rule). */
function movementOutgoingSql(a: string): string {
  return `(${a}.amount < 0 OR (${a}.currency <> 'clp' AND COALESCE(${a}.flow_kind, '') IN ('withdrawal', 'cash_fee')))`;
}

function movementFlowValues(a: string): string {
  return `${movementKindSql(a)},
    CASE WHEN ${a}.account_id IS NULL THEN ${a}.from_account_id WHEN ${movementOutgoingSql(a)} THEN ${a}.account_id END,
    CASE WHEN ${a}.account_id IS NULL THEN ${a}.to_account_id WHEN ${movementOutgoingSql(a)} THEN NULL ELSE ${a}.account_id END,
    CASE WHEN ${a}.account_id IS NOT NULL AND NOT ${movementOutgoingSql(a)} THEN ${UNKNOWN_PARTY} END,
    CASE WHEN ${a}.account_id IS NOT NULL AND ${movementOutgoingSql(a)} THEN ${UNKNOWN_PARTY} END,
    ${a}.occurred_on, abs(${a}.amount_minor), ${a}.currency, ${a}.counter_amount_minor, ${a}.counter_currency, ${a}.note`;
}

/**
 * A card line's amount in its statement's currency, in that currency's coins: the line's own
 * `amount_minor` when it is in its statement's currency, else 0.
 */
function lineAmountSql(a: string): string {
  return `(CASE WHEN ${a}.currency = (SELECT currency FROM cc_statements WHERE id = ${a}.statement_id) THEN ${a}.amount_minor ELSE 0 END)`;
}

function lineFlowValues(a: string): string {
  const amount = lineAmountSql(a);
  const negative = `(COALESCE(${amount}, 0) < 0)`;
  const account = `(SELECT account_id FROM cc_statements WHERE id = ${a}.statement_id)`;
  return `COALESCE(${a}.kind, cc_line_kind_native(${a}.installment_flag, ${a}.merchant, ${a}.amount, ${a}.currency,
      (SELECT currency FROM cc_statements WHERE id = ${a}.statement_id))),
    CASE WHEN ${negative} THEN NULL ELSE ${account} END,
    CASE WHEN ${negative} THEN ${account} END,
    CASE WHEN ${negative} THEN ${UNKNOWN_PARTY} END,
    CASE WHEN ${negative} THEN NULL ELSE ${UNKNOWN_PARTY} END,
    COALESCE(${isoFromDdMmSql(`${a}.transaction_date`)}, ${isoFromDdMmSql(`${a}.posting_date`)},
      ${isoFromDdMmSql(`(SELECT statement_date FROM cc_statements WHERE id = ${a}.statement_id)`)}),
    abs(COALESCE(${amount}, 0)), (SELECT currency FROM cc_statements WHERE id = ${a}.statement_id), NULL, NULL, ${a}.merchant`;
}

/** A plan's, a manual expense's and an income entry's amount (in coins) and currency. */
const PLAN_AMOUNT = (a: string) => `${a}.total_amount_minor, ${a}.currency`;
const ENTRY_AMOUNT = (a: string) => `${a}.amount_minor, ${a}.currency`;

function planFlowValues(a: string): string {
  return `'card_purchase', ${a}.account_id, NULL, NULL, ${UNKNOWN_PARTY}, ${a}.purchase_date, ${PLAN_AMOUNT(a)},
    NULL, NULL, ${a}.merchant`;
}

function manualFlowValues(a: string): string {
  return `'purchase', NULL, NULL, ${UNRECORDED_PARTY}, ${UNKNOWN_PARTY}, ${a}.spent_on, ${ENTRY_AMOUNT(a)},
    NULL, NULL, ${a}.merchant`;
}

function incomeFlowValues(a: string): string {
  return `'other_income', NULL, NULL, ${UNKNOWN_PARTY}, ${UNKNOWN_PARTY}, ${a}.received_on, ${ENTRY_AMOUNT(a)},
    NULL, NULL, ${a}.source`;
}

/** The flow columns the insert triggers write: amounts as coins of their currencies (migration 436). */
export const FLOW_COLUMNS = `kind, from_account_id, to_account_id, from_party_id, to_party_id, occurred_on, amount_minor, currency,
  counter_amount_minor, counter_currency, description`;

/**
 * A movement's document kind, from its note's provenance (the one place the note grammar is read;
 * readers read `flow_evidence.source_kind`). Migration 291 keeps it in step when a note is rewritten.
 */
export function movementEvidenceKindSql(a: string): string {
  const mail = `(${a}.note LIKE 'import:santander-mail|%' OR ${a}.note LIKE 'import:mach-mail|%' OR ${a}.note LIKE 'import:bancochile-mail|%')`;
  return `CASE
    WHEN ${a}.note LIKE 'import:cartola|anchor|%' OR ${a}.note LIKE 'import:cartola|opening|%' THEN 'cartola_anchor'
    WHEN ${a}.note LIKE 'import:cartola-partial|%' THEN 'daily_listing'
    WHEN ${a}.note LIKE 'import:cartola|%' THEN 'cartola'
    WHEN ${mail} AND EXISTS (SELECT 1 FROM transfer_notice_movements t WHERE t.movement_id = ${a}.id) THEN 'mail_notice'
    WHEN ${mail} THEN 'mail_rebuilt'
    WHEN ${a}.note LIKE 'import:fintual|%' OR ${a}.note LIKE 'import:racional%' THEN 'broker_document'
    WHEN ${a}.note LIKE 'import:buda|%' OR ${a}.note LIKE 'import:excel|%' OR ${a}.note LIKE 'import:dap|%' THEN 'legacy_import'
    ELSE 'manual' END`;
}

/**
 * A bank document's row is identified by the row its importer writes (the cartola identity, the
 * daily listing's): the document key adoption looks for when the row comes back (migration 290).
 */
export function movementDocumentKeySql(a: string): string {
  return `CASE WHEN ${movementEvidenceKindSql(a)} IN ('cartola', 'cartola_anchor', 'daily_listing') THEN ${a}.note END`;
}

export function movementEvidenceAuthoritySql(a: string): string {
  return `CASE ${movementEvidenceKindSql(a)} WHEN 'cartola' THEN 3 WHEN 'cartola_anchor' THEN 3 WHEN 'daily_listing' THEN 2
    WHEN 'mail_notice' THEN 2 ELSE 1 END`;
}

/** Evidence of a movement: its document by its note's provenance (the note stays human text). */
export function movementEvidenceValues(a: string): string {
  return `${movementEvidenceKindSql(a)}, 'movements', ${a}.id, ${movementDocumentKeySql(a)}, ${a}.occurred_on, ${a}.amount_minor,
    ${a}.currency, ${a}.note, ${movementEvidenceAuthoritySql(a)}`;
}

/** The document prefix of a card statement estimated from receipts (docs/untangle-flow-model.md C). */
export const ESTIMATE_DOCUMENT_PREFIX = "import:estimate|";
/** The line id prefix of a card line written from a receipt (into an estimate statement or a rebuilt one). */
export const ESTIMATE_LINE_ID_PREFIX = "estimate:";

function lineEvidenceValues(a: string): string {
  const sk = `(SELECT source_kind FROM cc_statements WHERE id = ${a}.statement_id)`;
  const doc = `(SELECT source_pdf FROM cc_statements WHERE id = ${a}.statement_id)`;
  const other = `CASE WHEN ${doc} LIKE '${ESTIMATE_DOCUMENT_PREFIX}%' OR ${a}.parser_row_id LIKE '${ESTIMATE_LINE_ID_PREFIX}%' THEN 'estimate' ELSE 'statement_other' END`;
  return `CASE ${sk} WHEN 'listing_open' THEN 'listing_open' WHEN 'statement_json' THEN 'statement_json'
      WHEN 'statement_pdf' THEN 'statement_pdf'
      WHEN 'statement_other' THEN ${other}
      ELSE 'statement_other' END,
    'cc_statement_lines', ${a}.id, COALESCE(${a}.parser_row_id, ${a}.dedupe_key),
    COALESCE(${isoFromDdMmSql(`${a}.transaction_date`)}, ${isoFromDdMmSql(`${a}.posting_date`)}), ${lineAmountSql(a)},
    (SELECT currency FROM cc_statements WHERE id = ${a}.statement_id), ${a}.merchant,
    CASE ${sk} WHEN 'listing_open' THEN 2 ELSE 3 END`;
}

function planEvidenceValues(a: string): string {
  return `'plan', 'cc_installment_purchases', ${a}.id, ${a}.dedupe_key, ${a}.purchase_date, ${PLAN_AMOUNT(a)},
    ${a}.merchant, CASE WHEN ${a}.source = 'manual' THEN 1 ELSE 3 END`;
}

function manualEvidenceValues(a: string): string {
  return `'manual', 'expense_entries', ${a}.id, NULL, ${a}.spent_on, ${ENTRY_AMOUNT(a)}, ${a}.merchant, 1`;
}

function incomeEvidenceValues(a: string): string {
  return `'manual', 'income_entries', ${a}.id, NULL, ${a}.received_on, ${ENTRY_AMOUNT(a)}, ${a}.source, 1`;
}

export const EVIDENCE_COLUMNS = `source_kind, source_table, source_row_id, document_key, stated_on, stated_amount_minor, stated_currency,
  stated_description, authority`;

export type SourceSpec = {
  table: FlowSourceTable | "income_entries";
  flowValues: (a: string) => string;
  evidenceValues: (a: string) => string;
  /** Rows that are not flows (a real-estate bill is a link target). */
  where?: (a: string) => string;
  /** The row carries `flow_id` (a source whose rows are named by their evidence only has none). */
  hasFlowColumn: boolean;
};

/** The sources as the tables are now: what the installed insert and delete triggers state. */
export const FLOW_SOURCES: readonly SourceSpec[] = [
  { table: "cc_installment_purchases", flowValues: planFlowValues, evidenceValues: planEvidenceValues, hasFlowColumn: true },
  { table: "cc_statement_lines", flowValues: lineFlowValues, evidenceValues: lineEvidenceValues, hasFlowColumn: true },
  { table: "movements", flowValues: movementFlowValues, evidenceValues: movementEvidenceValues, hasFlowColumn: true },
  {
    table: "expense_entries",
    flowValues: manualFlowValues,
    evidenceValues: manualEvidenceValues,
    where: (a) => `${a}.expense_account_id IS NULL`,
    hasFlowColumn: true,
  },
  { table: "income_entries", flowValues: incomeFlowValues, evidenceValues: incomeEvidenceValues, hasFlowColumn: true },
];

/** The insert trigger: a row written later gets its own flow and its evidence row. */
function flowInsertTriggerSql(spec: SourceSpec): string {
  const t = spec.table;
  const when = spec.where ? ` WHEN ${spec.where("NEW")}` : "";
  const setFlow = spec.hasFlowColumn
    ? `UPDATE ${t} SET flow_id = last_insert_rowid() WHERE id = NEW.id AND flow_id IS NULL;`
    : "";
  const evidenceFlow = spec.hasFlowColumn ? `(SELECT flow_id FROM ${t} WHERE id = NEW.id)` : `last_insert_rowid()`;
  const insertWhen = spec.hasFlowColumn ? `${when ? `${when} AND` : " WHEN"} NEW.flow_id IS NULL` : when;
  return `CREATE TRIGGER flow_${t}_ai AFTER INSERT ON ${t}${insertWhen} BEGIN
  INSERT INTO flows (${FLOW_COLUMNS}) SELECT ${spec.flowValues("NEW")};
  ${setFlow}
  INSERT INTO flow_evidence (flow_id, ${EVIDENCE_COLUMNS}) SELECT ${evidenceFlow}, ${spec.evidenceValues("NEW")};
END`;
}

/** The insert trigger `table` gets from the current specs (the boot check compares it with the installed one). */
export function currentFlowInsertTriggerSql(table: SourceSpec["table"]): string {
  const spec = FLOW_SOURCES.find((s) => s.table === table);
  if (!spec) throw new Error(`no flow source ${table}`);
  return flowInsertTriggerSql(spec);
}

/**
 * The assignment tables that keep a flow alive once its rows are gone (the delete triggers and
 * card-line adoption read it).
 */
export const FLOW_HOLDING_TABLES = [
  "flow_categories",
  "flow_notes",
  "flow_big_groups",
  "flow_parts",
  "flow_link_rejections",
  "flow_refunds",
  "flow_income_overrides",
] as const;

/** The key family that names a row of the table by its id (reused ids must not reach the old flow). */
const ID_KEY_PREFIX: Partial<Record<SourceSpec["table"], string>> = {
  movements: "checking-mv:",
  cc_statement_lines: "line:",
  cc_installment_purchases: "installment:",
  expense_entries: "manual:",
};

/**
 * What holds a flow when its last evidence row goes: the holding tables, `flow_links`, either end of
 * a card refund link (a refund linked to a purchase that a re-import rewrites must find it again) and
 * an annulled card purchase (a purchase the bank voided keeps its flow while its annulment stands).
 */
function holdsSomethingSql(flow: string): string {
  return [
    ...FLOW_HOLDING_TABLES.map((t) => `EXISTS (SELECT 1 FROM ${t} h WHERE h.flow_id = ${flow})`),
    `EXISTS (SELECT 1 FROM flow_links h WHERE h.flow_id = ${flow})`,
    `EXISTS (SELECT 1 FROM card_refund_links h WHERE h.flow_id = ${flow} OR h.purchase_flow_id = ${flow})`,
    `EXISTS (SELECT 1 FROM cc_annulled_purchases h WHERE h.flow_id = ${flow})`,
  ].join(" OR ");
}

/**
 * The delete trigger: the row's evidence goes; a key naming the row by id is detached; a flow left
 * with no evidence is deleted when bare (no key, nothing holding it) and retired otherwise,
 * remembering the document its last evidence named. A restated row's earlier evidence
 * (`source_table` `restated:<table>`, `flows/flowEvidence.ts`) is history, never another row of the flow.
 */
export function flowDeleteTriggerSql(spec: SourceSpec): string {
  const t = spec.table;
  const oldFlow = spec.hasFlowColumn
    ? `OLD.flow_id`
    : `(SELECT flow_id FROM flow_evidence WHERE source_table = '${t}' AND source_row_id = OLD.id)`;
  const otherEvidence = `EXISTS (SELECT 1 FROM flow_evidence e WHERE e.flow_id = flows.id
      AND NOT (e.source_table = '${t}' AND e.source_row_id = OLD.id) AND e.source_table NOT LIKE 'restated:%')`;
  const prefix = ID_KEY_PREFIX[t];
  const detach = prefix
    ? `UPDATE flows SET retired_key = legacy_key, legacy_key = NULL WHERE id = ${oldFlow} AND legacy_key = '${prefix}' || OLD.id;`
    : "";
  return `CREATE TRIGGER flow_${t}_ad AFTER DELETE ON ${t} BEGIN
  ${detach}
  UPDATE flows SET retired_on = date('now'), retired_source_table = '${t}',
      retired_document_key = (SELECT document_key FROM flow_evidence WHERE source_table = '${t}' AND source_row_id = OLD.id)
    WHERE id = ${oldFlow} AND NOT ${otherEvidence} AND (legacy_key IS NOT NULL OR ${holdsSomethingSql("flows.id")});
  DELETE FROM flows WHERE id = ${oldFlow} AND retired_on IS NULL AND legacy_key IS NULL AND NOT ${otherEvidence}
    AND NOT (${holdsSomethingSql("flows.id")});
  DELETE FROM flow_evidence WHERE source_table = '${t}' AND source_row_id = OLD.id;
END`;
}

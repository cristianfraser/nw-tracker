-- A movement's description is what a bank, a mail or a person says of it. The app's own words for a row it
-- wrote are its note, and describe nothing its columns do not say (`generatedNote`, flows/movementEvidence.ts):
-- the rows on file lose them once, and a mirror pair's deleted leg keeps that it had none, for an
-- undo. Two rows a mirror pair made one keep what the bank printed on either.
-- No text is lost: every UPDATE changes a description only where the row's note, which stays, holds the same
-- text, and only by an opening the app alone writes, so what a person typed is left as it is.
UPDATE movement_mirror_merges SET out_note_generated = 1 WHERE out_source_kind IN ('broker_document', 'legacy_import', 'manual')
   AND (out_note LIKE 'import:%' OR out_note LIKE 'repair:%' OR out_note LIKE 'migration:%' OR out_note LIKE 'manual|%' OR out_note LIKE 'reroute:%|%' OR out_note LIKE 'source:%|%');
UPDATE movement_mirror_merges SET in_note_generated = 1 WHERE in_source_kind IN ('broker_document', 'legacy_import', 'manual')
   AND (in_note LIKE 'import:%' OR in_note LIKE 'repair:%' OR in_note LIKE 'migration:%' OR in_note LIKE 'manual|%' OR in_note LIKE 'reroute:%|%' OR in_note LIKE 'source:%|%');
UPDATE flow_evidence SET stated_description = ''
 WHERE source_table = 'movements' AND source_kind IN ('broker_document', 'legacy_import', 'manual') AND stated_description LIKE 'import:%'
   AND stated_description = (SELECT m.note FROM movements m WHERE m.id = source_row_id);
UPDATE flow_evidence SET stated_description = ''
 WHERE source_table = 'movements' AND source_kind = 'manual'
   AND stated_description = (SELECT m.note FROM movements m WHERE m.id = source_row_id)
   AND (stated_description LIKE 'repair:%' OR stated_description LIKE 'migration:%' OR stated_description LIKE 'manual|%'
        OR stated_description LIKE 'reroute:%|%' OR stated_description LIKE 'source:%|%'
        OR stated_description LIKE 'Racional e-mail: %' OR stated_description LIKE 'Racional % · orden %'
        OR (stated_description LIKE 'AFC ajuste cartola %' AND source_row_id IN (SELECT movement_id FROM unemployment_fund_statement_movements WHERE part = 'true_up'))
        OR (stated_description LIKE 'card-to-card: %' AND source_row_id IN (SELECT movement_id FROM card_to_card_payments)));
UPDATE flow_evidence SET stated_description = COALESCE(
    (SELECT COALESCE(g.out_listed_description, g.in_listed_description) FROM movement_mirror_merges g WHERE g.transfer_movement_id = source_row_id), '')
 WHERE source_table = 'movements' AND source_kind = 'manual'
   AND stated_description = (SELECT m.note FROM movements m WHERE m.id = source_row_id)
   AND (stated_description LIKE 'Traspaso espejo (%' OR stated_description LIKE 'Pago tarjeta espejo (%'
        OR stated_description LIKE 'Pago tarjeta ingresado a mano (%');
-- A person's or a repair's words with the row's import key behind them keep the words.
UPDATE flow_evidence SET stated_description = trim(substr(stated_description, 1, instr(stated_description, ' — orig: import:') - 1))
 WHERE source_table = 'movements' AND source_kind = 'manual' AND instr(stated_description, ' — orig: import:') > 1
   AND stated_description = (SELECT m.note FROM movements m WHERE m.id = source_row_id);
UPDATE flow_evidence SET stated_description = trim(substr(stated_description, 1, instr(stated_description, ' — import:') - 1))
 WHERE source_table = 'movements' AND source_kind = 'manual' AND instr(stated_description, ' — import:') > 1
   AND stated_description = (SELECT m.note FROM movements m WHERE m.id = source_row_id);
UPDATE flow_evidence SET stated_description = trim(substr(stated_description, 1, instr(stated_description, '|repair:') - 1))
 WHERE source_table = 'movements' AND source_kind = 'manual' AND instr(stated_description, '|repair:') > 1
   AND stated_description = (SELECT m.note FROM movements m WHERE m.id = source_row_id);

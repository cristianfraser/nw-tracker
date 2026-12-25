-- A deposit transfer written from a broker's mail before the bank listed its debit
-- (brokerMailTransfers.ts): the mail's day and the last day the debit may be dated, kept until a bank
-- document lists it. Both null: the bank listed it, or the mail took a line already on file.
ALTER TABLE broker_deposit_mail_claims ADD COLUMN unlisted_mail_day TEXT;
ALTER TABLE broker_deposit_mail_claims ADD COLUMN unlisted_window_end TEXT;

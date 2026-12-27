-- What a card payment receipt says it paid, on the movement it stands for (santanderCcPaymentReceipts.ts):
-- a debit no card statement will ever pair is made the payment later, when a statement import shows its
-- own statement is missing (cards/receiptDebitPayments.ts). Null on the claims made before.
ALTER TABLE card_payment_receipt_claims ADD COLUMN card_last4 TEXT;
ALTER TABLE card_payment_receipt_claims ADD COLUMN paid_on TEXT;
ALTER TABLE card_payment_receipt_claims ADD COLUMN debt_currency TEXT REFERENCES currencies(code);
ALTER TABLE card_payment_receipt_claims ADD COLUMN debt_amount_minor INTEGER CHECK (typeof(debt_amount_minor) = 'integer' OR debt_amount_minor IS NULL) CHECK ((debt_amount_minor IS NULL) = (debt_currency IS NULL));

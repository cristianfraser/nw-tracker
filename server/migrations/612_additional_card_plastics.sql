-- The plastics of additional cardholders the documents themselves showed (`ccAdditionalCardLine.ts`): a purchase the bank's
-- listing marks as an additional card's, billed by a statement line of that plastic. Derived, never edited: a plastic a person
-- declares stays in `cc-cards.json`.
CREATE TABLE additional_card_plastics (
  last4 TEXT PRIMARY KEY CHECK (last4 GLOB '[0-9][0-9][0-9][0-9]')
);

-- The hook (`migrationHooks/additionalCardPlastics612.ts`) installs the table's change triggers.

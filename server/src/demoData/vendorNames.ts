/**
 * How the synthetic stories' merchants are shown: the person's own vendor-catalog entries. A new
 * database knows no merchant, so the story brings the names its bank texts need; a merchant left out
 * is shown by its cleaned bank text and is its own category-rule vendor. Patterns are folded
 * (`foldVendorName`).
 */
import { db } from "../db.js";
import type { VendorCatalogKind } from "../vendorCatalog.js";
import { applyVendorCatalogChange } from "../vendorCatalogChange.js";

const DEMO_VENDOR_NAMES: readonly (readonly [kind: Exclude<VendorCatalogKind, "rut">, pattern: string, display: string])[] = [
  // Chains, with the branch the bank prints after the name.
  ["branch", "ARAMCO", "Aramco"],
  ["branch", "COPEC", "Copec"],
  ["branch", "CRUZ VERDE", "Cruz Verde"],
  ["branch", "DECATHLON", "Decathlon"],
  ["branch", "FALABELLA", "Falabella"],
  ["branch", "IKEA", "Ikea"],
  ["branch", "JUMBO", "Jumbo"],
  ["branch", "OXXO", "Oxxo"],
  ["branch", "PARIS", "Paris"],
  ["branch", "SALCOBRAND", "Salcobrand"],
  ["branch", "SHELL", "Shell"],
  ["branch", "STARBUCKS", "Starbucks"],
  ["branch", "TOTTUS", "Tottus"],
  ["branch", "UNIMARC", "Unimarc"],
  ["branch", "UNIQLO", "Uniqlo"],
  // One vendor under several printed names.
  ["prefix", "AIRBNB", "Airbnb"],
  ["prefix", "AMAZON", "Amazon.com"],
  ["prefix", "APPLE.COM/BILL", "App Store"],
  ["prefix", "BOLT.EU", "Bolt"],
  ["prefix", "BOOKING.COM", "Booking.com"],
  ["prefix", "CABIFY", "Cabify"],
  ["prefix", "ENTEL", "Entel"],
  ["prefix", "IBERIA", "Iberia"],
  ["prefix", "MERCADOLIBRE", "Mercadolibre (Chile)"],
  ["prefix", "RAPPI", "Rappi"],
  ["prefix", "UBER EATS", "Uber Eats"],
  ["prefix", "UBER TRIP", "Uber"],
  ["prefix", "UBER *TRIP", "Uber"],
  // Bills paid from the checking account.
  ["prefix", "PAGO EN LINEA AGUAS ANDINAS", "Aguas Andinas"],
  ["prefix", "PAGO EN LINEA ENEL", "Enel"],
  ["prefix", "PAGO EN LINEA METROGAS", "Metrogas"],
  ["prefix", "PAGO EN LINEA VTR", "VTR"],
];

/** Before the first import, so every line and category rule is written under its final vendor. */
export function writeDemoVendorNames(): void {
  applyVendorCatalogChange(db, {
    remove: [],
    upsert: DEMO_VENDOR_NAMES.map(([kind, pattern, display]) => ({ kind, pattern, display, source: "user" })),
  });
}

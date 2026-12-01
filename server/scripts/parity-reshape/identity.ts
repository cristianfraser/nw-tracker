/**
 * The identity reshape for `capture-card-payloads.ts --diff --reshape=scripts/parity-reshape/identity.ts`:
 * every payload of the older capture as it is. A wave that changes a payload's shape adds its own
 * module here with the same signature, mapping the old shape onto the new one by `payloadPath`
 * (the file's path under the capture directory).
 */
export default function identity(_payloadPath: string, json: unknown): unknown {
  return json;
}

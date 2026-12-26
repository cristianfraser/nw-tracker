/**
 * The address of the employer's Buk site. Buk gives each employer its own (`https://<company>.buk.cl`),
 * so it is asked by `npm run setup` and kept as `"site"` in `cfraser/buk-fetch.json`, never in code.
 */
import fs from "node:fs";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { resolveBankConfigPath } from "../config.js";
import { ClassifiedStepError } from "../stepFailure.js";

/** An invented employer's, for questions and messages. */
export const BUK_SITE_EXAMPLE = "https://example.buk.cl";

/**
 * The origin of an address on an employer's Buk site (any page of it, as copied from the browser),
 * else null. The password is typed at whatever this names, so nothing but https on one company's
 * own name under buk.cl passes; `www` is Buk's own site, not an employer's.
 */
export function bukSiteOrigin(address: string): string | null {
  const url = URL.parse(address.trim());
  if (url === null || url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return null;
  const company = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.buk\.cl$/.exec(url.hostname)?.[1];
  return company === undefined || company === "www" ? null : url.origin;
}

/** The site to sign in to. One that is missing or is no Buk address is the owner's to state: there is no default. */
export function loadBukSite(): string {
  const file = resolveBankConfigPath("buk");
  const value = fs.existsSync(file) ? parseJsonWith(z.record(z.string(), z.unknown()), fs.readFileSync(file, "utf8"), file).site : undefined;
  const site = typeof value === "string" ? bukSiteOrigin(value) : null;
  if (site !== null) return site;
  throw new ClassifiedStepError(
    { class: "needs_owner", kind: "not_set_up" },
    `Buk: ${file} ${value === undefined ? 'holds no "site"' : 'holds a "site" that is not an employer\'s Buk address'}. ` +
      `Run npm run setup (the Buk step), or write { "site": "${BUK_SITE_EXAMPLE}" } there with your employer's address.`
  );
}

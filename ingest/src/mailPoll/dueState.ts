/**
 * The mail poll's state: which mail commands are due, kept in `cfraser/mail-cursor/probe.json`
 * (written temp + rename). The probe (`probe.ts`) adds what new mail matched; a mail run clears a
 * command only when that command succeeded (`recordMailRunOutcomes`). The probe is an accelerator:
 * every command is also due when its last good run is `MAIL_ATOM_FLOOR_MINUTES` old, so a probe
 * that misses a mail costs at most the old hourly cadence.
 *
 * The pure functions take and return a state; the caller reads and writes the file.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { ensureDir, resolveCfraserDir, writeFileAtomic } from "../paths.js";
import { lenderSkip } from "../setup/setupConfig.js";
import { MAIL_POLL_ROUTES, type MailPollAtomId } from "./routes.js";

/** A command whose last good run in the mail poll is this old (or that never ran) is due. */
export const MAIL_ATOM_FLOOR_MINUTES = 60;

/** A command whose last run failed waits this long before it is due again (its matched mail is kept). */
export const MAIL_ATOM_RETRY_MINUTES = 15;

/**
 * When a run starts, a command whose floor falls due within this many minutes runs with it: the
 * commands' floors stay together instead of drifting into one-command runs.
 */
export const MAIL_ATOM_FLOOR_AHEAD_MINUTES = 15;

/** How long the probe remembers the UIDs it passed and the UIDs a run handled (covers Gmail's search-index lag). */
export const MAIL_PROBE_MEMORY_MINUTES = 20;

const isoSchema = z.string().refine((s) => !Number.isNaN(Date.parse(s)), "not an ISO instant");
/** A mail as the state names it: `<inbox address> <UID>` (`mailRef`). */
const refSchema = z.string().regex(/^\S+ \d+$/);

export const mailRef = (address: string, uid: number): string => `${address} ${uid}`;

const inboxPositionSchema = z
  .object({
    uid_validity: z.string(),
    /** The highest All Mail UID the probe has looked at. */
    through_uid: z.number().int().nonnegative(),
    /** `through_uid` as it stood at recent probes: the Gmail-query routes search from ~15 minutes back. */
    uid_marks: z.array(z.object({ at: isoSchema, uid: z.number().int().nonnegative() }).strict()),
  })
  .strict();
export type InboxPosition = z.infer<typeof inboxPositionSchema>;

const mailDueStateSchema = z
  .object({
    version: z.literal(2),
    /** Where the probe stands in each inbox, by address. */
    inboxes: z.record(z.string(), inboxPositionSchema),
    /** New mail matched to a command and not yet handled by a good run. */
    matched: z.record(z.string(), z.object({ since: isoSchema, mails: z.array(refSchema) }).strict()),
    /** Mail a good run handled recently: a Gmail-query search that sees them again must not match them twice. */
    handled: z.record(z.string(), z.array(z.object({ mail: refSchema, at: isoSchema }).strict())),
    /** The command's last good run in the mail poll. */
    last_ok: z.record(z.string(), isoSchema),
    /** The command's last failed run, cleared by a good one: it holds the command back `MAIL_ATOM_RETRY_MINUTES`. */
    failed_at: z.record(z.string(), isoSchema),
  })
  .strict();
export type MailDueState = z.infer<typeof mailDueStateSchema>;

export type DueAtom = { atom: MailPollAtomId; reason: string };

export function emptyMailDueState(): MailDueState {
  return { version: 2, inboxes: {}, matched: {}, handled: {}, last_ok: {}, failed_at: {} };
}

export function mailDueStateFile(): string {
  return path.join(resolveCfraserDir(), "mail-cursor", "probe.json");
}

/**
 * The state on file; a missing file is the empty state, an unreadable one throws. So is version 1 (one
 * inbox, bare UIDs) the empty state: every command is due once and runs, which is all it would tell.
 */
export function readMailDueState(): MailDueState {
  const file = mailDueStateFile();
  if (!fs.existsSync(file)) return emptyMailDueState();
  const versioned = parseJsonWith(z.object({ version: z.number() }), fs.readFileSync(file, "utf8"), file);
  if (versioned.version === 1) return emptyMailDueState();
  return parseJsonWith(mailDueStateSchema, fs.readFileSync(file, "utf8"), file);
}

export function writeMailDueState(state: MailDueState): void {
  const file = mailDueStateFile();
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify(mailDueStateSchema.parse(state))}\n`);
}

const ALL_ATOMS = Object.keys(MAIL_POLL_ROUTES) as MailPollAtomId[];

/** What MetLife mails: left unread where the mortgage answer says so (`lenderSkip`). */
const LENDER_MAIL_ATOMS: readonly MailPollAtomId[] = ["mortgage-simulations", "metlife-receipts"];

/**
 * Why this install never runs `atom`, or null when it does. The one rule for the runner and the due
 * probe: a command the runner leaves out records no outcome, so offered as due it would never
 * complete and the server would start a mail run at every probe.
 */
export function mailAtomLeftOut(atom: MailPollAtomId, lenderMailsSkip: string | null): string | null {
  return LENDER_MAIL_ATOMS.includes(atom) ? lenderMailsSkip : null;
}

/** The commands the due probe may offer here: all but those left out. */
function mailAtomsRun(): MailPollAtomId[] {
  const lenderMailsSkip = lenderSkip("metlife");
  return ALL_ATOMS.filter((atom) => mailAtomLeftOut(atom, lenderMailsSkip) === null);
}

/** The commands due at `now` on this install (`dueAtoms` over what it runs). */
export function installDueAtoms(state: MailDueState, now: Date, aheadMinutes = 0): DueAtom[] {
  return dueAtoms(state, now, mailAtomsRun(), aheadMinutes);
}

/**
 * The commands due at `now`: new mail matched, else never ran, else last good run at least the
 * floor ago (`aheadMinutes` earlier: a run starting takes the commands about to be due). A command
 * whose last run failed is held back `MAIL_ATOM_RETRY_MINUTES`, whatever else makes it due.
 */
export function dueAtoms(state: MailDueState, now: Date, atoms: readonly MailPollAtomId[] = ALL_ATOMS, aheadMinutes = 0): DueAtom[] {
  const out: DueAtom[] = [];
  for (const atom of atoms) {
    const failed = state.failed_at[atom];
    if (failed !== undefined && now.getTime() - Date.parse(failed) < MAIL_ATOM_RETRY_MINUTES * 60_000) continue;
    const matched = state.matched[atom];
    if (matched) {
      out.push({ atom, reason: `new mail (${matched.mails.length})` });
      continue;
    }
    const ok = state.last_ok[atom];
    if (ok === undefined) {
      out.push({ atom, reason: "never completed in the mail poll" });
      continue;
    }
    const minutes = Math.floor((now.getTime() - Date.parse(ok)) / 60_000);
    if (minutes >= MAIL_ATOM_FLOOR_MINUTES - aheadMinutes) out.push({ atom, reason: `last good run ${minutes} min ago` });
  }
  return out;
}

function trimHandled(handled: { mail: string; at: string }[], now: Date): { mail: string; at: string }[] {
  const from = now.getTime() - MAIL_PROBE_MEMORY_MINUTES * 60_000;
  return handled.filter((h) => Date.parse(h.at) >= from);
}

/**
 * A command's run ended: a good one clears its matches (remembering its mail); a failed one keeps
 * them and holds the command back `MAIL_ATOM_RETRY_MINUTES`, so a mail that keeps failing is tried
 * every quarter hour, not at every probe. `unfinished`: a good run whose first read of an inbox is
 * not over counts as none, so the command stays due and the history does not wait for the floor.
 */
export function markAtomRan(state: MailDueState, atom: MailPollAtomId, ok: boolean, at: Date, unfinished = false): MailDueState {
  if (!ok) return { ...state, failed_at: { ...state.failed_at, [atom]: at.toISOString() } };
  const { [atom]: _failed, ...failedRest } = state.failed_at;
  const { [atom]: _lastOk, ...lastOkRest } = state.last_ok;
  const { [atom]: matched, ...matchedRest } = state.matched;
  const handled = trimHandled(
    [...(state.handled[atom] ?? []), ...(matched?.mails ?? []).map((mail) => ({ mail, at: at.toISOString() }))],
    at
  );
  return {
    ...state,
    matched: matchedRest,
    handled: { ...state.handled, [atom]: handled },
    last_ok: unfinished ? lastOkRest : { ...lastOkRest, [atom]: at.toISOString() },
    failed_at: failedRest,
  };
}

/** Merge newly matched mail into `matched` (deduped; a command already matched keeps its earliest `since`). */
export function noteMatches(state: MailDueState, matches: ReadonlyMap<MailPollAtomId, readonly string[]>, now: Date): MailDueState {
  const matched = { ...state.matched };
  for (const [atom, mails] of matches) {
    if (mails.length === 0) continue;
    const prev = matched[atom];
    matched[atom] = { since: prev?.since ?? now.toISOString(), mails: [...new Set([...(prev?.mails ?? []), ...mails])] };
  }
  return { ...state, matched };
}

/** What the probe's fallback answers when no inbox could be read: the commands due now from the state alone. */
export function currentDueAtoms(now: Date): DueAtom[] {
  return installDueAtoms(readMailDueState(), now);
}

/** What the runner reads at the start of a mail run (it does not probe again): due now, or within the floor's look-ahead. */
export function runStartDueAtoms(now: Date): DueAtom[] {
  return installDueAtoms(readMailDueState(), now, MAIL_ATOM_FLOOR_AHEAD_MINUTES);
}

/** What the runner records after a mail run: each command's outcome. */
export function recordMailRunOutcomes(outcomes: readonly { atom: MailPollAtomId; ok: boolean; unfinished?: true }[], at: Date): void {
  let state = readMailDueState();
  for (const o of outcomes) state = markAtomRan(state, o.atom, o.ok, at, o.unfinished);
  writeMailDueState(state);
}

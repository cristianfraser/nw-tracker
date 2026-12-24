/**
 * Send each broker's DJ 1929 importer file to the server as `broker.dj1929_file`
 * (docs/dj1929-plan.md phase 4): per broker and año tributario the newest file under
 * `cfraser/dj1929-broker-files/` (staged by `npm run fetch:fintual-dj1929`).
 *
 *   npm run import:dj1929-broker-files              # report only
 *   npm run import:dj1929-broker-files -- --apply   # write
 *   … -- --apply --waiting                          # the nightly's form: only while a file waits
 *
 * The server stores the file's rows as the broker's reading and compares the issuer addresses and
 * the interest payer it prints with the ones on file. It writes neither, nor any movement: what is
 * missing is reported, for you to approve. A resend of the same file is `unchanged`.
 *
 * A file the server cannot take yet because the install lacks a rate series (409
 * `series_not_synced`: no dólar observado before the first Banco Central sync) is not a failure: it
 * prints «WAITING … waiting for: …», stays staged, is recorded (`dj1929Waiting.ts`) and the command
 * exits 0. The nightly run sends the recorded ones again until the server takes them.
 *
 * Exit status: non-zero when a file does not parse, the server refuses a file or is not reachable,
 * an issuer's address on file differs from the one the broker prints (a finding: reconcile by hand,
 * nothing is overwritten), or a file differs from the app's DJ 1929. An interest payer on file that
 * differs from the file's is printed, not counted: a broker may print its sweep instrument there.
 */
import { reportStepResult } from "../stepResult.js";
import { importDj1929Files } from "./importDj1929Files.js";

const { exitCode, result } = await importDj1929Files({ apply: process.argv.includes("--apply"), waitingOnly: process.argv.includes("--waiting") });
reportStepResult(result);
process.exitCode = exitCode;

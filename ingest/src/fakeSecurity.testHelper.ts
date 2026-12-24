import { securityPasswordOutput } from "nw-tracker-contracts/formats/keychainSecret";
import type { SecurityRun } from "./keychain.js";

/**
 * A `security` that keeps items in a map (`service/account`) and records every call. As the real
 * one, it matches `-a` letter for letter, and a find by service alone answers its first item.
 */
export function fakeSecurity(opts: { readBack?: string; findStatus?: number; items?: Record<string, string> } = {}) {
  const calls: { args: readonly string[]; input?: string }[] = [];
  const items = new Map(Object.entries(opts.items ?? {}));
  const run: SecurityRun = (args, input) => {
    calls.push({ args, ...(input !== undefined ? { input } : {}) });
    if (args[0] === "-i") {
      const m = /^add-generic-password -U -s (\S+) -a (\S+) -X ([0-9a-f]+)\n$/.exec(input ?? "");
      if (!m) return { status: 1, stdout: "", stderr: "bad command" };
      items.set(`${m[1]}/${m[2]}`, Buffer.from(m[3]!, "hex").toString("utf8"));
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "delete-generic-password") return { status: items.delete(`${args[2]}/${args[4]}`) ? 0 : 44, stdout: "", stderr: "" };
    if (opts.findStatus !== undefined) return { status: opts.findStatus, stdout: "", stderr: "security: the keychain is locked\nmore" };
    const prefix = `${args[2]}/`;
    const account = args[3] === "-a" ? args[4] : [...items.keys()].find((key) => key.startsWith(prefix))?.slice(prefix.length);
    const secret = items.get(`${prefix}${account}`);
    if (secret === undefined) return { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
    // The attributes on stdout, the secret on stderr and only when asked with -g.
    const stdout = `keychain: ...\n    "acct"<blob>="${account}"\n    "mdat"<timedate>=0x00  "20260102030405Z\\000"\n`;
    return { status: 0, stdout, stderr: args.includes("-g") ? securityPasswordOutput(opts.readBack ?? secret) : "" };
  };
  return { run, calls, items };
}

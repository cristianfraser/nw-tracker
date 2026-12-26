/**
 * Preloaded into every Node process of a document replay (`NODE_OPTIONS=--import`): a connection or
 * name lookup that is not the replay's own server is written to `NW_REPLAY_BLOCKED_LOG`, then
 * refused. The kernel's wall (`sandbox.ts`) refuses it too; this one exists because retries and
 * «try again later» answers absorb a refusal, so the replay reads the log and fails on any line.
 */
import dns from "node:dns";
import dgram from "node:dgram";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";

const logFile = process.env.NW_REPLAY_BLOCKED_LOG;
const serverPort = Number(process.env.NW_REPLAY_SERVER_PORT);
if (!logFile || !Number.isInteger(serverPort)) throw new Error("the replay's network guard needs NW_REPLAY_BLOCKED_LOG and NW_REPLAY_SERVER_PORT");

const LOOPBACK = /^(localhost|127(\.\d+){3}|::1|\[::1\])$/i;

/** The host only: a path or query could hold personal data. */
function refuse(what) {
  const program = path.relative(process.cwd(), process.argv[1] ?? "node");
  fs.appendFileSync(logFile, `${what} (${program})\n`);
  throw Object.assign(new Error(`document replay: ${what} is blocked, a replay reaches no site`), { code: "EREPLAYBLOCKED" });
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Node's own callers pass the normalised arguments as one array.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const target = first !== null && typeof first === "object" ? first : /^\d+$/.test(String(first)) ? { port: first, host: second } : { path: first };
  if (target.path == null) {
    const host = typeof target.host === "string" ? target.host : "localhost";
    if (!LOOPBACK.test(host) || Number(target.port) !== serverPort) refuse(`connection to ${host}:${target.port}`);
  }
  return connect.apply(this, args);
};

const send = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function (...args) {
  refuse("datagram");
  return send.apply(this, args);
};

for (const api of [dns, dns.promises]) {
  const lookup = api.lookup;
  api.lookup = function (host, ...rest) {
    if (!LOOPBACK.test(String(host))) refuse(`lookup of ${host}`);
    return lookup.call(this, host, ...rest);
  };
}
syncBuiltinESMExports();

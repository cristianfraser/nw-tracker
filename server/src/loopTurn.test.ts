import http from "node:http";
import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loopTurn, watchLoopArrivals } from "./loopTurn.js";

const CONNECTIONS = 10;
let server: http.Server | null = null;
let client: ChildProcess | null = null;
let dir: string | null = null;

afterEach(() => {
  client?.kill();
  server?.closeAllConnections();
  server?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  server = client = dir = null;
});

describe("loopTurn", () => {
  it("answers every connection already queued, also when the work yields from an I/O callback", async () => {
    let answered = 0;
    server = http.createServer((_req, res) => {
      answered += 1;
      res.end("ok");
    });
    watchLoopArrivals(server);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    // Another process connects while this one holds its loop, as a browser does.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-turn-"));
    const script = path.join(dir, "client.mjs");
    const done = path.join(dir, "written");
    fs.writeFileSync(
      script,
      `import net from "node:net"; import fs from "node:fs"; let n = 0;
       for (let i = 0; i < ${CONNECTIONS}; i++) {
         const s = net.connect(${port}, "127.0.0.1", () =>
           s.write("GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n", () => { if (++n === ${CONNECTIONS}) fs.writeFileSync(${JSON.stringify(done)}, ""); }));
         s.on("error", () => {});
       }
       setTimeout(() => {}, 60000);`
    );
    client = fork(script, { execArgv: [] });
    await new Promise<void>((resolve) => fs.readFile(script, () => resolve()));
    const until = performance.now() + 10_000;
    while (!fs.existsSync(done) && performance.now() < until) {
      // Holding the loop: the kernel completes the connections, nothing accepts them.
    }
    expect(fs.existsSync(done)).toBe(true);
    expect(answered).toBe(0);

    await loopTurn();
    expect(answered).toBe(CONNECTIONS);
  }, 20_000);
});

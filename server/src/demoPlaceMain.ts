/** `node src/demoPlaceMain.js <the build's database> <the disk's>`: see `demoPlace.ts`. */
import path from "node:path";
import { placeDemoDb } from "./demoPlace.js";

const [buildDb, diskDb] = process.argv.slice(2);
if (!buildDb || !diskDb) throw new Error("usage: demoPlaceMain <the build's database> <the disk's database>");
const startedAt = performance.now();
const done = placeDemoDb(path.resolve(buildDb), path.resolve(diskDb));
console.log(`demo: ${done} (${(performance.now() - startedAt).toFixed(0)} ms)`);

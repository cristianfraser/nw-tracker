/** `npm run build:lider-reader -w nw-tracker-ingest`: build Lider BCI's reader (`readerEnv.ts`) where it is missing. */
import { buildLiderReader, liderReaderReady } from "./readerEnv.js";

if (liderReaderReady()) {
  console.log("The reader of Lider BCI's site is installed already.");
} else {
  buildLiderReader({ say: console.log });
  console.log("Done. The next run reads Lider BCI's site.");
}

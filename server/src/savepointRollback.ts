import { noteSavepointRolledBack } from "./cacheRegistry.js";
import { forgetTransactionMemos } from "./dbStateMemo.js";

/**
 * Call after a savepoint whose writes were read inside it is rolled back while its transaction goes
 * on: the caches and the transaction's memos may hold rows the rollback took back.
 */
export function forgetRolledBackSavepoint(): void {
  noteSavepointRolledBack();
  forgetTransactionMemos();
}

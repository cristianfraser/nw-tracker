import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Marks the work of a person's API write (`requestKind` "api-write"): the request itself and the
 * change-log application after it answers. The cache registry does not announce the writes it
 * applies inside one on the live-quotes stamp (`dropForChanges`), since the client that wrote
 * already refetches what the write touched (its mutation's `resources`); announcing it would make
 * every open query refetch after each edit. Writes by the ingest service, a script or another
 * connection are announced.
 */
const storage = new AsyncLocalStorage<true>();

export function runAsOwnWrite<T>(fn: () => T): T {
  return storage.run(true, fn);
}

export function inOwnWrite(): boolean {
  return storage.getStore() === true;
}

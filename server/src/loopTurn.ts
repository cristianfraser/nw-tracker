/**
 * Giving the event loop back from long work cut into pieces.
 *
 * One turn is not enough when several connections wait: libuv accepts one new connection per turn
 * and reads its request in the next. Work that yields a single turn between slices therefore adds a
 * whole slice (0.3-0.5 s on the hosted demo's half CPU) to the wait of each queued connection, and
 * the health check, last behind a page's fourteen requests, waited 7-9 s there with no single hold
 * above a second (2026-12-22). So {@link loopTurn} lasts until a turn brings nothing new.
 *
 * A leaf with no imports: the work that yields must not reach the HTTP side.
 */
import type { Server } from "node:http";

/** Turns one yield may last: arrivals that never stop must not hold the work forever. */
export const LOOP_TURNS_MAX = 100;

let arrivals = 0;

/** Counts the connections and requests of `server`, which is how a yield knows more are queued. */
export function watchLoopArrivals(server: Server): void {
  const count = () => {
    arrivals += 1;
  };
  server.on("connection", count);
  server.on("request", count);
}

const oneTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Gives the loop back until a turn brings no connection and no request. The first turn says
 * nothing: from an I/O callback, `setImmediate` runs before the loop looks at its sockets again.
 */
export async function loopTurn(): Promise<void> {
  await oneTurn();
  for (let turn = 0; turn < LOOP_TURNS_MAX; turn += 1) {
    const before = arrivals;
    await oneTurn();
    if (arrivals === before) return;
  }
}

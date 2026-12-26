/**
 * One query to Fintual's own `/gql/` with a given session. The queries are the ones Fintual's web app
 * sends (its bundle carries their text). An HTTP error, a GraphQL error or a non-JSON answer throws.
 */
import { FINTUAL_GQL_URL, type FintualSession } from "nw-tracker-contracts/fintualSession";
import type { Variables } from "../rawReadings.js";

export type GqlOptions = { referer: string; timeoutMs?: number };

/** One query answered: from the site (`gql.ts`), or from a reading's file (`readings.ts`). */
export type FintualGql = (operation: string, query: string, variables: Variables, opts: GqlOptions) => Promise<unknown>;

export async function fintualGqlWith(session: FintualSession, operation: string, query: string, variables: Record<string, unknown>, opts: GqlOptions): Promise<unknown> {
  const res = await session.send((cookie) =>
    fetch(FINTUAL_GQL_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Origin: "https://fintual.cl",
        Referer: opts.referer,
        Cookie: cookie,
      },
      body: JSON.stringify({ operationName: operation, query, variables }),
      ...(opts.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(opts.timeoutMs) }),
    })
  );
  const text = await res.text();
  let body: { data?: unknown; errors?: unknown };
  try {
    // json-ok: only whether it has errors is read here; each caller checks the shape of its data
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new Error(`Fintual /gql ${operation}: non-JSON HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || (Array.isArray(body.errors) && body.errors.length > 0)) {
    throw new Error(`Fintual /gql ${operation}: HTTP ${res.status} ${JSON.stringify(body.errors ?? body).slice(0, 300)}`);
  }
  return body.data;
}

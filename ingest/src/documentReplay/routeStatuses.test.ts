import { expect, it } from "vitest";
import { tallyRoutes } from "./routeStatuses.js";

it("counts what did not answer 200 by its code or its area, and names no slug, id or query", () => {
  const routes = tallyRoutes([
    { path: "/api/accounts", status: 200 },
    { path: "/api/groups/zzfake/flows?page=2", status: 500 },
    { path: "/api/groups/other/flows", status: 500 },
    { path: "/api/accounts/7/flows", status: 409, code: "not_ready" },
    { path: "/api/income?unit=clp", status: 404 },
  ]);
  expect(routes).toEqual({ asked: 5, not_200: { "500 /api/groups/…": 2, "409 not_ready": 1, "404 /api/income": 1 } });
});

/** The app's routes that did not answer 200, for the summary. */
export type RouteStatuses = { asked: number; not_200: Record<string, number> };

/**
 * By the code of what a route refuses, else by its area (`/api/groups/…`): the segments after it
 * can be a group's or a ticker's slug, which say what the person owns.
 */
export function tallyRoutes(answers: readonly { path: string; status: number; code?: string | undefined }[]): RouteStatuses {
  const not200: Record<string, number> = {};
  for (const r of answers) {
    if (r.status === 200) continue;
    const [area, ...rest] = r.path.split("?")[0]!.replace(/^\/api\//, "").split("/");
    const what = r.code ?? `/api/${area}${rest.length > 0 ? "/…" : ""}`;
    not200[`${r.status} ${what}`] = (not200[`${r.status} ${what}`] ?? 0) + 1;
  }
  return { asked: answers.length, not_200: not200 };
}

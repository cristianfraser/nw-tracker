/** A job row's element id on the Activity page: «Needs attention» links to it (`#job-<id>`). */
export function jobRowAnchor(id: number): string {
  return `job-${id}`;
}

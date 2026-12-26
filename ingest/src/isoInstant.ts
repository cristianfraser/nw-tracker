/**
 * An ISO instant a site printed without its seconds («…T02:30-03:00») with them; any other text as it
 * is. It is valid ISO, but the contracts refuse an instant without seconds.
 */
export function withSeconds(instant: string): string {
  return instant.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?=Z$|[+-]\d{2}:\d{2}$)/, "$1:00");
}

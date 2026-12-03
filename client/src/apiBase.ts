/** The API base every request resolves against (empty = same origin; the Vite proxy in dev). */
export const apiBase = (): string => import.meta.env.VITE_API_URL ?? "";

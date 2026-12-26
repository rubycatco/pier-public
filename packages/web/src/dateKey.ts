/**
 * True for a `YYYY-MM-DD` key that names a day there is. Apart from `time.ts`, which holds the rest about such keys:
 * the addresses (`routes.ts`) need only this, and importing all of it there grows the first load.
 */
export function isDateKey(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const at = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(text);
}

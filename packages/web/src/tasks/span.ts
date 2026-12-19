/** How long something took, in the words the Collab and Today pages use. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `<1m`, `4m`, `5h 1m`, `2d 3h`: two units at most. Wall-clock time, nights included. */
export function formatSpan(ms: number): string {
  const span = Math.max(0, ms);
  if (span < MINUTE) return "<1m";
  if (span < HOUR) return `${Math.floor(span / MINUTE)}m`;
  if (span < DAY) {
    const minutes = Math.floor((span % HOUR) / MINUTE);
    return `${Math.floor(span / HOUR)}h${minutes === 0 ? "" : ` ${minutes}m`}`;
  }
  const hours = Math.floor((span % DAY) / HOUR);
  return `${Math.floor(span / DAY)}d${hours === 0 ? "" : ` ${hours}h`}`;
}

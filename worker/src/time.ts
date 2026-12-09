// When a call started. Every recording must say it, with the UTC offset of the place it was made
// in: the app sends it with every upload, the upload form asks for it. It is stored as the instant in
// UTC ("2026-12-07T21:34:52Z", so recordings sort by it whatever zone they were made in) plus that
// offset in minutes, and shown as the clock of the place read: "2026-12-07T22:34:52+01:00".

/** The earliest and latest plausible start of a call. */
const EARLIEST = Date.parse('2000-01-01T00:00:00Z');
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

export interface CallStart {
  /** "2026-12-07T21:34:52Z". */
  utc: string;
  /** How far the clock where the call was recorded was ahead of UTC. */
  offsetMinutes: number;
}

/**
 * An ISO 8601 time with a zone ("Z" or "+01:00"), or null when it is missing, has no zone (a bare
 * local time would be read in the server's zone) or is implausible.
 */
export function callStart(value: unknown, now = Date.now()): CallStart | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(value.trim());
  if (!match) return null;
  const [, clock, , sign, hours, minutes] = match;
  const offsetMinutes = sign ? (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) : 0;
  if (Math.abs(offsetMinutes) > 14 * 60 || Number(minutes ?? 0) > 59) return null;
  const ms = Date.parse(`${clock}Z`) - offsetMinutes * 60_000;
  if (!Number.isFinite(ms) || ms < EARLIEST || ms > now + FUTURE_SLACK_MS) return null;
  return { utc: utcSeconds(ms), offsetMinutes };
}

/** "2026-12-07T21:34:52Z". */
export function utcSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** A stored start as the clock showed it where the call was recorded: "2026-12-07T22:34:52+01:00". */
export function localStart(utc: string, offsetMinutes: number): string {
  const clock = new Date(Date.parse(utc) + offsetMinutes * 60_000).toISOString().slice(0, 19);
  const abs = Math.abs(offsetMinutes);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${clock}${offsetMinutes < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

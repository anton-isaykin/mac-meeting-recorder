// When a call started. Every recording must say it: the app sends it in the sidecar, the upload
// form asks for it. Stored in UTC ("2026-12-07T21:34:52Z"), so recordings sort by it whatever zone
// they were made in; the interface shows it in the viewer's zone.

/** The earliest and latest plausible start of a call. */
const EARLIEST = Date.parse('2000-01-01T00:00:00Z');
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

/**
 * An ISO 8601 time with a zone ("Z" or "+01:00") as UTC with whole seconds, or null when it is
 * missing, has no zone (a bare local time would be read in the server's zone) or is implausible.
 */
export function callStart(value: unknown, now = Date.now()): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(text)) return null;
  // Date.parse wants "+01:00"; the app's older formatters may write "+0100".
  const ms = Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  if (!Number.isFinite(ms) || ms < EARLIEST || ms > now + FUTURE_SLACK_MS) return null;
  return utcSeconds(ms);
}

/** "2026-12-07T21:34:52Z". */
export function utcSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

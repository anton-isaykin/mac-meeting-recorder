// Times are shown in the viewer's own time zone (the browser's), whatever zone the recording
// laptop was in: the API sends ISO times with an offset or in UTC.

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const timeOnly = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: zone });
const thisYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: zone });
const otherYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: zone });
const absolute = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: zone });
const full = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'long', timeZone: zone });
const dayKey = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: zone });

export function parseTime(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "Today 14:20", "Yesterday 09:05", "7 Dec 22:34", "7 Dec 2025 22:34", in the viewer's time zone. */
export function when(iso: string | null | undefined, fallback = ''): string {
  const date = parseTime(iso);
  if (!date) return iso || fallback;
  const now = new Date();
  // The browser's zone is `zone`, so local calendar arithmetic gives yesterday even across DST changes.
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
  const day = dayKey.format(date);
  const time = timeOnly.format(date);
  if (day === dayKey.format(now)) return `Today ${time}`;
  if (day === dayKey.format(yesterday)) return `Yesterday ${time}`;
  const sameYear = day.slice(0, 4) === dayKey.format(now).slice(0, 4);
  return `${(sameYear ? thisYear : otherYear).format(date)} ${time}`;
}

/** "Mon 8 Dec 2026, 15:00", for headings that must not go stale. */
export function whenAbsolute(iso: string | null | undefined, fallback = ''): string {
  const date = parseTime(iso);
  return date ? `${absolute.format(date)}, ${timeOnly.format(date)}` : iso || fallback;
}

/** The full date, time and time zone, for a tooltip. */
export function fullTime(iso: string | null | undefined): string {
  const date = parseTime(iso);
  return date ? full.format(date) : '';
}

/** "1:02:03" or "2:03"; empty when unknown. */
export function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** "$0.12", or "$0.005" below a cent; empty when unknown. */
export function money(usd: number | null | undefined): string {
  if (usd === null || usd === undefined) return '';
  return `$${usd.toFixed(usd < 0.01 ? 3 : 2)}`;
}

export const plural =(n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** How a voice of a recording was matched to its person. */
export const MATCH_LABELS: Record<string, string> = {
  library: 'ElevenLabs',
  enrolled: 'Named, added',
  me: 'You (mic)',
  manual: 'Named',
  unknown: 'Not named',
  minor: 'A few words',
};

export const MATCH_HINTS: Record<string, string> = {
  library: 'Recognized by the ElevenLabs speaker library',
  enrolled: 'Named here and added to ElevenLabs',
  me: 'Your voice: loud on the microphone channel. Not in ElevenLabs yet',
  manual: 'Named here, not added to ElevenLabs',
  unknown: 'ElevenLabs did not recognize this voice',
  minor: 'Only a few words',
};

/** A short form of an error from the server; the whole text goes into a tooltip. */
export function shortError(message: string): string {
  const cut = message.search(/[:{]\s*[{"]/);
  return cut > 0 ? message.slice(0, cut).trim() : message;
}

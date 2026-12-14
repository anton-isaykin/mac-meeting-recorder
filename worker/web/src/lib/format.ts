// A call's time is shown on the viewer's own clock (the browser's zone), wherever the call was
// recorded: a call made yesterday reads "Yesterday", whatever side of the globe you are on now. The
// API sends the start with the UTC offset of the place it was recorded in
// ("2026-12-07T15:02:41-05:00"); `whereRecorded` reads that clock, for the tooltip.

const timeOnly = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const thisYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const otherYear = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const absolute = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const dayKey = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
const recordedClock = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });

export function parseTime(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "Today 14:20", "Yesterday 09:05", "7 Dec 22:34", "7 Dec 2025 22:34", on the viewer's clock. */
export function when(iso: string | null | undefined, fallback = ''): string {
  const date = parseTime(iso);
  if (!date) return iso || fallback;
  const now = new Date();
  // Local calendar arithmetic gives yesterday even across DST changes.
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
  const day = dayKey.format(date);
  const time = timeOnly.format(date);
  if (day === dayKey.format(now)) return `Today ${time}`;
  if (day === dayKey.format(yesterday)) return `Yesterday ${time}`;
  const sameYear = day.slice(0, 4) === dayKey.format(now).slice(0, 4);
  return `${(sameYear ? thisYear : otherYear).format(date)} ${time}`;
}

/** The day ("2026-12-07") on the viewer's clock; empty when the time is unreadable. */
export function localDay(iso: string | null | undefined): string {
  const date = parseTime(iso);
  return date ? dayKey.format(date) : '';
}

const clockTime = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** "12:05:30": the time on the viewer's clock `seconds` after `iso`; null when `iso` is unreadable. */
export function clockAt(iso: string | null | undefined, seconds: number): string | null {
  const date = parseTime(iso);
  return date ? clockTime.format(new Date(date.getTime() + seconds * 1000)) : null;
}

/** "Mon 8 Dec 2026, 15:00" on the viewer's clock, for headings that must not go stale. */
export function whenAbsolute(iso: string | null | undefined, fallback = ''): string {
  const date = parseTime(iso);
  return date ? `${absolute.format(date)}, ${timeOnly.format(date)}` : iso || fallback;
}

/**
 * The clock of the place the call was recorded in, read from the offset in the time itself:
 * "Mon 7 Dec 2026, 15:02 (UTC−5)". Empty when the time carries no offset.
 */
export function whereRecorded(iso: string | null | undefined): string {
  const date = parseTime(iso);
  const match = iso ? /(Z|([+-])(\d{2}):?(\d{2}))$/i.exec(iso) : null;
  if (!date || !match) return '';
  const minutes = match[2] ? (match[2] === '-' ? -1 : 1) * (Number(match[3]) * 60 + Number(match[4])) : 0;
  const abs = Math.abs(minutes);
  const rest = abs % 60 ? `:${String(abs % 60).padStart(2, '0')}` : '';
  const zone = `UTC${minutes < 0 ? '−' : '+'}${Math.floor(abs / 60)}${rest}`;
  return `${recordedClock.format(new Date(date.getTime() + minutes * 60_000))} (${zone})`;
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
  minor: 'Short remarks',
  skipped: 'Left unnamed',
};

export const MATCH_HINTS: Record<string, string> = {
  library: 'Recognized by the ElevenLabs speaker library',
  enrolled: 'Named here and added to ElevenLabs',
  me: 'Your voice: loud on the microphone channel. Not in ElevenLabs yet',
  manual: 'Named here, not added to ElevenLabs',
  unknown: 'ElevenLabs did not recognize this voice',
  minor: 'Never speaks 4 seconds in one piece, possibly several people: can be named here, but not added to ElevenLabs',
  skipped: 'You left this voice unnamed: it is not offered for naming and not added to ElevenLabs',
};

/** "12.3 MB" or "340 KB". */
export function fileSize(bytes: number): string {
  return bytes < 1_048_576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

/** A short form of an error from the server; the whole text goes into a tooltip. */
export function shortError(message: string): string {
  const cut = message.search(/[:{]\s*[{"]/);
  return cut > 0 ? message.slice(0, cut).trim() : message;
}

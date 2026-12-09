// Time zones for typing in when a call started: a date and a time on the clock of one zone become
// one instant. Daylight saving is the zone's own (Intl), so "10:00 in New York" is right in July
// and in January.

export interface ZoneOption {
  zone: string;
  label: string;
}

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Madrid and New York first, then the browser's zone if it is another one, then UTC. */
export const ZONES: ZoneOption[] = (() => {
  const list: ZoneOption[] = [
    { zone: 'Europe/Madrid', label: 'Madrid' },
    { zone: 'America/New_York', label: 'New York' },
  ];
  if (browserZone && browserZone !== 'UTC' && !list.some((z) => z.zone === browserZone)) {
    list.push({ zone: browserZone, label: `${browserZone.split('/').pop()!.replaceAll('_', ' ')} (this computer)` });
  }
  list.push({ zone: 'UTC', label: 'UTC' });
  return list;
})();

export const DEFAULT_ZONE = ZONES.some((z) => z.zone === browserZone) ? browserZone : 'Europe/Madrid';

export const zoneLabel = (zone: string) => ZONES.find((z) => z.zone === zone)?.label ?? fixedLabel(zone) ?? zone;

/**
 * The zone to type a time in when a file says which UTC offset its clock had at `ms`: the first
 * listed zone with that offset then (the browser's first), or a zone of that fixed offset.
 */
export function zoneWithOffset(ms: number, offsetMinutes: number): ZoneOption {
  const listed = [DEFAULT_ZONE, ...ZONES.map((z) => z.zone)].find((zone) => zone !== 'UTC' && offsetAt(ms, zone) === offsetMinutes * 60_000);
  if (listed) return ZONES.find((z) => z.zone === listed)!;
  if (offsetMinutes === 0) return ZONES.find((z) => z.zone === 'UTC')!;
  const abs = Math.abs(offsetMinutes);
  const two = (n: number) => String(n).padStart(2, '0');
  // Whole hours have a name every browser knows (its sign is reversed: UTC+9 is "Etc/GMT-9").
  const zone = abs % 60 === 0 ? `Etc/GMT${offsetMinutes > 0 ? '-' : '+'}${abs / 60}` : `${offsetMinutes < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
  return { zone, label: `${fixedLabel(zone)} (from the file)` };
}

function fixedLabel(zone: string): string | null {
  const hours = /^Etc\/GMT([+-])(\d+)$/.exec(zone);
  if (hours) return `UTC${hours[1] === '-' ? '+' : '−'}${hours[2]}`;
  const exact = /^([+-])(\d{2}):(\d{2})$/.exec(zone);
  return exact ? `UTC${exact[1] === '-' ? '−' : '+'}${Number(exact[2])}:${exact[3]}` : null;
}

const partsFormat = new Map<string, Intl.DateTimeFormat>();

/** The date ("2026-12-08") and time ("15:30") on the clock of `zone` at `ms`. */
export function wallTime(ms: number, zone: string): { date: string; time: string } {
  let format = partsFormat.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    partsFormat.set(zone, format);
  }
  const p = Object.fromEntries(format.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** How far the clock of `zone` is ahead of UTC at `ms`, in milliseconds. */
function offsetAt(ms: number, zone: string): number {
  const { date, time } = wallTime(ms, zone);
  const asUtc = Date.parse(`${date}T${time}:00Z`);
  return asUtc - Math.floor(ms / 60_000) * 60_000;
}

export type ZonedResult = { ms: number } | { error: string };

/**
 * The instant when the clock of `zone` showed `date` ("2026-12-08") and `time` ("15:30").
 * A time skipped when the clocks went forward is an error; a repeated one is the first.
 */
export function zonedToUtc(date: string, time: string, zone: string): ZonedResult | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const naive = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(naive)) return null;
  // The zone's offsets half a day either side cover both sides of a DST change; of a time the
  // clocks showed twice (when they went back), the earlier wins.
  const hours12 = 12 * 3600_000;
  const offsets = new Set([offsetAt(naive - hours12, zone), offsetAt(naive, zone), offsetAt(naive + hours12, zone)]);
  const candidates = [...offsets].map((offset) => naive - offset).filter((ms) => {
    const w = wallTime(ms, zone);
    return w.date === date && w.time === time;
  });
  if (candidates.length === 0) return { error: `${time} did not happen on that day in ${zoneLabel(zone)}: the clocks moved forward` };
  return { ms: Math.min(...candidates) };
}

/** "+01:00" for `zone` at `ms`. */
export function offsetText(ms: number, zone: string): string {
  const minutes = Math.round(offsetAt(ms, zone) / 60_000);
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** An ISO time on the clock of `zone` with its offset, "2026-12-08T15:30:12+01:00". */
export function zonedIso(ms: number, zone: string): string {
  const { date, time } = wallTime(ms, zone);
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  return `${date}T${time}:${seconds}${offsetText(ms, zone)}`;
}

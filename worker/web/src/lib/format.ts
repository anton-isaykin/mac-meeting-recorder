/** "2026-12-07 22:34" from an ISO time, in local time. */
export function when(iso: string | null | undefined, fallback = ''): string {
  if (!iso) return fallback;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** "1:02:03" or "02:03". */
export function duration(seconds: number | null | undefined): string {
  if (!seconds) return '';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export const MATCH_LABELS: Record<string, string> = {
  library: 'recognized by ElevenLabs',
  enrolled: 'named and registered',
  me: 'you (microphone)',
  manual: 'named by hand',
  unknown: 'unknown',
  minor: 'a few words',
};

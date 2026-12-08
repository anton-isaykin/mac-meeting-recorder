// Ids of everything this worker creates: a three-letter kind, "_", the creation time (Unix seconds)
// in base62, then four random base62 characters, e.g. "rec_VJ8sF902md". Ids of one kind sort by
// creation time. The same format is produced in SQL by migrations/0003_text_ids.sql.

export type IdKind = 'rec' | 'per' | 'voi';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** Six base62 digits hold Unix seconds until the year 3700. */
const TIME_DIGITS = 6;
const RANDOM_DIGITS = 4;

export const ID_FORMAT = /^[a-z]{3}_[0-9A-Za-z]{10}$/;

/** A new id; `at` is the creation time in milliseconds (default: now). */
export function newId(kind: IdKind, at: number = Date.now()): string {
  let n = Math.max(0, Math.floor(at / 1000));
  let time = '';
  do {
    time = ALPHABET[n % 62] + time;
    n = Math.floor(n / 62);
  } while (n > 0);
  const random = crypto.getRandomValues(new Uint8Array(RANDOM_DIGITS));
  // 248 = 4 × 62: values above it would make the first characters more likely.
  let tail = '';
  for (const byte of random) tail += ALPHABET[byte < 248 ? byte % 62 : Math.floor(Math.random() * 62)];
  return `${kind}_${time.padStart(TIME_DIGITS, '0')}${tail}`;
}

/** The creation time encoded in an id, in milliseconds, or null for an id of another format. */
export function idTime(id: string): number | null {
  if (!ID_FORMAT.test(id)) return null;
  let n = 0;
  for (const c of id.slice(4, 4 + TIME_DIGITS)) n = n * 62 + ALPHABET.indexOf(c);
  return n * 1000;
}

export function isId(value: unknown, kind: IdKind): value is string {
  return typeof value === 'string' && ID_FORMAT.test(value) && value.startsWith(`${kind}_`);
}

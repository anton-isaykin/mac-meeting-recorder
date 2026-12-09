// A first guess of when the call in an uploaded file started, to fill the form with. The person
// checks it: the time they type is what counts.
//  - The file's name, when it says: Zoom cloud recordings are named after their start in UTC
//    ("GMT20261208-153012_Recording.m4a"), this project's app names its files after the start on
//    the Mac's clock with its UTC offset ("2026-12-07 22-34-52 +0100 Zoom - Weekly sync.m4a"), and
//    many other tools begin the name with a date and a time ("2026-12-01 19.28 CET - Maria.m4a").
//  - Otherwise what the file says inside. QuickTime files (Voice Memos, iPhone videos) carry the
//    moment of recording with its UTC offset ("2026-12-08T21:07:33-0500", the
//    `com.apple.quicktime.creationdate` item).
//  - Otherwise the creation time in the file's `mvhd` box. A recorder sets it when the recording
//    starts, but an app that exports a copy (Voice Memos on a Mac, a video editor) writes the moment
//    of the export, and nothing else in such a file says when it was recorded: only a suggestion.

export interface StartGuess {
  /** The instant the call started, when the file names one; null: only a date and time on an unnamed clock. */
  ms: number | null;
  /** The date and time as the name has them, when it names no zone. */
  wall: { date: string; time: string } | null;
  /** The clock the call was on, in minutes ahead of UTC, when the name says. */
  offsetMinutes: number | null;
  source: string;
  /** What the name says besides the time. */
  app: string | null;
  title: string | null;
}

const MP4_EPOCH_OFFSET = 2_082_844_800; // seconds from 1904-01-01 to 1970-01-01

/** Zone abbreviations seen in file names, in minutes ahead of UTC. */
const ABBREVIATIONS: Record<string, number> = {
  UTC: 0, GMT: 0, WET: 0, WEST: 60, BST: 60, CET: 60, CEST: 120, EET: 120, EEST: 180, MSK: 180,
  EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360, PST: -480, PDT: -420,
};

export async function guessStart(file: File): Promise<StartGuess | null> {
  const named = startFromName(file.name);
  if (named) return named;
  try {
    const inside = await moovTimes(file);
    if (inside.recorded) {
      return { ...inside.recorded, wall: null, source: 'the recording time inside the file', app: null, title: null };
    }
    const ms = inside.created;
    if (ms !== null && plausible(ms)) {
      return { ms, wall: null, offsetMinutes: null, source: 'the creation time inside the file, check it', app: null, title: null };
    }
  } catch {
    // not an MP4 file we can read: no guess
  }
  return null;
}

/** What a file name says about the call: when it started, and what follows the time. */
export function startFromName(fileName: string): StartGuess | null {
  const name = fileName.replace(/\.[A-Za-z0-9]{2,4}$/, '');
  const zoom = /GMT(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:_(.+))?/.exec(name);
  if (zoom) {
    const [, y, mo, d, h, mi, s, rest] = zoom;
    const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
    const title = rest && !/^Recording\b/i.test(rest) ? rest.replace(/_/g, ' ').trim() : null;
    if (plausible(ms)) return { ms, wall: null, offsetMinutes: null, source: 'the Zoom file name', app: 'Zoom', title: title || null };
  }
  // A date, a time with or without seconds, then maybe a UTC offset or a zone abbreviation.
  const dated = /^(\d{4})-(\d{2})-(\d{2})[ _T](\d{2})[-.:](\d{2})(?:[-.:](\d{2}))?(?: ?([+-])(\d{2}):?(\d{2})\b| ([A-Z]{3,4})\b)?[ _]*(?:- )?(.*)$/.exec(name);
  if (!dated) return null;
  const [, y, mo, d, h, mi, s = '00', sign, oh, om, abbreviation, rest] = dated;
  const offsetMinutes = sign ? (sign === '-' ? -1 : 1) * (Number(oh) * 60 + Number(om)) : abbreviation ? (ABBREVIATIONS[abbreviation] ?? null) : null;
  const naive = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
  if (!plausible(naive)) return null;
  // This project's app: "<time> <offset> <app> - <title>". Other names: whatever follows is the title.
  const ours = sign || /^(zoom|google meet|microsoft teams|slack|facetime|manual|call)\b/i.test(rest) ? /^(.+?)(?: - (.+))?$/.exec(rest) : null;
  const app = ours ? ours[1].trim() : null;
  const title = (ours ? ours[2] : abbreviation && offsetMinutes === null ? `${abbreviation} ${rest}` : rest)?.trim() || null;
  if (offsetMinutes === null) {
    return { ms: null, wall: { date: `${y}-${mo}-${d}`, time: `${h}:${mi}` }, offsetMinutes: null, source: 'the file name', app, title };
  }
  return { ms: naive - offsetMinutes * 60_000, wall: null, offsetMinutes, source: 'the file name', app, title };
}

function plausible(ms: number): boolean {
  return Number.isFinite(ms) && ms > Date.parse('2005-01-01T00:00:00Z') && ms < Date.now() + 86_400_000;
}

async function bytes(file: File, offset: number, length: number): Promise<DataView> {
  const buffer = await file.slice(offset, offset + length).arrayBuffer();
  return new DataView(buffer);
}

/**
 * What the top-level `moov` box says about when the file was made: the creation time of its `mvhd`
 * (milliseconds), and the recording date with a UTC offset, if a QuickTime metadata item has one.
 */
async function moovTimes(file: File): Promise<{ created: number | null; recorded: { ms: number; offsetMinutes: number } | null }> {
  let offset = 0;
  for (let boxes = 0; offset + 8 <= file.size && boxes < 1000; boxes++) {
    const head = await bytes(file, offset, 16);
    let size = head.getUint32(0);
    const type = String.fromCharCode(head.getUint8(4), head.getUint8(5), head.getUint8(6), head.getUint8(7));
    let header = 8;
    if (size === 1) {
      size = Number(head.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - offset;
    }
    if (size < header) break;
    if (type === 'moov') {
      // The sample tables of a long recording make moov large; the dates are looked for in its first megabytes.
      const moov = new Uint8Array(await file.slice(offset + header, offset + Math.min(size, 8 * 1024 * 1024)).arrayBuffer());
      return { created: mvhdCreation(moov), recorded: recordingDate(moov) };
    }
    offset += size;
  }
  return { created: null, recorded: null };
}

function mvhdCreation(moov: Uint8Array): number | null {
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  let at = 0;
  while (at + 20 <= moov.length) {
    const size = view.getUint32(at);
    if (String.fromCharCode(...moov.subarray(at + 4, at + 8)) === 'mvhd') {
      const seconds = moov[at + 8] === 1 ? Number(view.getBigUint64(at + 12)) : view.getUint32(at + 12);
      return seconds > 0 ? (seconds - MP4_EPOCH_OFFSET) * 1000 : null;
    }
    if (size < 8) return null;
    at += size;
  }
  return null;
}

/** An ISO date with a UTC offset written as text somewhere in the metadata: "2026-12-08T21:07:33-0500". */
function recordingDate(moov: Uint8Array): { ms: number; offsetMinutes: number } | null {
  // Metadata sits in `meta` / `udta` boxes; the text is found wherever it is, as Latin-1.
  let text = '';
  for (let i = 0; i < moov.length; i += 65536) text += String.fromCharCode(...moov.subarray(i, i + 65536));
  const found = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?([+-])(\d{2}):?(\d{2})/.exec(text);
  if (!found) return null;
  const offsetMinutes = (found[2] === '-' ? -1 : 1) * (Number(found[3]) * 60 + Number(found[4]));
  const ms = Date.parse(`${found[1]}Z`) - offsetMinutes * 60_000;
  return plausible(ms) ? { ms, offsetMinutes } : null;
}

/** The length of the file in seconds, from the browser's own player; null if it cannot read it. */
export function mediaDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const media = document.createElement(file.type.startsWith('video') ? 'video' : 'audio');
    const done = (value: number | null) => {
      URL.revokeObjectURL(url);
      media.removeAttribute('src');
      resolve(value);
    };
    media.preload = 'metadata';
    media.onloadedmetadata = () => done(Number.isFinite(media.duration) && media.duration > 0 ? media.duration : null);
    media.onerror = () => done(null);
    setTimeout(() => done(null), 10_000);
    media.src = url;
  });
}

// A first guess of when the call in an uploaded file started, to fill the form with. The person
// checks it: the time they type is what counts.
//  - Zoom cloud recordings are named after their start in UTC: "GMT20261208-153012_Recording.m4a".
//  - Otherwise the creation time in the file's `mvhd` box (iPhone Voice Memos set it when the
//    recording starts). Many tools leave it 0 or write the export time, so it is only a suggestion.

export interface StartGuess {
  ms: number;
  source: string;
}

const MP4_EPOCH_OFFSET = 2_082_844_800; // seconds from 1904-01-01 to 1970-01-01

export async function guessStart(file: File): Promise<StartGuess | null> {
  const zoom = /GMT(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(file.name);
  if (zoom) {
    const [, y, mo, d, h, mi, s] = zoom;
    const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`);
    if (plausible(ms)) return { ms, source: 'the Zoom file name' };
  }
  try {
    const ms = await mvhdCreation(file);
    if (ms !== null && plausible(ms)) return { ms, source: 'the file’s own creation time, check it' };
  } catch {
    // not an MP4 file we can read: no guess
  }
  return null;
}

function plausible(ms: number): boolean {
  return Number.isFinite(ms) && ms > Date.parse('2005-01-01T00:00:00Z') && ms < Date.now() + 86_400_000;
}

async function bytes(file: File, offset: number, length: number): Promise<DataView> {
  const buffer = await file.slice(offset, offset + length).arrayBuffer();
  return new DataView(buffer);
}

/** The creation time in the `mvhd` box of the top-level `moov`, in milliseconds. */
async function mvhdCreation(file: File): Promise<number | null> {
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
    if (size < header) return null;
    if (type === 'moov') {
      // mvhd comes first in moov in practice; look through the first child boxes.
      let child = offset + header;
      const end = offset + size;
      while (child + 8 <= end) {
        const ch = await bytes(file, child, 20);
        const childSize = ch.getUint32(0);
        const childType = String.fromCharCode(ch.getUint8(4), ch.getUint8(5), ch.getUint8(6), ch.getUint8(7));
        if (childType === 'mvhd') {
          const version = ch.getUint8(8);
          const seconds = version === 1 ? Number(ch.getBigUint64(12)) : ch.getUint32(12);
          return seconds > 0 ? (seconds - MP4_EPOCH_OFFSET) * 1000 : null;
        }
        if (childSize < 8) return null;
        child += childSize;
      }
      return null;
    }
    offset += size;
  }
  return null;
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

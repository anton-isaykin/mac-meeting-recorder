// Cuts pieces out of the app's .m4a recordings without decoding them: the sample table in the
// `moov` box says where every AAC frame lies in the file, and frames copied out with an ADTS header
// each make a playable .aac stream. Workers cannot run ffmpeg; this is all the audio editing we need
// to send a voice sample to the ElevenLabs speaker library. No I/O here: callers pass a reader.

/** Reads `length` bytes of the file at `offset`. */
export type RangeReader = (offset: number, length: number) => Promise<Uint8Array>;

export interface AacTrack {
  /** MPEG-4 audio object type (2 = AAC LC). */
  objectType: number;
  sampleRate: number;
  channels: number;
  /** Start of every frame in seconds, then the end of the last one. */
  times: Float64Array;
  offsets: Float64Array;
  sizes: Uint32Array;
}

export class Mp4Error extends Error {}

/** Frames this close together in the file are fetched in one read, up to this much at a time. */
const READ_GAP_BYTES = 1024 * 1024;
const READ_MAX_BYTES = 16 * 1024 * 1024;
/** One read of `adtsChunks`. */
const CHUNK_READ_BYTES = 4 * 1024 * 1024;

const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Finds the `moov` box among the top-level boxes of a file of `fileSize` bytes and parses its audio track. */
export async function readAacTrack(read: RangeReader, fileSize: number): Promise<AacTrack> {
  let offset = 0;
  while (offset + 8 <= fileSize) {
    const head = await read(offset, Math.min(16, fileSize - offset));
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = view.getUint32(0);
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1) {
      if (head.byteLength < 16) throw new Mp4Error('Truncated box header');
      size = Number(view.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = fileSize - offset;
    }
    if (size < header) throw new Mp4Error(`Bad size of box ${type}`);
    if (type === 'moov') {
      if (size > 64 * 1024 * 1024) throw new Mp4Error('The moov box is implausibly large');
      return parseMoov(await read(offset + header, size - header));
    }
    offset += size;
  }
  throw new Mp4Error('No moov box: not an .m4a file, or an unfinished one');
}

/** Parses the first AAC track of the contents of a `moov` box. */
export function parseMoov(moov: Uint8Array): AacTrack {
  for (const trak of boxes(moov, 'trak')) {
    const mdia = child(trak, 'mdia');
    const hdlr = mdia && child(mdia, 'hdlr');
    if (!mdia || !hdlr || fourcc(hdlr, 8) !== 'soun') continue;
    const mdhd = child(mdia, 'mdhd');
    const stbl = child(child(mdia, 'minf') ?? new Uint8Array(), 'stbl');
    if (!mdhd || !stbl) continue;
    return parseStbl(stbl, timescaleOf(mdhd));
  }
  throw new Mp4Error('No audio track');
}

function parseStbl(stbl: Uint8Array, timescale: number): AacTrack {
  const stsd = need(stbl, 'stsd');
  const stts = need(stbl, 'stts');
  const stsc = need(stbl, 'stsc');
  const stsz = need(stbl, 'stsz');
  const stco = child(stbl, 'stco');
  const co64 = child(stbl, 'co64');
  if (!stco && !co64) throw new Mp4Error('No chunk offsets');

  const config = audioSpecificConfig(stsd);
  const sizesView = view(stsz);
  const fixedSize = sizesView.getUint32(4);
  const count = sizesView.getUint32(8);
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixedSize || sizesView.getUint32(12 + i * 4);

  const times = new Float64Array(count + 1);
  const sttsView = view(stts);
  let sample = 0;
  let ticks = 0;
  for (let e = 0, entries = sttsView.getUint32(4); e < entries; e++) {
    const n = sttsView.getUint32(8 + e * 8);
    const delta = sttsView.getUint32(12 + e * 8);
    for (let k = 0; k < n && sample < count; k++) {
      times[sample++] = ticks / timescale;
      ticks += delta;
    }
  }
  if (sample !== count) throw new Mp4Error('stts and stsz disagree');
  times[count] = ticks / timescale;

  const chunkOffsets: number[] = [];
  if (co64) {
    const v = view(co64);
    for (let i = 0, n = v.getUint32(4); i < n; i++) chunkOffsets.push(Number(v.getBigUint64(8 + i * 8)));
  } else {
    const v = view(stco!);
    for (let i = 0, n = v.getUint32(4); i < n; i++) chunkOffsets.push(v.getUint32(8 + i * 4));
  }

  const offsets = new Float64Array(count);
  const stscView = view(stsc);
  const runs = stscView.getUint32(4);
  sample = 0;
  for (let r = 0; r < runs; r++) {
    const firstChunk = stscView.getUint32(8 + r * 12) - 1;
    const perChunk = stscView.getUint32(12 + r * 12);
    const nextFirst = r + 1 < runs ? stscView.getUint32(8 + (r + 1) * 12) - 1 : chunkOffsets.length;
    for (let chunk = firstChunk; chunk < nextFirst && chunk < chunkOffsets.length; chunk++) {
      let at = chunkOffsets[chunk];
      for (let k = 0; k < perChunk && sample < count; k++) {
        offsets[sample] = at;
        at += sizes[sample++];
      }
    }
  }
  if (sample !== count) throw new Mp4Error('stsc and stsz disagree');
  return { ...config, times, offsets, sizes };
}

/** The AudioSpecificConfig inside stsd → mp4a → esds. */
function audioSpecificConfig(stsd: Uint8Array): { objectType: number; sampleRate: number; channels: number } {
  // stsd: version/flags, entry count, then the mp4a sample entry (8-byte box header, 28 bytes of fields).
  const entries = stsd.subarray(8);
  if (fourcc(entries, 4) !== 'mp4a') throw new Mp4Error(`Not AAC audio (${fourcc(entries, 4)})`);
  const mp4a = entries.subarray(8, view(entries).getUint32(0));
  // QuickTime sound entries of version 1 and 2 have 16 and 36 more bytes of fields.
  const version = view(mp4a).getUint16(8);
  const extensions = mp4a.subarray(28 + (version === 1 ? 16 : version === 2 ? 36 : 0));
  // QuickTime files (.mov, .qta) keep it one level down, in a `wave` box.
  const wave = child(extensions, 'wave');
  const esds = child(extensions, 'esds') ?? (wave && child(wave, 'esds'));
  if (!esds) throw new Mp4Error('No esds box');
  // Walk the descriptors (tag, variable length) down to DecoderSpecificInfo (tag 5).
  let i = 4;
  while (i < esds.length) {
    const tag = esds[i++];
    let length = 0;
    for (let k = 0; k < 4; k++) {
      const b = esds[i++];
      length = (length << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    if (tag === 3) {
      const flags = esds[i + 2];
      i += 3;
      if (flags & 0x80) i += 2;
      if (flags & 0x40) i += 1 + esds[i];
      if (flags & 0x20) i += 2;
    } else if (tag === 4) {
      i += 13;
    } else if (tag === 5) {
      const objectType = esds[i] >> 3;
      const index = ((esds[i] & 0x07) << 1) | (esds[i + 1] >> 7);
      const channels = (esds[i + 1] >> 3) & 0x0f;
      const sampleRate = SAMPLE_RATES[index];
      if (objectType < 1 || objectType > 4 || !sampleRate || !channels) {
        throw new Mp4Error('Unsupported AAC configuration');
      }
      return { objectType, sampleRate, channels };
    } else {
      i += length;
    }
  }
  throw new Mp4Error('No AAC decoder configuration');
}

/** Frames whose middle lies inside one of the spans (seconds), in the order of the spans. */
export function framesInSpans(track: AacTrack, spans: [number, number][]): number[] {
  const out: number[] = [];
  const count = track.sizes.length;
  for (const [start, end] of spans) {
    let i = firstFrameEndingAfter(track, start);
    for (; i < count; i++) {
      const middle = (track.times[i] + track.times[i + 1]) / 2;
      if (middle >= end) break;
      if (middle >= start) out.push(i);
    }
  }
  return out;
}

function firstFrameEndingAfter(track: AacTrack, t: number): number {
  let lo = 0;
  let hi = track.sizes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track.times[mid + 1] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function frameSeconds(track: AacTrack, frames: number[]): number {
  return frames.reduce((sum, i) => sum + track.times[i + 1] - track.times[i], 0);
}

/**
 * AAC LC frames of digital silence (no spectral data, so they fit any sample rate), as the
 * encoder writes them: a single channel element for mono, a channel pair element for stereo.
 */
const SILENT_FRAMES: Record<number, Uint8Array> = {
  1: Uint8Array.of(0x01, 0x18, 0x20, 0x07),
  2: Uint8Array.of(0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c),
};

/** How many silent frames make `seconds` of audio, or null when there is no silent frame for this track. */
export function silenceFrames(track: AacTrack, seconds: number): number | null {
  if (track.objectType !== 2 || !SILENT_FRAMES[track.channels]) return null;
  return Math.max(0, Math.ceil((seconds * track.sampleRate) / 1024));
}

/**
 * Copies the frames out of the file as an ADTS stream (audio/aac), followed by `silence` silent
 * frames (see silenceFrames). Consecutive frames are read in one request each.
 */
export async function readAdts(read: RangeReader, track: AacTrack, frames: number[], silence = 0): Promise<Uint8Array> {
  const silent = silence > 0 ? SILENT_FRAMES[track.channels] : undefined;
  if (silence > 0 && (!silent || track.objectType !== 2)) throw new Mp4Error('No silent frame for this audio format');
  const total = frames.reduce((sum, i) => sum + 7 + track.sizes[i], 0) + (silent ? silence * (7 + silent.length) : 0);
  const out = new Uint8Array(total);
  let at = 0;
  let k = 0;
  while (k < frames.length) {
    // A run of frames that lie close together in the file, fetched in one read. In a file with
    // several tracks the frames of one are interleaved with the others': reading each stretch on
    // its own would take hundreds of requests, so what lies between them is read along and skipped.
    const first = track.offsets[frames[k]];
    let end = k + 1;
    while (end < frames.length) {
      const before = track.offsets[frames[end - 1]] + track.sizes[frames[end - 1]];
      const next = track.offsets[frames[end]];
      if (next < before || next - before > READ_GAP_BYTES || next + track.sizes[frames[end]] - first > READ_MAX_BYTES) break;
      end++;
    }
    const last = frames[end - 1];
    const bytes = await read(first, track.offsets[last] + track.sizes[last] - first);
    for (let j = k; j < end; j++) {
      const frame = frames[j];
      const size = track.sizes[frame];
      const from = track.offsets[frame] - first;
      if (from + size > bytes.byteLength) throw new Mp4Error('The audio file is shorter than its sample table');
      out.set(adtsHeader(track, size), at);
      out.set(bytes.subarray(from, from + size), at + 7);
      at += 7 + size;
    }
    k = end;
  }
  for (let j = 0; j < silence && silent; j++) {
    out.set(adtsHeader(track, silent.length), at);
    out.set(silent, at + 7);
    at += 7 + silent.length;
  }
  return out;
}

/** The frames that start in [from, to) seconds: the first one, and the one after the last. */
export function framesBetween(track: AacTrack, from: number, to: number): [number, number] {
  const firstStartingAt = (t: number): number => {
    let lo = 0;
    let hi = track.sizes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (track.times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const first = firstStartingAt(from);
  return [first, Math.max(first, firstStartingAt(to))];
}

/** How many bytes `adtsChunks` yields for the frames [first, end). */
export function adtsLength(track: AacTrack, first: number, end: number): number {
  let bytes = 0;
  for (let i = first; i < end; i++) bytes += 7 + track.sizes[i];
  return bytes;
}

/**
 * The frames [first, end) as an ADTS stream (audio/aac), a few megabytes at a time, so a piece of
 * a long recording never sits in memory whole.
 */
export async function* adtsChunks(read: RangeReader, track: AacTrack, first: number, end: number): AsyncGenerator<Uint8Array> {
  let k = first;
  while (k < end) {
    const start = track.offsets[k];
    let stop = k + 1;
    while (stop < end) {
      const before = track.offsets[stop - 1] + track.sizes[stop - 1];
      const next = track.offsets[stop];
      if (next < before || next - before > READ_GAP_BYTES || next + track.sizes[stop] - start > CHUNK_READ_BYTES) break;
      stop++;
    }
    const bytes = await read(start, track.offsets[stop - 1] + track.sizes[stop - 1] - start);
    const out = new Uint8Array(adtsLength(track, k, stop));
    let at = 0;
    for (let j = k; j < stop; j++) {
      const size = track.sizes[j];
      const from = track.offsets[j] - start;
      if (from + size > bytes.byteLength) throw new Mp4Error('The audio file is shorter than its sample table');
      out.set(adtsHeader(track, size), at);
      out.set(bytes.subarray(from, from + size), at + 7);
      at += 7 + size;
    }
    yield out;
    k = stop;
  }
}

export function adtsHeader(track: Pick<AacTrack, 'objectType' | 'sampleRate' | 'channels'>, payload: number): Uint8Array {
  const length = payload + 7;
  if (length > 0x1fff) throw new Mp4Error('AAC frame too large for ADTS');
  const index = SAMPLE_RATES.indexOf(track.sampleRate);
  const profile = track.objectType - 1;
  return Uint8Array.of(
    0xff,
    0xf1, // MPEG-4, layer 0, no CRC
    (profile << 6) | (index << 2) | ((track.channels >> 2) & 0x1),
    ((track.channels & 0x3) << 6) | (length >> 11),
    (length >> 3) & 0xff,
    ((length & 0x7) << 5) | 0x1f, // buffer fullness 0x7FF: variable bit rate
    0xfc, // one raw data block per frame
  );
}

// MARK: Boxes

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

/** The contents (without headers) of the child boxes of `type`. */
function boxes(parent: Uint8Array, type: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  const v = view(parent);
  let at = 0;
  while (at + 8 <= parent.byteLength) {
    let size = v.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = Number(v.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = parent.byteLength - at;
    }
    if (size < header || at + size > parent.byteLength) break;
    if (fourcc(parent, at + 4) === type) out.push(parent.subarray(at + header, at + size));
    at += size;
  }
  return out;
}

function child(parent: Uint8Array, type: string): Uint8Array | null {
  return boxes(parent, type)[0] ?? null;
}

function need(parent: Uint8Array, type: string): Uint8Array {
  const box = child(parent, type);
  if (!box) throw new Mp4Error(`No ${type} box`);
  return box;
}

function timescaleOf(mdhd: Uint8Array): number {
  const v = view(mdhd);
  const timescale = mdhd[0] === 1 ? v.getUint32(20) : v.getUint32(12);
  if (!timescale) throw new Mp4Error('Zero timescale');
  return timescale;
}

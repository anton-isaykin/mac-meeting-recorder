// Writes AAC frames into an .m4a file: `ftyp`, `moov` (one sound track), `mdat`. Just enough of the
// format for a player, for ElevenLabs and for the worker's own reader (`worker/src/mp4.ts`).

const text = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const u8 = (...values: number[]) => Uint8Array.from(values);
const u16 = (...values: number[]) => {
  const out = new Uint8Array(values.length * 2);
  values.forEach((v, i) => new DataView(out.buffer).setUint16(i * 2, v));
  return out;
};
const u32 = (...values: number[]) => {
  const out = new Uint8Array(values.length * 4);
  values.forEach((v, i) => new DataView(out.buffer).setUint32(i * 4, v));
  return out;
};

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function box(type: string, ...contents: Uint8Array[]): Uint8Array {
  const body = join(contents);
  return join([u32(8 + body.length), text(type), body]);
}

/** A box with a version and flags (all zero unless given). */
const full = (type: string, flags: number, ...contents: Uint8Array[]) => box(type, u32(flags), ...contents);

const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
const FRAME_SAMPLES = 1024;
/** Frames per chunk: about a second. */
const CHUNK_FRAMES = 48;

export interface AacStream {
  sampleRate: number;
  channels: number;
  bitrate: number;
  /** The AudioSpecificConfig the encoder reported. */
  config: Uint8Array;
  /** The size of every frame, in the order they are in `data`. */
  sizes: number[];
  /** The frames, one after another. */
  data: BlobPart[];
}

/** The parts of an .m4a file holding these frames; hand them to `new File`. */
export function m4aParts(stream: AacStream): BlobPart[] {
  const count = stream.sizes.length;
  const duration = count * FRAME_SAMPLES;
  const chunks = Math.ceil(count / CHUNK_FRAMES);
  const lastChunk = count - (chunks - 1) * CHUNK_FRAMES;
  const ftyp = box('ftyp', text('M4A '), u32(0), text('M4A mp42isom'));

  const moov = (firstByte: number): Uint8Array => {
    const offsets: number[] = [];
    let at = firstByte;
    for (let i = 0; i < count; i++) {
      if (i % CHUNK_FRAMES === 0) offsets.push(at);
      at += stream.sizes[i];
    }
    const esds = full(
      'esds',
      0,
      // ES descriptor, decoder configuration (MPEG-4 audio, an audio stream), the AudioSpecificConfig, SL configuration.
      u8(3, 23 + stream.config.length, 0, 1, 0),
      u8(4, 15 + stream.config.length, 0x40, 0x15, 0, 0, 0),
      u32(stream.bitrate, stream.bitrate),
      u8(5, stream.config.length),
      stream.config,
      u8(6, 1, 2),
    );
    const mp4a = box('mp4a', u8(0, 0, 0, 0, 0, 0), u16(1), u32(0, 0), u16(stream.channels, 16, 0, 0), u32(stream.sampleRate * 65536), esds);
    const stsc =
      chunks > 1 && lastChunk !== CHUNK_FRAMES
        ? full('stsc', 0, u32(2, 1, CHUNK_FRAMES, 1, chunks, lastChunk, 1))
        : full('stsc', 0, u32(1, 1, chunks > 1 ? CHUNK_FRAMES : count, 1));
    const stbl = box(
      'stbl',
      full('stsd', 0, u32(1), mp4a),
      full('stts', 0, u32(1, count, FRAME_SAMPLES)),
      stsc,
      full('stsz', 0, u32(0, count, ...stream.sizes)),
      full('stco', 0, u32(offsets.length, ...offsets)),
    );
    const minf = box('minf', full('smhd', 0, u32(0)), box('dinf', full('dref', 0, u32(1), full('url ', 1))), stbl);
    const mdia = box(
      'mdia',
      full('mdhd', 0, u32(0, 0, stream.sampleRate, duration), u16(0x55c4, 0)),
      full('hdlr', 0, u32(0), text('soun'), u32(0, 0, 0), text('SoundHandler\0')),
      minf,
    );
    const trak = box('trak', full('tkhd', 7, u32(0, 0, 1, 0, duration, 0, 0), u16(0, 0, 0x100, 0), MATRIX, u32(0, 0)), mdia);
    const mvhd = full('mvhd', 0, u32(0, 0, stream.sampleRate, duration, 0x10000), u16(0x100, 0), u32(0, 0), MATRIX, u32(0, 0, 0, 0, 0, 0, 2));
    return box('moov', mvhd, trak);
  };

  // The moov box has the same size wherever the frames lie, so it is built twice: to learn its size, then for real.
  const bytes = stream.sizes.reduce((sum, size) => sum + size, 0);
  if (bytes + 8 >= 2 ** 32) throw new Error('Too long for one .m4a file');
  const first = ftyp.length + moov(0).length + 8;
  return [ftyp, moov(first), join([u32(8 + bytes), text('mdat')]), ...stream.data] as BlobPart[];
}

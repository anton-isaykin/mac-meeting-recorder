// Before a file is uploaded, everything but its AAC audio track is left out: a Voice Memos file
// carries a second, spatial audio track (`apac`, four channels, twice the size of the AAC one) and
// metadata tracks, a Zoom recording carries the video. Nothing is decoded: the new file is the old
// `ftyp`, the `moov` box without the other tracks, and the audio track's chunks one after another,
// with their new places written into the chunk offset table. The chunks are slices of the original
// file, so nothing large is held in memory.

interface Box {
  type: string;
  /** Where the box starts, header included, and where it ends. */
  start: number;
  end: number;
  /** Where its contents start. */
  body: number;
}

/** The file without anything but its AAC audio track; the file itself when there is nothing to gain or it cannot be read. */
export async function audioOnly(file: File): Promise<File> {
  try {
    return (await strip(file)) ?? file;
  } catch {
    return file;
  }
}

async function strip(file: File): Promise<File | null> {
  const top = await topLevel(file);
  const moovBox = top.find((b) => b.type === 'moov');
  if (!moovBox || moovBox.end - moovBox.start > 64 * 1024 * 1024) return null;
  const moov = new Uint8Array(await file.slice(moovBox.start, moovBox.end).arrayBuffer());
  const inner = children(moov, moovBox.body - moovBox.start, moov.length);
  const audio = inner.find((b) => b.type === 'trak' && isAac(moov, b));
  if (!audio) return null;

  const chunks = chunksOf(moov, audio);
  const audioBytes = chunks.reduce((sum, c) => sum + c.size, 0);
  const others = inner.filter((b) => b.type === 'trak' && b !== audio);
  // Nothing else in the file worth leaving out.
  if (chunks.length === 0 || (others.length === 0 && audioBytes > file.size * 0.9)) return null;

  // The moov box without the other tracks.
  const kept = inner.filter((b) => b.type !== 'trak' || b === audio);
  const size = 8 + kept.reduce((sum, b) => sum + b.end - b.start, 0);
  const lean = new Uint8Array(size);
  const leanView = new DataView(lean.buffer);
  leanView.setUint32(0, size);
  lean.set([0x6d, 0x6f, 0x6f, 0x76], 4);
  let at = 8;
  for (const b of kept) {
    lean.set(moov.subarray(b.start, b.end), at);
    at += b.end - b.start;
  }

  // The audio's chunks now lie one after another behind ftyp, moov and the mdat header.
  const ftyp = top[0]?.type === 'ftyp' ? top[0] : null;
  const head = (ftyp ? ftyp.end - ftyp.start : 0) + size + 8;
  if (head + audioBytes >= 2 ** 32) return null;
  const table = offsetTable(lean, children(lean, 8, lean.length).find((b) => b.type === 'trak')!);
  if (!table || table.count !== chunks.length) return null;
  let place = head;
  for (let i = 0; i < chunks.length; i++) {
    if (table.wide) leanView.setBigUint64(table.at + i * 8, BigInt(place));
    else leanView.setUint32(table.at + i * 4, place);
    place += chunks[i].size;
  }

  const mdat = new Uint8Array(8);
  new DataView(mdat.buffer).setUint32(0, 8 + audioBytes);
  mdat.set([0x6d, 0x64, 0x61, 0x74], 4);
  const parts: BlobPart[] = [];
  if (ftyp) parts.push(file.slice(ftyp.start, ftyp.end));
  parts.push(lean, mdat);
  // Chunks that lie next to each other in the file are one slice.
  let from = chunks[0].offset;
  let to = from + chunks[0].size;
  for (const chunk of chunks.slice(1)) {
    if (chunk.offset === to) {
      to += chunk.size;
      continue;
    }
    parts.push(file.slice(from, to));
    from = chunk.offset;
    to = from + chunk.size;
  }
  parts.push(file.slice(from, to));
  if (to > file.size) return null;
  return new File(parts, file.name, { type: file.type, lastModified: file.lastModified });
}

const fourcc = (bytes: Uint8Array, at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

/** The boxes of the file, read header by header. */
async function topLevel(file: File): Promise<Box[]> {
  const boxes: Box[] = [];
  let offset = 0;
  while (offset + 8 <= file.size) {
    const head = new Uint8Array(await file.slice(offset, offset + 16).arrayBuffer());
    const view = new DataView(head.buffer);
    let size = view.getUint32(0);
    let header = 8;
    if (size === 1 && head.length >= 16) {
      size = Number(view.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - offset;
    }
    if (size < header) break;
    boxes.push({ type: fourcc(head, 4), start: offset, end: offset + size, body: offset + header });
    offset += size;
  }
  return boxes;
}

/** The boxes between two places of a buffer. */
function children(bytes: Uint8Array, from: number, to: number): Box[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    const size = view.getUint32(at);
    if (size < 8 || at + size > to) break;
    boxes.push({ type: fourcc(bytes, at + 4), start: at, end: at + size, body: at + 8 });
    at += size;
  }
  return boxes;
}

function descend(bytes: Uint8Array, box: Box, ...path: string[]): Box | null {
  let current: Box | undefined = box;
  for (const type of path) {
    current = children(bytes, current.body, current.end).find((b) => b.type === type);
    if (!current) return null;
  }
  return current;
}

/** Whether a track is sound encoded as AAC (sample entry `mp4a`). */
function isAac(moov: Uint8Array, trak: Box): boolean {
  const hdlr = descend(moov, trak, 'mdia', 'hdlr');
  const stsd = descend(moov, trak, 'mdia', 'minf', 'stbl', 'stsd');
  return !!hdlr && !!stsd && fourcc(moov, hdlr.body + 8) === 'soun' && fourcc(moov, stsd.body + 12) === 'mp4a';
}

/** Where the chunk offsets of a track are written: `stco` (32 bits each) or `co64`. */
function offsetTable(moov: Uint8Array, trak: Box): { at: number; count: number; wide: boolean } | null {
  const stbl = descend(moov, trak, 'mdia', 'minf', 'stbl');
  if (!stbl) return null;
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  const stco = descend(moov, stbl, 'stco');
  const co64 = descend(moov, stbl, 'co64');
  const box = stco ?? co64;
  return box ? { at: box.body + 8, count: view.getUint32(box.body + 4), wide: !stco } : null;
}

/** Every chunk of a track: where it lies in the file and how long it is. */
function chunksOf(moov: Uint8Array, trak: Box): { offset: number; size: number }[] {
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  const stbl = descend(moov, trak, 'mdia', 'minf', 'stbl');
  const stsz = stbl && descend(moov, stbl, 'stsz');
  const stsc = stbl && descend(moov, stbl, 'stsc');
  const table = offsetTable(moov, trak);
  if (!stsz || !stsc || !table) throw new Error('No sample table');
  const fixed = view.getUint32(stsz.body + 4);
  const samples = view.getUint32(stsz.body + 8);
  const sizeOf = (i: number) => fixed || view.getUint32(stsz.body + 12 + i * 4);
  const chunks: { offset: number; size: number }[] = [];
  for (let i = 0; i < table.count; i++) {
    const offset = table.wide ? Number(view.getBigUint64(table.at + i * 8)) : view.getUint32(table.at + i * 4);
    chunks.push({ offset, size: 0 });
  }
  const runs = view.getUint32(stsc.body + 4);
  let sample = 0;
  for (let r = 0; r < runs; r++) {
    const first = view.getUint32(stsc.body + 8 + r * 12) - 1;
    const perChunk = view.getUint32(stsc.body + 12 + r * 12);
    const next = r + 1 < runs ? view.getUint32(stsc.body + 8 + (r + 1) * 12) - 1 : chunks.length;
    for (let chunk = first; chunk < next && chunk < chunks.length; chunk++) {
      for (let k = 0; k < perChunk && sample < samples; k++) chunks[chunk].size += sizeOf(sample++);
    }
  }
  if (sample !== samples) throw new Error('The sample tables disagree');
  return chunks;
}

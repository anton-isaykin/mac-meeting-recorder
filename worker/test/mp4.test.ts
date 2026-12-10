import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Mp4Error, adtsHeader, frameSeconds, framesInSpans, readAacTrack, readAdts, silenceFrames } from '../src/mp4.ts';

// 2 seconds of speech, encoded by macOS like the app's recordings: AAC LC, 48 kHz, stereo.
const file = new Uint8Array(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'short.m4a')));
const reads: [number, number][] = [];
const read = async (offset: number, length: number) => {
  reads.push([offset, length]);
  return file.subarray(offset, offset + length);
};

test('reads the AAC track of an .m4a', async () => {
  const track = await readAacTrack(read, file.byteLength);
  assert.equal(track.objectType, 2);
  assert.equal(track.sampleRate, 48000);
  assert.equal(track.channels, 2);
  assert.equal(track.sizes.length, 98);
  assert.equal(track.times[98], (98 * 1024) / 48000);
  // Every frame lies inside the file.
  for (let i = 0; i < 98; i++) assert.ok(track.offsets[i] + track.sizes[i] <= file.byteLength);
});

test('picks the frames inside the spans', async () => {
  const track = await readAacTrack(read, file.byteLength);
  const frames = framesInSpans(track, [
    [0.5, 1],
    [1.5, 1.7],
  ]);
  const frame = 1024 / 48000;
  assert.ok(Math.abs(frameSeconds(track, frames) - 0.7) < 2 * frame);
  assert.deepEqual(frames, [...frames].sort((a, b) => a - b));
  assert.equal(new Set(frames).size, frames.length);
});

test('copies frames into an ADTS stream, reading frames that lie close together at once', async () => {
  const track = await readAacTrack(read, file.byteLength);
  const frames = [...framesInSpans(track, [[0, 0.5]]), ...framesInSpans(track, [[1, 1.5]])];
  reads.length = 0;
  const adts = await readAdts(read, track, frames);
  // Half a second apart in a small file: one read covers both stretches.
  assert.equal(reads.length, 1);
  // Walk the stream frame by frame: every header has the sync word and the right length.
  let at = 0;
  let count = 0;
  while (at < adts.length) {
    assert.equal(adts[at], 0xff);
    assert.equal(adts[at + 1] & 0xf6, 0xf0);
    const length = ((adts[at + 3] & 0x03) << 11) | (adts[at + 4] << 3) | (adts[at + 5] >> 5);
    assert.equal(length, 7 + track.sizes[frames[count]]);
    at += length;
    count++;
  }
  assert.equal(count, frames.length);
  assert.equal(at, adts.length);
});

test('pads a sample with silent frames', async () => {
  const track = await readAacTrack(read, file.byteLength);
  const frames = framesInSpans(track, [[0, 1]]);
  const silence = silenceFrames(track, 2)!;
  assert.equal(silence, Math.ceil((2 * 48000) / 1024));
  const adts = await readAdts(read, track, frames, silence);
  let at = 0;
  let count = 0;
  let last: Uint8Array = new Uint8Array();
  while (at < adts.length) {
    const length = ((adts[at + 3] & 0x03) << 11) | (adts[at + 4] << 3) | (adts[at + 5] >> 5);
    last = adts.subarray(at + 7, at + length);
    at += length;
    count++;
  }
  assert.equal(count, frames.length + silence);
  assert.deepEqual([...last], [0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]); // a stereo silent frame
  assert.equal(silenceFrames({ ...track, channels: 6 }, 2), null);
});

test('ADTS header fields', () => {
  // AAC LC, 48 kHz (index 3), stereo, 100-byte frame.
  assert.deepEqual([...adtsHeader({ objectType: 2, sampleRate: 48000, channels: 2 }, 100)], [0xff, 0xf1, 0x4c, 0x80, 0x0d, 0x7f, 0xfc]);
});

test('refuses a file without a moov box', async () => {
  const junk = new Uint8Array(64);
  new DataView(junk.buffer).setUint32(0, 64);
  junk.set([0x6d, 0x64, 0x61, 0x74], 4); // a lone mdat
  await assert.rejects(readAacTrack(async (o, l) => junk.subarray(o, o + l), junk.byteLength), Mp4Error);
});

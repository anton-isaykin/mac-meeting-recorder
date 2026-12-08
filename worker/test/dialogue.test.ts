import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildUtterances,
  formatDialogue,
  formatTimestamp,
  isAnonymousLabel,
  pickMe,
  relabel,
  sampleSpans,
  speakerStats,
} from '../src/dialogue.ts';
import type { Levels, SttWord } from '../src/dialogue.ts';

const w = (text: string, start: number, end: number, speaker: string): SttWord => ({
  text,
  start,
  end,
  type: 'word',
  speaker_id: speaker,
});
const sp = (start: number): SttWord => ({ text: ' ', start, end: start, type: 'spacing', speaker_id: null });

/** Levels for `seconds` of audio: mic loud during `micSpans`, system loud during `systemSpans`. */
function levels(seconds: number, micSpans: [number, number][], systemSpans: [number, number][]): Levels {
  const n = seconds * 10;
  const inside = (i: number, spans: [number, number][]) => spans.some(([a, b]) => i / 10 >= a && i / 10 < b);
  return {
    windowMs: 100,
    mic: Array.from({ length: n }, (_, i) => (inside(i, micSpans) ? -22 : -70)),
    // Some echo of the remote voice leaks into the mic in real calls; the system channel stays louder.
    system: Array.from({ length: n }, (_, i) => (inside(i, systemSpans) ? -18 : -100)),
  };
}

test('consecutive words of one voice form one utterance', () => {
  const words = [w('Hi', 0, 0.4, 'speaker_0'), sp(0.4), w('there.', 0.5, 0.9, 'speaker_0'), sp(0.9), w('Hello!', 1.2, 1.6, 'speaker_1')];
  assert.deepEqual(buildUtterances(words), [
    { label: 'speaker_0', start: 0, end: 0.9, text: 'Hi there.' },
    { label: 'speaker_1', start: 1.2, end: 1.6, text: 'Hello!' },
  ]);
});

test('audio events without a speaker stay with the current voice', () => {
  const words: SttWord[] = [
    w('Funny', 0, 0.5, 'speaker_0'),
    sp(0.5),
    { text: '(laughter)', start: 0.6, end: 1.2, type: 'audio_event', speaker_id: null },
  ];
  assert.equal(buildUtterances(words)[0].text, 'Funny (laughter)');
});

test('the voice on the microphone channel is me, in a group call', () => {
  const words = [
    w('Hello', 0, 2, 'speaker_1'), // me: mic only
    w('Hi', 2, 4, 'speaker_0'), // remote: system only
    w('Hey', 4, 6, 'speaker_2'), // another remote
    w('So', 6, 8, 'speaker_1'),
  ];
  const stats = speakerStats(words, levels(8, [[0, 2], [6, 8]], [[2, 6]]));
  assert.equal(pickMe(stats), 'speaker_1');
  assert.equal(stats.find((s) => s.label === 'speaker_1')?.micShare, 1);
  assert.equal(stats.find((s) => s.label === 'speaker_0')?.micShare, 0);
});

test('nobody is me without levels or without a clear microphone voice', () => {
  const words = [w('Hello', 0, 2, 'speaker_0'), w('Hi', 2, 4, 'speaker_1')];
  assert.equal(pickMe(speakerStats(words, null)), null);
  // Both voices only on system audio (e.g. a recording of a webinar).
  assert.equal(pickMe(speakerStats(words, levels(4, [], [[0, 4]]))), null);
});

test('a voice heard on both channels at once is not decided either way', () => {
  const stats = speakerStats([w('Talk', 0, 2, 'speaker_0')], levels(2, [[0, 2]], [[0, 2]]));
  assert.equal(stats[0].micShare, null);
});

test('timestamps and dialogue lines', () => {
  assert.equal(formatTimestamp(65.9), '01:05');
  assert.equal(formatTimestamp(3725), '1:02:05');
  const text = formatDialogue(
    [
      { label: 'speaker_0', start: 3, end: 4, text: 'Hi' },
      { label: 'speaker_1', start: 4, end: 5, text: 'Hello' },
    ],
    new Map([['speaker_0', 'Maria']]),
  );
  assert.equal(text, 'Maria: Hi\nspeaker_1: Hello');
});

test('voices the speaker library did not recognize are speaker_N', () => {
  assert.equal(isAnonymousLabel('speaker_0'), true);
  assert.equal(isAnonymousLabel('speaker_12'), true);
  assert.equal(isAnonymousLabel('person-3'), false);
  assert.equal(isAnonymousLabel('anton'), false);
});

test('a voice sample keeps only the stretches where the voice speaks alone', () => {
  const words = [
    w('One', 0, 1, 'speaker_1'),
    w('two', 1.2, 2, 'speaker_1'),
    w('Other', 2.1, 3, 'speaker_0'),
    w('three', 3.05, 4, 'speaker_1'),
    w('four', 6, 7, 'speaker_1'), // after a pause of 2 s: a separate piece
    w('x', 9, 9.2, 'speaker_1'), // too short alone
  ];
  assert.deepEqual(sampleSpans(words, 'speaker_1', 60), [
    [0, 2.1], // padded at the end, but only up to where the other voice starts
    [3, 4.15], // padded at the start, but not into the other voice
    [5.85, 7.15],
  ]);
});

test('a voice sample takes the longest stretches first, up to the limit', () => {
  const words = [w('a', 0, 1, 'speaker_0'), w('b', 5, 9, 'speaker_0'), w('c', 20, 22, 'speaker_0')];
  const spans = sampleSpans(words, 'speaker_0', 5);
  assert.deepEqual(
    spans.map(([a, b]) => [a, Math.round(b * 100) / 100]),
    [
      [4.85, 9.15],
      [19.85, 20.55],
    ],
  );
});

test('relabeling makes the transcript look as if the library had recognized the voice', () => {
  const stt = { words: [w('Hi', 0, 1, 'speaker_2'), w('Yo', 1, 2, 'speaker_0'), sp(2)] };
  const out = relabel(stt, 'speaker_2', 'person-7');
  assert.deepEqual(
    out.words.map((x) => x.speaker_id),
    ['person-7', 'speaker_0', null],
  );
  assert.equal(stt.words[0].speaker_id, 'speaker_2'); // the original is untouched
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildUtterances, formatDialogue, formatTimestamp, pickMe, speakerStats } from '../src/dialogue.ts';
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
    [{ label: 'speaker_0', start: 3, end: 4, text: 'Hi' }],
    new Map([['speaker_0', 'Maria']]),
  );
  assert.equal(text, '[00:03] Maria: Hi');
});

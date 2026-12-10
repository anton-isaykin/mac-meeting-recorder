import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildUtterances,
  formatDialogue,
  formatTimestamp,
  isAnonymousLabel,
  joinPieces,
  planPieces,
  quietestMoment,
  fromStoredWords,
  pickMe,
  sampleSeconds,
  sampleSpans,
  speakerStats,
  toStoredWords,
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

test('sound events are not part of the dialogue', () => {
  const words: SttWord[] = [
    w('Funny', 0, 0.5, 'speaker_0'),
    sp(0.5),
    { text: '(laughter)', start: 0.6, end: 1.2, type: 'audio_event', speaker_id: null },
    sp(1.2),
    w('indeed.', 1.3, 1.8, 'speaker_0'),
    sp(1.8),
    { text: '(typing)', start: 2, end: 3, type: 'audio_event', speaker_id: 'speaker_1' },
  ];
  assert.deepEqual(buildUtterances(words), [{ label: 'speaker_0', start: 0, end: 1.8, text: 'Funny indeed.' }]);
});

test('the kept words give back the same dialogue, sound events and timings', () => {
  const words: SttWord[] = [
    w('Hi', 3.04, 3.4, 'speaker_0'),
    sp(3.4),
    w('there.', 3.5, 4, 'speaker_0'),
    sp(4),
    { text: '(laughter)', start: 4.1, end: 4.2, type: 'audio_event', speaker_id: null },
    sp(4.2),
    w('Hello', 4.26, 5, 'voi_1xagMG9f3J'),
  ];
  const kept = toStoredWords(words);
  assert.deepEqual(kept, [
    ['speaker_0', 3.04, 3.4, 'Hi '],
    ['speaker_0', 3.5, 4, 'there. '],
    [null, 4.1, 4.2, '(laughter)'],
    ['voi_1xagMG9f3J', 4.26, 5, 'Hello'],
  ]);
  const back = fromStoredWords(JSON.parse(JSON.stringify(kept)));
  assert.deepEqual(buildUtterances(back), [
    { label: 'speaker_0', start: 3.04, end: 4, text: 'Hi there.' },
    { label: 'voi_1xagMG9f3J', start: 4.26, end: 5, text: 'Hello' },
  ]);
  assert.deepEqual(sampleSpans(back, 'speaker_0', 55), sampleSpans(words, 'speaker_0', 55));
  assert.deepEqual(fromStoredWords('not words'), []);
  assert.deepEqual(fromStoredWords([['speaker_0', '3', 4, 'Hi'], 5]), []);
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
  // Both voices only on the microphone (people in a room, nothing in system audio).
  assert.equal(pickMe(speakerStats(words, levels(4, [[0, 4]], []))), null);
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

/** Steady speech of one voice from `from` to `to`: a 0.4-second word every half second. */
function speech(label: string, from: number, to: number): SttWord[] {
  const out: SttWord[] = [];
  for (let t = from; t + 0.4 <= to + 1e-9; t += 0.5) out.push(w('word', t, t + 0.4, label));
  return out;
}
const lengthOf = (spans: [number, number][]) => spans.reduce((sum, [a, b]) => sum + b - a, 0);

test('a voice sample is one piece from the middle of the longest monologue', () => {
  const words = [
    ...speech('speaker_0', 0, 10),
    ...speech('speaker_1', 10, 12), // a short remark in a discussion
    ...speech('speaker_0', 12, 14),
    ...speech('speaker_1', 14, 314), // five minutes without interruption
    ...speech('speaker_0', 314, 320),
  ];
  const spans = sampleSpans(words, 'speaker_1', 55);
  assert.equal(spans.length, 1);
  const [[start, end]] = spans;
  assert.ok(end - start <= 55 && end - start > 54, `${start}-${end}`);
  assert.ok(Math.abs((start + end) / 2 - 164) < 2, `centered near the middle: ${start}-${end}`);
});

test('a voice sample keeps a guard second away from other voices', () => {
  const words = [...speech('speaker_0', 0, 5), ...speech('speaker_1', 5, 35), ...speech('speaker_0', 35, 40)];
  const [[start, end]] = sampleSpans(words, 'speaker_1', 55);
  assert.ok(start >= 5.85 && end <= 34.15, `${start}-${end}`);
});

test('a voice sample avoids a monologue with the other channel heard over it', () => {
  // A remote voice (system channel). During its first, longer monologue you type and talk (mic loud).
  const words = [
    ...speech('speaker_1', 0, 60),
    ...speech('speaker_0', 60, 100),
    ...speech('speaker_1', 100, 140),
    ...speech('speaker_0', 140, 150),
  ];
  const remote: [number, number][] = [[0, 60], [100, 140]];
  const spans = sampleSpans(words, 'speaker_1', 55, levels(150, [[0, 60], [60, 100], [140, 150]], remote));
  assert.equal(spans.length, 1);
  assert.ok(spans[0][0] > 100 && spans[0][1] < 140, `${spans[0]}`);
});

test('a voice that never talks long gets one of its short pieces, not several put together', () => {
  const words: SttWord[] = [];
  for (let t = 0; t < 200; t += 5) words.push(...speech('speaker_0', t, t + 2), ...speech('speaker_1', t + 2, t + 5));
  const spans = sampleSpans(words, 'speaker_0', 55);
  assert.equal(spans.length, 1);
  const [[a, b]] = spans;
  assert.ok(Math.floor(a / 5) === Math.floor(b / 5) && b % 5 <= 2.0001, `${a}-${b} stays in the voice's own turn`);
  assert.ok(sampleSeconds(words, 'speaker_0', 55) <= 2.0001);
});

test('a long pause inside a monologue ends the piece: somebody unheard by the transcript may talk in it', () => {
  // 12 s of speech, 3 s of nothing, 20 s of speech: the sample is the longer part, without the pause.
  const words = [...speech('speaker_0', 0, 12), ...speech('speaker_0', 15, 35)];
  const [[a, b]] = sampleSpans(words, 'speaker_0', 55);
  assert.ok(a >= 14.8 && b <= 35.2 && b - a > 19, `${a}-${b}`);
});

test('a voice with only one short remark still has a sample', () => {
  const words = [...speech('speaker_0', 0, 10), w('Yes', 10, 10.5, 'speaker_1'), ...speech('speaker_0', 10.6, 20)];
  assert.deepEqual(sampleSpans(words, 'speaker_1', 55), [[9.9, 10.6]]);
  assert.deepEqual(sampleSpans(words, 'speaker_9', 55), []);
});

test('a sound event interrupts a monologue', () => {
  const words: SttWord[] = [
    ...speech('speaker_0', 0, 30),
    { text: '(music)', start: 30, end: 31, type: 'audio_event', speaker_id: null },
    ...speech('speaker_0', 31, 40),
  ];
  const [[start, end]] = sampleSpans(words, 'speaker_0', 55);
  assert.ok(start >= 0 && end <= 29.2, `${start}-${end}`);
});


test('a long recording is cut at the quietest moment near every 90 minutes', () => {
  // One value per second: loud everywhere, quiet for 3 s at 88:20 and at 3:02:00.
  const loudness = new Array(5 * 3600).fill(-20);
  for (const at of [88 * 60 + 20, 182 * 60]) for (let i = 0; i < 3; i++) loudness[at + i] = -80;
  const quietest = (from: number, to: number) => quietestMoment(loudness, 1, from, to);
  assert.deepEqual(planPieces(60 * 60, quietest), [[0, 3600]]);
  // Up to 95 minutes still goes in one piece.
  assert.deepEqual(planPieces(95 * 60, quietest), [[0, 5700]]);
  const pieces = planPieces(5 * 3600, quietest);
  assert.equal(pieces.length, 4);
  assert.ok(Math.abs(pieces[0][1] - (88 * 60 + 21.5)) <= 1.5);
  // The second cut is looked for 85 to 95 minutes after the first one.
  assert.ok(Math.abs(pieces[1][1] - (182 * 60 + 1.5)) <= 1.5);
  for (let i = 1; i < pieces.length; i++) assert.equal(pieces[i][0], pieces[i - 1][1]);
  assert.equal(pieces[3][1], 5 * 3600);
  for (const [from, to] of pieces) assert.ok(to - from <= 95 * 60 + 1);
  // Denser audio is cut into shorter pieces.
  const shorter = planPieces(5 * 3600, quietest, 3600);
  assert.ok(shorter.length >= 5 && shorter.length <= 6);
  assert.equal(shorter[shorter.length - 1][1], 5 * 3600);
  for (const [from, to] of shorter) assert.ok(to - from <= 65 * 60 + 1);
});

test('the transcripts of pieces join into one: times shifted, unknown voices numbered apart', () => {
  const joined = joinPieces([
    { start: 0, stt: { language_code: 'en', audio_duration_secs: 100, words: [w('Hi', 1, 2, 'speaker_0'), w('there', 3, 4, 'voi_anna')] } },
    { start: 100, stt: { language_code: 'en', audio_duration_secs: 50, words: [w('Yes', 1, 2, 'speaker_0'), w('no', 3, 4, 'speaker_1'), w('ok', 5, 6, 'voi_anna')] } },
  ]);
  const spoken = joined.words.filter((x) => x.type === 'word');
  assert.deepEqual(spoken.map((x) => [x.text, x.start, x.speaker_id]), [
    ['Hi', 1, 'speaker_0'],
    ['there', 3, 'voi_anna'],
    ['Yes', 101, 'speaker_1'],
    ['no', 103, 'speaker_2'],
    ['ok', 105, 'voi_anna'],
  ]);
  assert.equal(joined.audio_duration_secs, 150);
  assert.equal(joined.words.filter((x) => x.type === 'spacing').length, 1);
});

test('pieces of 4 s and more are joined, longest first, until there are 10 s; shorter ones never', () => {
  // speaker_0 speaks 6 s, 3 s, 5 s and 4.5 s, with speaker_1 in between.
  const say = (label: string, from: number, to: number): SttWord[] => {
    const out: SttWord[] = [];
    for (let t = from; t < to - 1e-9; t += 0.5) out.push({ type: 'word', speaker_id: label, start: t, end: t + 0.4, text: 'w' });
    return out;
  };
  const words = [
    ...say('speaker_0', 0, 6),
    ...say('speaker_1', 8, 10),
    ...say('speaker_0', 12, 15),
    ...say('speaker_1', 17, 19),
    ...say('speaker_0', 21, 26),
    ...say('speaker_1', 28, 30),
    ...say('speaker_0', 32, 36.5),
    ...say('speaker_1', 38, 40),
    ...say('speaker_2', 50, 53),
  ];
  const spans = sampleSpans(words, 'speaker_0', 55);
  assert.equal(spans.length, 2);
  assert.ok(spans[0][0] < 1 && spans[0][1] > 5 && spans[1][0] >= 20.5 && spans[1][1] <= 26.2, JSON.stringify(spans));
  // A voice whose longest piece is under 4 s stays one piece.
  assert.equal(sampleSpans(words, 'speaker_1', 55).length, 1);
  assert.equal(sampleSpans(words, 'speaker_2', 55).length, 1);
});

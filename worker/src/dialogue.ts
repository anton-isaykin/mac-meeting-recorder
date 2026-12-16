// Pure functions that turn an ElevenLabs transcript into a dialogue. No I/O here, so they can be
// unit-tested with `node --test`.

export interface SttWord {
  text: string;
  start?: number | null;
  end?: number | null;
  type: 'word' | 'spacing' | 'audio_event';
  speaker_id?: string | null;
}

export interface SttResponse {
  language_code?: string;
  language_probability?: number;
  text?: string;
  words: SttWord[];
  transcription_id?: string | null;
  audio_duration_secs?: number | null;
}

/** Loudness of both channels of the recording, in dBFS per window, computed by the macOS app. */
export interface Levels {
  windowMs: number;
  /** Left channel: the microphone, i.e. you. */
  mic: number[];
  /** Right channel: system audio, i.e. everyone else in the call. */
  system: number[];
}

export interface Utterance {
  label: string;
  start: number;
  end: number;
  text: string;
}

export interface SpeakerStats {
  label: string;
  words: number;
  seconds: number;
  /** Windows of this voice's speech where the microphone was clearly louder than system audio. */
  micWindows: number;
  /** Windows where system audio was clearly louder than the microphone. */
  systemWindows: number;
  /** micWindows / (micWindows + systemWindows), or null without levels or a clear signal. */
  micShare: number | null;
}

/** A channel counts as dominant when it is this much louder than the other one. */
export const DOMINANCE_DB = 10;
/** Quieter than this is background noise, not speech. */
export const SPEECH_FLOOR_DB = -60;
/** A voice is on the microphone (you) when at least this share of its speech is mic-dominant... */
export const ME_MIN_SHARE = 0.7;
/** ...and it has at least this many mic-dominant windows. */
export const ME_MIN_WINDOWS = 10;

/**
 * Groups consecutive words of one voice into utterances. Sound events ("(laughs)", "(typing)") are
 * left out: they are not speech.
 */
export function buildUtterances(words: SttWord[]): Utterance[] {
  const out: Utterance[] = [];
  let current: Utterance | null = null;
  for (const word of words) {
    if (word.type !== 'word') {
      if (current && word.type === 'spacing') current.text += word.text;
      continue;
    }
    const label: string = word.speaker_id ?? current?.label ?? 'unknown';
    const start: number = word.start ?? current?.end ?? 0;
    const end = Math.max(word.end ?? start, start);
    if (current && current.label === label) {
      current.text += word.text;
      current.end = Math.max(current.end, end);
    } else {
      if (current) out.push(current);
      current = { label, start, end, text: word.text };
    }
  }
  if (current) out.push(current);
  return out
    .map((u) => ({ ...u, text: u.text.replace(/\s+/g, ' ').trim() }))
    .filter((u) => u.text.length > 0);
}

/** Per-voice word counts and how much of each voice's speech was on the microphone channel. */
export function speakerStats(words: SttWord[], levels?: Levels | null): SpeakerStats[] {
  const stats = new Map<string, SpeakerStats>();
  const windows = levels ? Math.min(levels.mic.length, levels.system.length) : 0;
  for (const word of words) {
    if (word.type !== 'word' || !word.speaker_id) continue;
    let s = stats.get(word.speaker_id);
    if (!s) {
      s = { label: word.speaker_id, words: 0, seconds: 0, micWindows: 0, systemWindows: 0, micShare: null };
      stats.set(word.speaker_id, s);
    }
    s.words += 1;
    if (word.start == null || word.end == null || word.end <= word.start) continue;
    s.seconds += word.end - word.start;
    if (!levels || windows === 0) continue;
    const first = Math.max(0, Math.floor((word.start * 1000) / levels.windowMs));
    const last = Math.min(windows - 1, Math.ceil((word.end * 1000) / levels.windowMs) - 1);
    for (let i = first; i <= last; i++) {
      const mic = levels.mic[i];
      const system = levels.system[i];
      if (mic - system >= DOMINANCE_DB && mic >= SPEECH_FLOOR_DB) s.micWindows += 1;
      else if (system - mic >= DOMINANCE_DB && system >= SPEECH_FLOOR_DB) s.systemWindows += 1;
    }
  }
  for (const s of stats.values()) {
    const decided = s.micWindows + s.systemWindows;
    s.micShare = levels && decided > 0 ? s.micWindows / decided : null;
    s.seconds = Math.round(s.seconds * 10) / 10;
  }
  return [...stats.values()];
}

/**
 * The voice that is you: call apps never play your own voice back, so your speech is loud on the
 * microphone channel and absent from system audio. Returns null when no voice clearly qualifies,
 * and when nobody was heard in system audio: a conversation in a room recorded by hand has every
 * voice on the microphone, and the one that talks most is not necessarily you.
 */
export function pickMe(stats: SpeakerStats[]): string | null {
  if (!stats.some((s) => s.systemWindows >= ME_MIN_WINDOWS)) return null;
  let best: SpeakerStats | null = null;
  for (const s of stats) {
    if (s.micShare === null || s.micShare < ME_MIN_SHARE || s.micWindows < ME_MIN_WINDOWS) continue;
    if (!best || s.micWindows > best.micWindows) best = s;
  }
  return best?.label ?? null;
}

/**
 * ElevenLabs labels voices it did not find in the speaker library `speaker_0`, `speaker_1`, ...;
 * a voice it recognized carries the speaker id it was registered with.
 */
export const isAnonymousLabel = (label: string): boolean => /^speaker_\d+$/.test(label);

/**
 * A voice whose longest uninterrupted piece is shorter than this is not registered in the speaker
 * library and not offered for naming. Such a "voice" is usually not a person: ElevenLabs files the
 * short remarks of a quick exchange, said by several people, under a label of their own.
 */
export const SAMPLE_MIN_SPEECH_SECONDS = 4;
/** A sample with this much of the voice needs no more pieces: what the speaker library asks for. */
export const SAMPLE_ENOUGH_SECONDS = 10;
/**
 * A sample is at most this long. The speaker library takes up to a minute, but a voice is known
 * from far less, and every second more is another chance of a cough or somebody else in it.
 */
export const SAMPLE_MAX_SECONDS = 30;
/** Seconds of the voice's words a sample aims at; speech beyond that counts for little. */
const SAMPLE_TARGET_SPEECH_SECONDS = 15;
const SAMPLE_EXTRA_SPEECH_WEIGHT = 0.1;
/** The window lengths tried from every word of a stretch. */
const SAMPLE_WINDOW_SECONDS = [12, 20, SAMPLE_MAX_SECONDS];
/** One stretch gives at most this many samples to choose from, a voice this many in all. */
const SAMPLES_PER_STRETCH = 3;
const SAMPLES_PER_VOICE = 8;
/**
 * A pause longer than this ends a piece: somebody the transcript has no words for (an "mm-hmm",
 * which we ask ElevenLabs to leave out) may be talking in it.
 */
const SAMPLE_MAX_PAUSE_SECONDS = 1;
/**
 * Speech this close to another voice or a sound event is left out: at a change of turns voices
 * overlap and the transcript's boundaries are least exact. A short turn keeps its middle half, and
 * a single word is taken whole.
 */
const SAMPLE_GUARD_SECONDS = 1;
const SAMPLE_PADDING_SECONDS = 0.15;
/**
 * The other channel is heard over a voice when it is this much louder than it usually is while the
 * voice speaks (its noise, or the echo of the voice from the loudspeakers), on its own and next to
 * the voice...
 */
const SAMPLE_HEARD_ABOVE_USUAL_DB = 10;
/** ...and not this far below the voice itself, where nobody would hear it. */
const SAMPLE_HEARD_BELOW_VOICE_DB = 30;
/**
 * A second with the other channel heard (you saying "mm-hmm", typing) costs this many seconds of
 * speech: a shorter sample without it is the better one.
 */
const SAMPLE_FOREIGN_WEIGHT = 20;
/** Sound on the voice's own channel between its words is this close to the voice's loudness. */
const SAMPLE_SOUND_BELOW_VOICE_DB = 15;
/** Only pauses this long are listened to, this far from the words around them: word timings are not exact. */
const SAMPLE_GAP_MIN_SECONDS = 0.5;
const SAMPLE_GAP_MARGIN_SECONDS = 0.15;
/** A second of such sound (a filler the transcript leaves out, a cough, somebody else) costs this much. */
const SAMPLE_GAP_SOUND_WEIGHT = 4;
/** A second of silence inside a sample costs this much: fluent speech is the better sample. */
const SAMPLE_PAUSE_WEIGHT = 0.2;
/** A piece with more dirt than this (in seconds of speech it costs) is not joined to another one. */
const SAMPLE_JOIN_MAX_DIRT = 1;
/** Windows this close to the best score are as good; the one nearest the middle of the monologue wins. */
const SAMPLE_SCORE_TOLERANCE = 0.05;

/** A stretch where one voice speaks with no other voice, sound event or long pause in between. */
interface SoloTurn {
  words: [number, number][];
  /** When the sound before this stretch ended (another voice, or the voice's own word before a pause); -Infinity at the start of the recording. */
  after: number;
  /** When the sound after it starts; Infinity at the end of the recording. */
  before: number;
  /** How far from each end the sample keeps away: from another voice, not from a pause. */
  guardAfter: number;
  guardBefore: number;
}

interface SamplePiece {
  start: number;
  end: number;
  /** Seconds covered by the voice's words. */
  speech: number;
  /** What the piece has that a sample should not, in the seconds of speech it costs. */
  dirt: number;
  /** What the speech is worth as a sample, minus the dirt. */
  score: number;
}

/** What the channel levels say about one voice; says nothing without levels or for a voice on both channels. */
interface Hearing {
  /** Whether a word at [start, end] sounds on the voice's own channel, not on the other one. */
  own(start: number, end: number): boolean;
  /** Seconds of [start, end] in which the other channel is heard. */
  foreign(start: number, end: number): number;
  /** Seconds of [start, end] with sound on the voice's own channel. */
  sound(start: number, end: number): number;
}

const DEAF: Hearing = { own: () => true, foreign: () => 0, sound: () => 0 };

/**
 * The samples of one voice to choose from, best first: each is the audio that can go to the speaker
 * library and that the interface plays for an unknown voice. A sample is one uninterrupted piece of
 * up to `SAMPLE_MAX_SECONDS`, or a few shorter ones for a voice that never talks long; a voice that
 * never speaks alone has none. Short pieces from many places put together are how several people
 * end up in one "voice", and a long piece is not better than a clean one.
 *
 * 1. The voice's solo stretches: its words with no other voice, sound event or pause longer than
 *    `SAMPLE_MAX_PAUSE_SECONDS` in between. With channel levels, a word that sounds on the other
 *    channel (yours filed under a remote voice, or the reverse) counts as another voice.
 * 2. In each stretch, a guard second next to another voice is skipped (less in a short turn), and
 *    windows of several lengths that start and end on a word are scored: the seconds of speech, up
 *    to `SAMPLE_TARGET_SPEECH_SECONDS` (more adds little), minus the dirt. Dirt is, with channel
 *    levels, the moments the other channel is heard (you saying "mm-hmm" under a remote voice) and
 *    sound in the pauses between the voice's words (a cough, a filler, somebody the transcript has
 *    no words for); and always the pauses themselves, a little. Among windows nearly as good as the
 *    best, the one nearest the middle of the stretch is taken. A long stretch gives a few windows
 *    that do not overlap.
 * 3. Every piece of at least `SAMPLE_MIN_SPEECH_SECONDS` is a sample, the best first. When the best
 *    one is shorter than `SAMPLE_ENOUGH_SECONDS`, the first sample is that piece with the next best
 *    clean ones added until there is enough, but never a piece under the minimum: it is too little
 *    to be sure whose voice it is. A voice with no piece of the minimum has its best piece alone.
 */
export function voiceSamples(words: SttWord[], label: string, levels: Levels | null = null): [number, number][][] {
  const hearing = hearingOf(words, label, levels);
  const pieces: SamplePiece[] = [];
  for (const turn of soloTurns(words, label, hearing)) {
    const guarded = bestWindows(turn, true, hearing);
    pieces.push(...(guarded.length > 0 ? guarded : bestWindows(turn, false, hearing)));
  }
  if (pieces.length === 0) return [];
  // Equally good pieces stay in the order they were found in: of one stretch, the middle one first.
  pieces.sort((x, y) => y.score - x.score);
  const seconds = (piece: SamplePiece) => piece.end - piece.start;
  const span = (piece: SamplePiece): [number, number] => [piece.start, piece.end];
  const samples: [number, number][][] = [];
  const best = pieces[0];
  if (seconds(best) < SAMPLE_MIN_SPEECH_SECONDS) {
    // Nothing long enough to tell whose voice it is: the one piece is all there is to hear.
    return [[span(best)]];
  }
  const usable = pieces.filter((piece) => seconds(piece) >= SAMPLE_MIN_SPEECH_SECONDS);
  if (seconds(best) < SAMPLE_ENOUGH_SECONDS) {
    const taken = [best];
    let total = seconds(best);
    for (const piece of usable) {
      if (total >= SAMPLE_ENOUGH_SECONDS) break;
      if (piece === best || piece.dirt > SAMPLE_JOIN_MAX_DIRT || total + seconds(piece) > SAMPLE_MAX_SECONDS) continue;
      taken.push(piece);
      total += seconds(piece);
    }
    if (taken.length > 1) samples.push(taken.sort((x, y) => x.start - y.start).map(span));
  }
  for (const piece of usable) samples.push([span(piece)]);
  return samples.slice(0, SAMPLES_PER_VOICE);
}

/** The best sample of a voice (see `voiceSamples`): empty when it never speaks alone. */
export function sampleSpans(words: SttWord[], label: string, levels: Levels | null = null): [number, number][] {
  return voiceSamples(words, label, levels)[0] ?? [];
}

/** How long the voice's best sample is, in seconds: 0 when it never speaks alone. */
export function sampleSeconds(words: SttWord[], label: string, levels: Levels | null = null): number {
  return sampleSpans(words, label, levels).reduce((sum, [start, end]) => sum + end - start, 0);
}

function soloTurns(words: SttWord[], label: string, hearing: Hearing): SoloTurn[] {
  // The voice's turns: its words between two other voices (or sound events).
  const turns: { words: [number, number][]; after: number; before: number }[] = [];
  let current: (typeof turns)[number] | null = null;
  let otherEnd = -Infinity;
  for (const word of words) {
    if (word.type === 'spacing' || word.start == null || word.end == null) continue;
    const end = Math.max(word.end, word.start);
    if (word.type === 'word' && word.speaker_id === label && hearing.own(word.start, end)) {
      if (!current) {
        current = { words: [], after: otherEnd, before: Infinity };
        turns.push(current);
      }
      current.words.push([word.start, end]);
    } else if (word.type === 'audio_event' || word.speaker_id) {
      if (current) current.before = word.start;
      current = null;
      otherEnd = Math.max(otherEnd, end);
    }
  }
  // Each turn, split at its long pauses.
  const out: SoloTurn[] = [];
  for (const turn of turns) {
    const span = turn.words[turn.words.length - 1][1] - turn.words[0][0];
    const guard = Math.min(SAMPLE_GUARD_SECONDS, span / 4);
    let from = 0;
    for (let i = 1; i <= turn.words.length; i++) {
      if (i < turn.words.length && turn.words[i][0] - turn.words[i - 1][1] <= SAMPLE_MAX_PAUSE_SECONDS) continue;
      out.push({
        words: turn.words.slice(from, i),
        after: from === 0 ? turn.after : turn.words[from - 1][1],
        before: i === turn.words.length ? turn.before : turn.words[i][0],
        guardAfter: from === 0 ? guard : 0,
        guardBefore: i === turn.words.length ? guard : 0,
      });
      from = i;
    }
  }
  return out;
}

/**
 * What the channel levels say about a voice that is clearly on one channel: the microphone (you) or
 * system audio (everyone else). The other channel is "heard" relative to what it usually carries
 * while the voice speaks, so a noisy microphone or the echo of loudspeakers in it is not taken for
 * somebody talking.
 */
function hearingOf(words: SttWord[], label: string, levels: Levels | null): Hearing {
  if (!levels) return DEAF;
  const share = speakerStats(words, levels).find((s) => s.label === label)?.micShare ?? null;
  if (share === null || (share < ME_MIN_SHARE && share > 1 - ME_MIN_SHARE)) return DEAF;
  const [own, other] = share >= ME_MIN_SHARE ? [levels.mic, levels.system] : [levels.system, levels.mic];
  const n = Math.min(own.length, other.length);
  const step = levels.windowMs / 1000;
  const first = (t: number) => Math.min(n, Math.max(0, Math.floor(t / step)));
  const last = (t: number) => Math.min(n, Math.max(0, Math.ceil(t / step)));

  // How loud the channels usually are while the voice speaks. A quarter of the way up from the
  // quietest moment is "usual" even when somebody talks over most of the voice's speech.
  const spoken = new Uint8Array(n);
  for (const word of words) {
    if (word.type !== 'word' || word.speaker_id !== label || word.start == null || word.end == null) continue;
    for (let i = first(word.start); i < last(word.end); i++) spoken[i] = 1;
  }
  const during = (value: (i: number) => number, quantile: number) => {
    const values: number[] = [];
    for (let i = 0; i < n; i++) if (spoken[i]) values.push(value(i));
    values.sort((x, y) => x - y);
    return values.length > 0 ? values[Math.floor((values.length - 1) * quantile)] : -Infinity;
  };
  const voice = during((i) => own[i], 0.5);
  const heardFrom = Math.max(during((i) => other[i], 0.25) + SAMPLE_HEARD_ABOVE_USUAL_DB, voice - SAMPLE_HEARD_BELOW_VOICE_DB);
  // The echo of a voice from the loudspeakers follows the voice's loudness: it stays as far below it as usual.
  const heardOver = during((i) => other[i] - own[i], 0.25) + SAMPLE_HEARD_ABOVE_USUAL_DB;
  const soundFrom = voice - SAMPLE_SOUND_BELOW_VOICE_DB;

  const foreign = new Float64Array(n + 1);
  const sound = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    foreign[i + 1] = foreign[i] + (other[i] >= heardFrom && other[i] - own[i] >= heardOver ? 1 : 0);
    sound[i + 1] = sound[i] + (own[i] >= soundFrom ? 1 : 0);
  }
  const seconds = (sums: Float64Array) => (start: number, end: number) => {
    const a = first(start);
    const b = last(end);
    return b > a ? (sums[b] - sums[a]) * step : 0;
  };
  return {
    own(start, end) {
      let against = 0;
      const a = first(start);
      const b = Math.max(last(end), a + 1);
      for (let i = a; i < b && i < n; i++) {
        if (other[i] - own[i] >= DOMINANCE_DB && other[i] >= SPEECH_FLOOR_DB) against += 1;
      }
      return against * 2 <= b - a;
    },
    foreign: seconds(foreign),
    sound: seconds(sound),
  };
}

/**
 * The best windows of one stretch that do not overlap, best first, kept away from other voices when
 * `guarded`. Only the first may be shorter than `SAMPLE_MIN_SPEECH_SECONDS`.
 */
function bestWindows(turn: SoloTurn, guarded: boolean, hearing: Hearing): SamplePiece[] {
  const words = guarded ? turn.words.filter(([a, b]) => a >= turn.after + turn.guardAfter && b <= turn.before - turn.guardBefore) : turn.words;
  if (words.length === 0) return [];
  // Running sums over the words: seconds spoken, and sound heard in the pauses before each word.
  const spoken = [0];
  const gapSound = [0];
  for (let k = 0; k < words.length; k++) {
    spoken.push(spoken[k] + (words[k][1] - words[k][0]));
    const pause = k > 0 ? words[k][0] - words[k - 1][1] : 0;
    const heard = pause >= SAMPLE_GAP_MIN_SECONDS ? hearing.sound(words[k - 1][1] + SAMPLE_GAP_MARGIN_SECONDS, words[k][0] - SAMPLE_GAP_MARGIN_SECONDS) : 0;
    if (k > 0) gapSound.push(gapSound[k - 1] + heard);
  }
  const floor = Math.max(turn.after, 0);
  const windows: SamplePiece[] = [];
  const ends = SAMPLE_WINDOW_SECONDS.map(() => 0);
  for (let i = 0; i < words.length; i++) {
    let previous = -1;
    for (let l = 0; l < ends.length; l++) {
      let j = Math.max(ends[l], i);
      while (j + 1 < words.length && words[j + 1][1] - words[i][0] + 2 * SAMPLE_PADDING_SECONDS <= SAMPLE_WINDOW_SECONDS[l]) j++;
      ends[l] = j;
      if (j === previous) continue;
      previous = j;
      const start = Math.max(words[i][0] - SAMPLE_PADDING_SECONDS, floor);
      const end = Math.min(words[j][1] + SAMPLE_PADDING_SECONDS, turn.before, start + SAMPLE_MAX_SECONDS);
      const speech = spoken[j + 1] - spoken[i];
      const dirt =
        SAMPLE_FOREIGN_WEIGHT * hearing.foreign(start, end) +
        SAMPLE_GAP_SOUND_WEIGHT * (gapSound[j] - gapSound[i]) +
        SAMPLE_PAUSE_WEIGHT * Math.max(0, words[j][1] - words[i][0] - speech);
      const worth = Math.min(speech, SAMPLE_TARGET_SPEECH_SECONDS) + SAMPLE_EXTRA_SPEECH_WEIGHT * Math.max(0, speech - SAMPLE_TARGET_SPEECH_SECONDS);
      windows.push({ start, end, speech, dirt, score: worth - dirt });
    }
  }
  const best = windows.reduce((m, w) => Math.max(m, w.score), -Infinity);
  const good = best - Math.max(0.5, Math.abs(best) * SAMPLE_SCORE_TOLERANCE);
  const middle = (words[0][0] + words[words.length - 1][1]) / 2;
  const offCenter = (w: SamplePiece) => Math.abs((w.start + w.end) / 2 - middle);
  // The window nearest the middle counts as the best one of the stretch, which it nearly is.
  const taken = [{ ...windows.filter((w) => w.score >= good).reduce((x, y) => (offCenter(y) < offCenter(x) ? y : x)), score: best }];
  windows.sort((x, y) => y.score - x.score);
  for (const w of windows) {
    if (taken.length >= SAMPLES_PER_STRETCH) break;
    if (w.end - w.start < SAMPLE_MIN_SPEECH_SECONDS || taken.some((t) => w.start < t.end && t.start < w.end)) continue;
    taken.push(w);
  }
  return taken;
}

/** "1:02:03" or "02:03". */
export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * One word of a transcript as it is kept (R2, `recordings/<id>/transcript.json`): the voice's label,
 * when the word starts and ends (seconds from the beginning of the recording) and its text with the
 * spacing that follows it. A sound event ("(laughs)") has no voice: its label is null. The timings
 * are what a voice sample is cut by, and what the player seeks by.
 */
export type StoredWord = [label: string | null, start: number, end: number, text: string];

const hundredths = (seconds: number) => Math.round(seconds * 100) / 100;

/** The words of an ElevenLabs answer in the form that is kept. */
export function toStoredWords(words: SttWord[]): StoredWord[] {
  const out: StoredWord[] = [];
  // Every word of a diarized transcript names its voice; one that does not goes with the voice before it.
  let label = 'speaker_0';
  let clock = 0;
  for (const word of words) {
    if (word.type === 'spacing') {
      // The spacing goes to the last spoken word, also across a sound event in between.
      const last = out.findLast((w) => w[0] !== null);
      if (last && !/\s$/.test(last[3])) last[3] += word.text;
      continue;
    }
    const start = word.start ?? clock;
    const end = Math.max(word.end ?? start, start);
    clock = end;
    if (word.type === 'audio_event') {
      out.push([null, hundredths(start), hundredths(end), word.text]);
    } else {
      label = word.speaker_id ?? label;
      out.push([label, hundredths(start), hundredths(end), word.text]);
    }
  }
  return out;
}

/** Kept words back in the form the functions here work on; anything malformed is left out. */
export function fromStoredWords(value: unknown): SttWord[] {
  if (!Array.isArray(value)) return [];
  const out: SttWord[] = [];
  for (const w of value) {
    if (!Array.isArray(w) || typeof w[1] !== 'number' || typeof w[2] !== 'number' || typeof w[3] !== 'string') continue;
    if (w[0] === null) out.push({ type: 'audio_event', text: w[3], start: w[1], end: w[2] });
    else if (typeof w[0] === 'string') out.push({ type: 'word', text: w[3], start: w[1], end: w[2], speaker_id: w[0] });
  }
  return out;
}

/** The dialogue as plain text, one "Name: words" line per turn, and nothing else: no times, no ids. */
export function formatDialogue(utterances: Utterance[], names: Map<string, string>): string {
  return utterances.map((u) => `${names.get(u.label) ?? u.label}: ${u.text}`).join('\n');
}

/** Validates levels sent by the app; returns null when they are missing or malformed. */
export function parseLevels(value: unknown): Levels | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const isNumbers = (a: unknown): a is number[] =>
    Array.isArray(a) && a.every((x) => typeof x === 'number' && Number.isFinite(x));
  if (typeof v.windowMs !== 'number' || !(v.windowMs > 0)) return null;
  if (!isNumbers(v.mic) || !isNumbers(v.system)) return null;
  return { windowMs: v.windowMs, mic: v.mic, system: v.system };
}

/**
 * A recording longer than this is transcribed in pieces: ElevenLabs gives up on a request after
 * about two minutes, which is what some two hours of audio take it.
 */
export const PIECE_SECONDS = 90 * 60;
/** A piece ends at the quietest moment this close to `PIECE_SECONDS`, on either side. */
export const PIECE_CUT_WINDOW_SECONDS = 5 * 60;
/** The quietest moment is the middle of the quietest stretch of this length. */
const QUIET_STRETCH_SECONDS = 1;

/**
 * The middle of the quietest stretch between `from` and `to` seconds. `loudness` has one value per
 * `step` seconds from the start of the recording: decibels, or anything else that grows with sound.
 */
export function quietestMoment(loudness: ArrayLike<number>, step: number, from: number, to: number): number {
  const first = Math.max(0, Math.floor(from / step));
  const last = Math.min(loudness.length, Math.ceil(to / step));
  const width = Math.max(1, Math.round(QUIET_STRETCH_SECONDS / step));
  if (last - first <= width) return (from + to) / 2;
  let sum = 0;
  for (let i = first; i < first + width; i++) sum += loudness[i];
  let best = sum;
  let bestAt = first;
  for (let i = first + 1; i + width <= last; i++) {
    sum += loudness[i + width - 1] - loudness[i - 1];
    if (sum < best) {
      best = sum;
      bestAt = i;
    }
  }
  return (bestAt + width / 2) * step;
}

/**
 * The pieces a recording of `duration` seconds is transcribed in, as [start, end): each about
 * `pieceSeconds` long and ending where `quietest(from, to)` says, the last one taking what is left.
 * A recording that fits in one request is one piece.
 */
export function planPieces(
  duration: number,
  quietest: (from: number, to: number) => number,
  pieceSeconds = PIECE_SECONDS,
): [number, number][] {
  const pieces: [number, number][] = [];
  const window = Math.min(PIECE_CUT_WINDOW_SECONDS, pieceSeconds / 4);
  let start = 0;
  while (duration - start > pieceSeconds + window) {
    const from = start + pieceSeconds - window;
    const to = start + pieceSeconds + window;
    const cut = Math.min(to, Math.max(from, quietest(from, to)));
    pieces.push([start, cut]);
    start = cut;
  }
  pieces.push([start, duration]);
  return pieces;
}

/** No spoken word lasts this long; ElevenLabs gives one only when its answer went wrong. */
const BROKEN_WORD_SECONDS = 20;

/**
 * A word that shows the transcript is broken, or null. ElevenLabs sometimes loses its word timings
 * partway through: the rest of the call comes back as one "word" minutes long, under one voice, with
 * everything said in it (seen after an unclosed sound tag, "[звук" followed by ten minutes of speech).
 * Such a transcript has no voices to tell apart and no pieces to cut samples from; asking again
 * gives a proper one.
 */
export function brokenWord(stt: SttResponse): SttWord | null {
  for (const word of stt.words) {
    if (word.type !== 'word' || word.start == null || word.end == null) continue;
    if (word.end - word.start > BROKEN_WORD_SECONDS) return word;
  }
  return null;
}

/**
 * One transcript out of the transcripts of a recording's pieces, each starting at `start` seconds.
 * ElevenLabs numbers the voices it does not know anew in every piece, so `speaker_0` of one piece
 * and of the next are not the same voice: they get numbers of their own. A voice from the speaker
 * library has the same id in every piece.
 */
export function joinPieces(pieces: { start: number; stt: SttResponse }[]): SttResponse {
  const words: SttWord[] = [];
  let voices = 0;
  for (const { start, stt } of pieces) {
    const labels = new Map<string, string>();
    const relabel = (label: string | null | undefined): string | null | undefined => {
      if (!label || !isAnonymousLabel(label)) return label;
      if (!labels.has(label)) labels.set(label, `speaker_${voices++}`);
      return labels.get(label);
    };
    const last = words[words.length - 1];
    if (last && last.type !== 'spacing') words.push({ text: ' ', type: 'spacing', start, end: start, speaker_id: last.speaker_id });
    for (const word of stt.words) {
      words.push({
        ...word,
        start: word.start == null ? word.start : word.start + start,
        end: word.end == null ? word.end : word.end + start,
        speaker_id: relabel(word.speaker_id),
      });
    }
  }
  const seconds = pieces.reduce((sum, p) => sum + (p.stt.audio_duration_secs ?? 0), 0);
  return { language_code: pieces[0]?.stt.language_code, words, audio_duration_secs: seconds || null };
}

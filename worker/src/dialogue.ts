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

/** A voice with less solo speech than this is not registered in the speaker library: too little to learn from. */
export const SAMPLE_MIN_SPEECH_SECONDS = 4;
/** Pieces of a voice shorter than this are left out of a voice sample. */
export const SAMPLE_MIN_PIECE_SECONDS = 0.6;
/** One uninterrupted piece with this much speech is the whole sample; a shorter one gets the next cleanest pieces added. */
export const SAMPLE_ENOUGH_SECONDS = 20;
/**
 * Speech this close to another voice or a sound event is left out: at a change of turns voices
 * overlap and the transcript's boundaries are least exact. A short turn keeps its middle half, and
 * a single word is taken whole.
 */
const SAMPLE_GUARD_SECONDS = 1;
const SAMPLE_PADDING_SECONDS = 0.15;
/** The other channel is heard over the voice when it is louder than this and not far below the voice's own channel. */
const SAMPLE_CROSSTALK_FLOOR_DB = -45;
/** A second with the other channel heard (you saying "mm-hmm", typing) costs this many seconds of speech. */
const SAMPLE_CROSSTALK_WEIGHT = 3;
/** Windows this close to the best score are as good; the one nearest the middle of the monologue wins. */
const SAMPLE_SCORE_TOLERANCE = 0.05;

/** A stretch where one voice speaks with no other voice or sound event in between. */
interface SoloTurn {
  words: [number, number][];
  /** When the last other voice before this turn ended; -Infinity at the start of the recording. */
  after: number;
  /** When the next other voice starts; Infinity at the end of the recording. */
  before: number;
}

interface SamplePiece {
  start: number;
  end: number;
  /** Seconds covered by the voice's words. */
  speech: number;
  /** Speech minus a penalty for the other channel heard over it. */
  score: number;
}

/**
 * The audio that goes to the speaker library as a voice sample, and that the interface plays for an
 * unknown voice: preferably one piece of up to `maxSeconds` from the longest, cleanest monologue.
 *
 * 1. The voice's solo turns: its words with no other voice or sound event in between.
 * 2. In each turn, a guard second next to another voice is skipped (less in a short turn), and every window of up to
 *    `maxSeconds` that starts and ends on a word is scored: seconds of speech, minus a penalty for
 *    the moments the other channel of the recording is heard over the voice (with channel levels).
 *    Among windows nearly as good as the best, the one nearest the middle of the turn is taken, so
 *    a five-minute monologue gives a minute from its middle, away from both interruptions.
 * 3. The best window of all turns is the sample. When it has less than `SAMPLE_ENOUGH_SECONDS` of
 *    speech (the voice never talks long without being interrupted), the best windows of other turns
 *    are added until it has, within `maxSeconds` in all. Returned in time order.
 */
export function sampleSpans(words: SttWord[], label: string, maxSeconds: number, levels: Levels | null = null): [number, number][] {
  const turns = soloTurns(words, label);
  const crosstalk = crosstalkSeconds(words, label, levels);
  const pieces = turns
    .map((turn) => {
      const span = turn.words[turn.words.length - 1][1] - turn.words[0][0];
      const guard = Math.min(SAMPLE_GUARD_SECONDS, span / 4);
      return bestWindow(turn, guard, maxSeconds, crosstalk) ?? bestWindow(turn, 0, maxSeconds, crosstalk);
    })
    .filter((piece): piece is SamplePiece => piece !== null);
  return pieces.length > 0 ? choosePieces(pieces, maxSeconds) : [];
}

function soloTurns(words: SttWord[], label: string): SoloTurn[] {
  const turns: SoloTurn[] = [];
  let current: SoloTurn | null = null;
  let otherEnd = -Infinity;
  for (const word of words) {
    if (word.type === 'spacing' || word.start == null || word.end == null) continue;
    const end = Math.max(word.end, word.start);
    if (word.type === 'word' && word.speaker_id === label) {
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
  return turns;
}

/**
 * Seconds of [start, end] in which the channel that is not this voice's own is heard over it.
 * Always 0 without levels, or when the voice is not clearly on one channel.
 */
function crosstalkSeconds(words: SttWord[], label: string, levels: Levels | null): (start: number, end: number) => number {
  if (!levels) return () => 0;
  const share = speakerStats(words, levels).find((s) => s.label === label)?.micShare ?? null;
  if (share === null || (share < ME_MIN_SHARE && share > 1 - ME_MIN_SHARE)) return () => 0;
  const [own, other] = share >= ME_MIN_SHARE ? [levels.mic, levels.system] : [levels.system, levels.mic];
  const n = Math.min(own.length, other.length);
  const heard = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const loud = other[i] >= SAMPLE_CROSSTALK_FLOOR_DB && other[i] > own[i] - DOMINANCE_DB;
    heard[i + 1] = heard[i] + (loud ? 1 : 0);
  }
  const step = levels.windowMs / 1000;
  const at = (t: number) => Math.min(n, Math.max(0, t));
  return (start, end) => {
    const a = at(Math.floor(start / step));
    const b = at(Math.ceil(end / step));
    return b > a ? (heard[b] - heard[a]) * step : 0;
  };
}

/** The best window of up to `maxSeconds` in one turn, at least `guard` away from other voices. */
function bestWindow(
  turn: SoloTurn,
  guard: number,
  maxSeconds: number,
  crosstalk: (start: number, end: number) => number,
): SamplePiece | null {
  const words = turn.words.filter(([a, b]) => a >= turn.after + guard && b <= turn.before - guard);
  if (words.length === 0) return null;
  const spoken = [0];
  for (const [a, b] of words) spoken.push(spoken[spoken.length - 1] + (b - a));
  const floor = Math.max(turn.after, 0);
  const windows: SamplePiece[] = [];
  let j = 0;
  for (let i = 0; i < words.length; i++) {
    j = Math.max(j, i);
    while (j + 1 < words.length && words[j + 1][1] - words[i][0] + 2 * SAMPLE_PADDING_SECONDS <= maxSeconds) j++;
    const start = Math.max(words[i][0] - SAMPLE_PADDING_SECONDS, floor);
    const end = Math.min(words[j][1] + SAMPLE_PADDING_SECONDS, turn.before, start + maxSeconds);
    const speech = spoken[j + 1] - spoken[i];
    windows.push({ start, end, speech, score: speech - SAMPLE_CROSSTALK_WEIGHT * crosstalk(start, end) });
  }
  const best = windows.reduce((m, w) => Math.max(m, w.score), -Infinity);
  const good = best - Math.max(0.5, Math.abs(best) * SAMPLE_SCORE_TOLERANCE);
  const middle = (words[0][0] + words[words.length - 1][1]) / 2;
  const offCenter = (w: SamplePiece) => Math.abs((w.start + w.end) / 2 - middle);
  return windows.filter((w) => w.score >= good).reduce((x, y) => (offCenter(y) < offCenter(x) ? y : x));
}

function choosePieces(pieces: SamplePiece[], maxSeconds: number): [number, number][] {
  const [first, ...rest] = [...pieces].sort((x, y) => y.score - x.score || y.speech - x.speech);
  const chosen: [number, number][] = [[first.start, first.end]];
  let speech = first.speech;
  let length = first.end - first.start;
  for (const piece of rest) {
    if (speech >= SAMPLE_ENOUGH_SECONDS || length >= maxSeconds) break;
    if (piece.speech < SAMPLE_MIN_PIECE_SECONDS || piece.score <= 0) continue;
    const end = Math.min(piece.end, piece.start + maxSeconds - length);
    chosen.push([piece.start, end]);
    speech += piece.speech * ((end - piece.start) / (piece.end - piece.start));
    length += end - piece.start;
  }
  return chosen.sort((x, y) => x[0] - y[0]);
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
 * `PIECE_SECONDS` long and ending where `quietest(from, to)` says, the last one taking what is left.
 * A recording that fits in one request is one piece.
 */
export function planPieces(duration: number, quietest: (from: number, to: number) => number): [number, number][] {
  const pieces: [number, number][] = [];
  let start = 0;
  while (duration - start > PIECE_SECONDS + PIECE_CUT_WINDOW_SECONDS) {
    const from = start + PIECE_SECONDS - PIECE_CUT_WINDOW_SECONDS;
    const to = start + PIECE_SECONDS + PIECE_CUT_WINDOW_SECONDS;
    const cut = Math.min(to, Math.max(from, quietest(from, to)));
    pieces.push([start, cut]);
    start = cut;
  }
  pieces.push([start, duration]);
  return pieces;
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

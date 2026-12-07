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
  speaker_names?: Record<string, string> | null;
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

/** Groups consecutive words of one voice into utterances. */
export function buildUtterances(words: SttWord[]): Utterance[] {
  const out: Utterance[] = [];
  let current: Utterance | null = null;
  for (const word of words) {
    if (word.type === 'spacing') {
      if (current) current.text += word.text;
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
 * microphone channel and absent from system audio. Returns null when no voice clearly qualifies.
 */
export function pickMe(stats: SpeakerStats[]): string | null {
  let best: SpeakerStats | null = null;
  for (const s of stats) {
    if (s.micShare === null || s.micShare < ME_MIN_SHARE || s.micWindows < ME_MIN_WINDOWS) continue;
    if (!best || s.micWindows > best.micWindows) best = s;
  }
  return best?.label ?? null;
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

/** The dialogue as plain text, one line per utterance. */
export function formatDialogue(utterances: Utterance[], names: Map<string, string>): string {
  return utterances
    .map((u) => `[${formatTimestamp(u.start)}] ${names.get(u.label) ?? u.label}: ${u.text}`)
    .join('\n');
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

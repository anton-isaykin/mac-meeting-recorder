// The worker's JSON API (/api). The session cookie goes along; a signed-out browser is sent to
// the Google sign-in and comes back here.

export interface Speaker {
  label: string;
  /** The voice's profile in the speaker library; null: not registered there. */
  voiceId: string | null;
  personId: string | null;
  name: string;
  named: boolean;
  isMe: boolean;
  match: string;
  micShare: number | null;
  words: number;
  seconds: number;
}

export interface RecordingSummary {
  id: string;
  title: string | null;
  app: string | null;
  startedAt: string;
  durationSeconds: number | null;
  status: string;
  error: string | null;
  language: string | null;
  /** What transcribing it cost, in US dollars; null when unknown. */
  transcriptionCostUsd: number | null;
  voices: number;
  unknownVoices: number;
  people: string | null;
  /** Everyone heard in the call: the people's ids. */
  personIds: string[];
}

export interface RecordingDetail {
  id: string;
  title: string | null;
  app: string | null;
  startedAt: string;
  durationSeconds: number | null;
  status: string;
  error: string | null;
  language: string | null;
  /** What transcribing it cost, in US dollars; null when unknown. */
  transcriptionCostUsd: number | null;
  /** The size of the audio file, in bytes; null when the file is missing. */
  audioBytes: number | null;
  transcript: string | null;
  /** Turns of the dialogue; `start` is in seconds from the beginning of the recording. */
  dialogue: { label: string; name: string; text: string; start: number }[];
  speakers: Speaker[];
  followUps: FollowUps;
  minSpeechSeconds: number;
}

/** The message to send after a call, as far as it is written. */
export interface FollowUp {
  status: 'writing' | 'ready' | 'failed';
  requestedAt: string;
  error?: string | null;
  /** The message; the previous one while a new one is being written. */
  text?: string;
  /** What it says, with the words of the call that prove it; `proven`: the server found them in the transcript. */
  points?: { text: string; quotes: { speaker: string; words: string }[]; proven: boolean }[];
  writtenAt?: string;
}

/** By recipient: the label of a voice, or "all". */
export type FollowUps = Record<string, FollowUp>;

/** A prompt of the Prompts page. */
export interface Prompt {
  id: string;
  name: string;
  description: string;
  text: string;
  defaultText: string;
  /** When it was changed; null: it is the default. */
  updatedAt: string | null;
}

export interface Voice {
  id: string;
  personId: string;
  recordingId: string | null;
  sampleSeconds: number | null;
}

export interface Person {
  id: string;
  name: string | null;
  displayName: string;
  isMe: boolean;
  nameSource: string | null;
  recordings: number;
  lastHeard: string | null;
  voices: Voice[];
}

export interface Fragment {
  recordingId: string;
  label: string;
  personId: string | null;
  personName: string | null;
  isMe: boolean;
  match: string;
  words: number;
  seconds: number;
  micShare: number | null;
  startedAt: string;
  app: string | null;
  title: string | null;
}

/** A speaker library profile known to the worker, with the person it belongs to. */
export interface Profile {
  id: string;
  personId: string;
  personName: string;
  recordings: number;
  sampleSeconds: number | null;
}

export interface VoicesOverview {
  fragments: Fragment[];
  profiles: Profile[];
  minSpeechSeconds: number;
}

/** What the ElevenLabs speaker library holds, profile id → name; `names` is null when it could not be read. */
export interface Library {
  names: Record<string, string> | null;
  error: string | null;
}

/** What a change to a voice of a recording answers: what happened, and the recording's voices now. */
export interface VoiceChange {
  status: string;
  speakers: Speaker[];
}

/** How registering a voice in ElevenLabs went: a new profile, one it already had, refused as someone else's, or too little speech. */
export type RegisterOutcome = 'registered' | 'known' | 'conflict' | 'short';

/** One of a voice's samples to choose from: where it starts in the recording and how long it is. */
export interface VoiceSample {
  start: number;
  seconds: number;
  pieces: number;
}

/** Who a voice or profile is: an existing person, or a new name. */
export type PersonRef = { personId: string } | { name: string };

/** Fired on window after every successful change. */
export const CHANGED = 'mr:changed';

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const raw = body instanceof Blob;
  const response = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': raw ? 'application/octet-stream' : 'application/json' },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    signal,
  });
  if (response.status === 401) {
    location.href = `/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('Signed out');
  }
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  // Lets the header recount what waits for a decision.
  if (method !== 'GET' && !raw) window.dispatchEvent(new Event(CHANGED));
  return data as T;
}

export const api = {
  recordings: () => call<RecordingSummary[]>('GET', '/recordings'),
  recording: (id: string) => call<RecordingDetail>('GET', `/recordings/${encodeURIComponent(id)}`),
  people: () => call<Person[]>('GET', '/people'),
  voices: () => call<VoicesOverview>('GET', '/voices'),
  library: () => call<Library>('GET', '/library'),
  attention: () => call<{ unknownVoices: number }>('GET', '/attention'),
  /** Says who a voice is. Quick; `register` tells that the voice can now be added to ElevenLabs (`registerVoice`). */
  nameVoice: (recordingId: string, label: string, ref: PersonRef) => call<VoiceChange & { register: boolean }>('PUT', speakerPath(recordingId, label), ref),
  /** Adds a named voice to ElevenLabs from its sample number `sample`. Takes seconds. */
  registerVoice: (recordingId: string, label: string, sample: number) =>
    call<VoiceChange & { outcome: RegisterOutcome }>('POST', `${speakerPath(recordingId, label)}/register`, { sample }),
  voiceSamples: (recordingId: string, label: string) => call<{ samples: VoiceSample[] }>('GET', `${speakerPath(recordingId, label)}/samples`),
  unnameVoice: (recordingId: string, label: string) => call<VoiceChange>('DELETE', speakerPath(recordingId, label)),
  skipVoice: (recordingId: string, label: string, skip: boolean) => call<VoiceChange>(skip ? 'POST' : 'DELETE', `${speakerPath(recordingId, label)}/skip`),
  skipVoices: (voices: { recordingId: string; label: string }[]) => call<{ skipped: number }>('POST', '/voices/skip', { voices }),
  linkProfile: (voiceId: string, ref: PersonRef) => call('PUT', `/profiles/${encodeURIComponent(voiceId)}`, ref),
  deleteProfile: (voiceId: string) => call('DELETE', `/profiles/${encodeURIComponent(voiceId)}`),
  renamePerson: (id: string, name: string) => call('PATCH', `/people/${id}`, { name }),
  deleteRecording: (id: string) => call('DELETE', `/recordings/${encodeURIComponent(id)}`),
  deletePerson: (id: string) => call<{ profiles: number; recordings: number }>('DELETE', `/people/${id}`),
  rename: (id: string, title: string) => call<{ id: string; title: string | null }>('PATCH', `/recordings/${encodeURIComponent(id)}`, { title }),
  transcribe: (id: string) => call<{ id: string; status: string }>('POST', `/recordings/${encodeURIComponent(id)}/transcribe`),
  /** Starts writing the follow-up for a voice's person, or for everyone ("all"), in the background. */
  requestFollowUp: (id: string, to: string) => call<{ followUps: FollowUps }>('POST', `/recordings/${encodeURIComponent(id)}/follow-up`, { to }),
  prompts: () => call<Prompt[]>('GET', '/prompts'),
  savePrompt: (id: string, text: string) => call<Prompt>('PUT', `/prompts/${encodeURIComponent(id)}`, { text }),
  resetPrompt: (id: string) => call<Prompt>('DELETE', `/prompts/${encodeURIComponent(id)}`),
  mergePerson: (id: string, into: string) => call('POST', `/people/${id}/merge`, { into }),
};

export const audioUrl = (recordingId: string) => `/api/recordings/${encodeURIComponent(recordingId)}/audio`;

export const profileSampleUrl = (voiceId: string) => `/api/profiles/${encodeURIComponent(voiceId)}/sample`;

const speakerPath = (recordingId: string, label: string) => `/recordings/${encodeURIComponent(recordingId)}/speakers/${encodeURIComponent(label)}`;

/** A voice's sample: the best one, or number `n` of those to choose from. */
export const sampleUrl = (recordingId: string, label: string, n = 0) => `/api${speakerPath(recordingId, label)}/sample${n > 0 ? `?n=${n}` : ''}`;

export interface UploadDetails {
  /** When the call started: an ISO time with the offset of the zone it was typed in. */
  startedAt: string;
  durationSeconds: number | null;
  app: string;
  /** The call's name, if typed. */
  title: string;
}

/**
 * Sends a file in parts (a request may carry at most 100 MB), then creates the recording.
 * `progress` gets the share of bytes sent, 0 to 1. Returns the new recording's id.
 */
export async function uploadRecording(
  file: File,
  details: UploadDetails,
  progress: (share: number) => void,
  signal: AbortSignal,
): Promise<string> {
  const { id, uploadId, partBytes } = await call<{ id: string; uploadId: string; partBytes: number }>(
    'POST',
    '/uploads',
    { fileName: file.name, startedAt: details.startedAt },
    signal,
  );
  const base = `/uploads/${id}`;
  const query = `uploadId=${encodeURIComponent(uploadId)}`;
  try {
    const count = Math.max(1, Math.ceil(file.size / partBytes));
    const parts: { partNumber: number; etag: string }[] = [];
    let sent = 0;
    let next = 1;
    // Three parts at a time.
    const worker = async () => {
      while (next <= count) {
        const n = next++;
        const blob = file.slice((n - 1) * partBytes, n * partBytes);
        parts.push(await withRetry(() => call<{ partNumber: number; etag: string }>('PUT', `${base}/parts/${n}?${query}`, blob, signal), signal));
        sent += blob.size;
        progress(sent / file.size);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    parts.sort((a, b) => a.partNumber - b.partNumber);
    await call('POST', `${base}/complete`, { uploadId, parts, ...details }, signal);
    return id;
  } catch (error) {
    void call('DELETE', `${base}?${query}`).catch(() => {});
    throw error;
  }
}

async function withRetry<T>(attempt: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (error) {
      if (i >= 3 || signal.aborted) throw error;
      await new Promise((r) => setTimeout(r, 1000 * i));
    }
  }
}

/**
 * Starts transcribing a recording. It runs on the server, in the background: the page may be
 * closed, and the recording's status says how it went. Resolves to the error, if it did not start.
 */
export async function startTranscription(id: string): Promise<string | null> {
  try {
    await api.transcribe(id);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    window.dispatchEvent(new Event(CHANGED));
  }
}

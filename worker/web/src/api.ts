// The worker's JSON API (/api). The session cookie goes along; a signed-out browser is sent to
// the Google sign-in and comes back here.

export interface Speaker {
  label: string;
  personId: string | null;
  name: string;
  named: boolean;
  isMe: boolean;
  match: string;
  micShare: number | null;
  words: number;
  seconds: number;
  anonymous: boolean;
}

export interface RecordingSummary {
  id: string;
  file: string | null;
  app: string | null;
  startedAt: string | null;
  durationSeconds: number | null;
  status: string;
  error: string | null;
  language: string | null;
  createdAt: string;
  voices: number;
  unknownVoices: number;
  people: string | null;
}

export interface RecordingDetail {
  id: string;
  file: string | null;
  app: string | null;
  startedAt: string | null;
  durationSeconds: number | null;
  status: string;
  error: string | null;
  language: string | null;
  transcript: string | null;
  dialogue: { label: string; name: string; text: string }[];
  speakers: Speaker[];
  minSpeechSeconds: number;
}

export interface Voice {
  id: string;
  personId: string;
  recordingId: string | null;
  sampleSeconds: number | null;
  createdAt: string;
}

export interface Person {
  id: string;
  name: string | null;
  displayName: string;
  isMe: boolean;
  nameSource: string | null;
  aliases: string | null;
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
  startedAt: string | null;
  createdAt: string;
  app: string | null;
}

export interface Profile {
  id: string;
  libraryName: string | null;
  inLibrary: boolean | null;
  personId: string | null;
  personName: string | null;
  recordings: number;
  sampleSeconds: number | null;
}

export interface VoicesOverview {
  fragments: Fragment[];
  profiles: Profile[];
  libraryError: string | null;
  minSpeechSeconds: number;
}

/** Who a voice or profile is: an existing person, or a new name. */
export type PersonRef = { personId: string } | { name: string };

/** Fired on window after every successful change. */
export const CHANGED = 'mr:changed';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401) {
    location.href = `/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`;
    throw new Error('Signed out');
  }
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  // Lets the header recount what waits for a decision.
  if (method !== 'GET') window.dispatchEvent(new Event(CHANGED));
  return data as T;
}

export const api = {
  recordings: () => call<RecordingSummary[]>('GET', '/recordings'),
  recording: (id: string) => call<RecordingDetail>('GET', `/recordings/${encodeURIComponent(id)}`),
  people: () => call<Person[]>('GET', '/people'),
  voices: () => call<VoicesOverview>('GET', '/voices'),
  assignVoice: (recordingId: string, label: string, ref: PersonRef) =>
    call<{ status: string }>('PUT', `/recordings/${encodeURIComponent(recordingId)}/speakers/${encodeURIComponent(label)}`, ref),
  linkProfile: (voiceId: string, ref: PersonRef) => call('PUT', `/profiles/${encodeURIComponent(voiceId)}`, ref),
  deleteProfile: (voiceId: string) => call('DELETE', `/profiles/${encodeURIComponent(voiceId)}`),
  renamePerson: (id: string, name: string) => call('PATCH', `/people/${id}`, { name }),
  mergePerson: (id: string, into: string) => call('POST', `/people/${id}/merge`, { into }),
};

export const sampleUrl = (recordingId: string, label: string) =>
  `/api/recordings/${encodeURIComponent(recordingId)}/speakers/${encodeURIComponent(label)}/sample`;

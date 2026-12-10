import type { SttResponse } from './dialogue.ts';

/** `ELEVENLABS_URL` is the API's address; another one only when testing against a stand-in. */
const sttUrl = (env: Env) => `${env.ELEVENLABS_URL.replace(/\/+$/, '')}/v1/speech-to-text`;
// The speaker library is managed by these endpoints of the ElevenLabs website. They work with an API
// key but are not in the public API reference, so they may change without notice.
const speakersUrl = (env: Env) => `${sttUrl(env)}/speakers`;
/** The speaker library refuses samples of 10 seconds or less; the website asks for 10-60 seconds. */
export const LIBRARY_SAMPLE_MIN_SECONDS = 10;
export const LIBRARY_SAMPLE_MAX_SECONDS = 60;

/** A failed transcription. `permanent` means retrying the same audio will not help. */
export class SttError extends Error {
  readonly permanent: boolean;
  constructor(message: string, permanent: boolean) {
    super(message);
    this.permanent = permanent;
  }
}

/** A finished transcription and what it cost, in US dollars (null when ElevenLabs did not say). */
export interface Transcription {
  stt: SttResponse;
  costUsd: number | null;
}

/**
 * Sends the recording to ElevenLabs speech-to-text with speaker diarization, matching the voices
 * against the workspace speaker library.
 * ElevenLabs fetches the audio itself when given a link to it (`audio` is a URL): a call of several
 * hours sent from here does not get through. Without a link (a worker running on this Mac, which
 * ElevenLabs cannot reach) the audio is streamed from R2 into the multipart body.
 */
export async function transcribe(env: Env, audio: R2ObjectBody | string, filename: string, contentType = 'audio/mp4'): Promise<Transcription> {
  const key = apiKey(env);
  const fields = requestFields(env);
  if (typeof audio === 'string') {
    const form = new FormData();
    for (const [name, value] of fields) form.append(name, value);
    form.append('cloud_storage_url', audio);
    let answer: Response;
    try {
      answer = await fetch(sttUrl(env), { method: 'POST', headers: { 'xi-api-key': key }, body: form });
    } catch (error) {
      throw new SttError(`Could not reach ElevenLabs: ${String(error)}`, false);
    }
    return transcription(answer);
  }
  const boundary = `----MeetingRecorder${crypto.randomUUID().replaceAll('-', '')}`;
  const encoder = new TextEncoder();
  let head = '';
  for (const [name, value] of fields) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  const safeName = filename.replace(/["\r\n\\]/g, '_');
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\n`;
  head += `Content-Type: ${contentType.replace(/[\r\n]/g, '')}\r\n\r\n`;
  const headBytes = encoder.encode(head);
  const tailBytes = encoder.encode(`\r\n--${boundary}--\r\n`);

  const { readable, writable } = new FixedLengthStream(headBytes.byteLength + audio.size + tailBytes.byteLength);
  const pump = (async () => {
    let writer = writable.getWriter();
    await writer.write(headBytes);
    writer.releaseLock();
    await audio.body.pipeTo(writable, { preventClose: true });
    writer = writable.getWriter();
    await writer.write(tailBytes);
    await writer.close();
  })();

  let response: Response;
  try {
    [response] = await Promise.all([
      fetch(sttUrl(env), {
        method: 'POST',
        headers: {
          'xi-api-key': key,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body: readable,
      }),
      pump,
    ]);
  } catch (error) {
    throw new SttError(`Could not reach ElevenLabs: ${String(error)}`, false);
  }

  return transcription(response);
}

async function transcription(response: Response): Promise<Transcription> {
  if (!response.ok) {
    const body = (await response.text()).slice(0, 2000);
    // Bad input will fail again; auth, quota, rate limits and outages are worth retrying later.
    const permanent = [400, 413, 415, 422].includes(response.status);
    throw new SttError(`ElevenLabs answered ${response.status}: ${body}`, permanent);
  }
  const result = (await response.json()) as SttResponse;
  if (!Array.isArray(result.words)) {
    throw new SttError('ElevenLabs returned a transcript without words', false);
  }
  return { stt: result, costUsd: costUsd(response.headers) };
}

/**
 * The price of a request. ElevenLabs reports it in response headers that are not in its API
 * reference: `fiat-cost-before-overages` (e.g. "0.005096") and `fiat-currency` ("usd").
 */
export function costUsd(headers: Headers): number | null {
  const currency = headers.get('fiat-currency');
  if (currency && currency.toLowerCase() !== 'usd') return null;
  const cost = Number.parseFloat(headers.get('fiat-cost-before-overages') ?? '');
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

function requestFields(env: Env): [string, string][] {
  const fields: [string, string][] = [
    ['model_id', env.STT_MODEL.trim() || 'scribe_v3'],
    ['diarize', 'true'],
    ['timestamps_granularity', 'word'],
    ['tag_audio_events', 'true'],
    // A clean transcript: no filler words ("um", "uh"), false starts or other disfluencies.
    ['no_verbatim', 'true'],
    // Voices registered in the library come back with their speaker id instead of speaker_N.
    ['use_speaker_library', 'true'],
  ];
  if (env.STT_LANGUAGE.trim()) fields.push(['language_code', env.STT_LANGUAGE.trim()]);
  for (const code of list(env.STT_SECONDARY_LANGUAGES)) fields.push(['secondary_language_codes', code]);
  for (const term of list(env.STT_KEYTERMS)) fields.push(['keyterms', term]);
  return fields;
}

function list(value: string): string[] {
  return value
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** The speaker library: speaker id → name. */
export async function listLibrary(env: Env): Promise<Map<string, string>> {
  const response = await call(env, speakersUrl(env), { method: 'GET' });
  const body = (await response.json()) as { speakers?: { speaker_id: string; name: string }[] };
  return new Map((body.speakers ?? []).map((s) => [s.speaker_id, s.name]));
}

/** Registers a voice in the speaker library from an audio sample (10-60 s of one voice). */
export async function addToLibrary(env: Env, speakerId: string, name: string, sample: Uint8Array): Promise<void> {
  const form = new FormData();
  form.append('name', name);
  form.append('speaker_id', speakerId);
  form.append('file', new Blob([sample], { type: 'audio/aac' }), `${speakerId}.aac`);
  await call(env, speakersUrl(env), { method: 'POST', body: form });
}

export async function removeFromLibrary(env: Env, speakerId: string): Promise<void> {
  await call(env, `${speakersUrl(env)}/${encodeURIComponent(speakerId)}`, { method: 'DELETE' });
}

/** A speaker library request that failed; `status` is the HTTP status from ElevenLabs (0: unreachable). */
export class LibraryError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function call(env: Env, url: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { 'xi-api-key': apiKey(env) } });
  } catch (error) {
    throw new LibraryError(`Could not reach ElevenLabs: ${String(error)}`, 0);
  }
  if (!response.ok) {
    const body = (await response.text()).slice(0, 1000);
    throw new LibraryError(`ElevenLabs speaker library answered ${response.status}: ${body}`, response.status);
  }
  return response;
}

function apiKey(env: Env): string {
  if (!env.ELEVENLABS_API_KEY) throw new SttError('ELEVENLABS_API_KEY is not set (put it into worker/.dev.vars)', false);
  return env.ELEVENLABS_API_KEY;
}

import type { SttResponse } from './dialogue.ts';

const STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';

/** A failed transcription. `permanent` means retrying the same audio will not help. */
export class SttError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

/**
 * Sends the recording to ElevenLabs speech-to-text with speaker diarization.
 * The audio is streamed from R2 into the multipart body, so long calls never sit in memory.
 */
export async function transcribe(env: Env, audio: R2ObjectBody, filename: string): Promise<SttResponse> {
  if (!env.ELEVENLABS_API_KEY) {
    throw new SttError('ELEVENLABS_API_KEY is not set (put it into worker/.dev.vars)', false);
  }
  const fields = requestFields(env);
  const boundary = `----MeetingRecorder${crypto.randomUUID().replaceAll('-', '')}`;
  const encoder = new TextEncoder();
  let head = '';
  for (const [name, value] of fields) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  const safeName = filename.replace(/["\r\n\\]/g, '_');
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\n`;
  head += `Content-Type: audio/mp4\r\n\r\n`;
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
      fetch(STT_URL, {
        method: 'POST',
        headers: {
          'xi-api-key': env.ELEVENLABS_API_KEY,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        body: readable,
      }),
      pump,
    ]);
  } catch (error) {
    throw new SttError(`Could not reach ElevenLabs: ${String(error)}`, false);
  }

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
  return result;
}

function requestFields(env: Env): [string, string][] {
  const fields: [string, string][] = [
    ['model_id', env.STT_MODEL.trim() || 'scribe_v3'],
    ['diarize', 'true'],
    ['timestamps_granularity', 'word'],
    ['tag_audio_events', 'true'],
  ];
  const identification = env.STT_SPEAKER_IDENTIFICATION.trim().toLowerCase();
  if (identification === 'names') fields.push(['infer_speaker_names', 'true']);
  else if (identification === 'library') fields.push(['use_speaker_library', 'true']);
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

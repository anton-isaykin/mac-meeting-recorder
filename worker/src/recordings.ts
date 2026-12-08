// Recordings: the upload from the app, the transcription, and reading them back.
import { SAMPLE_MIN_SPEECH_SECONDS, parseLevels } from './dialogue.ts';
import type { Levels, SttResponse } from './dialogue.ts';
import { SttError, listLibrary, transcribe } from './elevenlabs.ts';
import { HttpError, SOURCE_ID_PATTERN, audioKey, levelsKey, parseJsonObject, str, transcriptKey } from './http.ts';
import type { AppEnv } from './http.ts';
import { newId } from './ids.ts';
import { MultipartError, readUpload } from './multipart.ts';
import { getRecording, namedUtterances, renderRecording, saveTranscript, speakersOf, writeTranscript } from './store.ts';
import type { LibraryNames, RecordingRow, SpeakerView } from './store.ts';

/** A transcription still marked as running after this long is treated as abandoned. */
const STALE_TRANSCRIBING_MS = 30 * 60 * 1000;

/** What the upload and the voice endpoints answer; the app reads `speakers[].name`. */
export interface TranscriptResult {
  id: string;
  status: string;
  language: string | null;
  speakers: SpeakerView[];
  dialogue: string;
}

/** POST /recording: stores the audio, then transcribes it. */
export async function receiveRecording(request: Request, env: AppEnv, url: URL): Promise<TranscriptResult> {
  const length = Number(request.headers.get('content-length'));
  if (!request.body || !Number.isFinite(length) || length <= 0) {
    throw new HttpError(411, 'Send the recording as multipart/form-data with a Content-Length');
  }
  let upload;
  try {
    upload = await readUpload(request.body, request.headers.get('content-type') ?? '', length, 'audio');
  } catch (error) {
    if (error instanceof MultipartError) throw new HttpError(error.status as 400, error.message);
    throw error;
  }

  let metadata: Record<string, unknown>;
  let levels: Levels | null = null;
  let sourceId: string;
  try {
    metadata = parseJsonObject(upload.fields.get('metadata') ?? '{}', 'metadata');
    sourceId = str(metadata.id) ?? upload.fields.get('id') ?? '';
    if (!SOURCE_ID_PATTERN.test(sourceId)) throw new HttpError(400, 'metadata.id must be 1-128 letters, digits, ".", "_" or "-"');
    const levelsText = upload.fields.get('levels');
    if (levelsText !== undefined) {
      levels = parseLevels(parseJsonObject(levelsText, 'levels'));
      if (!levels) throw new HttpError(400, 'levels must be {windowMs, mic[], system[]}');
    }
  } catch (error) {
    await upload.file.cancel().catch(() => {});
    throw error;
  }

  // The audio streams into R2 as it arrives; an upload that ends badly fails the put.
  const { readable, writable } = new FixedLengthStream(upload.fileBytes);
  const [put, piped] = await Promise.allSettled([
    env.FILES.put(audioKey(sourceId), readable, { httpMetadata: { contentType: 'audio/mp4' } }),
    upload.file.pipeTo(writable),
  ]);
  for (const result of [piped, put]) {
    if (result.status === 'rejected') {
      if (result.reason instanceof MultipartError) throw new HttpError(result.reason.status as 400, result.reason.message);
      throw result.reason;
    }
  }
  // The app uploads a recording again by the same source id (a retry, or ?force=1): same row.
  // A new recording's id carries the time the call started.
  const startedAt = Date.parse(str(metadata.started_at) ?? '');
  const row = await env.DB.prepare(
    `INSERT INTO recordings (id, source_id, status, audio_bytes) VALUES (?1, ?2, 'uploaded', ?3)
     ON CONFLICT (source_id) DO UPDATE SET audio_bytes = ?3,
       status = CASE WHEN status IN ('transcribed', 'transcribing') THEN status ELSE 'uploaded' END,
       updated_at = CASE WHEN status = 'transcribing' THEN updated_at ELSE strftime('%Y-%m-%dT%H:%M:%SZ', 'now') END
     RETURNING id`,
  )
    .bind(newId('rec', Number.isFinite(startedAt) ? startedAt : Date.now()), sourceId, upload.fileBytes)
    .first<{ id: string }>();
  const id = row!.id;
  console.log(`Received ${id} from ${sourceId} (${(upload.fileBytes / 1_048_576).toFixed(1)} MB)`);
  return transcribeRecording(env, id, metadata, levels, url);
}

async function transcribeRecording(
  env: AppEnv,
  id: string,
  metadata: Record<string, unknown>,
  levels: Levels | null,
  url: URL,
): Promise<TranscriptResult> {
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new HttpError(404, 'No such recording');
  await env.DB.prepare(
    `UPDATE recordings SET file = ?, app = ?, started_at = ?, duration_seconds = ?, metadata = ? WHERE id = ?`,
  )
    .bind(
      str(metadata.file),
      str(metadata.app),
      str(metadata.started_at),
      typeof metadata.duration_seconds === 'number' ? metadata.duration_seconds : null,
      JSON.stringify(metadata),
      id,
    )
    .run();
  if (levels) await env.FILES.put(levelsKey(recording.source_id), JSON.stringify(levels));

  const force = url.searchParams.get('force') === '1';
  if (recording.status === 'transcribed' && !force) {
    return transcriptResult(env, id, url, 'already transcribed');
  }
  if (
    recording.status === 'transcribing' &&
    !force &&
    Date.now() - Date.parse(recording.updated_at) < STALE_TRANSCRIBING_MS
  ) {
    throw new HttpError(409, 'This recording is being transcribed right now; try again later');
  }

  const audio = await env.FILES.get(audioKey(recording.source_id));
  if (!audio) throw new HttpError(404, 'The audio is missing; upload it again');
  await setStatus(env, id, 'transcribing', null);
  const started = Date.now();
  const model = env.STT_MODEL.trim() || 'scribe_v3';
  console.log(`Transcribing ${id} (${(audio.size / 1_048_576).toFixed(1)} MB) with ElevenLabs ${model}...`);

  let stt: SttResponse;
  try {
    stt = await transcribe(env, audio, str(metadata.file) ?? `${id}.m4a`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const permanent = error instanceof SttError && error.permanent;
    await setStatus(env, id, 'failed', message);
    console.error(`Transcription of ${id} failed: ${message}`);
    throw new HttpError(permanent ? 422 : 502, message);
  }
  console.log(`Transcribed ${id} in ${Math.round((Date.now() - started) / 1000)} s`);
  await env.FILES.put(transcriptKey(recording.source_id), JSON.stringify(stt));
  await saveTranscript(env.DB, id, stt, levels, libraryNames(env));
  return transcriptResult(env, id, url, 'transcribed');
}

/** Links the voices again from the stored transcript and levels, without paying for a new transcription. */
export async function rebuildRecording(env: AppEnv, id: string, url: URL): Promise<TranscriptResult> {
  const recording = await requireRecording(env, id);
  const stt = await storedTranscript(env, recording);
  const levelsObject = await env.FILES.get(levelsKey(recording.source_id));
  const levels = levelsObject ? parseLevels(await levelsObject.json()) : null;
  await saveTranscript(env.DB, id, stt, levels, libraryNames(env));
  return transcriptResult(env, id, url, 'rebuilt');
}

/** The recording as console text, printed to the worker's log as well. */
export async function transcriptResult(env: AppEnv, id: string, url: URL, status: string, print = true): Promise<TranscriptResult> {
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new HttpError(404, 'No such recording');
  const text = await renderRecording(env.DB, recording, url.origin);
  if (print) console.log(`\n${text}\n`);
  return { id, status, language: recording.language, speakers: await speakersOf(env.DB, id), dialogue: text };
}

export async function listRecordings(env: AppEnv) {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.file, r.app, r.started_at AS startedAt, r.duration_seconds AS durationSeconds, r.status, r.error,
            r.language, r.created_at AS createdAt,
            (SELECT COUNT(*) FROM recording_speakers rs WHERE rs.recording_id = r.id AND rs.match != 'minor') AS voices,
            (SELECT COUNT(*) FROM recording_speakers rs WHERE rs.recording_id = r.id AND rs.match = 'unknown') AS unknownVoices,
            (SELECT GROUP_CONCAT(COALESCE(p.name, CASE WHEN p.is_me THEN 'Me' END), ', ')
             FROM recording_speakers rs JOIN people p ON p.id = rs.person_id WHERE rs.recording_id = r.id) AS people
     FROM recordings r ORDER BY COALESCE(r.started_at, r.created_at) DESC`,
  ).all();
  return results;
}

export async function recordingDetail(env: AppEnv, id: string) {
  const recording = await requireRecording(env, id);
  // The dialogue with a name per line, for the interface; the stored text has the same lines.
  let dialogue: { label: string; name: string; text: string }[] = [];
  const stored = await env.FILES.get(transcriptKey(recording.source_id));
  if (stored) {
    const [utterances, names] = await namedUtterances(env.DB, id, (await stored.json()) as SttResponse);
    dialogue = utterances.map((u) => ({ label: u.label, name: names.get(u.label) ?? u.label, text: u.text }));
  }
  return {
    id: recording.id,
    file: recording.file,
    app: recording.app,
    startedAt: recording.started_at,
    durationSeconds: recording.duration_seconds,
    status: recording.status,
    error: recording.error,
    language: recording.language,
    transcript: recording.transcript,
    dialogue,
    speakers: await speakersOf(env.DB, id),
    minSpeechSeconds: SAMPLE_MIN_SPEECH_SECONDS,
  };
}

export async function requireRecording(env: AppEnv, id: string): Promise<RecordingRow> {
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new HttpError(404, `No recording ${id}`);
  return recording;
}

/** The raw ElevenLabs transcript of a recording. */
export async function storedTranscript(env: AppEnv, recording: RecordingRow): Promise<SttResponse> {
  const stored = await env.FILES.get(transcriptKey(recording.source_id));
  if (!stored) throw new HttpError(404, 'This recording has no stored transcript');
  return (await stored.json()) as SttResponse;
}

/** Writes the transcripts of these recordings again, after names changed. */
export async function refreshTranscripts(env: AppEnv, ids: Iterable<string>): Promise<void> {
  for (const id of new Set(ids)) {
    const recording = await getRecording(env.DB, id);
    const stored = recording && (await env.FILES.get(transcriptKey(recording.source_id)));
    if (stored) await writeTranscript(env.DB, id, (await stored.json()) as SttResponse);
  }
}

/** Reads the speaker library at most once, and only when a transcript has a voice we do not know. */
export function libraryNames(env: AppEnv): LibraryNames {
  let names: Promise<Map<string, string>> | null = null;
  return () => (names ??= listLibrary(env));
}

async function setStatus(env: AppEnv, id: string, status: string, error: string | null): Promise<void> {
  await env.DB.prepare(
    `UPDATE recordings SET status = ?, error = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  )
    .bind(status, error, id)
    .run();
}

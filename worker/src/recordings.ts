// Recordings: the upload from the app, the transcription, and reading them back.
import { SAMPLE_MIN_SPEECH_SECONDS, parseLevels } from './dialogue.ts';
import type { Levels, SttResponse } from './dialogue.ts';
import { SttError, listLibrary, transcribe } from './elevenlabs.ts';
import { HttpError, SOURCE_ID_PATTERN, audioKey, levelsKey, parseJsonObject, str, transcriptKey } from './http.ts';
import type { AppEnv } from './http.ts';
import { newId } from './ids.ts';
import { MultipartError, readUpload } from './multipart.ts';
import { callStart, utcSeconds } from './time.ts';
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
  let startedAt: string;
  try {
    metadata = parseJsonObject(upload.fields.get('metadata') ?? '{}', 'metadata');
    sourceId = str(metadata.id) ?? upload.fields.get('id') ?? '';
    if (!SOURCE_ID_PATTERN.test(sourceId)) throw new HttpError(400, 'metadata.id must be 1-128 letters, digits, ".", "_" or "-"');
    // When the call started is part of every recording: without it the upload is refused.
    startedAt = requireStart(metadata.started_at);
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
  const id = await upsertRecording(env, sourceId, upload.fileBytes, { ...metadata, started_at: startedAt });
  console.log(`Received ${id} from ${sourceId}, started ${startedAt} (${(upload.fileBytes / 1_048_576).toFixed(1)} MB)`);
  return transcribeRecording(env, id, { ...metadata, started_at: startedAt }, levels, url);
}

function requireStart(value: unknown, field = 'started_at'): string {
  const startedAt = callStart(value);
  if (!startedAt) {
    throw new HttpError(400, `${field} must be when the call started, an ISO 8601 time with its zone, e.g. "2026-12-07T22:34:52+01:00"`);
  }
  return startedAt;
}

/**
 * The recording row of this source id, with the call's details; a new one gets an id that carries
 * the time the call started. Uploading the same source id again (a retry, or ?force=1) keeps the row.
 */
async function upsertRecording(env: AppEnv, sourceId: string, bytes: number, metadata: Record<string, unknown>): Promise<string> {
  const startedAt = metadata.started_at as string;
  const row = await env.DB.prepare(
    `INSERT INTO recordings (id, source_id, status, audio_bytes, file, app, started_at, duration_seconds, metadata, title)
     VALUES (?1, ?2, 'uploaded', ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (source_id) DO UPDATE SET audio_bytes = ?3, file = ?4, app = ?5, started_at = ?6,
       duration_seconds = ?7, metadata = ?8, title = CASE WHEN title_edited THEN title ELSE ?9 END,
       status = CASE WHEN status IN ('transcribed', 'transcribing') THEN status ELSE 'uploaded' END,
       updated_at = CASE WHEN status = 'transcribing' THEN updated_at ELSE strftime('%Y-%m-%dT%H:%M:%SZ', 'now') END
     RETURNING id`,
  )
    .bind(
      newId('rec', Date.parse(startedAt)),
      sourceId,
      bytes,
      str(metadata.file),
      str(metadata.app),
      startedAt,
      typeof metadata.duration_seconds === 'number' ? metadata.duration_seconds : null,
      JSON.stringify(metadata),
      cleanTitle(metadata.title),
    )
    .first<{ id: string }>();
  return row!.id;
}

/** A call title as stored: trimmed, one line, at most 200 characters; null when empty. */
export function cleanTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim().slice(0, 200);
  return text || null;
}

/** PATCH /api/recordings/:id {"title": "..."}: renames the call; an empty title clears it. */
export async function renameRecording(env: AppEnv, id: string, body: Record<string, unknown>) {
  await requireRecording(env, id);
  if (typeof body.title !== 'string') throw new HttpError(400, 'Send {"title": "..."}');
  const title = cleanTitle(body.title);
  await env.DB.prepare(`UPDATE recordings SET title = ?, title_edited = 1 WHERE id = ?`).bind(title, id).run();
  return { id, title };
}

/**
 * GET /api/recordings/:id/audio: the whole recording, for the player. Answers Range requests
 * (206), so the player can seek without downloading everything first.
 */
export async function recordingAudio(env: AppEnv, id: string, request: Request): Promise<Response> {
  const recording = await requireRecording(env, id);
  const object = await env.FILES.get(audioKey(recording.source_id), { range: request.headers });
  if (!object) throw new HttpError(404, 'The audio is missing');
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('accept-ranges', 'bytes');
  headers.set('cache-control', 'private, max-age=3600');
  const name = (recording.file ?? `${recording.id}.m4a`).replace(/["\r\n\\]/g, '_');
  headers.set('content-disposition', `inline; filename="${name}"`);
  if (!headers.has('content-type')) headers.set('content-type', 'audio/mp4');
  const range = object.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range && request.headers.has('range')) {
    const start = range.suffix !== undefined ? object.size - range.suffix : (range.offset ?? 0);
    const end = range.suffix !== undefined ? object.size - 1 : range.length !== undefined ? start + range.length - 1 : object.size - 1;
    headers.set('content-range', `bytes ${start}-${end}/${object.size}`);
    headers.set('content-length', String(end - start + 1));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set('content-length', String(object.size));
  return new Response(object.body, { headers });
}

// Uploads from the browser form. A Worker takes at most 100 MB per request, and a Zoom video runs to
// hundreds, so the browser sends the file in parts into an R2 multipart upload, then completes it
// with when the call started. Transcription is a separate request (POST /api/recordings/:id/transcribe).

/** Containers whose AAC audio the worker can cut voice samples from (src/mp4.ts). */
const UPLOAD_TYPES: Record<string, string> = { m4a: 'audio/mp4', mp4: 'video/mp4', mov: 'video/quicktime' };
/** R2 wants every part but the last of one size, at least 5 MiB. */
export const UPLOAD_PART_BYTES = 10 * 1024 * 1024;
const UPLOAD_SOURCE = /^upload-[0-9a-f]{32}$/;

function uploadType(fileName: unknown): string {
  const extension = typeof fileName === 'string' ? fileName.split('.').pop()?.toLowerCase() ?? '' : '';
  const type = UPLOAD_TYPES[extension];
  if (!type) throw new HttpError(415, 'Upload an .m4a, .mp4 or .mov file (iPhone Voice Memos, Zoom cloud recordings)');
  return type;
}

function uploadSource(value: string): string {
  if (!UPLOAD_SOURCE.test(value)) throw new HttpError(400, 'Invalid upload id');
  return value;
}

/** POST /api/uploads {fileName}: starts an upload. */
export async function startUpload(env: AppEnv, body: Record<string, unknown>) {
  const contentType = uploadType(body.fileName);
  const sourceId = `upload-${crypto.randomUUID().replaceAll('-', '')}`;
  const upload = await env.FILES.createMultipartUpload(audioKey(sourceId), { httpMetadata: { contentType } });
  return { sourceId, uploadId: upload.uploadId, partBytes: UPLOAD_PART_BYTES };
}

/** PUT /api/uploads/:sourceId/parts/:n?uploadId=…: one part of the file (the body). */
export async function uploadPart(env: AppEnv, sourceId: string, uploadId: string, partNumber: number, request: Request) {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) throw new HttpError(400, 'Invalid part number');
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > UPLOAD_PART_BYTES) throw new HttpError(400, `A part must be 1 byte to ${UPLOAD_PART_BYTES} bytes`);
  const upload = env.FILES.resumeMultipartUpload(audioKey(uploadSource(sourceId)), uploadId);
  const part = await upload.uploadPart(partNumber, bytes);
  return { partNumber: part.partNumber, etag: part.etag };
}

/** DELETE /api/uploads/:sourceId?uploadId=…: gives up an upload (R2 drops unfinished ones after a week anyway). */
export async function abortUpload(env: AppEnv, sourceId: string, uploadId: string) {
  await env.FILES.resumeMultipartUpload(audioKey(uploadSource(sourceId)), uploadId).abort();
  return { status: 'aborted' };
}

/**
 * POST /api/uploads/:sourceId/complete {uploadId, parts, fileName, startedAt, timeZone, durationSeconds}:
 * joins the parts and creates the recording, not transcribed yet.
 */
export async function completeUpload(env: AppEnv, sourceId: string, body: Record<string, unknown>) {
  uploadSource(sourceId);
  uploadType(body.fileName);
  const startedAt = requireStart(body.startedAt, 'startedAt');
  const uploadId = str(body.uploadId);
  if (!uploadId || !Array.isArray(body.parts) || body.parts.length === 0) throw new HttpError(400, 'Send uploadId and parts');
  const parts = body.parts.map((p) => {
    const part = p as { partNumber?: unknown; etag?: unknown };
    if (typeof part.partNumber !== 'number' || typeof part.etag !== 'string') throw new HttpError(400, 'parts must be [{partNumber, etag}]');
    return { partNumber: part.partNumber, etag: part.etag };
  });
  const object = await env.FILES.resumeMultipartUpload(audioKey(sourceId), uploadId).complete(parts);
  const fileName = String(body.fileName).slice(0, 255);
  const metadata: Record<string, unknown> = {
    id: sourceId,
    file: fileName,
    app: str(body.app)?.slice(0, 64) ?? 'Upload',
    title: cleanTitle(body.title),
    started_at: startedAt,
    // The zone the start time was typed in; the time itself is in UTC.
    time_zone: str(body.timeZone)?.slice(0, 64) ?? null,
    duration_seconds: typeof body.durationSeconds === 'number' && body.durationSeconds > 0 ? Math.round(body.durationSeconds * 10) / 10 : null,
    uploaded: true,
    uploaded_at: utcSeconds(Date.now()),
  };
  const id = await upsertRecording(env, sourceId, object.size, metadata);
  console.log(`Uploaded ${id}: ${fileName}, started ${startedAt} (${(object.size / 1_048_576).toFixed(1)} MB)`);
  return { id };
}

/** POST /api/recordings/:id/transcribe: transcribes a recording that is not transcribed yet (?force=1: again). */
export async function transcribeStored(env: AppEnv, id: string, url: URL): Promise<TranscriptResult> {
  const recording = await requireRecording(env, id);
  const metadata = recording.metadata ? parseJsonObject(recording.metadata, 'metadata') : {};
  const levels = await storedLevels(env, recording.source_id);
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
  let costUsd: number | null;
  try {
    ({ stt, costUsd } = await transcribe(env, audio, str(metadata.file) ?? `${id}.m4a`, audio.httpMetadata?.contentType));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const permanent = error instanceof SttError && error.permanent;
    await setStatus(env, id, 'failed', message);
    console.error(`Transcription of ${id} failed: ${message}`);
    throw new HttpError(permanent ? 422 : 502, message);
  }
  const cost = costUsd === null ? 'cost unknown' : `$${costUsd.toFixed(4)}`;
  console.log(`Transcribed ${id} in ${Math.round((Date.now() - started) / 1000)} s (${cost})`);
  // Kept before anything else can fail: the money is spent either way.
  if (costUsd !== null) await addTranscriptionCost(env, id, costUsd);
  await env.FILES.put(transcriptKey(recording.source_id), JSON.stringify(stt));
  await saveTranscript(env.DB, id, stt, levels, libraryNames(env));
  return transcriptResult(env, id, url, 'transcribed');
}

/** Links the voices again from the stored transcript and levels, without paying for a new transcription. */
export async function rebuildRecording(env: AppEnv, id: string, url: URL): Promise<TranscriptResult> {
  const recording = await requireRecording(env, id);
  const stt = await storedTranscript(env, recording);
  const levels = await storedLevels(env, recording.source_id);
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
    `SELECT r.id, r.title, r.file, r.app, r.started_at AS startedAt, r.duration_seconds AS durationSeconds, r.status, r.error,
            r.language, r.transcription_cost_usd AS transcriptionCostUsd, r.created_at AS createdAt,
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
  let dialogue: { label: string; name: string; text: string; start: number }[] = [];
  const stored = await env.FILES.get(transcriptKey(recording.source_id));
  if (stored) {
    const [utterances, names] = await namedUtterances(env.DB, id, (await stored.json()) as SttResponse);
    dialogue = utterances.map((u) => ({
      label: u.label,
      name: names.get(u.label) ?? u.label,
      text: u.text,
      start: Math.round(u.start * 10) / 10,
    }));
  }
  return {
    id: recording.id,
    title: recording.title,
    file: recording.file,
    app: recording.app,
    startedAt: recording.started_at,
    durationSeconds: recording.duration_seconds,
    status: recording.status,
    error: recording.error,
    language: recording.language,
    transcriptionCostUsd: recording.transcription_cost_usd,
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

/** The channel levels the app sent with a recording; null for an upload from the browser. */
export async function storedLevels(env: AppEnv, sourceId: string): Promise<Levels | null> {
  const stored = await env.FILES.get(levelsKey(sourceId));
  return stored ? parseLevels(await stored.json()) : null;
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

/** Adds the price of one transcription; a recording transcribed again costs again. */
async function addTranscriptionCost(env: AppEnv, id: string, usd: number): Promise<void> {
  await env.DB.prepare('UPDATE recordings SET transcription_cost_usd = COALESCE(transcription_cost_usd, 0) + ? WHERE id = ?')
    .bind(usd, id)
    .run();
}

async function setStatus(env: AppEnv, id: string, status: string, error: string | null): Promise<void> {
  await env.DB.prepare(
    `UPDATE recordings SET status = ?, error = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  )
    .bind(status, error, id)
    .run();
}

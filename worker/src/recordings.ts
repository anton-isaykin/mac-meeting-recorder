// Recordings: the upload (the same for the app and the browser), the transcription, and reading them back.
import { SAMPLE_MIN_SPEECH_SECONDS, brokenWord, formatTimestamp, joinPieces, parseLevels, planPieces, quietestMoment, PIECE_CUT_WINDOW_SECONDS, PIECE_SECONDS } from './dialogue.ts';
import type { Levels, SttResponse } from './dialogue.ts';
import { SttError, listLibrary, transcribe } from './elevenlabs.ts';
import { parseFollowUps } from './followUp.ts';
import { HttpError, SOURCE_ID_PATTERN, audioKey, levelsKey, piecesPrefix, str } from './http.ts';
import { adtsChunks, adtsLength, framesBetween, readAacTrack } from './mp4.ts';
import type { AacTrack } from './mp4.ts';
import type { AppEnv } from './http.ts';
import { isId, newId } from './ids.ts';
import { callStart, localStart } from './time.ts';
import { dialogueOf, getRecording, renderRecording, saveTranscript, speakersOf, storedWords } from './store.ts';
import type { LibraryNames, RecordingRow, SpeakerView } from './store.ts';

/** A transcription still marked as running this long after its last attempt began is treated as abandoned. */
export const STALE_TRANSCRIBING_MS = 60 * 60 * 1000;
/**
 * The audio of one request to ElevenLabs stays under this: sent from a Worker, 78 MB got through,
 * 118 MB and 192 MB did not ("Network connection lost" within a second).
 */
const PIECE_MAX_BYTES = 80 * 1024 * 1024;

/** What the upload and the voice endpoints answer; the app reads `speakers[].name`. */
export interface TranscriptResult {
  id: string;
  status: string;
  language: string | null;
  speakers: SpeakerView[];
  dialogue: string;
}

/** What is known about a call when its recording arrives. */
interface CallDetails {
  /** In UTC. */
  startedAt: string;
  utcOffsetMinutes: number;
  durationSeconds: number | null;
  app: string | null;
  title: string | null;
}

function callDetails(startedAt: unknown, durationSeconds: unknown, app: unknown, title: unknown, field: string): CallDetails {
  const start = callStart(startedAt);
  if (!start) {
    throw new HttpError(400, `${field} must be when the call started, an ISO 8601 time with its zone, e.g. "2026-12-07T22:34:52+01:00"`);
  }
  return {
    startedAt: start.utc,
    utcOffsetMinutes: start.offsetMinutes,
    durationSeconds: typeof durationSeconds === 'number' && durationSeconds > 0 ? Math.round(durationSeconds * 10) / 10 : null,
    app: str(app)?.slice(0, 64) ?? null,
    title: cleanTitle(title),
  };
}

/**
 * Creates the recording the app knows by this source id, or updates it: uploading the same source
 * id again keeps the recording, its transcript and an edited title. Answers the recording's id.
 */
async function upsertFromApp(env: AppEnv, id: string, sourceId: string, call: CallDetails): Promise<string> {
  const row = await env.DB.prepare(
    `INSERT INTO recordings (id, source_id, status, started_at, duration_seconds, app, title, utc_offset_minutes)
     VALUES (?1, ?2, 'uploaded', ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT (source_id) DO UPDATE SET started_at = ?3, duration_seconds = ?4, app = ?5, utc_offset_minutes = ?7,
       title = CASE WHEN title_edited THEN title ELSE ?6 END,
       status = CASE WHEN status IN ('transcribed', 'transcribing') THEN status ELSE 'uploaded' END,
       updated_at = CASE WHEN status = 'transcribing' THEN updated_at ELSE strftime('%Y-%m-%dT%H:%M:%SZ', 'now') END
     RETURNING id`,
  )
    .bind(id, sourceId, call.startedAt, call.durationSeconds, call.app, call.title, call.utcOffsetMinutes)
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
  await requireRecording(env, id);
  const object = await env.FILES.get(audioKey(id), { range: request.headers });
  if (!object) throw new HttpError(404, 'The audio is missing');
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('accept-ranges', 'bytes');
  headers.set('cache-control', 'private, max-age=3600');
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

// Uploads, from the app and from the browser form alike. A Worker takes at most 100 MB per request,
// and a long call or a Zoom video runs to hundreds, so the file is sent in parts into an R2
// multipart upload, which is then completed.
// The recording gets its id when the upload starts (the form already knows when the call started),
// so the file lands in its final place. Transcription is a separate request
// (POST /api/recordings/:id/transcribe).

/**
 * Containers whose AAC audio the worker can cut voice samples from (src/mp4.ts). `.qta` is what
 * Voice Memos on a Mac hands over: a QuickTime file with only audio in it.
 */
const UPLOAD_TYPES: Record<string, string> = { m4a: 'audio/mp4', mp4: 'video/mp4', mov: 'video/quicktime', qta: 'audio/quicktime' };

/** The file extension ElevenLabs is told, from the stored content type. */
function audioExtension(contentType: string | undefined): string {
  return contentType?.includes('quicktime') ? 'mov' : contentType === 'video/mp4' ? 'mp4' : 'm4a';
}
/** R2 wants every part but the last of one size, at least 5 MiB. */
export const UPLOAD_PART_BYTES = 10 * 1024 * 1024;

function uploadType(fileName: unknown): string {
  const extension = typeof fileName === 'string' ? fileName.split('.').pop()?.toLowerCase() ?? '' : '';
  const type = UPLOAD_TYPES[extension];
  if (!type) throw new HttpError(415, 'Upload an .m4a, .qta, .mp4 or .mov file (Voice Memos, Zoom cloud recordings)');
  return type;
}

function uploadId(value: string): string {
  if (!isId(value, 'rec')) throw new HttpError(400, 'Invalid upload id');
  return value;
}

function sourceIdOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !SOURCE_ID_PATTERN.test(value)) throw new HttpError(400, 'sourceId must be 1-128 letters, digits, ".", "_" or "-"');
  return value;
}

/**
 * POST /api/uploads {fileName, startedAt, sourceId?}: starts an upload; answers the id the recording
 * will have. `sourceId` is the app's own id for the call: sent again, it is the same recording.
 */
export async function startUpload(env: AppEnv, body: Record<string, unknown>) {
  const contentType = uploadType(body.fileName);
  const { startedAt } = callDetails(body.startedAt, null, null, null, 'startedAt');
  const sourceId = sourceIdOf(body.sourceId);
  const known = sourceId ? await env.DB.prepare('SELECT id FROM recordings WHERE source_id = ?').bind(sourceId).first<{ id: string }>() : null;
  const id = known?.id ?? newId('rec', Date.parse(startedAt));
  const upload = await env.FILES.createMultipartUpload(audioKey(id), { httpMetadata: { contentType } });
  return { id, uploadId: upload.uploadId, partBytes: UPLOAD_PART_BYTES };
}

/** PUT /api/uploads/:id/parts/:n?uploadId=…: one part of the file (the body). */
export async function uploadPart(env: AppEnv, id: string, upload: string, partNumber: number, request: Request) {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) throw new HttpError(400, 'Invalid part number');
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > UPLOAD_PART_BYTES) throw new HttpError(400, `A part must be 1 byte to ${UPLOAD_PART_BYTES} bytes`);
  const part = await env.FILES.resumeMultipartUpload(audioKey(uploadId(id)), upload).uploadPart(partNumber, bytes);
  return { partNumber: part.partNumber, etag: part.etag };
}

/** DELETE /api/uploads/:id?uploadId=…: gives up an upload (R2 drops unfinished ones after a week anyway). */
export async function abortUpload(env: AppEnv, id: string, upload: string) {
  await env.FILES.resumeMultipartUpload(audioKey(uploadId(id)), upload).abort();
  return { status: 'aborted' };
}

/**
 * POST /api/uploads/:id/complete {uploadId, parts, startedAt, durationSeconds, app, title, sourceId?,
 * levels?}: joins the parts and creates the recording, not transcribed yet. `levels` is the
 * loudness of both channels, which the app measures.
 */
export async function completeUpload(env: AppEnv, id: string, body: Record<string, unknown>) {
  uploadId(id);
  const call = callDetails(body.startedAt, body.durationSeconds, body.app ?? 'Upload', body.title, 'startedAt');
  const upload = str(body.uploadId);
  if (!upload || !Array.isArray(body.parts) || body.parts.length === 0) throw new HttpError(400, 'Send uploadId and parts');
  const parts = body.parts.map((p) => {
    const part = p as { partNumber?: unknown; etag?: unknown };
    if (typeof part.partNumber !== 'number' || typeof part.etag !== 'string') throw new HttpError(400, 'parts must be [{partNumber, etag}]');
    return { partNumber: part.partNumber, etag: part.etag };
  });
  const sourceId = sourceIdOf(body.sourceId);
  let levels: Levels | null = null;
  if (body.levels !== undefined && body.levels !== null) {
    levels = parseLevels(body.levels);
    if (!levels) throw new HttpError(400, 'levels must be {windowMs, mic[], system[]}');
  }
  const object = await env.FILES.resumeMultipartUpload(audioKey(id), upload).complete(parts);
  if (sourceId) {
    // Two uploads of one call that both started before either was finished: the first one stays.
    if ((await upsertFromApp(env, id, sourceId, call)) !== id) {
      await env.FILES.delete(audioKey(id));
      throw new HttpError(409, 'This call was uploaded meanwhile; start the upload again');
    }
  } else {
    await env.DB.prepare(
      `INSERT INTO recordings (id, status, started_at, utc_offset_minutes, duration_seconds, app, title) VALUES (?, 'uploaded', ?, ?, ?, ?, ?)`,
    )
      .bind(id, call.startedAt, call.utcOffsetMinutes, call.durationSeconds, call.app, call.title)
      .run();
  }
  if (levels) await env.FILES.put(levelsKey(id), JSON.stringify(levels));
  console.log(`Uploaded ${id}, started ${call.startedAt} (${(object.size / 1_048_576).toFixed(1)} MB)`);
  return { id };
}

/**
 * POST /api/recordings/:id/transcribe: starts transcribing a
 * recording that is not transcribed yet (?force=1: again). The transcription itself runs in the
 * background (`TranscribeWorkflow`), whoever asked for it may leave; the recording's status says
 * how it went: 'transcribing', then 'transcribed' or 'failed'.
 */
export async function transcribeRecording(env: AppEnv, id: string, url: URL): Promise<{ id: string; status: string }> {
  const recording = await requireRecording(env, id);
  const force = url.searchParams.get('force') === '1';
  if (recording.status === 'transcribed' && !force) return { id, status: 'transcribed' };
  if (recording.status === 'transcribing' && !force && Date.now() - Date.parse(recording.updated_at) < STALE_TRANSCRIBING_MS) {
    return { id, status: 'transcribing' };
  }
  if (!(await env.FILES.head(audioKey(id)))) throw new HttpError(404, 'The audio is missing; upload it again');
  await setStatus(env, id, 'transcribing', null);
  await env.TRANSCRIBE.create({ params: { id } });
  return { id, status: 'transcribing' };
}

/**
 * One attempt to transcribe a recording, run by `TranscribeWorkflow`. Throws when it fails; an
 * `SttError` that is `permanent` will fail again the same way.
 */
/** A broken answer (see `brokenWord`) is not kept: the attempt fails and the next one asks again. */
function rejectBroken(stt: SttResponse): void {
  const word = brokenWord(stt);
  if (!word) return;
  const at = `${formatTimestamp(word.start ?? 0)}-${formatTimestamp(word.end ?? 0)}`;
  throw new SttError(`ElevenLabs returned a broken transcript: one word lasts ${at}`, false);
}

export async function transcribeNow(env: AppEnv, id: string): Promise<void> {
  const key = audioKey(id);
  const head = await env.FILES.head(key);
  if (!head) throw new SttError('The audio is missing; upload it again', true);
  const levels = await storedLevels(env, id);
  // Says the transcription is alive: one marked as running long after this is taken for abandoned.
  await setStatus(env, id, 'transcribing', null);
  const started = Date.now();
  const model = env.STT_MODEL.trim() || 'scribe_v3';
  const megabytes = (head.size / 1_048_576).toFixed(1);
  const type = head.httpMetadata?.contentType;

  const read = async (offset: number, length: number): Promise<Uint8Array> => {
    const object = await env.FILES.get(key, { range: { offset, length } });
    if (!object) throw new SttError('The audio is missing; upload it again', true);
    return new Uint8Array(await object.arrayBuffer());
  };
  // Only the audio track is sent, as an ADTS stream cut out of the file without decoding: a Voice
  // Memos file or a video carries much else. A file whose audio is not AAC goes whole.
  const track = await readAacTrack(read, head.size).catch(() => null);
  let pieces: [number, number][] = [];
  if (track) {
    const duration = track.times[track.times.length - 1];
    const bytesPerSecond = adtsLength(track, 0, track.sizes.length) / Math.max(duration, 1);
    // A piece is at most 90 minutes and, cut as late as it may be, under PIECE_MAX_BYTES.
    const seconds = Math.min(PIECE_SECONDS, Math.max(600, PIECE_MAX_BYTES / bytesPerSecond - PIECE_CUT_WINDOW_SECONDS));
    pieces = planPieces(duration, quietestIn(track, levels), seconds);
  }

  let stt: SttResponse;
  if (!track) {
    console.log(`Transcribing ${id} (${megabytes} MB) with ElevenLabs ${model}...`);
    const audio = await env.FILES.get(key);
    if (!audio) throw new SttError('The audio is missing; upload it again', true);
    const answer = await transcribe(env, audio, `${id}.${audioExtension(type)}`, type);
    // Kept before anything else can fail: the money is spent either way.
    if (answer.costUsd !== null) await addTranscriptionCost(env, id, answer.costUsd);
    rejectBroken(answer.stt);
    stt = answer.stt;
  } else {
    const cuts = pieces.length > 1 ? ` in ${pieces.length} pieces, cut at ${pieces.slice(1).map(([at]) => formatTimestamp(at)).join(', ')}` : '';
    console.log(`Transcribing ${id} (${megabytes} MB) with ElevenLabs ${model}${cuts}...`);
    const done: { start: number; stt: SttResponse }[] = [];
    for (const [from, to] of pieces) {
      // A piece transcribed by an earlier attempt that failed later is not paid for twice.
      const pieceKey = `${piecesPrefix(id)}${Math.round(from * 1000)}-${Math.round(to * 1000)}.json`;
      let piece = (await (await env.FILES.get(pieceKey))?.json<SttResponse>()) ?? null;
      if (!piece) {
        const [first, end] = framesBetween(track, from, to);
        const chunks = adtsChunks(read, track, first, end);
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await chunks.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
        });
        const answer = await transcribe(env, { size: adtsLength(track, first, end), body }, `${id}-${done.length + 1}.aac`, 'audio/aac');
        if (answer.costUsd !== null) await addTranscriptionCost(env, id, answer.costUsd);
        rejectBroken(answer.stt);
        piece = answer.stt;
        await env.FILES.put(pieceKey, JSON.stringify(piece));
        console.log(`Transcribed ${id}, piece ${done.length + 1} of ${pieces.length} (${formatTimestamp(from)}-${formatTimestamp(to)})`);
      }
      done.push({ start: from, stt: piece });
    }
    stt = joinPieces(done);
  }
  console.log(`Transcribed ${id} in ${Math.round((Date.now() - started) / 1000)} s`);
  await saveTranscript(env, id, stt, levels, libraryNames(env));
  const kept = await env.FILES.list({ prefix: piecesPrefix(id) });
  if (kept.objects.length > 0) await env.FILES.delete(kept.objects.map((o) => o.key));
}

/**
 * Where a recording is quietest between two moments: by the loudness of its channels when the app
 * measured it, otherwise by the size of its audio frames (the encoder spends few bytes on silence).
 */
function quietestIn(track: AacTrack, levels: Levels | null): (from: number, to: number) => number {
  if (levels) {
    const loudest = levels.mic.map((mic, i) => Math.max(mic, levels.system[i] ?? mic));
    return (from, to) => quietestMoment(loudest, levels.windowMs / 1000, from, to);
  }
  return (from, to) => quietestMoment(track.sizes, 1024 / track.sampleRate, from, to);
}

/** A transcription gave up: the recording says why, and can be started again. */
export async function transcriptionFailed(env: AppEnv, id: string, message: string): Promise<void> {
  console.error(`Transcription of ${id} failed: ${message}`);
  await setStatus(env, id, 'failed', message);
}

/** The recording as console text, printed to the worker's log as well. */
export async function transcriptResult(env: AppEnv, id: string, url: URL, status: string, print = true): Promise<TranscriptResult> {
  const recording = await requireRecording(env, id);
  const [speakers, words] = await Promise.all([speakersOf(env.DB, id), storedWords(env.FILES, id)]);
  const text = renderRecording(recording, speakers, words, url.origin);
  if (print) console.log(`\n${text}\n`);
  return { id, status, language: recording.language, speakers, dialogue: text };
}

export async function listRecordings(env: AppEnv) {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.title, r.app, r.started_at AS startedAt, r.utc_offset_minutes AS offset, r.duration_seconds AS durationSeconds, r.status, r.error,
            r.language, r.transcription_cost_usd AS transcriptionCostUsd,
            (SELECT COUNT(*) FROM recording_speakers rs WHERE rs.recording_id = r.id AND rs.match != 'minor') AS voices,
            (SELECT COUNT(*) FROM recording_speakers rs WHERE rs.recording_id = r.id AND rs.match = 'unknown') AS unknownVoices,
            (SELECT GROUP_CONCAT(COALESCE(p.name, CASE WHEN p.is_me THEN 'Me' END), ', ')
             FROM recording_speakers rs JOIN people p ON p.id = rs.person_id WHERE rs.recording_id = r.id) AS people,
            (SELECT GROUP_CONCAT(DISTINCT rs.person_id)
             FROM recording_speakers rs WHERE rs.recording_id = r.id AND rs.person_id IS NOT NULL) AS personIds
     FROM recordings r ORDER BY r.started_at DESC`,
  ).all<{ startedAt: string; offset: number; personIds: string | null }>();
  // personIds: everyone heard in the call, for the list's filter by people.
  return results.map(({ offset, personIds, ...r }) => ({
    ...r,
    startedAt: localStart(r.startedAt, offset),
    personIds: personIds ? personIds.split(',') : [],
  }));
}

/**
 * GET /api/recordings/:id. `startedAt` is the clock of the place the call was recorded in, with its
 * UTC offset. `transcript` is the dialogue as plain text ("Name: words" lines, nothing else), the
 * form to read, copy or index; `dialogue` is the same turns with their start times, for the player.
 */
export async function recordingDetail(env: AppEnv, id: string) {
  const recording = await requireRecording(env, id);
  const [speakers, words, audio] = await Promise.all([speakersOf(env.DB, id), storedWords(env.FILES, id), env.FILES.head(audioKey(id))]);
  const dialogue = dialogueOf(words ?? [], speakers);
  return {
    id: recording.id,
    title: recording.title,
    app: recording.app,
    startedAt: localStart(recording.started_at, recording.utc_offset_minutes),
    durationSeconds: recording.duration_seconds,
    /** The size of the audio file, in bytes; null when the file is missing. */
    audioBytes: audio?.size ?? null,
    status: recording.status,
    error: recording.error,
    language: recording.language,
    transcriptionCostUsd: recording.transcription_cost_usd,
    transcript: words === null ? null : dialogue.text,
    dialogue: dialogue.turns,
    speakers,
    /** By recipient: a voice's label, or "all". */
    followUps: parseFollowUps(recording.follow_ups),
    minSpeechSeconds: SAMPLE_MIN_SPEECH_SECONDS,
  };
}

/** The channel levels the app sent with a recording; null for an upload from the browser. */
export async function storedLevels(env: AppEnv, id: string): Promise<Levels | null> {
  const stored = await env.FILES.get(levelsKey(id));
  return stored ? parseLevels(await stored.json()) : null;
}

export async function requireRecording(env: AppEnv, id: string): Promise<RecordingRow> {
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new HttpError(404, `No recording ${id}`);
  return recording;
}

/** Reads the speaker library at most once, and only when a transcript has a voice we do not know. */
function libraryNames(env: AppEnv): LibraryNames {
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

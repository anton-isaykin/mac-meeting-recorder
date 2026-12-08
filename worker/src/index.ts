// MeetingRecorder transcription worker.
//
// The macOS app uploads every finished recording here in one request:
//   POST /recording   multipart/form-data: metadata (JSON), levels (JSON), then the audio (.m4a).
//                     The audio goes to R2, ElevenLabs transcribes it (speaker diarization), each
//                     voice is linked to a person, and the dialogue is printed and returned.
// People (the voices) can then be renamed and merged; see GET / for all endpoints.
import { parseLevels } from './dialogue.ts';
import type { Levels, SttResponse } from './dialogue.ts';
import { SttError, transcribe } from './elevenlabs.ts';
import { MultipartError, readUpload } from './multipart.ts';
import {
  aliasStatement,
  createPerson,
  findByName,
  getPerson,
  getRecording,
  nameKey,
  removeOrphansStatement,
  renderRecording,
  saveTranscript,
  speakersOf,
} from './store.ts';

type AppEnv = Env & { INGEST_TOKEN?: string };

const HELP = `MeetingRecorder transcription worker

POST  /recording                        multipart/form-data, in this order: "metadata" (JSON with
                                        "id"), "levels" (JSON, optional), "audio" (the .m4a, last):
                                        store, transcribe and print it
                                        (?force=1 transcribes again even if it was done before)
POST  /recordings/:id/rebuild           relink voices from the stored transcript (no new transcription)
GET   /recordings                       list recordings
GET   /recordings/:id                   the dialogue as text (?format=json for data); also prints it
PUT   /recordings/:id/speakers/:label   {"personId":7} or {"name":"Maria Ivanova"}: who this voice is
GET   /people                           everyone heard so far, with their ids
PATCH /people/:id                       {"name":"Maria Ivanova"}: rename
POST  /people/:id/merge                 {"into":3}: person :id is the same as person 3
`;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** A transcription still marked as running after this long is treated as abandoned. */
const STALE_TRANSCRIBING_MS = 30 * 60 * 1000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const appEnv = env as AppEnv;
    try {
      // Without a token anyone could upload and read transcripts: on a public host, refuse.
      if (!appEnv.INGEST_TOKEN && !LOCAL_HOSTS.has(new URL(request.url).hostname)) {
        throw new HttpError(503, 'Set the INGEST_TOKEN secret first: without it the worker answers only on localhost');
      }
      if (appEnv.INGEST_TOKEN && request.headers.get('authorization') !== `Bearer ${appEnv.INGEST_TOKEN}`) {
        throw new HttpError(401, 'Missing or wrong bearer token');
      }
      return await route(request, appEnv);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error('Unexpected error:', error);
      return json({ error: String(error) }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const method = request.method;

  if (parts.length === 0 && method === 'GET') return new Response(HELP);
  if (parts.length === 1 && parts[0] === 'recording' && method === 'POST') return receiveRecording(request, env, url);

  if (parts[0] === 'recordings') {
    if (parts.length === 1 && method === 'GET') return listRecordings(env);
    const id = parts[1];
    if (!ID_PATTERN.test(id)) throw new HttpError(400, 'Invalid recording id');
    if (parts.length === 2 && method === 'GET') return showRecording(env, id, url);
    if (parts.length === 3 && parts[2] === 'rebuild' && method === 'POST') return rebuildRecording(env, id, url);
    if (parts.length === 4 && parts[2] === 'speakers' && method === 'PUT') return assignSpeaker(request, env, id, parts[3], url);
  }

  if (parts[0] === 'people') {
    if (parts.length === 1 && method === 'GET') return listPeople(env);
    const personId = Number(parts[1]);
    if (!Number.isInteger(personId)) throw new HttpError(400, 'Invalid person id');
    if (parts.length === 2 && method === 'PATCH') return renamePerson(request, env, personId);
    if (parts.length === 3 && parts[2] === 'merge' && method === 'POST') return mergePerson(request, env, personId);
  }

  throw new HttpError(404, `No route for ${method} ${url.pathname}. GET / lists the endpoints.`);
}

// MARK: Recordings

/** POST /recording: stores the audio, then transcribes it. */
async function receiveRecording(request: Request, env: AppEnv, url: URL): Promise<Response> {
  const length = Number(request.headers.get('content-length'));
  if (!request.body || !Number.isFinite(length) || length <= 0) {
    throw new HttpError(411, 'Send the recording as multipart/form-data with a Content-Length');
  }
  let upload;
  try {
    upload = await readUpload(request.body, request.headers.get('content-type') ?? '', length, 'audio');
  } catch (error) {
    if (error instanceof MultipartError) throw new HttpError(error.status, error.message);
    throw error;
  }

  let metadata: Record<string, unknown>;
  let levels: Levels | null = null;
  let id: string;
  try {
    metadata = parseJsonObject(upload.fields.get('metadata') ?? '{}', 'metadata');
    id = str(metadata.id) ?? upload.fields.get('id') ?? '';
    if (!ID_PATTERN.test(id)) throw new HttpError(400, 'metadata.id must be 1-128 letters, digits, ".", "_" or "-"');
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
    env.FILES.put(audioKey(id), readable, { httpMetadata: { contentType: 'audio/mp4' } }),
    upload.file.pipeTo(writable),
  ]);
  for (const result of [piped, put]) {
    if (result.status === 'rejected') {
      if (result.reason instanceof MultipartError) throw new HttpError(result.reason.status, result.reason.message);
      throw result.reason;
    }
  }
  await env.DB.prepare(
    `INSERT INTO recordings (id, status, audio_bytes) VALUES (?1, 'uploaded', ?2)
     ON CONFLICT (id) DO UPDATE SET audio_bytes = ?2,
       status = CASE WHEN status IN ('transcribed', 'transcribing') THEN status ELSE 'uploaded' END,
       updated_at = CASE WHEN status = 'transcribing' THEN updated_at ELSE strftime('%Y-%m-%dT%H:%M:%SZ', 'now') END`,
  )
    .bind(id, upload.fileBytes)
    .run();
  console.log(`Received ${id} (${(upload.fileBytes / 1_048_576).toFixed(1)} MB)`);
  return transcribeRecording(env, id, metadata, levels, url);
}

async function transcribeRecording(
  env: AppEnv,
  id: string,
  metadata: Record<string, unknown>,
  levels: Levels | null,
  url: URL,
): Promise<Response> {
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
  if (levels) await env.FILES.put(levelsKey(id), JSON.stringify(levels));

  const force = url.searchParams.get('force') === '1';
  if (recording.status === 'transcribed' && !force) {
    return respondWithTranscript(env, id, url, 'already transcribed');
  }
  if (
    recording.status === 'transcribing' &&
    !force &&
    Date.now() - Date.parse(recording.updated_at) < STALE_TRANSCRIBING_MS
  ) {
    throw new HttpError(409, 'This recording is being transcribed right now; try again later');
  }

  const audio = await env.FILES.get(audioKey(id));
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
  await env.FILES.put(transcriptKey(id), JSON.stringify(stt));
  await saveTranscript(env.DB, id, stt, levels);
  return respondWithTranscript(env, id, url, 'transcribed');
}

/** Links the voices again from the stored transcript and levels, without paying for a new transcription. */
async function rebuildRecording(env: AppEnv, id: string, url: URL): Promise<Response> {
  const stored = await env.FILES.get(transcriptKey(id));
  if (!stored) throw new HttpError(404, 'This recording has no stored transcript');
  const stt = (await stored.json()) as SttResponse;
  const levelsObject = await env.FILES.get(levelsKey(id));
  const levels = levelsObject ? parseLevels(await levelsObject.json()) : null;
  await saveTranscript(env.DB, id, stt, levels);
  return respondWithTranscript(env, id, url, 'rebuilt');
}

async function showRecording(env: AppEnv, id: string, url: URL): Promise<Response> {
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new HttpError(404, 'No such recording');
  if (url.searchParams.get('format') === 'json') return respondWithTranscript(env, id, url, recording.status, false);
  const text = await renderRecording(env.DB, recording, url.origin);
  console.log(`\n${text}\n`);
  return new Response(`${text}\n`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

async function listRecordings(env: AppEnv): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.file, r.app, r.started_at, r.duration_seconds, r.status, r.error, r.language,
            (SELECT COUNT(*) FROM recording_speakers rs WHERE rs.recording_id = r.id AND rs.match != 'minor') AS voices
     FROM recordings r ORDER BY COALESCE(r.started_at, r.created_at) DESC`,
  ).all();
  return json(results);
}

/** Says who a voice of one recording is: an existing person (by id or name) or a new person with that name. */
async function assignSpeaker(request: Request, env: AppEnv, id: string, label: string, url: URL): Promise<Response> {
  const speaker = await env.DB.prepare('SELECT inferred_name FROM recording_speakers WHERE recording_id = ? AND label = ?')
    .bind(id, label)
    .first<{ inferred_name: string | null }>();
  if (!speaker) throw new HttpError(404, `Recording ${id} has no voice ${label}`);
  const body = await readJson(request);

  let personId: number;
  if (typeof body.personId === 'number') {
    if (!(await getPerson(env.DB, body.personId))) throw new HttpError(404, `No person #${body.personId}`);
    personId = body.personId;
  } else if (typeof body.name === 'string' && body.name.trim()) {
    personId = (await findByName(env.DB, body.name, true)) ?? (await createPerson(env.DB, body.name.trim(), 'user'));
  } else {
    throw new HttpError(400, 'Send {"personId": N} or {"name": "..."}');
  }

  const statements = [
    env.DB.prepare(`UPDATE recording_speakers SET person_id = ?, match = 'manual' WHERE recording_id = ? AND label = ?`).bind(
      personId,
      id,
      label,
    ),
    aliasStatement(env.DB, personId, speaker.inferred_name),
    removeOrphansStatement(env.DB),
  ].filter((s): s is D1PreparedStatement => s !== null);
  await env.DB.batch(statements);
  return respondWithTranscript(env, id, url, 'updated');
}

async function respondWithTranscript(env: AppEnv, id: string, url: URL, status: string, print = true): Promise<Response> {
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new HttpError(404, 'No such recording');
  const text = await renderRecording(env.DB, recording, url.origin);
  if (print) console.log(`\n${text}\n`);
  return json({
    id,
    status,
    language: recording.language,
    speakers: await speakersOf(env.DB, id),
    dialogue: text,
  });
}

async function setStatus(env: AppEnv, id: string, status: string, error: string | null): Promise<void> {
  await env.DB.prepare(
    `UPDATE recordings SET status = ?, error = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  )
    .bind(status, error, id)
    .run();
}

// MARK: People

async function listPeople(env: AppEnv): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.name, p.is_me, p.name_source,
            (SELECT GROUP_CONCAT(alias_key, ', ') FROM person_aliases a WHERE a.person_id = p.id) AS aliases,
            COUNT(DISTINCT rs.recording_id) AS recordings,
            MAX(r.started_at) AS last_heard
     FROM people p
     LEFT JOIN recording_speakers rs ON rs.person_id = p.id
     LEFT JOIN recordings r ON r.id = rs.recording_id
     GROUP BY p.id ORDER BY p.is_me DESC, last_heard DESC`,
  ).all();
  return json(results);
}

async function renamePerson(request: Request, env: AppEnv, personId: number): Promise<Response> {
  const person = await getPerson(env.DB, personId);
  if (!person) throw new HttpError(404, `No person #${personId}`);
  const body = await readJson(request);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) throw new HttpError(400, 'Send {"name": "..."}');
  const statements = [
    env.DB.prepare(`UPDATE people SET name = ?, name_key = ?, name_source = 'user' WHERE id = ?`).bind(
      name,
      nameKey(name),
      personId,
    ),
    // The name heard in calls stays an alias, so the next call that uses it finds this person.
    person.name_source === 'inferred' ? aliasStatement(env.DB, personId, person.name) : null,
  ].filter((s): s is D1PreparedStatement => s !== null);
  await env.DB.batch(statements);
  console.log(`Person #${personId} is now "${name}"`);
  return json(await getPerson(env.DB, personId));
}

async function mergePerson(request: Request, env: AppEnv, personId: number): Promise<Response> {
  const body = await readJson(request);
  const into = typeof body.into === 'number' ? body.into : NaN;
  if (!Number.isInteger(into) || into === personId) throw new HttpError(400, 'Send {"into": N} with another person id');
  const [from, target] = await Promise.all([getPerson(env.DB, personId), getPerson(env.DB, into)]);
  if (!from) throw new HttpError(404, `No person #${personId}`);
  if (!target) throw new HttpError(404, `No person #${into}`);
  if (from.is_me) throw new HttpError(400, 'Merge the other person into you instead (swap the ids)');

  const statements = [
    env.DB.prepare(`UPDATE recording_speakers SET person_id = ?, match = 'manual' WHERE person_id = ?`).bind(into, personId),
    env.DB.prepare(
      `INSERT INTO person_aliases (person_id, alias_key) SELECT ?, alias_key FROM person_aliases WHERE person_id = ?
       ON CONFLICT DO NOTHING`,
    ).bind(into, personId),
    aliasStatement(env.DB, into, from.name),
    env.DB.prepare('DELETE FROM people WHERE id = ?').bind(personId),
  ].filter((s): s is D1PreparedStatement => s !== null);
  await env.DB.batch(statements);
  console.log(`Person #${personId} merged into #${into}`);
  return json(await getPerson(env.DB, into));
}

// MARK: Helpers

const audioKey = (id: string) => `audio/${id}.m4a`;
const levelsKey = (id: string) => `levels/${id}.json`;
const transcriptKey = (id: string) => `transcripts/${id}.json`;

function parseJsonObject(text: string, field: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, `${field} must be a JSON object`);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'The body must be a JSON object');
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}


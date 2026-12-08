// MeetingRecorder transcription worker.
//
// The macOS app uploads every finished recording here in one request:
//   POST /recording   multipart/form-data: metadata (JSON), levels (JSON), then the audio (.m4a).
//                     The audio goes to R2, ElevenLabs transcribes it (speaker diarization matched
//                     against its speaker library), each voice is linked to a person, and the
//                     dialogue is printed and returned.
// Voices ElevenLabs did not recognize are named on the recording's page (GET /recordings/:id in a
// browser): the worker then registers a sample of the voice in the speaker library, so the next call
// recognizes it, and relabels the stored transcript as if ElevenLabs had recognized it right away.
import { isAnonymousLabel, parseLevels, relabel, sampleSpans } from './dialogue.ts';
import type { Levels, SttResponse } from './dialogue.ts';
import { authenticate } from './auth.ts';
import type { AuthEnv } from './auth.ts';
import {
  LIBRARY_SAMPLE_MAX_SECONDS,
  LIBRARY_SAMPLE_MIN_SECONDS,
  LibraryError,
  SttError,
  addToLibrary,
  listLibrary,
  transcribe,
} from './elevenlabs.ts';
import { Mp4Error, frameSeconds, framesInSpans, readAacTrack, readAdts } from './mp4.ts';
import { MultipartError, readUpload } from './multipart.ts';
import { recordingPage, recordingsPage } from './pages.ts';
import {
  aliasStatement,
  createPerson,
  displayName,
  findByName,
  getPerson,
  getRecording,
  nameKey,
  recordingsOf,
  removeOrphansStatement,
  renderRecording,
  saveTranscript,
  speakersOf,
  writeTranscript,
} from './store.ts';
import type { LibraryNames, RecordingRow } from './store.ts';

type AppEnv = Env & AuthEnv;

const HELP = `MeetingRecorder transcription worker

POST  /recording                        multipart/form-data, in this order: "metadata" (JSON with
                                        "id"), "levels" (JSON, optional), "audio" (the .m4a, last):
                                        store, transcribe and print it
                                        (?force=1 transcribes again even if it was done before)
POST  /recordings/:id/rebuild           relink voices from the stored transcript (no new transcription)
GET   /recordings                       list recordings (a page in a browser)
GET   /recordings/:id                   the dialogue as text (?format=json for data; in a browser, a
                                        page to listen to the voices and name them); also prints it
GET   /recordings/:id/speakers/:label/sample
                                        the audio of one voice (audio/aac), as sent to the speaker library
PUT   /recordings/:id/speakers/:label   {"personId":7} or {"name":"Maria Ivanova"}: who this voice is;
                                        an unknown voice (speaker_N) is also registered in the
                                        ElevenLabs speaker library
GET   /people                           everyone heard so far, with their ids and voice profiles
PATCH /people/:id                       {"name":"Maria Ivanova"}: rename
POST  /people/:id/merge                 {"into":3}: person :id is the same as person 3
GET   /auth/logout                      sign out of the browser session

Every request needs "Authorization: Bearer <INGEST_TOKEN>" or a Google sign-in (/auth/login).
`;

const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** A voice with less speech than this is not registered in the speaker library: too little to learn from. */
const SAMPLE_MIN_SPEECH_SECONDS = 4;
/** Shorter samples are repeated up to this length, because the library wants more than 10 seconds. */
const SAMPLE_TARGET_SECONDS = LIBRARY_SAMPLE_MIN_SECONDS + 1.5;
/** Leaves room under the library's 60-second limit for the frames around the speech. */
const SAMPLE_MAX_SPEECH_SECONDS = LIBRARY_SAMPLE_MAX_SECONDS - 5;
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
      // Everything needs the app's bearer token or a Google sign-in (see auth.ts).
      const refused = await authenticate(request, appEnv);
      if (refused) return refused;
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

  const wantsPage =
    method === 'GET' && !url.searchParams.has('format') && (request.headers.get('accept') ?? '').includes('text/html');
  if (parts.length === 0 && method === 'GET') return wantsPage ? listRecordingsPage(env) : new Response(HELP);
  if (parts.length === 1 && parts[0] === 'recording' && method === 'POST') return receiveRecording(request, env, url);

  if (parts[0] === 'recordings') {
    if (parts.length === 1 && method === 'GET') return wantsPage ? listRecordingsPage(env) : listRecordings(env);
    const id = parts[1];
    if (!ID_PATTERN.test(id)) throw new HttpError(400, 'Invalid recording id');
    if (parts.length === 2 && method === 'GET') return wantsPage ? showRecordingPage(env, id) : showRecording(env, id, url);
    if (parts.length === 5 && parts[2] === 'speakers' && parts[4] === 'sample' && method === 'GET') {
      return voiceSample(env, id, parts[3]);
    }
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
  await saveTranscript(env.DB, id, stt, levels, libraryNames(env));
  return respondWithTranscript(env, id, url, 'transcribed');
}

/** Links the voices again from the stored transcript and levels, without paying for a new transcription. */
async function rebuildRecording(env: AppEnv, id: string, url: URL): Promise<Response> {
  if (!(await getRecording(env.DB, id))) throw new HttpError(404, 'No such recording');
  const stt = await storedTranscript(env, id);
  const levelsObject = await env.FILES.get(levelsKey(id));
  const levels = levelsObject ? parseLevels(await levelsObject.json()) : null;
  await saveTranscript(env.DB, id, stt, levels, libraryNames(env));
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

/**
 * Says who a voice of one recording is: an existing person (by id or name) or a new person with that
 * name. A voice ElevenLabs did not recognize (speaker_N) is registered in the speaker library from a
 * sample of this recording, and the stored transcript is relabeled as if ElevenLabs had recognized
 * it, so the voice looks the same as one recognized in a later call.
 */
async function assignSpeaker(request: Request, env: AppEnv, id: string, label: string, url: URL): Promise<Response> {
  const speaker = await env.DB.prepare('SELECT match FROM recording_speakers WHERE recording_id = ? AND label = ?')
    .bind(id, label)
    .first<{ match: string }>();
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

  let stt = await storedTranscript(env, id);
  const outcome: VoiceOutcome = isAnonymousLabel(label)
    ? await registerVoice(env, id, label, personId, stt)
    : { kind: 'kept' };
  // The voice gets a library label when it was registered now, or when the library already has
  // this person's voice and refused a second, too similar profile.
  const newLabel = outcome.kind === 'registered' || outcome.kind === 'known' ? outcome.voiceId : null;
  if (newLabel) {
    stt = relabel(stt, label, newLabel);
    await env.FILES.put(transcriptKey(id), JSON.stringify(stt));
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE recording_speakers SET label = ?, person_id = ?, match = ? WHERE recording_id = ? AND label = ?`,
    ).bind(newLabel ?? label, personId, outcome.kind === 'registered' ? 'enrolled' : 'manual', id, label),
    removeOrphansStatement(env.DB),
  ]);
  const note = outcomeNote(outcome);
  await writeTranscript(env.DB, id, stt);
  console.log(`Recording ${id}: ${label} is person #${personId}; ${note}`);
  return respondWithTranscript(env, id, url, note);
}

type VoiceOutcome =
  /** A new profile of the person is in the speaker library. */
  | { kind: 'registered'; voiceId: string; seconds: number }
  /** The library refused the sample as too similar to a profile of the same person. */
  | { kind: 'known'; voiceId: string }
  /** The library refused the sample as too similar to someone else's profile. */
  | { kind: 'conflict'; voiceId: string; owner: string }
  /** The voice says too little on its own to register it. */
  | { kind: 'short' }
  /** The voice already had a library label. */
  | { kind: 'kept' };

function outcomeNote(outcome: VoiceOutcome): string {
  switch (outcome.kind) {
    case 'registered':
      return `registered voice ${outcome.voiceId} in the speaker library (${outcome.seconds.toFixed(1)} s of speech)`;
    case 'known':
      return `the speaker library already has this voice as ${outcome.voiceId}; no new profile`;
    case 'conflict':
      return (
        `not registered: the speaker library finds this voice too similar to ${outcome.owner} (${outcome.voiceId}). ` +
        `If that profile is wrong, delete it and name the voice again.`
      );
    case 'short':
      return `not registered in the speaker library: less than ${SAMPLE_MIN_SPEECH_SECONDS} s of this voice speaking alone`;
    case 'kept':
      return 'updated';
  }
}

/**
 * Cuts the speech of one voice out of the recording and registers it in the speaker library as a
 * new profile of the person.
 */
async function registerVoice(
  env: AppEnv,
  recordingId: string,
  label: string,
  personId: number,
  stt: SttResponse,
): Promise<VoiceOutcome> {
  const sample = await cutSample(env, recordingId, stt, label, SAMPLE_TARGET_SECONDS);
  if (!sample || sample.speechSeconds < SAMPLE_MIN_SPEECH_SECONDS) return { kind: 'short' };

  const person = (await getPerson(env.DB, personId))!;
  const name = displayName({ id: person.id, name: person.name, isMe: person.is_me === 1 }, label);
  const { results } = await env.DB.prepare('SELECT id FROM voices WHERE person_id = ?').bind(personId).all<{ id: string }>();
  const taken = new Set(results.map((r) => r.id));
  // A profile id that is free here may still be left over in the library (e.g. after a database
  // reset), so try the next one when ElevenLabs says it exists.
  for (let n = 1, tries = 0; tries < 5; n++) {
    const voiceId = n === 1 ? `person-${personId}` : `person-${personId}-${n}`;
    if (taken.has(voiceId)) continue;
    tries++;
    try {
      await addToLibrary(env, voiceId, name, sample.bytes);
    } catch (error) {
      if (!(error instanceof LibraryError)) throw error;
      if (error.status === 400 && error.message.includes('already exists')) continue;
      const similar = /too similar to existing speaker '([^']+)'/.exec(error.message)?.[1];
      if (similar) return similarOutcome(env, similar, personId);
      throw new HttpError(502, `Could not register the voice: ${error.message}`);
    }
    await env.DB.prepare('INSERT INTO voices (id, person_id, recording_id, label, sample_seconds) VALUES (?, ?, ?, ?, ?)')
      .bind(voiceId, personId, recordingId, label, Math.round(sample.speechSeconds * 10) / 10)
      .run();
    return { kind: 'registered', voiceId, seconds: sample.speechSeconds };
  }
  throw new HttpError(502, 'Could not find a free voice profile id in the speaker library');
}

async function similarOutcome(env: AppEnv, voiceId: string, personId: number): Promise<VoiceOutcome> {
  const owner = await env.DB.prepare(
    'SELECT p.id, p.name, p.is_me FROM voices v JOIN people p ON p.id = v.person_id WHERE v.id = ?',
  )
    .bind(voiceId)
    .first<{ id: number; name: string | null; is_me: number }>();
  if (owner?.id === personId) return { kind: 'known', voiceId };
  const ownerName = owner
    ? displayName({ id: owner.id, name: owner.name, isMe: owner.is_me === 1 }, voiceId)
    : ((await listLibrary(env).catch(() => new Map<string, string>())).get(voiceId) ?? 'a voice unknown here');
  return { kind: 'conflict', voiceId, owner: ownerName };
}

/** GET /recordings/:id/speakers/:label/sample: what this voice says alone, as ADTS audio. */
async function voiceSample(env: AppEnv, id: string, label: string): Promise<Response> {
  const sample = await cutSample(env, id, await storedTranscript(env, id), label, 0);
  if (!sample) throw new HttpError(404, `Voice ${label} never speaks alone in recording ${id}`);
  return new Response(sample.bytes, {
    headers: { 'content-type': 'audio/aac', 'cache-control': 'private, max-age=300' },
  });
}

/**
 * The pieces of the recording where one voice speaks alone, as AAC frames copied out of the .m4a
 * (no decoding). With `minSeconds`, a short sample is repeated until it is that long.
 */
async function cutSample(
  env: AppEnv,
  recordingId: string,
  stt: SttResponse,
  label: string,
  minSeconds: number,
): Promise<{ bytes: Uint8Array; speechSeconds: number } | null> {
  const spans = sampleSpans(stt.words, label, SAMPLE_MAX_SPEECH_SECONDS);
  if (spans.length === 0) return null;
  const key = audioKey(recordingId);
  const head = await env.FILES.head(key);
  if (!head) throw new HttpError(404, 'The audio is missing');
  const read = async (offset: number, length: number): Promise<Uint8Array> => {
    const object = await env.FILES.get(key, { range: { offset, length } });
    if (!object) throw new HttpError(404, 'The audio is missing');
    return new Uint8Array(await object.arrayBuffer());
  };
  try {
    const track = await readAacTrack(read, head.size);
    const frames = framesInSpans(track, spans);
    if (frames.length === 0) return null;
    const speechSeconds = frameSeconds(track, frames);
    let looped = frames;
    while (frameSeconds(track, looped) < minSeconds) looped = looped.concat(frames);
    return { bytes: await readAdts(read, track, looped), speechSeconds };
  } catch (error) {
    if (error instanceof Mp4Error) throw new HttpError(422, `Cannot cut the audio: ${error.message}`);
    throw error;
  }
}

async function showRecordingPage(env: AppEnv, id: string): Promise<Response> {
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new HttpError(404, 'No such recording');
  const { results: people } = await env.DB.prepare(
    `SELECT id, name, is_me FROM people ORDER BY is_me DESC, name COLLATE NOCASE`,
  ).all<{ id: number; name: string | null; is_me: number }>();
  return html(recordingPage(recording, await speakersOf(env.DB, id), people));
}

async function listRecordingsPage(env: AppEnv): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT r.*,
            (SELECT COUNT(*) FROM recording_speakers rs
             WHERE rs.recording_id = r.id AND rs.match = 'unknown') AS unknown_voices
     FROM recordings r ORDER BY COALESCE(r.started_at, r.created_at) DESC`,
  ).all<RecordingRow & { unknown_voices: number }>();
  return html(recordingsPage(results));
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
            (SELECT GROUP_CONCAT(v.id, ', ') FROM voices v WHERE v.person_id = p.id) AS voices,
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
    // The old name stays an alias, so assigning a voice by that name still finds this person.
    aliasStatement(env.DB, personId, person.name),
  ].filter((s): s is D1PreparedStatement => s !== null);
  await env.DB.batch(statements);
  await refreshTranscripts(env, await recordingsOf(env.DB, personId));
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
    env.DB.prepare(
      `UPDATE recording_speakers SET person_id = ?, match = CASE WHEN match IN ('library', 'enrolled') THEN match ELSE 'manual' END
       WHERE person_id = ?`,
    ).bind(into, personId),
    // The voice profiles stay in the library and now mean the other person.
    env.DB.prepare('UPDATE voices SET person_id = ? WHERE person_id = ?').bind(into, personId),
    env.DB.prepare(
      `INSERT INTO person_aliases (person_id, alias_key) SELECT ?, alias_key FROM person_aliases WHERE person_id = ?
       ON CONFLICT DO NOTHING`,
    ).bind(into, personId),
    aliasStatement(env.DB, into, from.name),
    env.DB.prepare('DELETE FROM people WHERE id = ?').bind(personId),
  ].filter((s): s is D1PreparedStatement => s !== null);
  await env.DB.batch(statements);
  await refreshTranscripts(env, await recordingsOf(env.DB, into));
  console.log(`Person #${personId} merged into #${into}`);
  return json(await getPerson(env.DB, into));
}

// MARK: Helpers

const audioKey = (id: string) => `audio/${id}.m4a`;
const levelsKey = (id: string) => `levels/${id}.json`;
const transcriptKey = (id: string) => `transcripts/${id}.json`;

async function storedTranscript(env: AppEnv, id: string): Promise<SttResponse> {
  const stored = await env.FILES.get(transcriptKey(id));
  if (!stored) throw new HttpError(404, 'This recording has no stored transcript');
  return (await stored.json()) as SttResponse;
}

/** Writes the transcripts of these recordings again, after names changed. */
async function refreshTranscripts(env: AppEnv, ids: string[]): Promise<void> {
  for (const id of ids) {
    const stored = await env.FILES.get(transcriptKey(id));
    if (stored) await writeTranscript(env.DB, id, (await stored.json()) as SttResponse);
  }
}

/** Reads the speaker library at most once, and only when a transcript has a voice we do not know. */
function libraryNames(env: AppEnv): LibraryNames {
  let names: Promise<Map<string, string>> | null = null;
  return () => (names ??= listLibrary(env));
}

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

function html(body: string): Response {
  return new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src 'self'" },
  });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}


// Voices and the ElevenLabs speaker library: naming a voice of a recording (which registers an
// unknown voice in the library), the audio samples, and linking library profiles to people.
import { SAMPLE_MIN_SPEECH_SECONDS, isAnonymousLabel, relabel, sampleSpans } from './dialogue.ts';
import type { SttResponse } from './dialogue.ts';
import {
  LIBRARY_SAMPLE_MAX_SECONDS,
  LIBRARY_SAMPLE_MIN_SECONDS,
  LibraryError,
  addToLibrary,
  listLibrary,
  removeFromLibrary,
} from './elevenlabs.ts';
import { HttpError, audioKey, profileSampleKey, transcriptKey } from './http.ts';
import { newId } from './ids.ts';
import type { AppEnv, PersonRef } from './http.ts';
import { Mp4Error, frameSeconds, framesInSpans, readAacTrack, readAdts, silenceFrames } from './mp4.ts';
import { refreshTranscripts, requireRecording, storedLevels, storedTranscript, transcriptResult } from './recordings.ts';
import type { TranscriptResult } from './recordings.ts';
import { createPerson, displayName, findByName, getPerson, removeOrphansStatement, speakersOf, writeTranscript } from './store.ts';

/** Shorter samples are padded with silence to this length, because the library wants more than 10 seconds. */
const SAMPLE_TARGET_SECONDS = LIBRARY_SAMPLE_MIN_SECONDS + 1.5;
/** Leaves room under the library's 60-second limit for the frames around the speech. */
const SAMPLE_MAX_SPEECH_SECONDS = LIBRARY_SAMPLE_MAX_SECONDS - 5;

/** The person a request means: an existing one by id, or the one with that name, or a new one. */
export async function resolvePerson(env: AppEnv, ref: PersonRef): Promise<string> {
  if ('personId' in ref) {
    if (!(await getPerson(env.DB, ref.personId))) throw new HttpError(404, `No person ${ref.personId}`);
    return ref.personId;
  }
  return (await findByName(env.DB, ref.name, true)) ?? (await createPerson(env.DB, ref.name, 'user'));
}

/**
 * Says who a voice of one recording is. A voice ElevenLabs did not recognize (speaker_N) is
 * registered in the speaker library from a sample of this recording, and the stored transcript is
 * relabeled as if ElevenLabs had recognized it, so it looks the same as one recognized in a later call.
 */
export async function assignSpeaker(env: AppEnv, id: string, label: string, ref: PersonRef, url: URL): Promise<TranscriptResult> {
  const speaker = await env.DB.prepare('SELECT match FROM recording_speakers WHERE recording_id = ? AND label = ?')
    .bind(id, label)
    .first<{ match: string }>();
  if (!speaker) throw new HttpError(404, `Recording ${id} has no voice ${label}`);
  const recording = await requireRecording(env, id);
  const voiceName = (await speakersOf(env.DB, id)).find((s) => s.label === label)?.name ?? label;
  const personId = await resolvePerson(env, ref);

  let stt = await storedTranscript(env, recording);
  // A voice whose own profile was deleted (with its person) is registered again, like an unknown one.
  const profileGone =
    label.startsWith('voi_') && !(await env.DB.prepare('SELECT 1 FROM voices WHERE id = ?').bind(label).first());
  const outcome: VoiceOutcome = isAnonymousLabel(label) || profileGone
    ? await registerVoice(env, recording.source_id, id, label, personId, stt)
    : { kind: 'kept' };
  // The voice gets a library label when it was registered now, or when the library already has
  // this person's voice and refused a second, too similar profile.
  const newLabel = outcome.kind === 'registered' || outcome.kind === 'known' ? outcome.voiceId : null;
  if (newLabel) {
    stt = relabel(stt, label, newLabel);
    await env.FILES.put(transcriptKey(recording.source_id), JSON.stringify(stt));
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE recording_speakers SET label = ?, person_id = ?, match = ? WHERE recording_id = ? AND label = ?`,
    ).bind(newLabel ?? label, personId, outcome.kind === 'registered' ? 'enrolled' : 'manual', id, label),
    removeOrphansStatement(env.DB),
  ]);
  const person = (await getPerson(env.DB, personId))!;
  const note = outcomeNote(outcome, voiceName, displayName({ id: person.id, name: person.name, isMe: person.is_me === 1 }, label));
  await writeTranscript(env.DB, id, stt);
  console.log(`Recording ${id}: ${label} is person ${personId}; ${note}`);
  return transcriptResult(env, id, url, note);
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

/** What happened, for the interface and the log: "Voice 1 is now Maria; added to ElevenLabs, …". */
function outcomeNote(outcome: VoiceOutcome, voiceName: string, personName: string): string {
  const say = (rest: string) => (voiceName === personName ? `${personName}: ${rest}.` : `${voiceName} is now ${personName}; ${rest}.`);
  switch (outcome.kind) {
    case 'registered':
      return say(`added to ElevenLabs as profile ${outcome.voiceId} (${outcome.seconds.toFixed(1)} s of speech), so future calls recognize this voice`);
    case 'known':
      return say(`ElevenLabs already knows this voice (profile ${outcome.voiceId})`);
    case 'conflict':
      return say(
        `not added to ElevenLabs, which finds this voice too similar to ${outcome.owner} (profile ${outcome.voiceId}). ` +
          'If that profile is wrong, delete it under ElevenLabs profiles on the Voices page and name the voice again',
      );
    case 'short':
      return say(`not added to ElevenLabs: less than ${SAMPLE_MIN_SPEECH_SECONDS} s of this voice speaking alone`);
    case 'kept':
      return voiceName === personName ? `${personName}: saved.` : `${voiceName} is now ${personName}.`;
  }
}

/** Cuts the speech of one voice out of the recording and registers it as a new profile of the person. */
async function registerVoice(
  env: AppEnv,
  sourceId: string,
  recordingId: string,
  label: string,
  personId: string,
  stt: SttResponse,
): Promise<VoiceOutcome> {
  const sample = await cutSample(env, sourceId, stt, label, SAMPLE_TARGET_SECONDS);
  if (!sample || sample.speechSeconds < SAMPLE_MIN_SPEECH_SECONDS) return { kind: 'short' };

  const person = (await getPerson(env.DB, personId))!;
  const name = displayName({ id: person.id, name: person.name, isMe: person.is_me === 1 }, label);
  // The library keeps speaker ids it ever had, so a new random one is tried if this one is taken.
  for (let tries = 0; tries < 3; tries++) {
    const voiceId = newId('voi');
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
    await env.FILES.put(profileSampleKey(voiceId), sample.bytes, { httpMetadata: { contentType: 'audio/aac' } });
    return { kind: 'registered', voiceId, seconds: sample.speechSeconds };
  }
  throw new HttpError(502, 'Could not find a free voice profile id in the speaker library');
}

async function similarOutcome(env: AppEnv, voiceId: string, personId: string): Promise<VoiceOutcome> {
  const owner = await env.DB.prepare(
    'SELECT p.id, p.name, p.is_me FROM voices v JOIN people p ON p.id = v.person_id WHERE v.id = ?',
  )
    .bind(voiceId)
    .first<{ id: string; name: string | null; is_me: number }>();
  if (owner?.id === personId) return { kind: 'known', voiceId };
  const ownerName = owner
    ? displayName({ id: owner.id, name: owner.name, isMe: owner.is_me === 1 }, voiceId)
    : ((await listLibrary(env).catch(() => new Map<string, string>())).get(voiceId) ?? 'a voice unknown here');
  return { kind: 'conflict', voiceId, owner: ownerName };
}

/** GET …/speakers/:label/sample: the voice sample (its cleanest solo speech), as ADTS audio. */
export async function voiceSample(env: AppEnv, id: string, label: string): Promise<Response> {
  const recording = await requireRecording(env, id);
  const sample = await cutSample(env, recording.source_id, await storedTranscript(env, recording), label, 0);
  if (!sample) throw new HttpError(404, `Voice ${label} never speaks alone in recording ${id}`);
  return new Response(sample.bytes, {
    headers: { 'content-type': 'audio/aac', 'cache-control': 'private, max-age=300' },
  });
}

/**
 * GET /api/profiles/:voiceId/sample: what a speaker library profile sounds like. The sample it was
 * registered from, kept in R2 since profiles have been registered here with it; for an older profile,
 * or one made on the ElevenLabs website, the voice cut again from a recording where ElevenLabs
 * recognized it. The `x-sample` header says which.
 */
export async function profileSample(env: AppEnv, voiceId: string): Promise<Response> {
  const headers = { 'content-type': 'audio/aac', 'cache-control': 'private, max-age=300' };
  const stored = await env.FILES.get(profileSampleKey(voiceId));
  if (stored) return new Response(stored.body, { headers: { ...headers, 'x-sample': 'registered' } });
  const source = await profileSource(env, voiceId);
  if (!source) throw new HttpError(404, `No recording has the voice of profile ${voiceId}`);
  return new Response(source.bytes, { headers: { ...headers, 'x-sample': `recording ${source.recordingId}` } });
}

/** The voice of a profile cut from a recording: the one it was registered from, else the one where it says most. */
async function profileSource(env: AppEnv, voiceId: string): Promise<{ recordingId: string; bytes: Uint8Array } | null> {
  const row = await env.DB.prepare(
    `SELECT r.id, r.source_id FROM recordings r
     WHERE r.id = (SELECT recording_id FROM voices WHERE id = ?1)
        OR r.id = (SELECT recording_id FROM recording_speakers WHERE label = ?1 ORDER BY seconds DESC LIMIT 1)
     ORDER BY r.id = (SELECT recording_id FROM voices WHERE id = ?1) DESC LIMIT 1`,
  )
    .bind(voiceId)
    .first<{ id: string; source_id: string }>();
  if (!row) return null;
  const transcript = await env.FILES.get(transcriptKey(row.source_id));
  if (!transcript) return null;
  // A registered voice is relabeled with its profile id in the transcript it came from.
  const sample = await cutSample(env, row.source_id, (await transcript.json()) as SttResponse, voiceId, 0);
  return sample ? { recordingId: row.id, bytes: sample.bytes } : null;
}

/** Before a recording is deleted: profiles registered from it keep a copy of their voice to play. */
export async function keepProfileSamples(env: AppEnv, recordingId: string): Promise<void> {
  const { results } = await env.DB.prepare('SELECT id FROM voices WHERE recording_id = ?').bind(recordingId).all<{ id: string }>();
  for (const { id } of results) {
    if (await env.FILES.head(profileSampleKey(id))) continue;
    const source = await profileSource(env, id).catch(() => null);
    if (source) await env.FILES.put(profileSampleKey(id), source.bytes, { httpMetadata: { contentType: 'audio/aac' } });
  }
}

/**
 * The voice sample of one voice (see `sampleSpans`), as AAC frames copied out of the .m4a (no
 * decoding). With `minSeconds`, a short sample is padded with silence to that length.
 */
async function cutSample(
  env: AppEnv,
  sourceId: string,
  stt: SttResponse,
  label: string,
  minSeconds: number,
): Promise<{ bytes: Uint8Array; speechSeconds: number } | null> {
  const spans = sampleSpans(stt.words, label, SAMPLE_MAX_SPEECH_SECONDS, await storedLevels(env, sourceId));
  if (spans.length === 0) return null;
  const key = audioKey(sourceId);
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
    // The library wants more than 10 seconds: a shorter sample gets silence at the end.
    const silence = speechSeconds < minSeconds ? silenceFrames(track, minSeconds - speechSeconds) : 0;
    if (silence === null) throw new Mp4Error('Cannot pad this audio format with silence');
    return { bytes: await readAdts(read, track, frames, silence), speechSeconds };
  } catch (error) {
    if (error instanceof Mp4Error) throw new HttpError(422, `Cannot cut the audio: ${error.message}`);
    throw error;
  }
}

// MARK: The voices page

/**
 * Everything that waits for a decision: voices of recordings that ElevenLabs did not recognize
 * (with or without a person here), and the speaker library profiles with the person each belongs to.
 */
export async function voicesOverview(env: AppEnv) {
  const { results: fragments } = await env.DB.prepare(
    `SELECT rs.recording_id AS recordingId, rs.label, rs.person_id AS personId, rs.match, rs.words, rs.seconds,
            rs.mic_share AS micShare, r.started_at AS startedAt, r.created_at AS createdAt, r.app,
            p.name AS personName, p.is_me AS isMe
     FROM recording_speakers rs
     JOIN recordings r ON r.id = rs.recording_id
     LEFT JOIN people p ON p.id = rs.person_id
     WHERE rs.match != 'minor' AND (rs.label GLOB 'speaker_[0-9]*' OR rs.match = 'unknown')
       -- A named voice is only listed while its person has no profile in the speaker library.
       AND (rs.person_id IS NULL OR rs.person_id NOT IN (SELECT person_id FROM voices))
     ORDER BY rs.person_id IS NOT NULL, COALESCE(r.started_at, r.created_at) DESC, rs.words DESC`,
  ).all<{
    recordingId: string;
    label: string;
    personId: string | null;
    match: string;
    words: number;
    seconds: number;
    micShare: number | null;
    startedAt: string | null;
    createdAt: string;
    app: string | null;
    personName: string | null;
    isMe: number | null;
  }>();

  let library: Map<string, string> | null = null;
  let libraryError: string | null = null;
  try {
    library = await listLibrary(env);
  } catch (error) {
    libraryError = error instanceof Error ? error.message : String(error);
  }
  const { results: linked } = await env.DB.prepare(
    `SELECT v.id, v.person_id AS personId, v.recording_id AS recordingId, v.sample_seconds AS sampleSeconds,
            p.name AS personName, p.is_me AS isMe,
            (SELECT COUNT(DISTINCT recording_id) FROM recording_speakers rs WHERE rs.label = v.id) AS recordings
     FROM voices v JOIN people p ON p.id = v.person_id`,
  ).all<{
    id: string;
    personId: string;
    recordingId: string | null;
    sampleSeconds: number | null;
    personName: string | null;
    isMe: number;
    recordings: number;
  }>();
  const byId = new Map(linked.map((v) => [v.id, v]));
  const ids = new Set([...(library?.keys() ?? []), ...byId.keys()]);
  const profiles = [...ids].sort().map((id) => {
    const v = byId.get(id);
    return {
      id,
      libraryName: library?.get(id) ?? null,
      /** null when the library could not be read. */
      inLibrary: library ? library.has(id) : null,
      personId: v?.personId ?? null,
      personName: v ? displayName({ id: v.personId, name: v.personName, isMe: v.isMe === 1 }, id) : null,
      recordings: v?.recordings ?? 0,
      sampleSeconds: v?.sampleSeconds ?? null,
    };
  });

  return {
    fragments: fragments.map((f) => ({
      ...f,
      isMe: f.isMe === 1,
      personName: f.personId === null ? null : displayName({ id: f.personId, name: f.personName, isMe: f.isMe === 1 }, f.label),
    })),
    profiles,
    libraryError,
    minSpeechSeconds: SAMPLE_MIN_SPEECH_SECONDS,
  };
}

/**
 * Says whose voice a speaker library profile is. Several profiles can belong to one person.
 * Recordings in which ElevenLabs recognized this profile move to that person.
 */
export async function linkProfile(env: AppEnv, voiceId: string, ref: PersonRef) {
  const known = await env.DB.prepare('SELECT person_id FROM voices WHERE id = ?').bind(voiceId).first<{ person_id: string }>();
  if (!known && !(await listLibrary(env)).has(voiceId)) {
    throw new HttpError(404, `No profile ${voiceId} in the speaker library`);
  }
  const personId = await resolvePerson(env, ref);
  const { results } = await env.DB.prepare('SELECT DISTINCT recording_id FROM recording_speakers WHERE label = ?')
    .bind(voiceId)
    .all<{ recording_id: string }>();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO voices (id, person_id) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET person_id = excluded.person_id').bind(
      voiceId,
      personId,
    ),
    env.DB.prepare('UPDATE recording_speakers SET person_id = ? WHERE label = ?').bind(personId, voiceId),
    removeOrphansStatement(env.DB),
  ]);
  await refreshTranscripts(env, results.map((r) => r.recording_id));
  console.log(`Profile ${voiceId} is person ${personId}`);
  return { id: voiceId, personId };
}

/**
 * Deletes a profile from the speaker library (a wrong sample, or one ElevenLabs confuses with
 * someone else). Recordings keep who their voices are.
 */
export async function deleteProfile(env: AppEnv, voiceId: string) {
  try {
    await removeFromLibrary(env, voiceId);
  } catch (error) {
    // Already gone from the library (deleted on the website): forget it here too.
    if (!(error instanceof LibraryError && error.status === 404)) {
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    }
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE recording_speakers SET match = 'manual' WHERE label = ? AND match IN ('library', 'enrolled')`).bind(voiceId),
    env.DB.prepare('DELETE FROM voices WHERE id = ?').bind(voiceId),
  ]);
  await env.FILES.delete(profileSampleKey(voiceId));
  console.log(`Deleted profile ${voiceId} from the speaker library`);
  return { id: voiceId, deleted: true };
}

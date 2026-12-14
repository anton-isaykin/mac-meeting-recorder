// Voices and the ElevenLabs speaker library: naming a voice of a recording (which registers an
// unknown voice in the library), the audio samples, and linking library profiles to people.
import { SAMPLE_MIN_SPEECH_SECONDS, voiceSamples } from './dialogue.ts';
import { LIBRARY_SAMPLE_MIN_SECONDS, LibraryError, addToLibrary, listLibrary, removeFromLibrary } from './elevenlabs.ts';
import { HttpError, audioKey, profileSampleKey } from './http.ts';
import { isId, newId } from './ids.ts';
import { localStart } from './time.ts';
import type { AppEnv, PersonRef } from './http.ts';
import { Mp4Error, frameSeconds, framesInSpans, readAacTrack, readAdts, silenceFrames } from './mp4.ts';
import { requireRecording, storedLevels } from './recordings.ts';
import { SKIPPED_NAME, createPerson, displayName, findByName, getPerson, nameKey, removeOrphansStatement, speakersOf, storedWords } from './store.ts';
import type { SpeakerView } from './store.ts';

/** Shorter samples are padded with silence to this length, because the library wants more than 10 seconds. */
const SAMPLE_TARGET_SECONDS = LIBRARY_SAMPLE_MIN_SECONDS + 1.5;

/** The person a request means: an existing one by id, or the one with that name, or a new one. */
export async function resolvePerson(env: AppEnv, ref: PersonRef): Promise<string> {
  if ('personId' in ref) {
    if (!(await getPerson(env.DB, ref.personId))) throw new HttpError(404, `No person ${ref.personId}`);
    return ref.personId;
  }
  return (await findByName(env.DB, ref.name)) ?? (await createPerson(env.DB, ref.name, 'user'));
}

/** What the endpoints that change a voice of a recording answer: what happened, and the recording's voices now. */
export interface VoiceChange {
  status: string;
  speakers: SpeakerView[];
}

/**
 * Says who a voice of one recording is. Only that: it touches the database and nothing else, so the
 * answer comes at once. A voice that has no profile in the speaker library then (one ElevenLabs did
 * not recognize, or whose profile was deleted) is to be registered there from its sample in this
 * recording, so later calls recognize it: `register` says so, and `registerSpeaker` does it.
 *
 * A voice that has a profile and is said to be somebody else: when the profile was made from this
 * very voice (it was named here before, wrongly), the profile moves to the new person, with every
 * recording it was recognized in. Otherwise ElevenLabs took the voice for a profile it is not: the
 * voice leaves that profile, to be registered as the new person's.
 */
export async function nameSpeaker(env: AppEnv, id: string, label: string, ref: PersonRef): Promise<VoiceChange & { register: boolean }> {
  const speaker = await env.DB.prepare(
    `SELECT rs.voice_id, rs.match, rs.person_id, v.person_id AS profile_person, v.recording_id AS profile_recording,
            p.name AS person_name, p.is_me AS person_is_me
     FROM recording_speakers rs LEFT JOIN voices v ON v.id = rs.voice_id LEFT JOIN people p ON p.id = rs.person_id
     WHERE rs.recording_id = ? AND rs.label = ?`,
  )
    .bind(id, label)
    .first<{
      voice_id: string | null;
      match: string;
      person_id: string | null;
      profile_person: string | null;
      profile_recording: string | null;
      person_name: string | null;
      person_is_me: number | null;
    }>();
  if (!speaker) throw new HttpError(404, `Recording ${id} has no voice ${label}`);
  const wasMe = speaker.person_is_me === 1;
  const voiceName = speaker.match === 'skipped' ? SKIPPED_NAME : displayName({ id: speaker.person_id, name: speaker.person_name, isMe: wasMe }, label);

  let personId: string;
  if ('personId' in ref) {
    personId = await resolvePerson(env, ref);
  } else {
    const known = await findByName(env.DB, ref.name);
    if (known !== null) {
      personId = known;
    } else if (wasMe && speaker.person_name === null) {
      // A new name typed for the voice on the microphone, while you have no name yet, names you:
      // it does not make another person next to "Me".
      personId = speaker.person_id!;
      await env.DB.prepare(`UPDATE people SET name = ?, name_key = ?, name_source = 'user' WHERE id = ?`).bind(ref.name, nameKey(ref.name), personId).run();
    } else {
      personId = await createPerson(env.DB, ref.name, 'user');
    }
  }

  let what: string;
  let register = false;
  if (speaker.voice_id !== null && speaker.profile_person === personId) {
    // The voice already has a profile of this person.
    await env.DB.prepare('UPDATE recording_speakers SET person_id = ? WHERE recording_id = ? AND label = ?').bind(personId, id, label).run();
    what = '';
  } else if (speaker.voice_id !== null && speaker.profile_person !== null && speaker.profile_recording === id && speaker.match === 'enrolled') {
    await env.DB.batch([
      env.DB.prepare('UPDATE voices SET person_id = ? WHERE id = ?').bind(personId, speaker.voice_id),
      env.DB.prepare('UPDATE recording_speakers SET person_id = ? WHERE voice_id = ?').bind(personId, speaker.voice_id),
      removeOrphansStatement(env.DB),
    ]);
    what = `the ElevenLabs profile made from this voice (${speaker.voice_id}) is theirs now, in every recording it was recognized in`;
  } else {
    // A voice of short remarks stays one (too little speech for a profile); your own voice stays yours.
    const match = speaker.match === 'minor' ? 'minor' : speaker.match === 'me' && personId === speaker.person_id ? 'me' : 'manual';
    await env.DB.batch([
      env.DB.prepare(`UPDATE recording_speakers SET voice_id = NULL, person_id = ?, match = ? WHERE recording_id = ? AND label = ?`).bind(personId, match, id, label),
      removeOrphansStatement(env.DB),
    ]);
    register = match !== 'minor';
    what = match === 'minor' ? `not added to ElevenLabs: less than ${SAMPLE_MIN_SPEECH_SECONDS} s of this voice speaking alone, so the name holds in this recording only` : '';
  }
  const speakers = await speakersOf(env.DB, id);
  const personName = speakers.find((s) => s.label === label)?.name ?? label;
  const status = say(voiceName, personName, what);
  console.log(`Recording ${id}: ${label} is person ${personId}. ${status}`);
  return { status, speakers, register };
}

/** "Voice 1 is now Maria; <what happened>." */
function say(voiceName: string, personName: string, what: string): string {
  if (voiceName === personName) return what ? `${personName}: ${what}.` : `${personName}: saved.`;
  return what ? `${voiceName} is now ${personName}; ${what}.` : `${voiceName} is now ${personName}.`;
}

/**
 * Registers a named voice of a recording in the speaker library, from one of its samples in this
 * recording (`sample`: which one of `voiceSamples`, the best by default). This is the slow part of
 * naming a voice: the audio is cut out of the recording and ElevenLabs takes its time with it.
 */
export async function registerSpeaker(env: AppEnv, id: string, label: string, sample: number): Promise<VoiceChange & { outcome: VoiceOutcome['kind'] }> {
  const speaker = await env.DB.prepare(
    `SELECT rs.voice_id, rs.match, rs.person_id, p.name, p.is_me FROM recording_speakers rs LEFT JOIN people p ON p.id = rs.person_id
     WHERE rs.recording_id = ? AND rs.label = ?`,
  )
    .bind(id, label)
    .first<{ voice_id: string | null; match: string; person_id: string | null; name: string | null; is_me: number | null }>();
  if (!speaker) throw new HttpError(404, `Recording ${id} has no voice ${label}`);
  const personId = speaker.person_id;
  if (personId === null || speaker.match === 'skipped') throw new HttpError(409, 'Say who this voice is first');
  const personName = displayName({ id: personId, name: speaker.name, isMe: speaker.is_me === 1 }, label);

  let outcome: VoiceOutcome;
  if (speaker.voice_id !== null) {
    outcome = { kind: 'known', voiceId: speaker.voice_id };
  } else if (speaker.match === 'minor') {
    outcome = { kind: 'short' };
  } else {
    outcome = await registerVoice(env, id, label, personId, personName, sample);
    // The voice has a profile when it was registered now, or when the library already has this
    // person's voice and refused a second, too similar profile.
    const voiceId = outcome.kind === 'registered' || outcome.kind === 'known' ? outcome.voiceId : null;
    const match = outcome.kind === 'registered' ? 'enrolled' : speaker.match === 'me' && voiceId === null ? 'me' : 'manual';
    const done = await env.DB.prepare(
      `UPDATE recording_speakers SET voice_id = ?, match = ? WHERE recording_id = ? AND label = ? AND person_id = ? AND voice_id IS NULL`,
    )
      .bind(voiceId, match, id, label, personId)
      .run();
    // The voice was given to somebody else meanwhile: the profile made a moment ago is not theirs.
    if (done.meta.changes === 0 && outcome.kind === 'registered') {
      await deleteProfile(env, outcome.voiceId);
      throw new HttpError(409, 'This voice was renamed meanwhile; nothing was added to ElevenLabs');
    }
  }
  const status = `${personName}: ${outcomeNote(outcome)}.`;
  console.log(`Recording ${id}: ${label}, person ${personId}. ${status}`);
  return { status, outcome: outcome.kind, speakers: await speakersOf(env.DB, id) };
}

/**
 * The samples of a voice of a recording to choose from, best first (see `voiceSamples`): where
 * the voice speaks alone most cleanly, worked out from the transcript's word timings and the
 * channel levels.
 */
async function samplesOf(env: AppEnv, recordingId: string, label: string): Promise<[number, number][][]> {
  const [words, levels] = await Promise.all([storedWords(env.FILES, recordingId), storedLevels(env, recordingId)]);
  return words ? voiceSamples(words, label, levels) : [];
}

/** One of those samples: number `index`, counted round (the one after the last is the first again). */
async function sampleOf(env: AppEnv, recordingId: string, label: string, index = 0): Promise<[number, number][]> {
  const samples = await samplesOf(env, recordingId, label);
  return samples.length > 0 ? samples[((index % samples.length) + samples.length) % samples.length] : [];
}

/** GET …/speakers/:label/samples: where each sample of the voice starts and how long it is, best first. */
export async function voiceSampleList(env: AppEnv, id: string, label: string) {
  await requireRecording(env, id);
  const samples = await samplesOf(env, id, label);
  return {
    samples: samples.map((spans) => ({
      start: Math.round(spans[0][0] * 10) / 10,
      seconds: Math.round(spans.reduce((sum, [start, end]) => sum + end - start, 0) * 10) / 10,
      pieces: spans.length,
    })),
  };
}

/**
 * Leaves an unknown voice unnamed for good (`skip`), or offers it for naming again: for a "voice"
 * that is several people under one label, which must not become anyone's profile in the speaker
 * library. It is called "Unknown" in the dialogue and no longer waits for a name.
 */
export async function skipSpeaker(env: AppEnv, id: string, label: string, skip: boolean): Promise<VoiceChange> {
  await requireRecording(env, id);
  // A voice named by hand that has no profile (the library refused it, or it is too short) can be skipped too.
  const [done] = await env.DB.batch([
    env.DB.prepare(
      skip
        ? `UPDATE recording_speakers SET match = 'skipped', person_id = NULL WHERE recording_id = ?1 AND label = ?2 AND match IN ('unknown', 'manual') AND voice_id IS NULL`
        : `UPDATE recording_speakers SET match = 'unknown' WHERE recording_id = ?1 AND label = ?2 AND match = 'skipped'`,
    ).bind(id, label),
    removeOrphansStatement(env.DB),
  ]);
  if (done.meta.changes === 0) throw new HttpError(409, skip ? 'Only a voice without a profile in ElevenLabs can be left unnamed' : 'This voice was not left unnamed');
  return {
    status: skip ? 'Left unnamed: it will not be offered for naming or added to ElevenLabs.' : 'Offered for naming again.',
    speakers: await speakersOf(env.DB, id),
  };
}

/** At most this many voices are left unnamed in one request. */
const SKIP_MAX_VOICES = 500;

/**
 * POST /api/voices/skip: leaves all these unknown voices unnamed at once (see `skipSpeaker`), in
 * any recordings. A voice that is not unknown any more is left as it is.
 */
export async function skipSpeakers(env: AppEnv, body: Record<string, unknown>): Promise<{ skipped: number }> {
  const voices = Array.isArray(body.voices) ? body.voices : null;
  const valid = (v: unknown): v is { recordingId: string; label: string } =>
    !!v && typeof v === 'object' && isId((v as { recordingId?: unknown }).recordingId, 'rec') && typeof (v as { label?: unknown }).label === 'string';
  if (!voices || voices.length === 0 || voices.length > SKIP_MAX_VOICES || !voices.every(valid)) {
    throw new HttpError(400, `Send {"voices": [{"recordingId": "rec_...", "label": "speaker_0"}]}, at most ${SKIP_MAX_VOICES}`);
  }
  const done = await env.DB.batch(
    voices.map((v) =>
      env.DB.prepare(`UPDATE recording_speakers SET match = 'skipped' WHERE recording_id = ? AND label = ? AND match = 'unknown' AND voice_id IS NULL`).bind(v.recordingId, v.label),
    ),
  );
  const skipped = done.reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
  console.log(`Left ${skipped} unknown voices unnamed`);
  return { skipped };
}

/**
 * Takes the name off a voice that was named by hand and has no profile in the speaker library
 * (the library refused it as too similar to somebody, or it is too short): it is unknown again.
 * A voice of short remarks (`minor`) stays one.
 */
export async function unnameSpeaker(env: AppEnv, id: string, label: string): Promise<VoiceChange> {
  await requireRecording(env, id);
  const [done] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE recording_speakers SET match = CASE WHEN match = 'minor' THEN 'minor' ELSE 'unknown' END, person_id = NULL
       WHERE recording_id = ?1 AND label = ?2 AND match IN ('manual', 'minor') AND person_id IS NOT NULL AND voice_id IS NULL`,
    ).bind(id, label),
    removeOrphansStatement(env.DB),
  ]);
  if (done.meta.changes === 0) throw new HttpError(409, 'Only a voice named by hand that has no profile in ElevenLabs can lose its name');
  return { status: 'The name is taken off the voice.', speakers: await speakersOf(env.DB, id) };
}

/** GET /api/attention: what waits for a decision, for the interface's header. */
export async function attention(env: AppEnv): Promise<{ unknownVoices: number }> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM recording_speakers WHERE match = 'unknown'`).first<{ n: number }>();
  return { unknownVoices: row?.n ?? 0 };
}

type VoiceOutcome =
  /** A new profile of the person is in the speaker library. */
  | { kind: 'registered'; voiceId: string; seconds: number }
  /** The voice has a profile of this person: its own, or one the library found a new sample too similar to. */
  | { kind: 'known'; voiceId: string }
  /** The library refused the sample as too similar to someone else's profile. */
  | { kind: 'conflict'; voiceId: string; owner: string }
  /** The voice says too little on its own to register it. */
  | { kind: 'short' };

/** What came of registering a voice, for the interface and the log. */
function outcomeNote(outcome: VoiceOutcome): string {
  switch (outcome.kind) {
    case 'registered':
      return `added to ElevenLabs as profile ${outcome.voiceId} (${outcome.seconds.toFixed(1)} s of speech), so future calls recognize this voice`;
    case 'known':
      return `ElevenLabs already knows this voice (profile ${outcome.voiceId})`;
    case 'conflict':
      return (
        `not added to ElevenLabs, which finds this voice too similar to ${outcome.owner} (profile ${outcome.voiceId}). ` +
        'If that profile is wrong, delete it under ElevenLabs profiles on the Voices page and add the voice again'
      );
    case 'short':
      return `not added to ElevenLabs: less than ${SAMPLE_MIN_SPEECH_SECONDS} s of this voice speaking alone, so the name holds in this recording only`;
  }
}

/** Cuts one sample of a voice out of the recording and registers it as a new profile of the person. */
async function registerVoice(
  env: AppEnv,
  recordingId: string,
  label: string,
  personId: string,
  name: string,
  sampleIndex: number,
): Promise<VoiceOutcome> {
  const sample = await cutSample(env, recordingId, await sampleOf(env, recordingId, label, sampleIndex), SAMPLE_TARGET_SECONDS);
  if (!sample || sample.speechSeconds < SAMPLE_MIN_SPEECH_SECONDS) return { kind: 'short' };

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
    await Promise.all([
      env.DB.prepare('INSERT INTO voices (id, person_id, recording_id, sample_seconds) VALUES (?, ?, ?, ?)')
        .bind(voiceId, personId, recordingId, Math.round(sample.speechSeconds * 10) / 10)
        .run(),
      env.FILES.put(profileSampleKey(voiceId), sample.bytes, { httpMetadata: { contentType: 'audio/aac' } }),
    ]);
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

/** GET …/speakers/:label/sample: a sample of the voice (its cleanest solo speech; `?n=1` the next best), as ADTS audio. */
export async function voiceSample(env: AppEnv, id: string, label: string, index: number): Promise<Response> {
  await requireRecording(env, id);
  const sample = await cutSample(env, id, await sampleOf(env, id, label, index), 0);
  if (!sample) throw new HttpError(404, `Voice ${label} never speaks alone in recording ${id}`);
  return new Response(sample.bytes, {
    headers: { 'content-type': 'audio/aac', 'cache-control': 'private, max-age=300' },
  });
}

/**
 * GET /api/profiles/:voiceId/sample: what a speaker library profile sounds like. The sample it was
 * registered from, kept in R2; for a profile made on the ElevenLabs website, the voice cut from the
 * recording where it says most. The `x-sample` header says which.
 */
export async function profileSample(env: AppEnv, voiceId: string): Promise<Response> {
  const headers = { 'content-type': 'audio/aac', 'cache-control': 'private, max-age=300' };
  const stored = await env.FILES.get(profileSampleKey(voiceId));
  if (stored) return new Response(stored.body, { headers: { ...headers, 'x-sample': 'registered' } });
  const source = await profileSource(env, voiceId);
  if (!source) throw new HttpError(404, `No recording has the voice of profile ${voiceId}`);
  return new Response(source.bytes, { headers: { ...headers, 'x-sample': `recording ${source.recordingId}` } });
}

/** The voice of a profile cut from the recording where it says most. */
async function profileSource(env: AppEnv, voiceId: string, recordingId?: string): Promise<{ recordingId: string; bytes: Uint8Array } | null> {
  const row = await env.DB.prepare(
    `SELECT recording_id, label FROM recording_speakers
     WHERE voice_id = ?1 AND match != 'minor' AND (?2 IS NULL OR recording_id = ?2) ORDER BY seconds DESC LIMIT 1`,
  )
    .bind(voiceId, recordingId ?? null)
    .first<{ recording_id: string; label: string }>();
  if (!row) return null;
  const sample = await cutSample(env, row.recording_id, await sampleOf(env, row.recording_id, row.label), 0);
  return sample ? { recordingId: row.recording_id, bytes: sample.bytes } : null;
}

/**
 * Before a recording is deleted: a profile without a stored sample (made on the ElevenLabs
 * website) that is heard nowhere else keeps a copy of its voice from this recording, to play.
 */
export async function keepProfileSamples(env: AppEnv, recordingId: string): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT rs.voice_id AS id FROM recording_speakers rs
     WHERE rs.recording_id = ?1 AND rs.voice_id IN (SELECT id FROM voices)
       AND NOT EXISTS (SELECT 1 FROM recording_speakers o WHERE o.voice_id = rs.voice_id AND o.recording_id != ?1 AND o.match != 'minor')`,
  )
    .bind(recordingId)
    .all<{ id: string }>();
  for (const { id } of results) {
    if (await env.FILES.head(profileSampleKey(id))) continue;
    const source = await profileSource(env, id, recordingId).catch(() => null);
    if (source) await env.FILES.put(profileSampleKey(id), source.bytes, { httpMetadata: { contentType: 'audio/aac' } });
  }
}

/**
 * The audio of these spans of a recording (a voice's sample, see `voiceSamples`), as AAC frames
 * copied out of the file (no decoding). With `minSeconds`, a short sample is padded with silence
 * to that length.
 */
async function cutSample(
  env: AppEnv,
  recordingId: string,
  spans: [number, number][],
  minSeconds: number,
): Promise<{ bytes: Uint8Array; speechSeconds: number } | null> {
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
 * (with or without a person here), and the speaker library profiles known here with the person
 * each belongs to. All from the database, so it answers at once; what the library itself holds is
 * `libraryOverview`.
 */
export async function voicesOverview(env: AppEnv) {
  const { results: fragments } = await env.DB.prepare(
    `SELECT rs.recording_id AS recordingId, rs.label, rs.person_id AS personId, rs.match, rs.words, rs.seconds,
            rs.mic_share AS micShare, r.started_at AS startedAt, r.utc_offset_minutes AS offset, r.app, r.title,
            p.name AS personName, p.is_me AS isMe
     FROM recording_speakers rs
     JOIN recordings r ON r.id = rs.recording_id
     LEFT JOIN people p ON p.id = rs.person_id
     WHERE rs.match NOT IN ('minor', 'skipped') AND (rs.voice_id IS NULL OR rs.match = 'unknown')
       -- A named voice is only listed while its person has no profile in the speaker library.
       AND (rs.person_id IS NULL OR rs.person_id NOT IN (SELECT person_id FROM voices))
     ORDER BY rs.person_id IS NOT NULL, r.started_at DESC, rs.words DESC`,
  ).all<{
    recordingId: string;
    label: string;
    personId: string | null;
    match: string;
    words: number;
    seconds: number;
    micShare: number | null;
    startedAt: string;
    offset: number;
    app: string | null;
    title: string | null;
    personName: string | null;
    isMe: number | null;
  }>();

  const { results: profiles } = await env.DB.prepare(
    `SELECT v.id, v.person_id AS personId, v.sample_seconds AS sampleSeconds, p.name AS personName, p.is_me AS isMe,
            (SELECT COUNT(DISTINCT recording_id) FROM recording_speakers rs WHERE rs.voice_id = v.id) AS recordings
     FROM voices v JOIN people p ON p.id = v.person_id ORDER BY v.id`,
  ).all<{ id: string; personId: string; sampleSeconds: number | null; personName: string | null; isMe: number; recordings: number }>();

  return {
    fragments: fragments.map(({ offset, ...f }) => ({
      ...f,
      startedAt: localStart(f.startedAt, offset),
      isMe: f.isMe === 1,
      personName: f.personId === null ? null : displayName({ id: f.personId, name: f.personName, isMe: f.isMe === 1 }, f.label),
    })),
    profiles: profiles.map((v) => ({
      id: v.id,
      personId: v.personId,
      personName: displayName({ id: v.personId, name: v.personName, isMe: v.isMe === 1 }, v.id),
      recordings: v.recordings,
      sampleSeconds: v.sampleSeconds,
    })),
    minSpeechSeconds: SAMPLE_MIN_SPEECH_SECONDS,
  };
}

/**
 * GET /api/library: the profiles the ElevenLabs speaker library holds, id → name. It is asked every
 * time, which takes a moment: the interface shows the profiles known here first and adds this.
 */
export async function libraryOverview(env: AppEnv): Promise<{ names: Record<string, string> | null; error: string | null }> {
  try {
    return { names: Object.fromEntries(await listLibrary(env)), error: null };
  } catch (error) {
    return { names: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Says whose voice a speaker library profile is. Several profiles can belong to one person.
 * Recordings in which this profile's voice is heard move to that person.
 */
export async function linkProfile(env: AppEnv, voiceId: string, ref: PersonRef) {
  const known = await env.DB.prepare('SELECT person_id FROM voices WHERE id = ?').bind(voiceId).first<{ person_id: string }>();
  if (!known && !(await listLibrary(env)).has(voiceId)) {
    throw new HttpError(404, `No profile ${voiceId} in the speaker library`);
  }
  const personId = await resolvePerson(env, ref);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO voices (id, person_id) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET person_id = excluded.person_id').bind(
      voiceId,
      personId,
    ),
    env.DB.prepare('UPDATE recording_speakers SET person_id = ? WHERE voice_id = ?').bind(personId, voiceId),
    removeOrphansStatement(env.DB),
  ]);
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
    // The voices stay who they are, but have no profile again: naming one anew registers it.
    env.DB.prepare(
      `UPDATE recording_speakers SET voice_id = NULL, match = CASE WHEN match IN ('library', 'enrolled') THEN 'manual' ELSE match END
       WHERE voice_id = ?`,
    ).bind(voiceId),
    env.DB.prepare('DELETE FROM voices WHERE id = ?').bind(voiceId),
  ]);
  await env.FILES.delete(profileSampleKey(voiceId));
  console.log(`Deleted profile ${voiceId} from the speaker library`);
  return { id: voiceId, deleted: true };
}

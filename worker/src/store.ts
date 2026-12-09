// D1 access: recordings, the voices found in them, and the people those voices belong to.
import { buildUtterances, formatDialogue, formatTimestamp, isAnonymousLabel, pickMe, speakerStats } from './dialogue.ts';
import type { Levels, SttResponse, Utterance } from './dialogue.ts';
import { newId } from './ids.ts';

export interface PersonRow {
  id: string;
  name: string | null;
  name_source: string | null;
  is_me: number;
}

export interface RecordingRow {
  id: string;
  /** The app's id for the recording; the files in R2 are named after it. */
  source_id: string;
  file: string | null;
  app: string | null;
  /** The call's name ("Weekly sync"). */
  title: string | null;
  started_at: string | null;
  duration_seconds: number | null;
  audio_bytes: number | null;
  status: string;
  error: string | null;
  language: string | null;
  transcription_id: string | null;
  transcript: string | null;
  /** The JSON the recording came with (the app's sidecar, or the upload form's fields). */
  metadata: string | null;
  updated_at: string;
}

export interface SpeakerView {
  label: string;
  personId: string | null;
  name: string;
  /** False while the person is only known as "Me" / "Unnamed person", or there is no person yet. */
  named: boolean;
  isMe: boolean;
  match: string;
  micShare: number | null;
  words: number;
  seconds: number;
  /** ElevenLabs did not recognize this voice (speaker_N): it can be named and registered. */
  anonymous: boolean;
}

/** Voices with less speech than this are noise of the diarization and do not get a person. */
const MINOR_WORDS = 3;
const MINOR_SECONDS = 2;

export const nameKey = (name: string): string =>
  name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();

export function displayName(person: { id: string | null; name: string | null; isMe: boolean }, label: string): string {
  if (person.name) return person.name;
  if (person.isMe) return 'Me';
  if (person.id !== null) return 'Unnamed person';
  return isAnonymousLabel(label) ? `Voice ${label.replace(/^speaker_/, '')}` : label;
}

export async function getRecording(db: D1Database, id: string): Promise<RecordingRow | null> {
  return db.prepare('SELECT * FROM recordings WHERE id = ?').bind(id).first<RecordingRow>();
}

export async function getPerson(db: D1Database, id: string): Promise<PersonRow | null> {
  return db.prepare('SELECT id, name, name_source, is_me FROM people WHERE id = ?').bind(id).first<PersonRow>();
}

export async function meId(db: D1Database): Promise<string> {
  const row = await db.prepare('SELECT id FROM people WHERE is_me = 1').first<{ id: string }>();
  if (row) return row.id;
  const created = await db
    .prepare('INSERT INTO people (id, is_me) VALUES (?, 1) ON CONFLICT DO NOTHING RETURNING id')
    .bind(newId('per'))
    .first<{ id: string }>();
  return created?.id ?? (await db.prepare('SELECT id FROM people WHERE is_me = 1').first<{ id: string }>())!.id;
}

/** The one person called `name` (by name or by an earlier alias), or null if none or several. */
export async function findByName(db: D1Database, name: string, includeMe: boolean): Promise<string | null> {
  const key = nameKey(name);
  if (!key) return null;
  const { results } = await db
    .prepare(
      `SELECT id FROM people WHERE name_key = ?1 AND (?2 OR is_me = 0)
       UNION
       SELECT people.id FROM person_aliases JOIN people ON people.id = person_aliases.person_id
       WHERE alias_key = ?1 AND (?2 OR people.is_me = 0)`,
    )
    .bind(key, includeMe ? 1 : 0)
    .all<{ id: string }>();
  return results.length === 1 ? results[0].id : null;
}

export async function createPerson(db: D1Database, name: string | null, source: 'user' | 'library'): Promise<string> {
  const id = newId('per');
  await db
    .prepare('INSERT INTO people (id, name, name_key, name_source) VALUES (?, ?, ?, ?)')
    .bind(id, name, name ? nameKey(name) : null, name ? source : null)
    .run();
  return id;
}

export function aliasStatement(db: D1Database, personId: string, name: string | null): D1PreparedStatement | null {
  const key = name ? nameKey(name) : '';
  if (!key) return null;
  return db
    .prepare('INSERT INTO person_aliases (person_id, alias_key) VALUES (?, ?) ON CONFLICT DO NOTHING')
    .bind(personId, key);
}

/**
 * Deletes people no recording and no voice profile refers to any more, unless they were named by
 * hand (a person made from a library profile's name goes once the profile is linked elsewhere).
 */
export function removeOrphansStatement(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `DELETE FROM people
     WHERE is_me = 0 AND (name_source IS NULL OR name_source IN ('inferred', 'library'))
       AND id NOT IN (SELECT person_id FROM recording_speakers WHERE person_id IS NOT NULL)
       AND id NOT IN (SELECT person_id FROM voices)`,
  );
}

/** The library voices of the transcript that this database does not know yet: speaker id → name. */
export type LibraryNames = () => Promise<Map<string, string>>;

/**
 * Stores who the voices of a transcript are, then the dialogue as text:
 * a voice the speaker library recognized belongs to the person of that voice profile; the voice on
 * the microphone is you; any other voice stays unnamed until it is named (see the recording's page).
 */
export async function saveTranscript(
  db: D1Database,
  recordingId: string,
  stt: SttResponse,
  levels: Levels | null,
  library: LibraryNames,
): Promise<void> {
  const stats = speakerStats(stt.words, levels);
  const meLabel = pickMe(stats);
  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM recording_speakers WHERE recording_id = ?').bind(recordingId),
  ];
  for (const s of stats) {
    let personId: string | null = null;
    let match: string;
    if (!isAnonymousLabel(s.label)) {
      personId = await libraryPerson(db, s.label, s.label === meLabel, library);
      match = 'library';
    } else if (s.label === meLabel) {
      personId = await meId(db);
      match = 'me';
    } else {
      match = s.words < MINOR_WORDS && s.seconds < MINOR_SECONDS ? 'minor' : 'unknown';
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO recording_speakers (recording_id, label, person_id, match, mic_share, words, seconds)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(recordingId, s.label, personId, match, roundShare(s.micShare), s.words, s.seconds),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE recordings SET status = 'transcribed', error = NULL, language = ?, transcription_id = ?,
         updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
      )
      .bind(stt.language_code ?? null, stt.transcription_id ?? null, recordingId),
    removeOrphansStatement(db),
  );
  await db.batch(statements);
  await writeTranscript(db, recordingId, stt);
}

/**
 * The person of a library voice. A voice registered on the ElevenLabs website is new to us: it
 * becomes a person with the library's name (or you, when it speaks on the microphone).
 */
async function libraryPerson(db: D1Database, voiceId: string, onMic: boolean, library: LibraryNames): Promise<string> {
  const voice = await db.prepare('SELECT person_id FROM voices WHERE id = ?').bind(voiceId).first<{ person_id: string }>();
  if (voice) return voice.person_id;
  let name: string | null = null;
  try {
    name = (await library()).get(voiceId)?.trim() || null;
  } catch (error) {
    console.error(`Could not read the speaker library: ${String(error)}`);
  }
  let personId: string;
  if (onMic) {
    personId = await meId(db);
    if (name) {
      await db
        .prepare(`UPDATE people SET name = ?, name_key = ?, name_source = 'library' WHERE id = ? AND name IS NULL`)
        .bind(name, nameKey(name), personId)
        .run();
    }
  } else {
    personId = (name ? await findByName(db, name, true) : null) ?? (await createPerson(db, name ?? voiceId, 'library'));
  }
  await db.prepare('INSERT INTO voices (id, person_id) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(voiceId, personId).run();
  return personId;
}

/** Writes the dialogue of a recording as text, with the current names of its voices. */
export async function writeTranscript(db: D1Database, recordingId: string, stt: SttResponse): Promise<void> {
  const text = formatDialogue(...(await namedUtterances(db, recordingId, stt)));
  await db.prepare('UPDATE recordings SET transcript = ? WHERE id = ?').bind(text, recordingId).run();
}

/** The utterances of a transcript and the current name of every voice in them. */
export async function namedUtterances(
  db: D1Database,
  recordingId: string,
  stt: SttResponse,
): Promise<[Utterance[], Map<string, string>]> {
  const speakers = await speakersOf(db, recordingId);
  const names = new Map(speakers.map((s) => [s.label, s.name]));
  const utterances = buildUtterances(stt.words);
  // A label with only sounds (e.g. typing) has no row in recording_speakers but still gets a name.
  for (const u of utterances) {
    if (!names.has(u.label)) names.set(u.label, displayName({ id: null, name: null, isMe: false }, u.label));
  }
  return [utterances, names];
}

/** Recordings in which this person speaks: their transcripts show the person's name. */
export async function recordingsOf(db: D1Database, personId: string): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT DISTINCT recording_id FROM recording_speakers WHERE person_id = ?')
    .bind(personId)
    .all<{ recording_id: string }>();
  return results.map((r) => r.recording_id);
}

function roundShare(share: number | null): number | null {
  return share === null ? null : Math.round(share * 100) / 100;
}

export async function speakersOf(db: D1Database, recordingId: string): Promise<SpeakerView[]> {
  const { results } = await db
    .prepare(
      `SELECT rs.label, rs.person_id, rs.match, rs.mic_share, rs.words, rs.seconds, p.name, p.is_me
       FROM recording_speakers rs LEFT JOIN people p ON p.id = rs.person_id
       WHERE rs.recording_id = ? ORDER BY rs.words DESC`,
    )
    .bind(recordingId)
    .all<{
      label: string;
      person_id: string | null;
      match: string;
      mic_share: number | null;
      words: number;
      seconds: number;
      name: string | null;
      is_me: number | null;
    }>();
  return results.map((r) => {
    const isMe = r.is_me === 1;
    return {
      label: r.label,
      personId: r.person_id,
      name: displayName({ id: r.person_id, name: r.name, isMe }, r.label),
      named: r.name !== null,
      isMe,
      match: r.match,
      micShare: r.mic_share,
      words: r.words,
      seconds: r.seconds,
      anonymous: isAnonymousLabel(r.label),
    };
  });
}

export const MATCH_NOTES: Record<string, string> = {
  library: 'recognized by the ElevenLabs speaker library',
  enrolled: 'named by hand and registered in the speaker library',
  me: 'you: speaks on the microphone channel (not in the speaker library yet)',
  manual: 'named by hand',
  unknown: 'unknown voice',
  minor: 'only a few words',
};

/** The recording as console text: a header, the voices with their person ids, the dialogue. */
export async function renderRecording(db: D1Database, recording: RecordingRow, origin: string): Promise<string> {
  const speakers = await speakersOf(db, recording.id);
  const title = [
    // Kept in UTC; the interface shows it in the viewer's zone.
    recording.started_at ? `${recording.started_at.replace('T', ' ').slice(0, 16)} UTC` : recording.id,
    recording.app,
    recording.duration_seconds ? formatTimestamp(recording.duration_seconds) : null,
    recording.language,
  ]
    .filter(Boolean)
    .join(' · ');

  const lines = [`━━━ ${title} ━━━`, ...(recording.title ? [recording.title] : []), `Recording ${recording.id}`, 'Voices:'];
  for (const s of speakers) {
    const id = s.personId !== null ? ` (${s.personId})` : '';
    const share = s.micShare !== null ? `, ${Math.round(s.micShare * 100)}% on the mic` : '';
    lines.push(`  ${s.name}${id}, ${s.label}: ${MATCH_NOTES[s.match] ?? s.match}; ${s.words} words${share}`);
  }
  if (speakers.length === 0) lines.push('  (nobody spoke)');
  const transcript =
    recording.transcript ?? (recording.status === 'transcribed' ? '(run POST /recordings/:id/rebuild)' : '(not transcribed)');
  lines.push('', transcript || '(no speech recognized)', '');
  if (speakers.some((s) => s.match === 'unknown')) lines.push(`Name the unknown voices: ${origin}/voices`);
  else if (speakers.some((s) => s.match === 'me')) lines.push(`Your voice is not in the speaker library yet: ${origin}/voices`);
  return lines.join('\n');
}

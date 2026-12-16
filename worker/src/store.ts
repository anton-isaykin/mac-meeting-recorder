// D1 access: recordings, the voices found in them, and the people those voices belong to.
import { buildUtterances, formatDialogue, formatTimestamp, fromStoredWords, isAnonymousLabel, pickMe, sampleSeconds, speakerStats, toStoredWords, SAMPLE_MIN_SPEECH_SECONDS } from './dialogue.ts';
import type { Levels, SttResponse, SttWord } from './dialogue.ts';
import { transcriptKey } from './http.ts';
import { newId } from './ids.ts';
import { localStart } from './time.ts';

export interface PersonRow {
  id: string;
  name: string | null;
  name_source: string | null;
  is_me: number;
}

export interface RecordingRow {
  id: string;
  /** The macOS app's id for the recording; null when it was uploaded in the browser. */
  source_id: string | null;
  /** When the call started, in UTC. */
  started_at: string;
  /** The clock where the call was recorded, in minutes ahead of UTC. */
  utc_offset_minutes: number;
  duration_seconds: number | null;
  app: string | null;
  /** The call's name ("Weekly sync"). */
  title: string | null;
  status: string;
  error: string | null;
  language: string | null;
  /** What transcribing it cost so far, in US dollars; null when unknown. */
  transcription_cost_usd: number | null;
  /** The follow-up messages: JSON, by recipient (see followUp.ts). */
  follow_ups: string | null;
  updated_at: string;
}

export interface SpeakerView {
  label: string;
  /** The voice's profile in the speaker library; null: ElevenLabs does not know it, it can be named and registered. */
  voiceId: string | null;
  personId: string | null;
  name: string;
  /** False while the person is only known as "Me" / "Unnamed person", or there is no person yet. */
  named: boolean;
  isMe: boolean;
  match: string;
  micShare: number | null;
  words: number;
  seconds: number;
}


export const nameKey = (name: string): string =>
  name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();

/** What a voice the user chose not to name is called: usually several people under one label. */
export const SKIPPED_NAME = 'Unknown';

/**
 * A voice left unnamed is "Unknown"; when a recording has several, each keeps its number
 * ("Unknown 2" was "Voice 2"), so the dialogue still shows who answers whom.
 */
export function skippedName(label: string, skippedInRecording: number): string {
  const number = /^speaker_(\d+)$/.exec(label)?.[1];
  return skippedInRecording > 1 && number !== undefined ? `${SKIPPED_NAME} ${number}` : SKIPPED_NAME;
}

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

/** The one person called `name`, or null if none or several. */
export async function findByName(db: D1Database, name: string): Promise<string | null> {
  const key = nameKey(name);
  if (!key) return null;
  const { results } = await db.prepare('SELECT id FROM people WHERE name_key = ?').bind(key).all<{ id: string }>();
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

/**
 * Deletes people no recording and no voice profile refers to any more, unless they were named by
 * hand (a person made from a library profile's name goes once the profile is linked elsewhere).
 */
export function removeOrphansStatement(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `DELETE FROM people
     WHERE is_me = 0 AND (name_source IS NULL OR name_source = 'library')
       AND id NOT IN (SELECT person_id FROM recording_speakers WHERE person_id IS NOT NULL)
       AND id NOT IN (SELECT person_id FROM voices)`,
  );
}

/** The library voices of the transcript that this database does not know yet: speaker id → name. */
export type LibraryNames = () => Promise<Map<string, string>>;

/**
 * Stores what a transcription found: the words (R2, the only copy of what was said), and who the
 * voices are (D1). A voice the speaker library recognized belongs to the person of that voice
 * profile; the voice on the microphone is you; any other voice stays unnamed until it is named (see
 * the recording's page). Nothing else of the ElevenLabs answer is kept.
 */
export async function saveTranscript(
  env: { DB: D1Database; FILES: R2Bucket },
  recordingId: string,
  stt: SttResponse,
  levels: Levels | null,
  library: LibraryNames,
): Promise<void> {
  const db = env.DB;
  const words = toStoredWords(stt.words);
  const spoken = fromStoredWords(words);
  const stats = speakerStats(spoken, levels);
  const meLabel = pickMe(stats);
  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM recording_speakers WHERE recording_id = ?').bind(recordingId),
  ];
  for (const s of stats) {
    let personId: string | null = null;
    let voiceId: string | null = null;
    let match: string;
    if (!isAnonymousLabel(s.label)) {
      voiceId = s.label;
      personId = await libraryPerson(db, s.label, s.label === meLabel, library);
      match = 'library';
    } else if (s.label === meLabel) {
      personId = await meId(db);
      match = 'me';
    } else {
      // No piece long enough to tell whose voice it is: not a voice to name (see SAMPLE_MIN_SPEECH_SECONDS).
      match = sampleSeconds(spoken, s.label, levels) < SAMPLE_MIN_SPEECH_SECONDS ? 'minor' : 'unknown';
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO recording_speakers (recording_id, label, voice_id, person_id, match, mic_share, words, seconds)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(recordingId, s.label, voiceId, personId, match, roundShare(s.micShare), s.words, s.seconds),
    );
  }
  statements.push(
    db
      .prepare(
        `UPDATE recordings SET status = 'transcribed', error = NULL, language = ?, follow_ups = NULL,
         duration_seconds = COALESCE(duration_seconds, ?), updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
      )
      .bind(stt.language_code ?? null, stt.audio_duration_secs ?? null, recordingId),
    removeOrphansStatement(db),
  );
  // The words first: a recording marked as transcribed always has them.
  await env.FILES.put(transcriptKey(recordingId), JSON.stringify(words), { httpMetadata: { contentType: 'application/json' } });
  await db.batch(statements);
}

/** The words of a recording's transcript; null when it has none (not transcribed yet). */
export async function storedWords(files: R2Bucket, recordingId: string): Promise<SttWord[] | null> {
  const stored = await files.get(transcriptKey(recordingId));
  if (!stored) return null;
  try {
    return fromStoredWords(await stored.json());
  } catch {
    return null;
  }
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
    personId = (name ? await findByName(db, name) : null) ?? (await createPerson(db, name ?? voiceId, 'library'));
  }
  await db.prepare('INSERT INTO voices (id, person_id) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(voiceId, personId).run();
  return personId;
}

/**
 * The dialogue of a recording: turns with the current name of each voice (names are never written
 * into the transcript, so renaming a person changes nothing stored), and the same as plain text.
 */
export function dialogueOf(words: SttWord[], speakers: SpeakerView[]): { turns: { label: string; name: string; start: number; text: string }[]; text: string } {
  const utterances = buildUtterances(words);
  const names = new Map(speakers.map((s) => [s.label, s.name]));
  // A voice without a row in recording_speakers (it should have one) still gets a name.
  for (const { label } of utterances) {
    if (!names.has(label)) names.set(label, displayName({ id: null, name: null, isMe: false }, label));
  }
  return {
    turns: utterances.map((u) => ({ label: u.label, name: names.get(u.label)!, start: Math.round(u.start * 10) / 10, text: u.text })),
    text: formatDialogue(utterances, names),
  };
}

function roundShare(share: number | null): number | null {
  return share === null ? null : Math.round(share * 100) / 100;
}

export async function speakersOf(db: D1Database, recordingId: string): Promise<SpeakerView[]> {
  const { results } = await db
    .prepare(
      `SELECT rs.label, rs.voice_id, rs.person_id, rs.match, rs.mic_share, rs.words, rs.seconds, p.name, p.is_me
       FROM recording_speakers rs LEFT JOIN people p ON p.id = rs.person_id
       WHERE rs.recording_id = ? ORDER BY rs.words DESC`,
    )
    .bind(recordingId)
    .all<{
      label: string;
      voice_id: string | null;
      person_id: string | null;
      match: string;
      mic_share: number | null;
      words: number;
      seconds: number;
      name: string | null;
      is_me: number | null;
    }>();
  const skipped = results.filter((r) => r.match === 'skipped').length;
  return results.map((r) => {
    const isMe = r.is_me === 1;
    return {
      label: r.label,
      voiceId: r.voice_id,
      personId: r.person_id,
      name: r.match === 'skipped' ? skippedName(r.label, skipped) : displayName({ id: r.person_id, name: r.name, isMe }, r.label),
      named: r.name !== null,
      isMe,
      match: r.match,
      micShare: r.mic_share,
      words: r.words,
      seconds: r.seconds,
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
  skipped: 'left unnamed by hand',
};

/** The recording as console text: a header, the voices with their person ids, the dialogue. */
export function renderRecording(recording: RecordingRow, speakers: SpeakerView[], words: SttWord[] | null, origin: string): string {
  // The clock of the place the call was recorded in: "2026-12-07 22:34 +01:00".
  const start = localStart(recording.started_at, recording.utc_offset_minutes);
  const title = [
    `${start.slice(0, 10)} ${start.slice(11, 16)} ${start.slice(19)}`,
    recording.app,
    recording.duration_seconds ? formatTimestamp(recording.duration_seconds) : null,
    recording.language,
    recording.transcription_cost_usd === null ? null : `$${recording.transcription_cost_usd.toFixed(3)}`,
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
  const text = words === null ? '(not transcribed)' : dialogueOf(words, speakers).text || '(no speech recognized)';
  lines.push('', text, '');
  if (speakers.some((s) => s.match === 'unknown')) lines.push(`Name the unknown voices: ${origin}/voices`);
  else if (speakers.some((s) => s.match === 'me')) lines.push(`Your voice is not in the speaker library yet: ${origin}/voices`);
  return lines.join('\n');
}

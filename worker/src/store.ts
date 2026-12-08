// D1 access: recordings, the voices found in them, and the people those voices belong to.
import { buildUtterances, formatDialogue, formatTimestamp, pickMe, speakerStats } from './dialogue.ts';
import type { Levels, SpeakerStats, SttResponse } from './dialogue.ts';

export interface PersonRow {
  id: number;
  name: string | null;
  name_source: string | null;
  is_me: number;
}

export interface RecordingRow {
  id: string;
  file: string | null;
  app: string | null;
  started_at: string | null;
  duration_seconds: number | null;
  audio_bytes: number | null;
  status: string;
  error: string | null;
  language: string | null;
  transcription_id: string | null;
  updated_at: string;
}

export interface SpeakerView {
  label: string;
  personId: number | null;
  name: string;
  /** False while the person is only known as "Me" / "Person N". */
  named: boolean;
  isMe: boolean;
  match: string;
  inferredName: string | null;
  micShare: number | null;
  words: number;
  seconds: number;
}

/** Voices with less speech than this are noise of the diarization and do not get a person. */
const MINOR_WORDS = 3;
const MINOR_SECONDS = 2;

export const nameKey = (name: string): string =>
  name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();

export function displayName(person: { id: number | null; name: string | null; isMe: boolean }, label: string): string {
  if (person.name) return person.name;
  if (person.isMe) return 'Me';
  if (person.id !== null) return `Person ${person.id}`;
  return `Voice ${label.replace(/^speaker_/, '')}`;
}

export async function getRecording(db: D1Database, id: string): Promise<RecordingRow | null> {
  return db.prepare('SELECT * FROM recordings WHERE id = ?').bind(id).first<RecordingRow>();
}

export async function getPerson(db: D1Database, id: number): Promise<PersonRow | null> {
  return db.prepare('SELECT id, name, name_source, is_me FROM people WHERE id = ?').bind(id).first<PersonRow>();
}

async function meId(db: D1Database): Promise<number> {
  const row = await db.prepare('SELECT id FROM people WHERE is_me = 1').first<{ id: number }>();
  if (row) return row.id;
  const created = await db
    .prepare('INSERT INTO people (is_me) VALUES (1) ON CONFLICT DO NOTHING RETURNING id')
    .first<{ id: number }>();
  return created?.id ?? (await db.prepare('SELECT id FROM people WHERE is_me = 1').first<{ id: number }>())!.id;
}

/** The one person called `name` (by name or by an earlier alias), or null if none or several. */
export async function findByName(db: D1Database, name: string, includeMe: boolean): Promise<number | null> {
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
    .all<{ id: number }>();
  return results.length === 1 ? results[0].id : null;
}

export async function createPerson(db: D1Database, name: string | null, source: 'user' | 'inferred'): Promise<number> {
  const row = await db
    .prepare('INSERT INTO people (name, name_key, name_source) VALUES (?, ?, ?) RETURNING id')
    .bind(name, name ? nameKey(name) : null, name ? source : null)
    .first<{ id: number }>();
  return row!.id;
}

export function aliasStatement(db: D1Database, personId: number, name: string | null): D1PreparedStatement | null {
  const key = name ? nameKey(name) : '';
  if (!key) return null;
  return db
    .prepare('INSERT INTO person_aliases (person_id, alias_key) VALUES (?, ?) ON CONFLICT DO NOTHING')
    .bind(personId, key);
}

/** Deletes people no recording refers to any more, unless they were named by hand. */
export function removeOrphansStatement(db: D1Database): D1PreparedStatement {
  return db.prepare(
    `DELETE FROM people
     WHERE is_me = 0 AND (name_source IS NULL OR name_source = 'inferred')
       AND id NOT IN (SELECT person_id FROM recording_speakers WHERE person_id IS NOT NULL)`,
  );
}

/**
 * Stores the dialogue of a transcript and links every voice to a person:
 * the voice on the microphone is you; a voice whose name was heard in the call goes to the one
 * person known by that name; any other voice becomes a new person, to be renamed or merged later.
 */
export async function saveTranscript(
  db: D1Database,
  recordingId: string,
  stt: SttResponse,
  levels: Levels | null,
): Promise<void> {
  const stats = speakerStats(stt.words, levels);
  const meLabel = pickMe(stats);
  const names = stt.speaker_names ?? {};
  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM recording_speakers WHERE recording_id = ?').bind(recordingId),
    db.prepare('DELETE FROM utterances WHERE recording_id = ?').bind(recordingId),
  ];

  for (const s of stats) {
    const inferred = names[s.label]?.trim() || null;
    const { personId, match } = await resolvePerson(db, s, meLabel, inferred);
    statements.push(
      db
        .prepare(
          `INSERT INTO recording_speakers
           (recording_id, label, person_id, inferred_name, match, mic_share, words, seconds)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(recordingId, s.label, personId, inferred, match, roundShare(s.micShare), s.words, s.seconds),
    );
  }

  buildUtterances(stt.words).forEach((u, seq) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO utterances (recording_id, seq, label, start_seconds, end_seconds, text)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(recordingId, seq, u.label, u.start, u.end, u.text),
    );
  });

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
}

async function resolvePerson(
  db: D1Database,
  s: SpeakerStats,
  meLabel: string | null,
  inferred: string | null,
): Promise<{ personId: number | null; match: string }> {
  if (s.label === meLabel) return { personId: await meId(db), match: 'me' };
  if (s.words < MINOR_WORDS && s.seconds < MINOR_SECONDS) return { personId: null, match: 'minor' };
  if (inferred) {
    const known = await findByName(db, inferred, false);
    if (known !== null) return { personId: known, match: 'name' };
  }
  return { personId: await createPerson(db, inferred, 'inferred'), match: 'new' };
}

function roundShare(share: number | null): number | null {
  return share === null ? null : Math.round(share * 100) / 100;
}

export async function speakersOf(db: D1Database, recordingId: string): Promise<SpeakerView[]> {
  const { results } = await db
    .prepare(
      `SELECT rs.label, rs.person_id, rs.inferred_name, rs.match, rs.mic_share, rs.words, rs.seconds,
              p.name, p.is_me
       FROM recording_speakers rs LEFT JOIN people p ON p.id = rs.person_id
       WHERE rs.recording_id = ? ORDER BY rs.words DESC`,
    )
    .bind(recordingId)
    .all<{
      label: string;
      person_id: number | null;
      inferred_name: string | null;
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
      name: displayName({ id: r.person_id, name: r.name ?? (r.person_id === null ? r.inferred_name : null), isMe }, r.label),
      named: r.name !== null,
      isMe,
      match: r.match,
      inferredName: r.inferred_name,
      micShare: r.mic_share,
      words: r.words,
      seconds: r.seconds,
    };
  });
}

const MATCH_NOTES: Record<string, string> = {
  me: 'you: speaks on the microphone channel',
  name: 'recognized by the name heard in the call',
  new: 'new voice',
  manual: 'assigned by hand',
  minor: 'only a few words, not linked to a person',
};

/** The whole transcript as console text: a header, the voices with their person ids, the dialogue. */
export async function renderRecording(db: D1Database, recording: RecordingRow, origin: string): Promise<string> {
  const speakers = await speakersOf(db, recording.id);
  const { results: utterances } = await db
    .prepare(
      `SELECT label, start_seconds AS start, end_seconds AS "end", text
       FROM utterances WHERE recording_id = ? ORDER BY seq`,
    )
    .bind(recording.id)
    .all<{ label: string; start: number; end: number; text: string }>();

  const names = new Map(speakers.map((s) => [s.label, s.name]));
  const title = [
    recording.started_at ? recording.started_at.replace('T', ' ').slice(0, 16) : recording.id,
    recording.app,
    recording.duration_seconds ? formatTimestamp(recording.duration_seconds) : null,
    recording.language,
  ]
    .filter(Boolean)
    .join(' · ');

  const lines = [`━━━ ${title} ━━━`, `Recording ${recording.id}`, 'Voices:'];
  for (const s of speakers) {
    const id = s.personId !== null ? ` (#${s.personId})` : '';
    const share = s.micShare !== null ? `, ${Math.round(s.micShare * 100)}% on the mic` : '';
    const heard = s.inferredName && s.inferredName !== s.name ? `, called "${s.inferredName}"` : '';
    lines.push(`  ${s.name}${id}, ${s.label}: ${MATCH_NOTES[s.match] ?? s.match}${heard}; ${s.words} words${share}`);
  }
  if (speakers.length === 0) lines.push('  (nobody spoke)');
  lines.push('', utterances.length ? formatDialogue(utterances, names) : '(no speech recognized)', '');
  const unnamed = speakers.find((s) => s.personId !== null && !s.named);
  if (unnamed) {
    lines.push(
      `Name ${unnamed.name}: curl -X PATCH ${origin}/people/${unnamed.personId} -H "authorization: Bearer $MR_TOKEN" -H 'content-type: application/json' -d '{"name":"Full Name"}'`,
    );
  }
  const fresh = speakers.find((s) => s.match === 'new' && s.personId !== null);
  if (fresh) {
    lines.push(
      `${fresh.name} is someone known as #N: curl -X POST ${origin}/people/${fresh.personId}/merge -H "authorization: Bearer $MR_TOKEN" -H 'content-type: application/json' -d '{"into":N}'`,
    );
  }
  return lines.join('\n');
}

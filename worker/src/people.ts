// People: everyone heard in calls, with their ElevenLabs speaker library profiles.
import { HttpError } from './http.ts';
import type { AppEnv } from './http.ts';
import { refreshTranscripts } from './recordings.ts';
import { aliasStatement, displayName, getPerson, nameKey, recordingsOf } from './store.ts';

export async function listPeople(env: AppEnv) {
  const { results: people } = await env.DB.prepare(
    `SELECT p.id, p.name, p.is_me AS isMe, p.name_source AS nameSource,
            (SELECT GROUP_CONCAT(alias_key, ', ') FROM person_aliases a WHERE a.person_id = p.id) AS aliases,
            COUNT(DISTINCT rs.recording_id) AS recordings,
            MAX(COALESCE(r.started_at, r.created_at)) AS lastHeard
     FROM people p
     LEFT JOIN recording_speakers rs ON rs.person_id = p.id
     LEFT JOIN recordings r ON r.id = rs.recording_id
     GROUP BY p.id ORDER BY p.is_me DESC, lastHeard DESC`,
  ).all<{ id: number; name: string | null; isMe: number; nameSource: string | null; aliases: string | null; recordings: number; lastHeard: string | null }>();
  const { results: voices } = await env.DB.prepare(
    `SELECT id, person_id AS personId, recording_id AS recordingId, sample_seconds AS sampleSeconds, created_at AS createdAt
     FROM voices ORDER BY created_at`,
  ).all<{ id: string; personId: number; recordingId: string | null; sampleSeconds: number | null; createdAt: string }>();
  return people.map((p) => ({
    ...p,
    isMe: p.isMe === 1,
    displayName: displayName({ id: p.id, name: p.name, isMe: p.isMe === 1 }, ''),
    voices: voices.filter((v) => v.personId === p.id),
  }));
}

export async function renamePerson(env: AppEnv, personId: number, name: string) {
  const person = await getPerson(env.DB, personId);
  if (!person) throw new HttpError(404, `No person #${personId}`);
  if (!name.trim()) throw new HttpError(400, 'Send {"name": "..."}');
  const statements = [
    env.DB.prepare(`UPDATE people SET name = ?, name_key = ?, name_source = 'user' WHERE id = ?`).bind(
      name.trim(),
      nameKey(name),
      personId,
    ),
    // The old name stays an alias, so naming a voice by that name still finds this person.
    aliasStatement(env.DB, personId, person.name),
  ].filter((s): s is D1PreparedStatement => s !== null);
  await env.DB.batch(statements);
  await refreshTranscripts(env, await recordingsOf(env.DB, personId));
  console.log(`Person #${personId} is now "${name.trim()}"`);
  return getPerson(env.DB, personId);
}

/** Person `personId` is the same as person `into`: voices, profiles and names move there. */
export async function mergePerson(env: AppEnv, personId: number, into: number) {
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
    // The profiles stay in the speaker library and now mean the other person.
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
  return getPerson(env.DB, into);
}

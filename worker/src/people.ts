// People: everyone heard in calls, with their ElevenLabs speaker library profiles.
import { HttpError } from './http.ts';
import type { AppEnv } from './http.ts';
import { displayName, getPerson, nameKey } from './store.ts';
import { localStart } from './time.ts';

export async function listPeople(env: AppEnv) {
  const { results: people } = await env.DB.prepare(
    `SELECT p.id, p.name, p.is_me AS isMe, p.name_source AS nameSource,
            COUNT(DISTINCT rs.recording_id) AS recordings,
            MAX(r.started_at) AS lastHeard,
            r.utc_offset_minutes AS offset  -- of that latest recording: SQLite takes bare columns from the MAX row
     FROM people p
     LEFT JOIN recording_speakers rs ON rs.person_id = p.id
     LEFT JOIN recordings r ON r.id = rs.recording_id
     GROUP BY p.id ORDER BY p.is_me DESC, lastHeard DESC`,
  ).all<{ id: string; name: string | null; isMe: number; nameSource: string | null; recordings: number; lastHeard: string | null; offset: number | null }>();
  const { results: voices } = await env.DB.prepare(
    `SELECT id, person_id AS personId, recording_id AS recordingId, sample_seconds AS sampleSeconds FROM voices ORDER BY rowid`,
  ).all<{ id: string; personId: string; recordingId: string | null; sampleSeconds: number | null }>();
  return people.map(({ offset, ...p }) => ({
    ...p,
    lastHeard: p.lastHeard === null ? null : localStart(p.lastHeard, offset ?? 0),
    isMe: p.isMe === 1,
    displayName: displayName({ id: p.id, name: p.name, isMe: p.isMe === 1 }, ''),
    voices: voices.filter((v) => v.personId === p.id),
  }));
}

export async function renamePerson(env: AppEnv, personId: string, name: string) {
  const person = await getPerson(env.DB, personId);
  if (!person) throw new HttpError(404, `No person ${personId}`);
  if (!name.trim()) throw new HttpError(400, 'Send {"name": "..."}');
  await env.DB.prepare(`UPDATE people SET name = ?, name_key = ?, name_source = 'user' WHERE id = ?`)
    .bind(name.trim(), nameKey(name), personId)
    .run();
  console.log(`Person ${personId} is now "${name.trim()}"`);
  return getPerson(env.DB, personId);
}

/** Person `personId` is the same as person `into`: voices and profiles move there. */
export async function mergePerson(env: AppEnv, personId: string, into: string) {
  if (!into || into === personId) throw new HttpError(400, 'Send {"into": "per_..."} with another person id');
  const [from, target] = await Promise.all([getPerson(env.DB, personId), getPerson(env.DB, into)]);
  if (!from) throw new HttpError(404, `No person ${personId}`);
  if (!target) throw new HttpError(404, `No person ${into}`);
  if (from.is_me) throw new HttpError(400, 'Merge the other person into you instead (swap the ids)');

  await env.DB.batch([
    env.DB.prepare(
      `UPDATE recording_speakers SET person_id = ?, match = CASE WHEN match IN ('library', 'enrolled', 'minor') THEN match ELSE 'manual' END
       WHERE person_id = ?`,
    ).bind(into, personId),
    // The profiles stay in the speaker library and now mean the other person.
    env.DB.prepare('UPDATE voices SET person_id = ? WHERE person_id = ?').bind(into, personId),
    env.DB.prepare('DELETE FROM people WHERE id = ?').bind(personId),
  ]);
  console.log(`Person ${personId} merged into ${into}`);
  return getPerson(env.DB, into);
}

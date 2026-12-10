// Deleting a recording or a person. The interface asks for confirmation first; nothing here can be undone.
import { HttpError, audioKey, levelsKey, piecesPrefix, transcriptKey } from './http.ts';
import type { AppEnv } from './http.ts';
import { STALE_TRANSCRIBING_MS, requireRecording } from './recordings.ts';
import { displayName, getPerson, removeOrphansStatement } from './store.ts';
import { deleteProfile, keepProfileSamples } from './voices.ts';

/**
 * DELETE /api/recordings/:id: the recording with its files in R2 (audio, levels, transcript), and who
 * spoke in it. People known only from it go too, unless named by hand. Speaker library profiles
 * stay, with their samples. The app's file on the Mac is not touched.
 */
export async function deleteRecording(env: AppEnv, id: string) {
  const recording = await requireRecording(env, id);
  if (recording.status === 'transcribing' && Date.now() - Date.parse(recording.updated_at) < STALE_TRANSCRIBING_MS) {
    throw new HttpError(409, 'This recording is being transcribed right now; delete it when that is done');
  }
  await keepProfileSamples(env, id);
  await env.DB.batch([
    env.DB.prepare('UPDATE voices SET recording_id = NULL WHERE recording_id = ?').bind(id),
    env.DB.prepare('DELETE FROM recording_speakers WHERE recording_id = ?').bind(id),
    env.DB.prepare('DELETE FROM recordings WHERE id = ?').bind(id),
    removeOrphansStatement(env.DB),
  ]);
  const pieces = await env.FILES.list({ prefix: piecesPrefix(id) });
  await env.FILES.delete([audioKey(id), levelsKey(id), transcriptKey(id), ...pieces.objects.map((o) => o.key)]);
  console.log(`Deleted recording ${id}`);
  return { id, deleted: true };
}

/**
 * DELETE /api/people/:id: the person and their speaker library profiles (so future calls do not
 * recognize the voice as them). Their voices in recordings become unnamed again; naming one
 * registers it anew. You cannot delete yourself.
 */
export async function deletePerson(env: AppEnv, personId: string) {
  const person = await getPerson(env.DB, personId);
  if (!person) throw new HttpError(404, `No person ${personId}`);
  if (person.is_me) throw new HttpError(400, 'You cannot delete yourself');
  const name = displayName({ id: person.id, name: person.name, isMe: false }, '');

  const { results: profiles } = await env.DB.prepare('SELECT id FROM voices WHERE person_id = ?').bind(personId).all<{ id: string }>();
  // Profiles first: if ElevenLabs fails, the person is still here and the delete can be repeated.
  for (const { id } of profiles) await deleteProfile(env, id);

  const [unnamed] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE recording_speakers SET person_id = NULL, match = CASE WHEN match = 'minor' THEN 'minor' ELSE 'unknown' END
       WHERE person_id = ?`,
    ).bind(personId),
    env.DB.prepare('DELETE FROM people WHERE id = ?').bind(personId),
  ]);
  const recordings = unnamed.meta.changes ?? 0;
  console.log(`Deleted person ${personId} (${name}), ${profiles.length} profiles, unnamed in ${recordings} recordings`);
  return { id: personId, deleted: true, profiles: profiles.length, recordings };
}

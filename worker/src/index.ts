// MeetingRecorder transcription worker (Hono).
//
// The macOS app uploads every finished recording here in one request:
//   POST /recording   multipart/form-data: metadata (JSON), levels (JSON), then the audio (.m4a).
//                     The audio goes to R2, ElevenLabs transcribes it (speaker diarization matched
//                     against its speaker library), each voice is linked to a person, and the
//                     dialogue is stored in D1, printed and returned.
// The browser interface (web/, built into dist/web and served as static assets after the sign-in
// check) uses the JSON API under /api: recordings, people, and the voices to name. Naming an unknown
// voice registers a sample of it in the speaker library, so the next call recognizes it.
import { Hono } from 'hono';
import { authenticate } from './auth.ts';
import { deletePerson, deleteRecording } from './deletion.ts';
import { HttpError, personRef, readJson } from './http.ts';
import { isId } from './ids.ts';
import type { AppEnv } from './http.ts';
import { listPeople, mergePerson, renamePerson } from './people.ts';
import {
  abortUpload,
  completeUpload,
  listRecordings,
  receiveRecording,
  recordingAudio,
  recordingDetail,
  renameRecording,
  startUpload,
  transcribeRecording,
  transcriptResult,
  uploadPart,
} from './recordings.ts';
import { assignSpeaker, deleteProfile, linkProfile, profileSample, voiceSample, voicesOverview } from './voices.ts';

const HELP = `MeetingRecorder transcription worker

POST   /recording                           multipart/form-data, in this order: "metadata" (JSON: "id", the
                                            sender's own id for the call; "started_at", when the call
                                            started, ISO 8601 with its zone; optional "app", "title" and
                                            "duration_seconds"), "levels" (JSON, optional), "audio" (the
                                            .m4a, last): stores it and starts transcribing it in the
                                            background; answers {"id", "status"} at once
                                            (?force=1 transcribes again even if it was done before)
POST   /api/uploads                         {"fileName":"call.m4a","startedAt"}: start uploading a file
                                            (.m4a, .qta, .mp4, .mov); answers the recording's future id
PUT    /api/uploads/:id/parts/:n            ?uploadId=...: part n of the file (10 MiB, the last one shorter)
POST   /api/uploads/:id/complete            {"uploadId","parts":[{partNumber,etag}],"startedAt",
                                            "durationSeconds","app","title"}: create the recording
DELETE /api/uploads/:id                     ?uploadId=...: give up an upload
GET    /api/recordings                      list recordings
GET    /api/recordings/:id                  one recording with its voices and transcript ("transcript": the
                                            dialogue as plain "Name: words" lines; ?format=text: the
                                            recording as console text)
PATCH  /api/recordings/:id                  {"title":"Weekly sync"}: rename the call ("" clears the name)
DELETE /api/recordings/:id                  delete the recording, its files and who spoke in it
GET    /api/recordings/:id/audio            the whole recording (answers Range requests)
POST   /api/recordings/:id/transcribe       transcribe a recording that is not transcribed yet (?force=1: again)
GET    /api/recordings/:id/speakers/:label/sample
                                            the audio of one voice (audio/aac)
PUT    /api/recordings/:id/speakers/:label  {"personId":"per_..."} or {"name":"Maria Ivanova"}: who this voice is;
                                            an unknown voice (speaker_N) is registered in the speaker library
GET    /api/people                          everyone heard so far, with their speaker library profiles
PATCH  /api/people/:id                      {"name":"Maria Ivanova"}: rename
DELETE /api/people/:id                      delete the person and their speaker library profiles
POST   /api/people/:id/merge                {"into":"per_..."}: person :id is the same as that person
GET    /api/voices                          unregistered voices of recordings, and all library profiles
PUT    /api/profiles/:voiceId               {"personId":"per_..."} or {"name":"..."}: whose voice a library profile is
GET    /api/profiles/:voiceId/sample        what a library profile sounds like (audio/aac)
DELETE /api/profiles/:voiceId               delete a profile from the speaker library
GET    /auth/logout                         sign out of the browser session

Every request needs "Authorization: Bearer <INGEST_TOKEN>" or a Google sign-in (/auth/login).
In a browser, / opens the interface.
`;

type HonoEnv = { Bindings: AppEnv };

const app = new Hono<HonoEnv>();

// Everything needs the app's bearer token or a Google sign-in (see auth.ts). A browser session is
// renewed as it is used, so it lasts 30 days from the last visit.
app.use('*', async (c, next) => {
  const auth = await authenticate(c.req.raw, c.env);
  if (auth.response) return auth.response;
  await next();
  if (auth.renew) {
    c.res = new Response(c.res.body, c.res);
    c.res.headers.append('set-cookie', auth.renew);
  }
});

app.onError((error, c) => {
  if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
  console.error('Unexpected error:', error);
  return c.json({ error: String(error) }, 500);
});

// The app probes GET / to see whether the server is up; a browser gets the interface.
app.get('/', async (c) => (wantsHtml(c.req.raw) ? await c.env.ASSETS.fetch(c.req.raw) : c.text(HELP)));
app.post('/recording', async (c) => c.json(await receiveRecording(c.req.raw, c.env, new URL(c.req.url))));

const api = new Hono<HonoEnv>();

api.get('/recordings', async (c) => c.json(await listRecordings(c.env)));
api.get('/recordings/:id', async (c) => {
  const id = recordingId(c.req.param('id'));
  if (c.req.query('format') === 'text') {
    return c.text(`${(await transcriptResult(c.env, id, new URL(c.req.url), 'shown', false)).dialogue}\n`);
  }
  return c.json(await recordingDetail(c.env, id));
});
api.patch('/recordings/:id', async (c) => c.json(await renameRecording(c.env, recordingId(c.req.param('id')), await readJson(c.req.raw))));
api.delete('/recordings/:id', async (c) => c.json(await deleteRecording(c.env, recordingId(c.req.param('id')))));
api.get('/recordings/:id/audio', (c) => recordingAudio(c.env, recordingId(c.req.param('id')), c.req.raw));
api.post('/recordings/:id/transcribe', async (c) => c.json(await transcribeRecording(c.env, recordingId(c.req.param('id')), new URL(c.req.url))));
api.get('/recordings/:id/speakers/:label/sample', (c) => voiceSample(c.env, recordingId(c.req.param('id')), c.req.param('label')));
api.put('/recordings/:id/speakers/:label', async (c) => {
  const ref = personRef(await readJson(c.req.raw));
  return c.json(await assignSpeaker(c.env, recordingId(c.req.param('id')), c.req.param('label'), ref, new URL(c.req.url)));
});

api.post('/uploads', async (c) => c.json(await startUpload(c.env, await readJson(c.req.raw))));
api.put('/uploads/:id/parts/:n', async (c) =>
  c.json(await uploadPart(c.env, c.req.param('id'), c.req.query('uploadId') ?? '', Number(c.req.param('n')), c.req.raw)),
);
api.post('/uploads/:id/complete', async (c) => c.json(await completeUpload(c.env, c.req.param('id'), await readJson(c.req.raw))));
api.delete('/uploads/:id', async (c) => c.json(await abortUpload(c.env, c.req.param('id'), c.req.query('uploadId') ?? '')));

api.get('/people', async (c) => c.json(await listPeople(c.env)));
api.patch('/people/:id', async (c) => {
  const body = await readJson(c.req.raw);
  return c.json(await renamePerson(c.env, personId(c.req.param('id')), typeof body.name === 'string' ? body.name : ''));
});
api.delete('/people/:id', async (c) => c.json(await deletePerson(c.env, personId(c.req.param('id')))));
api.post('/people/:id/merge', async (c) => {
  const body = await readJson(c.req.raw);
  return c.json(await mergePerson(c.env, personId(c.req.param('id')), isId(body.into, 'per') ? body.into : ''));
});

api.get('/voices', async (c) => c.json(await voicesOverview(c.env)));
api.put('/profiles/:voiceId', async (c) => c.json(await linkProfile(c.env, voiceId(c.req.param('voiceId')), personRef(await readJson(c.req.raw)))));
api.get('/profiles/:voiceId/sample', (c) => profileSample(c.env, voiceId(c.req.param('voiceId'))));
api.delete('/profiles/:voiceId', async (c) => c.json(await deleteProfile(c.env, voiceId(c.req.param('voiceId')))));

api.all('*', (c) => c.json({ error: `No route for ${c.req.method} ${c.req.path}. GET / lists the endpoints.` }, 404));
app.route('/api', api);

// The interface: its files, and index.html for its own paths (single-page application).
app.get('*', (c) => c.env.ASSETS.fetch(c.req.raw));
app.all('*', (c) => c.json({ error: `No route for ${c.req.method} ${c.req.path}. GET / lists the endpoints.` }, 404));

export default app;
export { TranscribeWorkflow } from './workflow.ts';

function wantsHtml(request: Request): boolean {
  return (request.headers.get('accept') ?? '').includes('text/html');
}

function recordingId(value: string): string {
  if (!isId(value, 'rec')) throw new HttpError(400, 'Invalid recording id');
  return value;
}

function voiceId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new HttpError(400, 'Invalid voice profile id');
  return value;
}

function personId(value: string): string {
  if (!isId(value, 'per')) throw new HttpError(400, 'Invalid person id');
  return value;
}

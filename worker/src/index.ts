// MeetingRecorder transcription worker (Hono).
//
// The macOS app and the browser form upload a recording the same way, under /api/uploads: the file
// in parts into R2 (a request may carry at most 100 MB, a long call is more), then the recording is
// created and its transcription started. ElevenLabs transcribes it in the background (speaker
// diarization matched against its speaker library) and each voice is linked to a person.
// The browser interface (web/, built into dist/web and served as static assets after the sign-in
// check) uses the JSON API under /api: recordings, people, and the voices to name. After an unknown
// voice is named, a sample of it is registered in the speaker library, so the next call recognizes it.
// /mcp is an MCP server over the same data, read-only, for Claude, ChatGPT and other clients; they
// connect with OAuth (src/oauth.ts) after the same Google sign-in.
import { Hono } from 'hono';
import { authenticate } from './auth.ts';
import { deletePerson, deleteRecording } from './deletion.ts';
import { requestFollowUp } from './followUp.ts';
import { HttpError, personRef, readJson } from './http.ts';
import { isId } from './ids.ts';
import type { AppEnv } from './http.ts';
import { answerConsent, oauthProvider, showConsent, withOAuthStore } from './oauth.ts';
import type { OAuthEnv } from './oauth.ts';
import { listPeople, mergePerson, renamePerson } from './people.ts';
import { listPrompts, resetPrompt, savePrompt } from './prompts.ts';
import {
  abortUpload,
  completeUpload,
  listRecordings,
  recordingAudio,
  recordingDetail,
  renameRecording,
  startUpload,
  transcribeRecording,
  transcriptResult,
  uploadPart,
} from './recordings.ts';
import {
  attention,
  deleteProfile,
  libraryOverview,
  linkProfile,
  nameSpeaker,
  profileSample,
  registerSpeaker,
  skipSpeaker,
  skipSpeakers,
  unnameSpeaker,
  voiceSample,
  voiceSampleList,
  voicesOverview,
} from './voices.ts';

const HELP = `MeetingRecorder transcription worker

POST   /api/uploads                         {"fileName":"call.m4a","startedAt","sourceId"}: start uploading
                                            a file (.m4a, .qta, .mp4, .mov); answers the recording's future
                                            id. "sourceId" (optional) is the sender's own id for the call:
                                            sent again, it is the same recording
PUT    /api/uploads/:id/parts/:n            ?uploadId=...: part n of the file (10 MiB, the last one shorter)
POST   /api/uploads/:id/complete            {"uploadId","parts":[{partNumber,etag}],"startedAt",
                                            "durationSeconds","app","title","sourceId","levels"}: create
                                            the recording, not transcribed yet
DELETE /api/uploads/:id                     ?uploadId=...: give up an upload
GET    /api/recordings                      list recordings
GET    /api/recordings/:id                  one recording with its voices and transcript ("transcript": the
                                            dialogue as plain "Name: words" lines; ?format=text: the
                                            recording as console text)
PATCH  /api/recordings/:id                  {"title":"Weekly sync"}: rename the call ("" clears the name)
DELETE /api/recordings/:id                  delete the recording, its files and who spoke in it
GET    /api/recordings/:id/audio            the whole recording (answers Range requests)
POST   /api/recordings/:id/transcribe       transcribe a recording that is not transcribed yet (?force=1: again)
POST   /api/recordings/:id/follow-up        {"to":"speaker_1"} or {"to":"all"}: write the follow-up message for
                                            one person of the call or for everyone, in the background. It is
                                            in "followUps" of the recording when done; again: replaced
GET    /api/recordings/:id/speakers/:label/sample
                                            the audio of one voice (audio/aac): its best sample, or with
                                            ?n=1, 2, ... the next best ones
GET    /api/recordings/:id/speakers/:label/samples
                                            the samples of the voice to choose from: where each starts, how long
PUT    /api/recordings/:id/speakers/:label  {"personId":"per_..."} or {"name":"Maria Ivanova"}: who this voice is.
                                            Answers at once; "register": true says the voice has no profile in
                                            the speaker library and can be registered:
POST   /api/recordings/:id/speakers/:label/register
                                            {"sample":0}: register the named voice in the speaker library from
                                            that sample of it, so later calls recognize it (takes seconds)
DELETE /api/recordings/:id/speakers/:label  take the name off a voice named by hand that has no profile
POST   /api/recordings/:id/speakers/:label/skip   leave an unknown voice unnamed (several people under one label);
                                            DELETE takes that back
GET    /api/people                          everyone heard so far, with their speaker library profiles
PATCH  /api/people/:id                      {"name":"Maria Ivanova"}: rename
DELETE /api/people/:id                      delete the person and their speaker library profiles
POST   /api/people/:id/merge                {"into":"per_..."}: person :id is the same as that person
GET    /api/voices                          unregistered voices of recordings, and the library profiles known here
POST   /api/voices/skip                     {"voices":[{"recordingId","label"}]}: leave these unknown voices unnamed
GET    /api/library                         the profiles in the ElevenLabs speaker library: id and name
GET    /api/attention                       how many unknown voices wait for a name
PUT    /api/profiles/:voiceId               {"personId":"per_..."} or {"name":"..."}: whose voice a library profile is
GET    /api/profiles/:voiceId/sample        what a library profile sounds like (audio/aac)
DELETE /api/profiles/:voiceId               delete a profile from the speaker library
GET    /auth/logout                         sign out of the browser session

GET    /api/prompts                         the prompts given to the language model, with their defaults
PUT    /api/prompts/:id                     {"text":"..."}: change a prompt; DELETE goes back to the default
POST   /mcp                                 the MCP server (Streamable HTTP, read-only tools: list_calls,
                                            list_people, get_transcript). Clients connect with OAuth:
                                            /.well-known/oauth-protected-resource, /oauth/register,
                                            /oauth/authorize (after the Google sign-in), /oauth/token

Every request needs "Authorization: Bearer <INGEST_TOKEN>" or a Google sign-in (/auth/login).
In a browser, / opens the interface.
`;

type HonoEnv = { Bindings: OAuthEnv; Variables: { email: string | null } };

const app = new Hono<HonoEnv>();

// Everything needs the app's bearer token or a Google sign-in (see auth.ts). A browser session is
// renewed as it is used, so it lasts 30 days from the last visit.
app.use('*', async (c, next) => {
  const auth = await authenticate(c.req.raw, c.env);
  if (auth.response) return auth.response;
  c.set('email', auth.email);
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

// Whether an MCP client may connect: the consent page (see oauth.ts).
app.get('/oauth/authorize', (c) => showConsent(c.req.raw, c.env, c.get('email')));
app.post('/oauth/authorize', (c) => answerConsent(c.req.raw, c.env, c.get('email')));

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
api.post('/recordings/:id/follow-up', async (c) => c.json(await requestFollowUp(c.env, recordingId(c.req.param('id')), await readJson(c.req.raw))));
api.get('/recordings/:id/speakers/:label/sample', (c) =>
  voiceSample(c.env, recordingId(c.req.param('id')), c.req.param('label'), sampleIndex(c.req.query('n'))),
);
api.get('/recordings/:id/speakers/:label/samples', async (c) => c.json(await voiceSampleList(c.env, recordingId(c.req.param('id')), c.req.param('label'))));
api.post('/recordings/:id/speakers/:label/skip', async (c) => c.json(await skipSpeaker(c.env, recordingId(c.req.param('id')), c.req.param('label'), true)));
api.delete('/recordings/:id/speakers/:label/skip', async (c) => c.json(await skipSpeaker(c.env, recordingId(c.req.param('id')), c.req.param('label'), false)));
api.delete('/recordings/:id/speakers/:label', async (c) => c.json(await unnameSpeaker(c.env, recordingId(c.req.param('id')), c.req.param('label'))));
api.put('/recordings/:id/speakers/:label', async (c) => {
  const ref = personRef(await readJson(c.req.raw));
  return c.json(await nameSpeaker(c.env, recordingId(c.req.param('id')), c.req.param('label'), ref));
});
api.post('/recordings/:id/speakers/:label/register', async (c) => {
  const body = await readJson(c.req.raw).catch(() => ({}) as Record<string, unknown>);
  const work = registerSpeaker(c.env, recordingId(c.req.param('id')), c.req.param('label'), sampleIndex(body.sample));
  // It goes on when the page that asked is closed meanwhile: the voice is not left half registered.
  c.executionCtx.waitUntil(work.catch(() => {}));
  return c.json(await work);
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
api.post('/voices/skip', async (c) => c.json(await skipSpeakers(c.env, await readJson(c.req.raw))));
api.get('/library', async (c) => c.json(await libraryOverview(c.env)));
api.get('/attention', async (c) => c.json(await attention(c.env)));
api.put('/profiles/:voiceId', async (c) => c.json(await linkProfile(c.env, voiceId(c.req.param('voiceId')), personRef(await readJson(c.req.raw)))));
api.get('/profiles/:voiceId/sample', (c) => profileSample(c.env, voiceId(c.req.param('voiceId'))));
api.delete('/profiles/:voiceId', async (c) => c.json(await deleteProfile(c.env, voiceId(c.req.param('voiceId')))));

api.get('/prompts', async (c) => c.json(await listPrompts(c.env)));
api.put('/prompts/:id', async (c) => c.json(await savePrompt(c.env, c.req.param('id'), await readJson(c.req.raw))));
api.delete('/prompts/:id', async (c) => c.json(await resetPrompt(c.env, c.req.param('id'))));

api.all('*', (c) => c.json({ error: `No route for ${c.req.method} ${c.req.path}. GET / lists the endpoints.` }, 404));
app.route('/api', api);

// The interface: its files, and index.html for its own paths (single-page application).
app.get('*', (c) => c.env.ASSETS.fetch(c.req.raw));
app.all('*', (c) => c.json({ error: `No route for ${c.req.method} ${c.req.path}. GET / lists the endpoints.` }, 404));

// /mcp and the OAuth endpoints first (oauth.ts); everything else goes to `app`.
const providers = new Map<string, ReturnType<typeof oauthProvider>>();
export default {
  fetch(request, env, ctx) {
    const origin = new URL(request.url).origin;
    let provider = providers.get(origin);
    if (!provider) providers.set(origin, (provider = oauthProvider(origin, { fetch: (r, e, x) => app.fetch(r, e, x) })));
    return provider.fetch(request, withOAuthStore(env), ctx);
  },
} satisfies ExportedHandler<AppEnv>;
export { FollowUpWorkflow, TranscribeWorkflow } from './workflow.ts';

function wantsHtml(request: Request): boolean {
  return (request.headers.get('accept') ?? '').includes('text/html');
}

function recordingId(value: string): string {
  if (!isId(value, 'rec')) throw new HttpError(400, 'Invalid recording id');
  return value;
}

/** Which of a voice's samples: 0 (the best) unless a whole number from 0 up is given. */
function sampleIndex(value: unknown): number {
  const n = typeof value === 'string' && /^\d{1,4}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < 10_000 ? n : 0;
}

function voiceId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new HttpError(400, 'Invalid voice profile id');
  return value;
}

function personId(value: string): string {
  if (!isId(value, 'per')) throw new HttpError(400, 'Invalid person id');
  return value;
}

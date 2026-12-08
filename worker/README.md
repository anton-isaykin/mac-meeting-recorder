# MeetingRecorder transcription worker

A Cloudflare Worker that receives finished recordings from the macOS app, transcribes them with
ElevenLabs Speech-to-Text (with speaker diarization), links every voice to a person and prints the
dialogue to its console. It is deployed as `mac-meeting-recorder` on the Cloudflare account
`37863d8a0916ceea23ac3152e73b3ce6`, served only at `https://mr.isaykin.com` (no `*.workers.dev`
address, no preview URLs), with the D1 database `meeting-recordings` and the R2 bucket
`meeting-recorder`. It also runs locally with `wrangler dev`.

## Access

Nothing is open. Every request needs one of:

- `Authorization: Bearer <INGEST_TOKEN>`: the app, and `curl` from the terminal;
- a browser session from a Google sign-in (`/auth/login`, 30 days) with an email listed in
  `ALLOWED_EMAILS`. A browser that is not signed in is sent to Google; `/auth/logout` signs out.

The Google OAuth client (type "Web application") needs these **Authorized redirect URIs**:
`https://mr.isaykin.com/auth/callback` and, for `wrangler dev`, `http://localhost:8787/auth/callback`
(open the local worker as `http://localhost:8787`, not `127.0.0.1`).

## Run

```bash
cp .dev.vars.example .dev.vars   # put ELEVENLABS_API_KEY into it (the file is gitignored)
npm install
npm run dev                      # applies database migrations, then serves http://127.0.0.1:8787
```

From the repository root, `make worker` does the same. Local data (database, stored audio and
transcripts) lives in `.wrangler/state/` and survives restarts; delete that folder to start over.

## Endpoints

| Request | What it does |
|---|---|
| `GET /` | list of endpoints |
| `POST /recording` | `multipart/form-data` with, in this order, `metadata` (the JSON sidecar; its `id` names the recording), `levels` (`{"windowMs":100,"mic":[…],"system":[…]}`, optional) and `audio` (the `.m4a`, always the last part). Stores the audio in R2, transcribes it, links the voices, prints the dialogue and returns it. A recording that was transcribed before is not sent to ElevenLabs again unless `?force=1` |
| `POST /recordings/:id/rebuild` | links the voices again from the stored transcript (free) |
| `GET /recordings` | all recordings with their status |
| `GET /recordings/:id` | the dialogue as text, also printed to the console; `?format=json` for data |
| `PUT /recordings/:id/speakers/:label` | `{"personId": 7}` or `{"name": "Maria Ivanova"}`: who a voice (`speaker_0`, …) of this recording is |
| `GET /people` | everyone heard so far: id, name, aliases, number of recordings |
| `PATCH /people/:id` | `{"name": "Maria Ivanova"}`: rename |
| `POST /people/:id/merge` | `{"into": 3}`: this person is the same as person 3 (the voices and aliases move there) |

By hand: `curl -F 'metadata={"id":"test-1"}' -F audio=@call.m4a localhost:8787/recording`.
The audio streams into R2 as it arrives, so it never sits in the worker's memory; that is why it
must be the last part and the request needs a `Content-Length` (curl and the app send one).

Errors come back as `{"error": "..."}`. The app treats 400, 413 and 422 as final (the recording
cannot be transcribed) and retries everything else.

## How voices become people

ElevenLabs labels the voices of one recording `speaker_0`, `speaker_1`, … The labels mean nothing
across recordings, so the worker keeps its own people (table `people`) and links each label to one:

1. **You.** The app sends the loudness of both channels per 100 ms. Your voice is loud on the
   microphone (left) channel and absent from system audio (right), because call apps never play
   your own voice back. The voice with at least 70% of its speech clearly (10 dB) louder on the
   microphone is you: the one person with `is_me = 1`, named "Me" until you rename it.
2. **Known by name.** With `infer_speaker_names`, ElevenLabs guesses names from the conversation
   ("Hi Maria"). If exactly one person has that name or alias, the voice goes to that person.
3. **New.** Otherwise a new person is created, named after the guessed name if there is one.
   Voices with only a few words get no person.

Renaming a person keeps the guessed name as an alias; merging keeps the merged person's names as
aliases. That is how the next call that mentions the same name finds the same person.

## Settings

`vars` in `wrangler.jsonc`:

| Var | Default | Meaning |
|---|---|---|
| `STT_MODEL` | `scribe_v3` | ElevenLabs model |
| `STT_LANGUAGE` | empty (detect) | ISO language code of the calls |
| `STT_SECONDARY_LANGUAGES` | empty | other languages that occur, comma-separated (`en,ru`) |
| `STT_KEYTERMS` | empty | names and terms to recognize better, comma-separated |
| `STT_SPEAKER_IDENTIFICATION` | `names` | `names`: guess names from the conversation; `library`: match the workspace speaker library (speakers are registered on the ElevenLabs website; the public API cannot do it); `off` |

Secrets, locally in `.dev.vars` (see `.dev.vars.example`) and on Cloudflare as worker secrets with
the same names (`npm run secrets` uploads `.dev.vars`):

| Secret | Meaning |
|---|---|
| `ELEVENLABS_API_KEY` | needs the speech-to-text permission |
| `INGEST_TOKEN` | the app's bearer token; the same value as `transcriptionToken` in the app's `config.json` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | the Google OAuth client |
| `ALLOWED_EMAILS` | comma-separated emails that may sign in |
| `SESSION_SECRET` | random string that signs the session cookies; changing it signs everyone out |

## Develop

```bash
npm test            # unit tests of the dialogue logic (node --test)
npm run typecheck   # regenerates worker-configuration.d.ts, then tsc
```

## Deploy

```bash
npm run deploy      # applies new D1 migrations remotely, then wrangler deploy
npm run secrets     # uploads every secret from .dev.vars
```

A request body can be at most 100 MB on Cloudflare (about 2 hours of audio at 96 kbps). Reading
the upload takes about 30 ms of CPU per 45 MB, above the 10 ms of the Workers Free plan.

# MeetingRecorder transcription worker

A Cloudflare Worker that receives finished recordings from the macOS app, transcribes them with
ElevenLabs Speech-to-Text (speaker diarization matched against the ElevenLabs speaker library),
links every voice to a person and prints the dialogue to its console. Voices ElevenLabs does not
recognize are named in the browser interface; the worker then registers them in the speaker
library, so the next call recognizes them. The worker is a [Hono](https://hono.dev) app; the
interface (`web/`) is a small React app with [shadcn/ui](https://ui.shadcn.com) components, built
by Vite into `dist/web` and served as Workers static assets. It is deployed as `mac-meeting-recorder` on the Cloudflare account
`37863d8a0916ceea23ac3152e73b3ce6`, served only at `https://mr.isaykin.com` (no `*.workers.dev`
address, no preview URLs), with the D1 database `meeting-recordings` and the R2 bucket
`meeting-recorder`. It also runs locally with `wrangler dev`.

## Access

Nothing is open. Every request needs one of:

- `Authorization: Bearer <INGEST_TOKEN>`: the app, and `curl` from the terminal;
- a browser session from a Google sign-in (`/auth/login`) with an email listed in
  `ALLOWED_EMAILS`. The session lasts 30 days from its last use: every request renews it (at most
  once an hour). A browser that is not signed in is sent to Google; `/auth/logout` signs out.

The worker runs first for every path (`assets.run_worker_first`), so even the interface's files
are only served after this check.

The Google OAuth client (type "Web application") needs these **Authorized redirect URIs**:
`https://mr.isaykin.com/auth/callback` and, for `wrangler dev`, `http://localhost:8787/auth/callback`
(open the local worker as `http://localhost:8787`, not `127.0.0.1`).

## Run

```bash
cp .dev.vars.example .dev.vars   # put ELEVENLABS_API_KEY into it (the file is gitignored)
npm install                      # also installs web/
npm run dev                      # builds the interface, applies migrations, serves http://127.0.0.1:8787
```

From the repository root, `make worker` does the same. After changing `web/`, run `npm run build`
(wrangler dev serves the built files). Local data (database, stored audio and
transcripts) lives in `.wrangler/state/` and survives restarts; delete that folder to start over.

## Interface

Open `https://mr.isaykin.com` (or `http://localhost:8787`) in a browser:

- **Recordings**: every call; a click opens its transcript and who spoke.
- **Voices**: voices ElevenLabs did not recognize, each with a player for its solo speech. Pick a
  person or type a name: the voice is registered in the ElevenLabs speaker library and the
  transcript updated. Below, voices known here but not in the library yet (yours, or too short),
  and every library profile with the person it belongs to: link a profile (one registered on the
  ElevenLabs website, say) to a person, or several profiles to one person, or delete one.
- **People**: everyone, with their ElevenLabs profile ids; rename, merge, delete a profile.

## Endpoints

| Request | What it does |
|---|---|
| `GET /` | list of endpoints (in a browser: the interface) |
| `POST /recording` | `multipart/form-data` with, in this order, `metadata` (the JSON sidecar; its `id` names the recording), `levels` (`{"windowMs":100,"mic":[…],"system":[…]}`, optional) and `audio` (the `.m4a`, always the last part). Stores the audio in R2, transcribes it, links the voices, prints the dialogue and returns it. A recording that was transcribed before is not sent to ElevenLabs again unless `?force=1` |
| `GET /api/recordings` | all recordings with their status |
| `GET /api/recordings/:id` | one recording: details, voices, transcript; `?format=text` for console text (also printed) |
| `POST /api/recordings/:id/rebuild` | links the voices again from the stored transcript (free) |
| `GET /api/recordings/:id/speakers/:label/sample` | the audio of one voice where it speaks alone (`audio/aac`) |
| `PUT /api/recordings/:id/speakers/:label` | `{"personId": 7}` or `{"name": "Maria Ivanova"}`: who a voice of this recording is. An unknown voice (`speaker_N`) is registered in the speaker library (see below) |
| `GET /api/people` | everyone heard so far: id, name, aliases, ElevenLabs profiles, number of recordings |
| `PATCH /api/people/:id` | `{"name": "Maria Ivanova"}`: rename |
| `POST /api/people/:id/merge` | `{"into": 3}`: this person is the same as person 3 (voices, profiles and aliases move there) |
| `GET /api/voices` | voices of recordings that are not in the speaker library, and every library profile with its person |
| `PUT /api/profiles/:voiceId` | `{"personId": 7}` or `{"name": "..."}`: whose voice a library profile is (several profiles may belong to one person) |
| `DELETE /api/profiles/:voiceId` | deletes a profile from the speaker library; recordings keep who their voices are |

By hand: `curl -F 'metadata={"id":"test-1"}' -F audio=@call.m4a localhost:8787/recording`.
The audio streams into R2 as it arrives, so it never sits in the worker's memory; that is why it
must be the last part and the request needs a `Content-Length` (curl and the app send one).

Errors come back as `{"error": "..."}`. The app treats 400, 413 and 422 as final (the recording
cannot be transcribed) and retries everything else.

## How voices become people

Every transcription is sent with `diarize=true` and `use_speaker_library=true`. ElevenLabs then
labels a voice it finds in the workspace **speaker library** with that profile's speaker id, and
any other voice `speaker_0`, `speaker_1`, … (labels that mean nothing across recordings).

1. **Recognized.** The table `voices` says whose profile a speaker id is. A profile registered on
   the ElevenLabs website that the worker has not seen yet becomes a person with the library's
   name (or you, if it speaks on the microphone).
2. **You.** The app sends the loudness of both channels per 100 ms. Your voice is loud on the
   microphone (left) channel and absent from system audio (right), because call apps never play
   your own voice back. An unrecognized voice with at least 70% of its speech clearly (10 dB) louder
   on the microphone is you: the one person with `is_me = 1`, named "Me" until you rename it.
3. **Unknown.** Any other voice has no person until you name it. Voices with only a few words are
   left alone.

**Naming a voice.** Open the Voices page (the console prints the link), listen to each voice and
pick a person or type a new name. For an unknown voice
(`speaker_N`) the worker then:

- cuts the pieces of the recording where only that voice speaks (up to 55 s) out of the `.m4a`,
  without decoding it (AAC frames copied into an ADTS stream, `src/mp4.ts`). A voice with less
  than 4 s of such speech is named but not registered. The library wants more than 10 s, so a
  shorter sample gets silence at the end (silent AAC frames) until it is 11.5 s long;
- registers the sample as a new profile `person-<id>` (`person-<id>-2`, … for more samples of the
  same person) in the speaker library;
- relabels the stored ElevenLabs transcript in R2 (`speaker_N` → the profile id), so the recording
  looks as if ElevenLabs had recognized the voice right away. Nothing is transcribed again.

The library refuses a sample that is too similar to an existing profile. If that profile is the
same person's, the voice simply gets that profile's id; if it is someone else's, the voice is named
without registering it, and the answer says which profile ElevenLabs confused it with.

**Transcript.** The whole dialogue is kept as one text in `recordings.transcript`
(`[mm:ss] Name: words`, one line per turn), written again whenever a voice is named or a person is
renamed or merged. The raw ElevenLabs transcript stays in R2 (`transcripts/<id>.json`).

**Speaker library caveats.** Creating, listing and deleting library profiles
(`/v1/speech-to-text/speakers`) works with the API key but is not in the public API reference:
the ElevenLabs website uses it, so it may change without notice. There is no way to rename a
profile or add a sample to one: renaming a person here does not rename the profile in ElevenLabs,
and a new sample becomes a new profile. A profile can also be created from a speaker of a
transcription made on the ElevenLabs website, but not from one made through the API.

## Settings

`vars` in `wrangler.jsonc`:

| Var | Default | Meaning |
|---|---|---|
| `STT_MODEL` | `scribe_v3` | ElevenLabs model |
| `STT_LANGUAGE` | empty (detect) | ISO language code of the calls |
| `STT_SECONDARY_LANGUAGES` | empty | other languages that occur, comma-separated (`en,ru`) |
| `STT_KEYTERMS` | empty | names and terms to recognize better, comma-separated |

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
npm test            # unit tests: dialogue logic, .m4a cutting, sessions (node --test)
npm run typecheck   # regenerates worker-configuration.d.ts, then tsc for the worker and web/
npm run build       # builds the interface into dist/web
```

## Deploy

```bash
npm run deploy      # builds the interface, applies new D1 migrations remotely, then wrangler deploy
npm run secrets     # uploads every secret from .dev.vars
```

A request body can be at most 100 MB on Cloudflare (about 2 hours of audio at 96 kbps). Reading
the upload takes about 30 ms of CPU per 45 MB, above the 10 ms of the Workers Free plan.

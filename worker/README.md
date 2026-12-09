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

Every list is a compact table, and times are shown in the time zone of the browser that looks at
them (the tooltip has the full date and zone).

- **Recordings**: every call, with what still waits for you (voices to name, a failed
  transcription) and what transcribing it cost, plus the total. A recording being transcribed updates by itself.
- **A recording**: what transcribing it cost, its voices, each with a player for its solo speech and a field to name an unknown
  one, and the transcript (`Name: words` per turn), which can be copied.
- **Voices**: unknown voices of all recordings; naming one adds it to the ElevenLabs speaker library
  and updates the transcript. Below, people with a name here whose voice ElevenLabs does not know
  yet (yours, or too short), one row per person, and every library profile with the person it
  belongs to: reassign a profile (one made on the ElevenLabs website, say), or delete one. The
  header shows how many unknown voices wait.
- **People**: everyone, with their ElevenLabs profile ids; rename, merge.

The favicon and the header show the app's menu bar cassette (`public/favicon.svg`).

## Endpoints

| Request | What it does |
|---|---|
| `GET /` | list of endpoints (in a browser: the interface) |
| `POST /recording` | `multipart/form-data` with, in this order, `metadata` (the JSON sidecar; its `id` is the app's id for the recording, see Ids below; `started_at`, when the call started as ISO 8601 with its zone, is required; `title`, the call's name, is optional), `levels` (`{"windowMs":100,"mic":[…],"system":[…]}`, optional) and `audio` (the `.m4a`, always the last part). Stores the audio in R2, transcribes it, links the voices, prints the dialogue and returns it. A recording that was transcribed before is not sent to ElevenLabs again unless `?force=1` |
| `GET /api/recordings` | all recordings with their status |
| `GET /api/recordings/:id` | one recording: details, voices, transcript; `?format=text` for console text (also printed) |
| `PATCH /api/recordings/:id` | `{"title": "Weekly sync"}`: renames the call (`""` clears the name). A name set here is kept when the app uploads the recording again |
| `DELETE /api/recordings/:id` | deletes the recording: its row, who spoke in it, and its audio, levels and transcript in R2. People known only from it go too unless named by hand; speaker library profiles stay. The file on the Mac is not touched |
| `GET /api/recordings/:id/audio` | the whole recording, for the player on the recording page; answers `Range` requests (206) so it can seek |
| `POST /api/recordings/:id/transcribe` | transcribes a recording that is not transcribed yet (an upload from the form, or one that failed); `?force=1` again |
| `POST /api/uploads` | `{"fileName": "call.m4a"}` (`.m4a`, `.mp4` or `.mov`): starts an upload from the browser; answers `sourceId`, `uploadId`, `partBytes` |
| `PUT /api/uploads/:sourceId/parts/:n?uploadId=…` | part `n` of the file (`partBytes` long, the last one shorter): a request may carry at most 100 MB, so the file goes into an R2 multipart upload |
| `POST /api/uploads/:sourceId/complete` | `{"uploadId", "parts": [{"partNumber", "etag"}], "fileName", "startedAt", "timeZone", "durationSeconds", "app"}`: joins the parts and creates the recording, not transcribed yet |
| `DELETE /api/uploads/:sourceId?uploadId=…` | gives up an upload |
| `POST /api/recordings/:id/rebuild` | links the voices again from the stored transcript (free) |
| `GET /api/recordings/:id/speakers/:label/sample` | the audio of one voice where it speaks alone (`audio/aac`) |
| `PUT /api/recordings/:id/speakers/:label` | `{"personId": "per_…"}` or `{"name": "Maria Ivanova"}`: who a voice of this recording is. An unknown voice (`speaker_N`) is registered in the speaker library (see below) |
| `GET /api/people` | everyone heard so far: id, name, ElevenLabs profiles, number of recordings |
| `PATCH /api/people/:id` | `{"name": "Maria Ivanova"}`: rename |
| `DELETE /api/people/:id` | deletes the person and their speaker library profiles; their voices in recordings become unnamed again (naming one registers it anew). Not for yourself |
| `POST /api/people/:id/merge` | `{"into": "per_…"}`: this person is the same as that one (voices and profiles move there) |
| `GET /api/voices` | voices of recordings that are not in the speaker library, and every library profile with its person |
| `PUT /api/profiles/:voiceId` | `{"personId": "per_…"}` or `{"name": "..."}`: whose voice a library profile is (several profiles may belong to one person) |
| `GET /api/profiles/:voiceId/sample` | what a library profile sounds like (`audio/aac`): the sample it was registered from, or, for an older profile or one made on the website, the voice cut again from a recording where ElevenLabs recognized it (header `x-sample`) |
| `DELETE /api/profiles/:voiceId` | deletes a profile from the speaker library; recordings keep who their voices are |

By hand: `curl -F 'metadata={"id":"test-1","started_at":"2026-12-07T22:34:52+01:00"}' -F audio=@call.m4a localhost:8787/recording`.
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
- registers the sample as a new profile `voi_…` in the speaker library (every sample of a person is
  a profile of its own);
- relabels the stored ElevenLabs transcript in R2 (`speaker_N` → the profile id), so the recording
  looks as if ElevenLabs had recognized the voice right away. Nothing is transcribed again.

The library refuses a sample that is too similar to an existing profile. If that profile is the
same person's, the voice simply gets that profile's id; if it is someone else's, the voice is named
without registering it, and the answer says which profile ElevenLabs confused it with.

**Transcript.** The whole dialogue is kept as one text in `recordings.transcript`
(`Name: words`, one line per turn, without times), written again whenever a voice is named or a
person is renamed or merged. The raw ElevenLabs transcript, with the time of every word, stays in
R2 (`transcripts/<source id>.json`).

**Start times.** Every recording says when the call started: the app sends `started_at` (to the
second, with the Mac's offset), the upload form asks for a date, hours and minutes in Madrid, New
York, UTC or the browser's zone. A request without it is refused. `recordings.started_at` keeps it
in UTC (`2026-12-07T21:34:52Z`) so recordings sort correctly whatever zone they were made in; the
interface shows it in the viewer's zone, and an upload keeps the zone it was typed in as
`metadata.time_zone`.

**Uploads from the browser.** `/upload` takes an iPhone Voice Memo or a Zoom cloud recording
(`.m4a`, `.mp4`, `.mov`; the voice samples are cut from their AAC audio, so other formats are not
accepted). It fills in the start from a Zoom file name (`GMT20261208-153012_…`, UTC) or from the
file's own creation time, to be checked. The transcription runs as long as its request is open: the
recording page says to keep the tab open, and offers to start it again if it did not finish.

**Ids.** Everything the worker creates has an id of the form `<kind>_<Unix seconds in base62><4
random base62 characters>`: recordings `rec_1xagMG9f3J`, people `per_…`, voice profiles registered
here `voi_…` (`src/ids.ts`). Ids of one kind sort by creation time; a recording's id carries the
time the call started. The app's own id for a recording (the `id` of its sidecar) is kept as
`recordings.source_id`: a second upload with the same id updates the same recording, and the files
in R2 are named after it (`audio/<source id>.m4a`, `levels/…`, `transcripts/…`).

**Voice samples.** Naming an unknown voice cuts its speech out of the call's `.m4a` in R2 (AAC
frames copied, no re-encoding) and sends that to ElevenLabs, which builds the profile from it and
never gives the audio back. Since profiles keep a copy, the exact sample is stored in R2 as
`samples/<voice id>.aac`. The play button next to a voice of a recording cuts that voice again from
the recording each time; nothing of it is stored.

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
| `STT_KEYTERMS` | empty | names and terms to recognize better, comma-separated (up to 1000, each at most 50 characters and 5 words; ElevenLabs charges about 20% more for a transcription with them) |

Transcripts are requested with `no_verbatim=true`: no filler words, false starts or disfluencies.

The cost of every transcription is kept with the recording (`transcription_cost_usd`, summed when it
is transcribed again). ElevenLabs reports it in the `fiat-cost-before-overages` and `fiat-currency`
response headers, which are not in its API reference. Recordings transcribed before the cost was kept
have none.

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

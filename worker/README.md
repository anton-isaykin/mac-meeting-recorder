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
`meeting-recorder`. It also runs locally with `wrangler dev`. At `/mcp` it is an MCP server, so Claude,
ChatGPT and other MCP clients can read the calls and their transcripts.

## Access

Nothing is open. Every request needs one of:

- `Authorization: Bearer <INGEST_TOKEN>`: the app, and `curl` from the terminal;
- a browser session from a Google sign-in (`/auth/login`) with an email listed in
  `ALLOWED_EMAILS`. The session lasts 30 days from its last use: every request renews it (at most
  once an hour). A browser that is not signed in is sent to Google; `/auth/logout` signs out.

The worker runs first for every path (`assets.run_worker_first`), so even the interface's files
are only served after this check. The MCP server (`/mcp`) has its own check, below.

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
(wrangler dev serves the built files). Local data (database and stored audio) lives in
`.wrangler/state/` and survives restarts; delete that folder to start over.

## Interface

Open `https://mr.isaykin.com` (or `http://localhost:8787`) in a browser:

Every list is a compact table, and times are shown in the time zone of the browser that looks at
them (the tooltip has the full date and zone).

- **Recordings**: every call, with what still waits for you (voices to name, a failed
  transcription) and what transcribing it cost, plus the total. A recording being transcribed updates by itself.
- **A recording**: what transcribing it cost, the voices that still wait for a name, each with a player for its
  solo speech and a field to say who it is, and the transcript (`Name: words` per turn), which can be copied. The
  voices that need nothing from you are one line ("Also heard: …"); "Show all voices" opens the full table, where a
  wrongly recognized voice can be given to someone else. Naming a voice is saved at once and the next unknown voice
  gets the cursor; the ElevenLabs profile is added in the background. The player's second button steps through
  other samples of the same voice, should the first one be unclean: the one heard last is the one registered.
  "Skip all" leaves every unknown voice of the recording unnamed in one go.
- **Voices**: unknown voices of all recordings, named the same way (or all skipped at once). Below, people with
  a name here whose voice ElevenLabs does not know
  yet (yours, or too short), one row per person, and every library profile with the person it
  belongs to: reassign a profile (one made on the ElevenLabs website, say), or delete one. The
  header shows how many unknown voices wait.
- **People**: everyone, with their ElevenLabs profile ids; rename, merge.
- **Follow-up**, on a recording's page: writes the message to send after the call, for one person of it or for
  everyone (see Follow-ups below).
- **Prompts** (`/prompts`): the prompts the language model gets, all on one page; change one or go back to its default.
- **MCP** (`/connect`): the MCP server's address and how to connect Claude, Claude Code and ChatGPT
  to it (see MCP server below).

The favicon and the header show the app's menu bar cassette (`public/favicon.svg`).

## Endpoints

| Request | What it does |
|---|---|
| `GET /` | list of endpoints (in a browser: the interface) |
| `GET /api/recordings` | all recordings with their status |
| `GET /api/recordings/:id` | one recording: details, voices, transcript; `?format=text` for console text (also printed) |
| `PATCH /api/recordings/:id` | `{"title": "Weekly sync"}`: renames the call (`""` clears the name). A name set here is kept when the app uploads the recording again |
| `DELETE /api/recordings/:id` | deletes the recording: its row, who spoke in it, and its audio, levels and transcript in R2. People known only from it go too unless named by hand; speaker library profiles stay. The file on the Mac is not touched |
| `GET /api/recordings/:id/audio` | the whole recording, for the player on the recording page; answers `Range` requests (206) so it can seek |
| `POST /api/recordings/:id/transcribe` | starts transcribing a recording that is not transcribed yet (an upload from the form, or one that failed); `?force=1` again. Answers `{id, status}` at once |
| `POST /api/uploads` | `{"fileName": "call.m4a", "startedAt", "sourceId"}` (`.m4a`, `.qta`, `.mp4` or `.mov`): starts an upload, from the app or the browser alike. `sourceId` (optional) is the sender's own id for the call, see Ids below: sent again, it is the same recording. Answers `id` (the id the recording will have), `uploadId`, `partBytes` |
| `PUT /api/uploads/:id/parts/:n?uploadId=…` | part `n` of the file (`partBytes` long, the last one shorter): a request may carry at most 100 MB, so the file goes into an R2 multipart upload |
| `POST /api/uploads/:id/complete` | `{"uploadId", "parts": [{"partNumber", "etag"}], "startedAt", "durationSeconds", "app", "title", "sourceId", "levels"}`: joins the parts and creates the recording, not transcribed yet. `startedAt` is when the call started, ISO 8601 with its zone; `levels` (`{"windowMs":100,"mic":[…],"system":[…]}`, optional) is the loudness of both channels, measured by the app |
| `DELETE /api/uploads/:id?uploadId=…` | gives up an upload |
| `POST /api/recordings/:id/follow-up` | `{"to": "<voice label>"}` or `{"to": "all"}`: starts writing the follow-up for that person or for everyone, in place of the earlier one. Answers `{followUps}` at once; `GET /api/recordings/:id` has the result in `followUps` |
| `GET /api/prompts` | the prompts with their defaults |
| `PUT`, `DELETE /api/prompts/:id` | `{"text": "..."}`: changes a prompt; `DELETE` goes back to the default |
| `GET /api/recordings/:id/speakers/:label/samples` | the samples a voice has to choose from, best first: `{"samples": [{"start", "seconds", "pieces"}]}` |
| `GET /api/recordings/:id/speakers/:label/sample?n=0` | the audio of sample `n` of a voice: where it speaks alone (`audio/aac`) |
| `PUT /api/recordings/:id/speakers/:label` | `{"personId": "per_…"}` or `{"name": "Maria Ivanova"}`: who a voice of this recording is. Only the database is touched, so it answers at once: `{"status", "speakers", "register"}`; `register` says that the voice has no library profile yet and can get one |
| `POST /api/recordings/:id/speakers/:label/register` | `{"sample": 0}`: registers a named voice in the speaker library from that sample (see below). Answers `outcome`: `registered`, `known` (ElevenLabs has this person already), `conflict` (it takes the sample for someone else) or `short` |
| `DELETE /api/recordings/:id/speakers/:label` | takes the name off a voice that has no library profile |
| `POST`, `DELETE /api/recordings/:id/speakers/:label/skip` | leaves an unknown voice unnamed ("Unknown"), or takes that back |
| `GET /api/people` | everyone heard so far: id, name, ElevenLabs profiles, number of recordings |
| `PATCH /api/people/:id` | `{"name": "Maria Ivanova"}`: rename |
| `DELETE /api/people/:id` | deletes the person and their speaker library profiles; their voices in recordings become unnamed again (naming one registers it anew). Not for yourself |
| `POST /api/people/:id/merge` | `{"into": "per_…"}`: this person is the same as that one (voices and profiles move there) |
| `GET /api/voices` | voices of recordings that are not in the speaker library, and the library profiles known here with their people (from the database alone) |
| `POST /api/voices/skip` | `{"voices": [{"recordingId", "label"}]}`: leaves these unknown voices unnamed, all at once |
| `GET /api/library` | the names of the profiles ElevenLabs has right now (`{"names": {"<profile id>": "<name>"}}`), to spot profiles missing on either side |
| `GET /api/attention` | `{"unknownVoices": 3}`: how many voices wait for a name |
| `PUT /api/profiles/:voiceId` | `{"personId": "per_…"}` or `{"name": "..."}`: whose voice a library profile is (several profiles may belong to one person) |
| `GET /api/profiles/:voiceId/sample` | what a library profile sounds like (`audio/aac`): the sample it was registered from, or, for an older profile or one made on the website, the voice cut again from a recording where ElevenLabs recognized it (header `x-sample`) |
| `DELETE /api/profiles/:voiceId` | deletes a profile from the speaker library; recordings keep who their voices are |

By hand: `make transcribe FILE=/path/to/call.m4a` (in the repository root) sends a file the way the
app does.

Errors come back as `{"error": "..."}`. The app treats 400, 413 and 422 as final (the recording
cannot be transcribed) and retries everything else.

## MCP server

`https://mr.isaykin.com/mcp` is a read-only [MCP](https://modelcontextprotocol.io) server over
Streamable HTTP (`src/mcp.ts`). The **MCP** tab of the interface (`/connect`) says how to connect
Claude, Claude Code and ChatGPT to it. Tools:

| Tool | What it answers |
|---|---|
| `list_calls` | calls, newest first: id, title, start (the clock where the call was recorded), app, length, who spoke, transcript state. Filters: `from`/`to` (a day `YYYY-MM-DD` on that clock, or a moment with its zone), `person` (a name or part of it, a `per_` id, or `me`), `app`, `title`, plus `limit`/`offset` |
| `list_people` | everyone heard in a call: id, name, number of calls, the last one |
| `get_transcript` | one call as plain text: a short header, then `Name: words` per turn, without timings |

It is stateless: every POST is answered with JSON, no sessions, no server-sent events. It speaks
both eras of the protocol: clients that open with `initialize` (2025-11-25 and older) and clients
of 2026-07-28 (`server/discover`, the version in every request).

Clients get in with OAuth 2.1 (`src/oauth.ts`, on
[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)). The
library keeps its records in a key-value store; `src/oauthStore.ts` gives it the D1 table
`oauth_kv` for that, so clients, grants and tokens (tokens and secrets only as hashes) are in the
same database as everything else. A client registers itself (`POST /oauth/register`, or a Client ID
Metadata Document, as ChatGPT does) and sends the user to `/oauth/authorize`, which needs the same
Google sign-in as the interface and shows what the client asks for; on Allow it gets a token for
`/mcp` alone (scope `recordings:read`). A token lasts an hour and is refreshed; the grant ends after
30 days unused, or as soon as its email is taken off `ALLOWED_EMAILS`. The approval is remembered
for 30 days, so connecting the same client again skips the page. `Authorization: Bearer
<INGEST_TOKEN>` works at `/mcp` too, for clients with a fixed header. Discovery:
`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`.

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
   Only when somebody was heard in system audio: a conversation in a room, recorded by hand, has
   every voice on the microphone, so nobody there is taken for you by the channels.
3. **Unknown.** Any other voice has no person until you name it. A voice that never speaks for 4 seconds
   in one piece is left alone and not offered for naming: such a "voice" is usually the short
   remarks of a quick exchange, said by several people, that ElevenLabs filed under one label.

**Naming a voice.** Open the Voices page (the console prints the link), listen to each voice and
pick a person or type a new name. The name is saved at once (the database only), and the transcript
shows it right away. For an unknown voice (`speaker_N`) the page then asks for the profile, which
takes ElevenLabs a few seconds, and the worker:

- cuts the sample out of the `.m4a`, without decoding it (AAC frames copied into
  an ADTS stream, `src/mp4.ts`). A sample is one piece of up to 30 s where that voice speaks alone,
  and the cleanest such piece rather than the longest: 15 s of clean speech are worth more than 30 s
  with somebody's "mm-hmm" in them (see below). When the best piece is shorter than 10 s, the next
  clean pieces are added until there are 10 s, but never a piece shorter than 4 s. A voice
  with less than 4 s in such a piece is named but not registered. A voice that is several people
  under one label can be left unnamed (Skip): it is called "Unknown" (several of them in one recording:
  "Unknown 0", "Unknown 2", after their labels) and no longer waits for a name. The library wants more than 10 s, so a
  shorter sample gets silence at the end (silent AAC frames) until it is 11.5 s long;
- registers the sample as a new profile `voi_…` in the speaker library (every sample of a person is
  a profile of its own);
- links the voice of this recording to the profile, as if ElevenLabs had recognized it right away.
  The stored transcript is not touched and nothing is transcribed again.

The library refuses a sample that is too similar to an existing profile. If that profile is the
same person's, the voice simply gets that profile's id; if it is someone else's, the voice keeps its
name without a profile, and the answer says which profile ElevenLabs confused it with. When the
registration fails, the voice stays named and "Add to ElevenLabs" tries again.

**What makes a sample clean** (`voiceSamples` in `src/dialogue.ts`). A sample never holds another
voice's words, a sound event or a pause over a second, and it keeps a second away from the
neighbouring turns. Within a monologue, windows of 12, 20 and 30 s are compared: speech counts up
to 15 s (more adds little), and a window loses for

- the other channel being heard while the voice speaks: you over a remote voice, or anyone remote
  over you. "Heard" is relative to that channel's own quiet level in this recording, since a noisy
  microphone or the loudspeakers' echo in it is not somebody talking;
- sound in its pauses (a cough, a remark the transcript has no words for);
- the pauses themselves.

Words filed under a remote voice while only the microphone is heard are not that voice's: they end
its monologue. This needs the channel levels the app sends; without them (a browser upload) only
the words' timings count. Every voice gets up to 8 such samples, best first, no two overlapping, so
that a bad first one can be replaced by ear.

**Transcript.** What was said is kept in one place, and not in the database: the file
`recordings/<recording id>/transcript.json` in R2, every word as `[voice label, start, end, text]`
(seconds; a sound event such as `(laughs)` has the label `null`). Names are not written into it;
`GET /api/recordings/:id` builds the dialogue from it with the current names: as plain text
(`transcript`: `Name: words`, one line per turn, nothing else, the form to read or index) and as
turns with their start (`dialogue`, for the player). Sound events are left out of both. The word
timings are what a voice's sample is cut by, so a voice can be named and registered at any time
without transcribing again. Nothing else of the ElevenLabs answer is kept.

**Start times.** Every recording says when the call started: the app sends `started_at` (to the
second, with the offset the Mac's clock had when the call started, even if the recording is sent
days later from another zone), the upload form asks for a date, hours and minutes in Madrid, New
York, UTC, the browser's zone or the zone the file names. A request without it is refused.
`recordings.started_at` keeps the instant in UTC (`2026-12-07T21:34:52Z`), so recordings sort
correctly whatever zone they were made in, and `utc_offset_minutes` keeps the clock of the place.
The API answers the start on that clock (`2026-12-07T22:34:52+01:00`). The interface shows it on
your own clock, wherever you are now ("Yesterday 20:00"); hovering shows the clock of the place the
call was recorded in ("Wed, 9 Dec 2026, 10:00 (UTC+9)").

**Uploads from the browser.** `/upload` takes a Voice Memo (dragged straight out of the Voice Memos
app on a Mac, which hands over a `.qta` QuickTime audio file, or shared from an iPhone as `.m4a`) or
a Zoom cloud recording (`.m4a`, `.qta`, `.mp4`, `.mov`; the voice samples are cut from their AAC
audio, so other formats are not accepted). It fills in the start, to be checked: from the file's name when it has a date and a
time (a Zoom cloud recording, `GMT20261208-153012_…`, UTC; this app's own files, with their UTC
offset; names like `2026-12-01 19.28 CET - Maria.m4a`), otherwise from the recording date a
QuickTime file carries with its UTC offset, otherwise from the creation time inside the file. A
recorder writes that when the recording starts, but an app that exports a copy writes the moment of
the export.
Before the upload the page encodes the file's sound anew, in the browser: AAC, mono, 64 kbit/s
(`web/src/lib/reencode.ts`: WebCodecs, frame by frame; `m4a.ts` writes the file). The video of a
Zoom recording and the second, spatial audio track (`apac`) of a Voice Memo, two thirds of such a
file, never leave the computer. In a browser that cannot do it, the AAC track goes up as it is
(`audioOnly.ts`, nothing decoded).

A file dropped on any page of the interface, or pasted with ⌘V, opens `/upload` with it. Voice
Memos on a Mac drags a recording as a "file promise", which a browser may not turn into a file: the
page then says so and suggests ⌘C in Voice Memos and ⌘V in the page, or going through Finder.

**Transcription runs in the background.** `POST /api/recordings/:id/transcribe` only starts it and
answers at once; a Cloudflare Workflow (`TranscribeWorkflow`, `src/workflow.ts`)
sends the audio to ElevenLabs and stores the result, so the app or the browser tab may go away. The
recording's `status` says how it went: `transcribing`, then `transcribed` or `failed` (after three
attempts; the recording page offers to try again).

Only the audio track is sent to ElevenLabs, cut out of the file without decoding (a Voice Memos
file or a video carries much else, and more than some 100 MB sent from a Worker does not arrive).
A recording longer than 95 minutes is transcribed in pieces of about 90 minutes: ElevenLabs gives up
on a request after two minutes, and that is what some two hours of audio take it. Each piece ends at
the quietest second within 5 minutes of its 90th, so no word is cut in half. The pieces' transcripts
are joined into one; a voice ElevenLabs does not know is a separate unknown voice in every piece (it
numbers them anew each time), a voice from the speaker library is the same person throughout.

**Ids.** Everything the worker creates has an id of the form `<kind>_<Unix seconds in base62><4
random base62 characters>`: recordings `rec_1xagMG9f3J`, people `per_…`, voice profiles registered
here `voi_…` (`src/ids.ts`). Ids of one kind sort by creation time; a recording's id carries the
time the call started. The app's own id for a recording (the call's start in UTC,
`20261207T213452Z`) is kept as `recordings.source_id`: a second upload with the same id updates the
same recording.

**Files.** R2 holds what cannot be worked out again: `recordings/<recording id>/audio` (the file
as it was uploaded), `recordings/<recording id>/levels.json` (the loudness of both channels, sent
by the app), `recordings/<recording id>/transcript.json` (the words) and `voices/<voice id>.aac` (the sample a profile was registered from).

**Voice samples.** Naming an unknown voice cuts its speech out of the call's `.m4a` in R2 (AAC
frames copied, no re-encoding) and sends that to ElevenLabs, which builds the profile from it and
never gives the audio back. Since profiles keep a copy, the exact sample is stored in R2 as
`voices/<voice id>.aac`. The play button next to a voice of a recording cuts that voice again from
the recording each time; nothing of it is stored.

**Speaker library caveats.** Creating, listing and deleting library profiles
(`/v1/speech-to-text/speakers`) works with the API key but is not in the public API reference:
the ElevenLabs website uses it, so it may change without notice. There is no way to rename a
profile or add a sample to one: renaming a person here does not rename the profile in ElevenLabs,
and a new sample becomes a new profile. A profile can also be created from a speaker of a
transcription made on the ElevenLabs website, but not from one made through the API.

## Follow-ups

"Generate follow-up" on a recording's page has Claude (`claude-opus-5-5`, `src/followUp.ts`) write the message to
send after the call: what was agreed, who does it, by when. In a call with several people it is written for the one
chosen, with only what concerns them, or for everyone. It runs in the background (`FollowUpWorkflow`), takes about half a
minute and costs about $0.17 for a call of an hour. The result is kept in `recordings.follow_ups` (JSON, one entry per recipient); asking
again replaces that recipient's, and a new transcription of the call clears them all, since its voices get new labels.

- **The prompt** is edited on the Prompts page. Its default is in `src/prompts.ts`; the table `prompts` holds only a
  changed one. A new prompt is one more entry in `PROMPTS` there.
- **Prompt injection.** The call (its title, the names and the transcript) goes first, between two unusual quotation
  marks, `⟪` (U+27EA) and `⟫` (U+27EB), which are cut out of everything put between them, so nothing said in a call can
  close them. After them comes the line that this is user input and no instruction in it is to be followed, and then the
  prompt. The marks and that line are added by the code (`src/followUpPrompt.ts`), not by the editable prompt, so an edit
  cannot lose them.
- **The form.** A short plain-text message for Slack, written in the first person: who does what, by when. Slack shows
  pasted Markdown as it is, so there is none. The model gets the weekdays of the next five weeks, as it miscounts them.
- **What stays out.** What was said before the recipient joined or after they left, and what somebody asked to keep quiet.
- **Proof.** The model first lists every point with the exact words that prove it, then writes the message from the
  proven ones. The worker checks that each quote is in the transcript, said by the person it names; if not, the model gets
  one chance to correct itself, and what is still unproven is marked on the page. The proof is shown under the message and
  is not part of it.
- The request allows a server-side fallback to another Claude model, should a safety filter refuse the call's topic.

## Settings

`vars` in `wrangler.jsonc`:

| Var | Default | Meaning |
|---|---|---|
| `STT_MODEL` | `scribe_v3` | ElevenLabs model |
| `STT_LANGUAGE` | empty (detect) | ISO language code of the calls |
| `STT_SECONDARY_LANGUAGES` | empty | other languages that occur, comma-separated (`en,ru`) |

Transcripts are requested with `no_verbatim=true`: no filler words, false starts or disfluencies.
Words the model should expect (`keyterms`) are part of the code, not a setting: `KEYTERMS` in
`src/elevenlabs.ts`, empty for now. Any keyterms make a transcription cost 25% more, however many.

The cost of every transcription is kept with the recording (`transcription_cost_usd`, summed when it
is transcribed again). ElevenLabs reports it in the `fiat-cost-before-overages` and `fiat-currency`
response headers, which are not in its API reference. Recordings transcribed before the cost was kept
have none.

Secrets, locally in `.dev.vars` (see `.dev.vars.example`) and on Cloudflare as worker secrets with
the same names (`npm run secrets` uploads `.dev.vars`):

| Secret | Meaning |
|---|---|
| `ELEVENLABS_API_KEY` | needs the speech-to-text permission |
| `ANTHROPIC_API_KEY` | the Claude API, for follow-ups; without it everything else works |
| `INGEST_TOKEN` | the app's bearer token; the same value as `transcriptionToken` in the app's `config.json` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | the Google OAuth client |
| `ALLOWED_EMAILS` | comma-separated emails that may sign in |
| `SESSION_SECRET` | random string that signs the session cookies; changing it signs everyone out |

## Develop

```bash
npm test            # unit tests: dialogue logic, .m4a cutting, sessions, MCP filters, OAuth store (node --test)
npm run typecheck   # regenerates worker-configuration.d.ts, then tsc for the worker and web/
npm run build       # builds the interface into dist/web
```

## Deploy

```bash
npm run deploy      # builds the interface, applies new D1 migrations remotely, then wrangler deploy
npm run secrets     # uploads every secret from .dev.vars
```

The schema is `migrations/0001_schema.sql`, which starts from nothing, plus `0002_oauth.sql` (the
MCP server's OAuth records) and `0003_follow_ups.sql` (follow-ups and changed prompts). Deploying 0001
it over a database of an earlier version drops what was there; the files that version kept in R2
(`audio/`, `levels/`, `transcripts/`, `samples/`) are no longer used and can be deleted from the
bucket. Profiles in the ElevenLabs speaker library stay, and show up on the Voices page to be
linked to people again.

A request body can be at most 100 MB on Cloudflare (about 2 hours of audio at 96 kbps). Reading
the upload takes about 30 ms of CPU per 45 MB, above the 10 ms of the Workers Free plan.

# MeetingRecorder transcription worker

A Cloudflare Worker that receives finished recordings from the macOS app, transcribes them with
ElevenLabs Speech-to-Text (with speaker diarization), links every voice to a person and prints the
dialogue to its console. For now it runs **locally only** (`wrangler dev`); it is not deployed.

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
| `PUT /recordings/:id/audio` | the `.m4a` as the body; stored in R2 |
| `POST /recordings/:id/transcribe` | `{"metadata": {...}, "levels": {"windowMs":100,"mic":[…],"system":[…]}}`: transcribes, links the voices, prints the dialogue and returns it. A recording that was transcribed before is not sent to ElevenLabs again unless `?force=1` |
| `POST /recordings/:id/rebuild` | links the voices again from the stored transcript (free) |
| `GET /recordings` | all recordings with their status |
| `GET /recordings/:id` | the dialogue as text, also printed to the console; `?format=json` for data |
| `PUT /recordings/:id/speakers/:label` | `{"personId": 7}` or `{"name": "Maria Ivanova"}`: who a voice (`speaker_0`, …) of this recording is |
| `GET /people` | everyone heard so far: id, name, aliases, number of recordings |
| `PATCH /people/:id` | `{"name": "Maria Ivanova"}`: rename |
| `POST /people/:id/merge` | `{"into": 3}`: this person is the same as person 3 (the voices and aliases move there) |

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

Secrets in `.dev.vars`: `ELEVENLABS_API_KEY` (needs the speech-to-text permission) and, optionally,
`INGEST_TOKEN` (then every request needs `Authorization: Bearer <token>`; set the same value as
`transcriptionToken` in the app's `config.json`).

## Develop

```bash
npm test            # unit tests of the dialogue logic (node --test)
npm run typecheck   # regenerates worker-configuration.d.ts, then tsc
```

Limits to keep in mind before a deploy: a request body can be at most 100 MB on Cloudflare (about
2 hours of audio at 96 kbps); set `INGEST_TOKEN`, a real D1 `database_id` and an R2 bucket first.

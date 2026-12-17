# MeetingRecorder — notes for Claude

A personal macOS menu bar app (Swift, AppKit, Core Audio) that records every call (microphone on
the left channel, system audio on the right), plus a Cloudflare Worker that transcribes the
recordings with ElevenLabs. See README.md for user-facing behavior.

## Layout

- `Makefile` (root): runs the app targets in `macos/` (`make build`, `make install`, …) and the
  worker targets (`make worker`, `make worker-test`, `make transcribe FILE=…`).
- `macos/`: the app. All paths below without a prefix are relative to it.
- `worker/`: the transcription worker (see the Worker section).
- `Package.swift`: SwiftPM executable target. No Xcode project; `macos/Makefile` assembles the `.app`.
- `Resources/Info.plist`: bundle ID `dev.local.MeetingRecorder`, `LSUIElement`, usage strings
  (`NSMicrophoneUsageDescription`, `NSAudioCaptureUsageDescription`).
- `Resources/AppIcon.icon`: the app icon, an Icon Composer document (`icon.json` plus SVG layers: a white cassette
  on a red gradient; macOS renders the glass, dark and tinted looks from it). `make build` compiles it with Xcode's
  `actool` into `Assets.car` and `AppIcon.icns` (`CFBundleIconName`/`CFBundleIconFile`). Preview a look with Icon
  Composer's `ictool <doc> --export-image --platform macOS --rendition Default|Dark|ClearLight …`.
- `Resources/MeetingRecorder.entitlements`: hardened runtime needs `com.apple.security.device.audio-input`.
- `Resources/dev.local.MeetingRecorder.agent.plist`: the launchd agent, copied into
  `Contents/Library/LaunchAgents/` and registered via `SMAppService.agent`.
  It uses `KeepAlive.SuccessfulExit=false` (restart on crash, not on a clean quit) and passes `--launchd`.
- `Sources/MeetingRecorder/`
  - `main.swift`: CLI dispatch, then the manual-launch hand-off to launchd, then a single-instance lock, then the app.
  - `AppController.swift`: status item, menu, wiring, sleep and signal handling.
  - `StatusIcon.swift`: the menu bar icon (a cassette drawn in code, one image per state).
  - `MicMonitor.swift`: polls `kAudioHardwarePropertyProcessObjectList` with
    `kAudioProcessPropertyIsRunningInput` and classifies each process (ignore list,
    always-record list, otherwise "regular app = call"). `AppResolver` maps helpers to the owning app
    (it uses the private `responsibility_get_pid_responsible_for_pid` through dlsym, with fallbacks).
  - `CallRecorder.swift`: state machine (idle, recording, grace after mic release, paused). The mic
    release ends the call: saved after `micReleaseGraceSeconds` (3 s, only to bridge a blinking mic; no
    orange icon). The exception is `muteReleasesMicBundleIDs` (Slack, which releases the mic on mute):
    there the call goes on while the app is still heard and ends after `mutedCallGraceSeconds` (60 s)
    of neither mic nor sound, with the orange icon and the countdown. Also manual
    commands, finalize queue, crash recovery.
  - `CallAppListener.swift`: for those apps only, after the mic release, a process tap of only the call
    app's processes that play audio, to hear whether it makes sound. An open output stream is no sign of
    a call (Zoom keeps one open, playing digital silence, for as long as it runs).
  - `RecordingSession.swift`: one recording. It owns the mic `DeviceCapture`, which follows the call app's input
    device, and the system `DeviceCapture` on a `SystemAudioTap`. It also keeps `session.json`: the session's calls
    (`SessionInfo.calls`; usually one, see "Consecutive calls" below).
  - `DeviceCapture.swift`: an IOProc on any device; it downmixes to mono and passes on the host time.
  - `SystemAudioTap.swift`: `CATapDescription(monoGlobalTapButExcludeProcesses:)` (or `monoMixdownOfProcesses:`
    for the call app alone) plus a **tap-only**
    private aggregate device (deliberately without a sub-device, so Bluetooth headsets are not switched to HFP).
  - `TrackWriter.swift`: raw s16le mono 48 kHz. It aligns every buffer to the session timeline by host
    time: gaps are padded with silence, overlaps dropped, with a 40 ms tolerance.
  - `Finalizer.swift`: raw tracks become one AAC `.m4a` per call (64 kbit/s; stereo, or mono with the microphone alone when nothing was heard in system audio), named `<start> <UTC offset> <app> - <title>.m4a` (`2026-12-07 22-34-52 +0100 Zoom - Weekly sync.m4a`; no
    sidecar: the name is all a recording carries, `Finalizer.parse(fileName:)` reads it back). It trims after the
    mic release, discards calls shorter than the minimum and automatic recordings with no other side (under 3 s of sound in the system track: dictation, not a call), marks a saved call with a `saved-<n>` file in the session
    directory, and parks a session in `failed-sessions` after 3 crashed attempts.
  - `CallTitle.swift`: the call's name from the call app's windows through the Accessibility API (Zoom: the
    leftmost button of the "Zoom Meeting" window's top bar, its window title being generic; Meet: "Meet - <name>"
    tab titles; Teams, Slack huddles). `RecordingSession` reads it every 10 s while the call holds the mic, on its
    own queue (AX calls are IPC with a 1 s timeout). `CallTitle.Reading.key` (the name, or the Meet code) tells one
    call from another in the same app.
  - `Permissions.swift`: mic (AVCaptureDevice), system audio (private TCC `kTCCServiceAudioCapture`
    via dlopen), notifications.
  - `Support.swift`: disk space, flock single instance, main-thread watchdog, Core Audio device-change
    notifications, the distributed-notification command channel.
  - `Transcriber.swift`: after a recording is saved, a job file goes to Application Support/uploads; a
    serial queue sends it the way the browser form does: the `.m4a` in parts (`/api/uploads`; a request may carry at most 100 MB), then `complete` with id (`sourceId`), start, app, title, length and `ChannelLevels` (dBFS per
    100 ms for both channels, decoded from the `.m4a`), then `POST /api/recordings/:id/transcribe`. Unreachable server: jobs wait, probed every
    minute, logged once. Other failures: backoff, give up after 12 into `uploads/failed/`. The worker answers as soon as it has the file; the job is done then.
  - `CLI.swift`: `--diagnose`, `--command`, `--transcribe <file>`, agent registration.

## Build, install, debug

- `make build`: swift build, then the bundle, then codesign (`SIGN_IDENTITY` defaults to the Fundraise Up Developer ID).
- `make install`: stop, copy to `~/Applications`, `open`. The manual launch registers the agent and runs `launchctl kickstart`.
- `make logs`, `make status`, `make diagnose`, `make record-start` / `make record-stop`.
- Log file: `~/Library/Logs/MeetingRecorder/MeetingRecorder.log`. Config:
  `~/Library/Application Support/MeetingRecorder/config.json` (only the keys that differ from `AppConfig.defaults`).
  Recordings: `~/CallRecordings` (finished `.m4a` files only). Raw tracks of running or interrupted sessions:
  Application Support `sessions/<id>/`.
- Running the binary from a terminal makes the terminal the "responsible" app for privacy prompts.
  Test real capture through the installed app: `make install`, then `make record-start` / `record-stop`.

## Worker (`worker/`)

- TypeScript on Cloudflare Workers. Deployed: Cloudflare account `37863d8a0916ceea23ac3152e73b3ce6`,
  worker `mac-meeting-recorder`, custom domain `mr.isaykin.com` only (`workers_dev` and
  `preview_urls` off). Deploy (`npm run deploy`) only when the user asks. Locally: `wrangler dev`
  (`make worker`, port 8787 on 127.0.0.1).
- Access (`src/auth.ts`): every request needs `Authorization: Bearer <INGEST_TOKEN>` (the app) or a
  Google sign-in session cookie for an email in `ALLOWED_EMAILS` (30 days from the last use, renewed hourly).
  Keep it closed by default: `assets.run_worker_first` makes even the interface's files pass the check.
  Signing in takes no clicks: a signed-out page goes straight to Google with no `prompt` (and a `login_hint`),
  which comes straight back when the browser is signed in there; only after `/auth/logout` (cookie `mr_signed_out`)
  does Google show its account chooser. Each sign-in under way has its own state cookie (`mr_oauth_<state>`), so
  several tabs can sign in at once.
- Hono app (`src/index.ts`): `GET /` (the app's probe) stays at the root; the JSON API
  is under `/api`; any other GET is the interface from the `ASSETS` binding (single-page app). The interface
  is `web/` (its own package: React, react-router, Tailwind v4, shadcn/ui components in `web/src/components/ui`),
  built by Vite into `dist/web` (gitignored; `npm run build`, run by `dev` and `deploy`).
- Bindings: D1 `DB` (database `meeting-recordings`, id in `wrangler.jsonc`: people, recordings, recording_speakers, voices = ElevenLabs speaker library profiles, oauth_kv = the MCP server's OAuth records; the schema is
  `migrations/0001_schema.sql`, which starts from nothing, plus `0002_oauth.sql` and `0003_follow_ups.sql`; applied by `npm run dev`), R2 `FILES`
  (`recordings/<rec id>/audio`, `recordings/<rec id>/levels.json`, `recordings/<rec id>/transcript.json`, `voices/<voice id>.aac`). Local state: `.wrangler/state/`.
- The transcript has one copy, in R2, not in D1: `recordings/<rec id>/transcript.json`, every word as
  `[voice label, start, end, text]` (a sound event has label `null`), without names. It is never rewritten; reading
  builds the dialogue from it with the current names (`dialogueOf` in `src/store.ts`: plain `Name: words` text for
  reading and indexing, turns with starts for the player). The word timings are kept so that a voice's sample
  (`voiceSamples`) is worked out whenever it is needed, without paying for another transcription. A voice keeps its
  transcript label; its library profile is `recording_speakers.voice_id`.
- A voice can be left unnamed by hand (`skipSpeaker`, or many at once: `skipSpeakers`, `POST /api/voices/skip`; match `skipped`, shown as "Unknown", several in one recording as "Unknown <label number>", `skippedName`): for several people under one label. A voice named by hand that got no profile (the library refused it) can be given to another person, lose its name (`unnameSpeaker`) or be skipped.
- Naming a voice is two steps, so that the interface never waits for ElevenLabs (`src/voices.ts`). `nameSpeaker`
  (`PUT …/speakers/:label`) touches D1 only and answers the recording's voices: a profile that is this person's
  already stays; a profile made from this very voice and now said to be someone else moves to that person with all
  its recordings; a profile from elsewhere said to be wrong → the voice leaves it (`manual`). A new name typed for
  the mic voice while "Me" is unnamed names "Me". Its answer's `register` tells the page to call `registerSpeaker`
  (`POST …/speakers/:label/register` with the sample's number; kept alive by `waitUntil`), which cuts the sample and
  adds the library profile, unless the voice was renamed meanwhile. The page updates from these answers
  (`VoiceChange`: `status`, `speakers`) instead of loading the recording again, and builds the dialogue's names
  from `speakers` itself. The header's count is `GET /api/attention`; `GET /api/voices` reads D1 only, and what
  ElevenLabs holds comes separately (`GET /api/library`).
- Ids (`src/ids.ts`): `<kind>_<Unix seconds in base62><4 random base62>`, e.g. `rec_1xagMG9f3J`; kinds `rec`
  (recordings), `per` (people), `voi` (voice profiles registered here; older or website-made profiles keep
  their ElevenLabs speaker ids). A recording keeps the app's own id (the call's start in UTC, `20261207T213452Z`) as `source_id`: uploads are
  matched by it. A browser upload has none; it gets its `rec_` id when the upload starts.
- Follow-ups: `POST /api/recordings/:id/follow-up` (`{"to": label | "all"}`) starts the Workflow `FollowUpWorkflow` (binding
  `FOLLOW_UP`), which has Claude (model constant in `src/followUp.ts`, `@anthropic-ai/sdk`) write the message to send after
  the call. Kept in `recordings.follow_ups`: JSON by recipient (a voice's label or `all`), changed only with
  `json_patch`, guarded by the run's `requestedAt`; `saveTranscript` empties it, as labels change. `src/followUpPrompt.ts`
  (pure, unit-tested) holds what a prompt edit must not lose: the call between the marks U+27EA and U+27EB, cut out of
  the text itself, with the line that nothing there is an instruction (prompt injection), the answer's schema (points with quotes before the message), and the check that every quote was said by
  the person it names. The editable prompts are `PROMPTS` in `src/prompts.ts` (the defaults); the D1 table `prompts`
  holds only changed ones. All prompts are edited on the one page `/prompts`.
- MCP server (`src/mcp.ts`): `/mcp`, read-only tools `list_calls` (filters: day or moment, person, app, title),
  `list_people`, `get_transcript` (plain `Name: words` turns, no timings). Stateless Streamable HTTP, JSON answers only;
  both protocol eras (`initialize` up to 2025-11-25, and 2026-07-28 with `server/discover`). Access (`src/oauth.ts`):
  OAuth 2.1 from `@cloudflare/workers-oauth-provider`, which wraps the whole worker (the Hono app is its default
  handler). It is written for a KV namespace; `src/oauthStore.ts` hands it one backed by the D1 table `oauth_kv`
  (get, put with expiry and metadata, delete, list by prefix), so clients, grants and tokens live in D1. Its consent
  page `/oauth/authorize` sits behind the Google sign-in; `INGEST_TOKEN` also works at `/mcp`. The interface's MCP tab is
  `/connect` (not `/mcp`, which is the server). `compatibility_flags: global_fetch_strictly_public` is for its client
  metadata fetches.
- Recordings have a `title` (the call's name: from the app, the upload form, or edited in the interface; an edited
  one survives a re-upload, `title_edited`). `GET /api/recordings/:id/audio` serves the whole file with Range support. `src/deletion.ts` deletes
  recordings (rows and R2 files) and people (with their library profiles). A profile's registered sample is kept in
  R2 as `voices/<voice id>.aac` (ElevenLabs cannot return it); a website-made profile is cut from a recording.
- `src/recordings.ts`: upload (one way for the app and the browser form: an R2 multipart upload under
  `/api/uploads`, `.m4a`/`.qta` (Voice Memos on a Mac)/`.mp4`/`.mov` only; the page uploads only the sound, encoded anew in the browser as mono AAC at 64 kbit/s: `web/src/lib/reencode.ts` (WebCodecs) and `m4a.ts` (the muxer); without WebCodecs the AAC track as it is, `audioOnly.ts`), transcription, reading recordings. Transcription runs in the background: the endpoints set `status = transcribing` and start the Workflow `TranscribeWorkflow` (`src/workflow.ts`, binding `TRANSCRIBE`), which calls `transcribeNow` (3 attempts) and ends in `transcribed` or `failed`; nobody waits on an open request. Every recording must carry when the
  call started (`started_at`, ISO 8601 with a zone; `src/time.ts`); it is stored in UTC plus `utc_offset_minutes` (the clock of the place the call was recorded in), and the API answers it on that clock (`2026-12-07T22:34:52+01:00`). The app keeps the offset with the call from its start (`SessionInfo.Call.utcOffsetSeconds`: saving or sending may happen later, in another zone) and sends it from the
  upload job (`Transcriber.Job`); for a file picked by hand, from its name (`Transcriber.job(for:)`). `src/voices.ts`: naming voices, registering
  samples in the speaker library, linking and deleting library profiles. `src/people.ts`: people. `src/elevenlabs.ts`: `POST /v1/speech-to-text` with
  `diarize=true` and `use_speaker_library=true`, plus the speaker library calls; the audio streamed from R2 into a hand-built multipart body. ElevenLabs gives up on a request after about two minutes (answer 524), which is what some two hours of audio take it, and audio of more than some 100 MB sent from a Worker does not arrive at all ("Network connection lost" within a second), so only the AAC track goes there, never the whole file (a Voice Memos file or a video carries much else), and a recording longer than 95 minutes is transcribed in pieces of about 90 minutes, shorter when the audio is dense, to stay under 80 MB (`transcribeNow`): each cut at the quietest second within 5 minutes of the 90th (`planPieces`, `quietestMoment` in `src/dialogue.ts`: by the channel levels, or by AAC frame sizes when there are none), sent as an ADTS stream cut without decoding (`adtsChunks` in `src/mp4.ts`), and joined (`joinPieces`: unknown voices get numbers of their own in every piece, library voices keep their ids). A finished piece waits in R2 (`recordings/<rec id>/pieces/`) until all are done, so a retry does not pay for it twice. `src/store.ts`: D1,
  linking voices to people. `src/dialogue.ts`: pure logic (utterances, "which voice is me" from
  the channel levels, the voice samples, `voiceSamples`: up to 8 per voice, best first, each one uninterrupted piece of up to 30 s of a monologue with no pause over a second inside, chosen for cleanliness rather than length (speech counts up to 15 s; the other channel heard under the voice, sound in the pauses and the pauses themselves count against a piece; "heard" is relative to the channels' own levels in this recording, `hearingOf`; words filed under a voice while the other channel alone sounds are not its words); the page plays `…/sample?n=` and registers the one heard last; when the best piece is shorter than 10 s, the next clean pieces are added until there are 10 s, but never a piece under 4 s; a voice without 4 s in one piece is `minor`: never registered and not listed on the Voices page, but it can be named by hand on the recording's page (it stays `minor`, with a person), the stored turns). `src/mp4.ts`: cuts AAC frames out of the `.m4a` into ADTS
  without decoding (Workers have no ffmpeg). Both unit-tested with `node --test` (`npm test`). Short samples
  are padded with silent AAC frames (mono/stereo) to pass the library's 10-second minimum.
- Secrets (`ELEVENLABS_API_KEY`, `ANTHROPIC_API_KEY`, `INGEST_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
  `ALLOWED_EMAILS`, `SESSION_SECRET`) live in `worker/.dev.vars` (gitignored) and as worker secrets
  (`npm run secrets`). Never commit them, print them or put them into `wrangler.jsonc`; the repository is public. `worker-configuration.d.ts` is generated (`npm run typecheck`) and gitignored.
- ElevenLabs facts: `use_multi_channel` cannot be combined with `diarize`; `infer_speaker_names`
  cannot be combined with `use_speaker_library` (which needs `diarize`). The speaker library is managed through
  undocumented endpoints of the website that accept the API key: `GET`/`POST /v1/speech-to-text/speakers`
  (multipart `name`, `speaker_id`, `file`: more than 10 s, the site says 10-60 s), `DELETE …/speakers/{id}`. No
  rename, no added samples, no reuse of an existing `speaker_id`; a sample too similar to an existing profile is
  refused (400 "too similar to existing speaker '<id>'"). `transcription_task_id` there means a transcription made on
  the website (`/v1/speech-to-text/tasks`, session auth only), not an API `transcription_id`.
  Every transcription answers with its price in the headers `fiat-cost-before-overages` (USD) and `fiat-currency`
  (not in the API reference); the worker sums it into `recordings.transcription_cost_usd`. We send `no_verbatim=true`
  (no filler words). `keyterms` come from `KEYTERMS` in `src/elevenlabs.ts` (in the code, not a setting; empty
  for now; no people's names): any of them cost 25% more, $0.25 instead of $0.20 an hour, however many (measured).

## Rules and gotchas

- Keep the signing identity stable. Microphone and System Audio permissions are bound to the
  signature; ad-hoc builds lose them on every rebuild.
- Never hold the microphone longer than the call app does (`micWanted`, and no call app means no
  microphone in an automatic recording), and never open an input device the call app is not using.
  Opening a Bluetooth mic forces the headset into low-quality call mode. The one exception: when the call
  app's device is invisible to us (a private voice-processing device), `CA.fallbackInputDevice()` picks the
  default input, but a built-in mic instead of a Bluetooth one.
- Consecutive calls: one session (one pair of raw tracks) can hold several calls. When the microphone comes back
  within the grace window (`micReleaseGraceSeconds`, 3 s; 60 s for Slack), `CallRecorder.micReacquired` decides: another app is
  another call at once; the same app is the same call unless `CallTitle` then shows another key than before the
  pause (watched for 45 s), in which case the pause becomes the border, retroactively (`RecordingSession.beginNextCall`).
  The ended call is saved while the session goes on (`Finalizer.finalize(sessionEnded: false)`).
- Raw tracks must stay crash-proof (headerless PCM, written every 0.5 s, fsynced every 5 s). Do not switch them to a
  container that needs finalizing (m4a/caf with a trailing index) without a recovery path.
- Both tracks share one timeline (`t0` host time). Anything that adds or removes samples must go
  through `TrackWriter`'s alignment, or the channels drift apart.
- Threading: `CallRecorder`, the UI and `RecordingSession`'s public API run on the main thread.
  `RecordingSession` does its device work on two private serial queues (mic, system audio), because
  Core Audio calls can block for minutes (e.g. while a permission prompt is open) and must never stall
  the main thread or each other. `MicMonitor` scans on a background queue. Capture callbacks run on
  per-device queues, writers on their own queues.
- Transcription must never block or slow recording: `Transcriber` works on its own queue and only
  reads finished `.m4a` files.
- User-facing text and docs are in English.
- Git: work on `main`. Do not leave other branches behind.

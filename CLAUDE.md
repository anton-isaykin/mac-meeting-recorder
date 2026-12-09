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
  - `CallRecorder.swift`: state machine (idle, recording, grace after mic release, paused). After the mic
    release the call goes on while a non-browser call app still plays audio (apps that release the mic
    on mute). Also manual
    commands, finalize queue, crash recovery.
  - `RecordingSession.swift`: one recording. It owns the mic `DeviceCapture`, which follows the call app's input
    device, and the system `DeviceCapture` on a `SystemAudioTap`. It also keeps `session.json`.
  - `DeviceCapture.swift`: an IOProc on any device; it downmixes to mono and passes on the host time.
  - `SystemAudioTap.swift`: `CATapDescription(monoGlobalTapButExcludeProcesses:)` plus a **tap-only**
    private aggregate device (deliberately without a sub-device, so Bluetooth headsets are not switched to HFP).
  - `TrackWriter.swift`: raw s16le mono 48 kHz. It aligns every buffer to the session timeline by host
    time: gaps are padded with silence, overlaps dropped, with a 40 ms tolerance.
  - `Finalizer.swift`: raw tracks become a stereo AAC `.m4a` plus a `.json` sidecar. It trims after the
    mic release, discards calls shorter than the minimum, and parks a session in `.failed` after 3 crashed attempts.
  - `CallTitle.swift`: the call's name from the call app's windows through the Accessibility API (Zoom: the
    leftmost button of the "Zoom Meeting" window's top bar, its window title being generic; Meet: "Meet - <name>"
    tab titles; Teams, Slack huddles). `RecordingSession` reads it every 10 s while the call holds the mic, on its
    own queue (AX calls are IPC with a 1 s timeout), and it goes into the sidecar as `title`.
  - `Permissions.swift`: mic (AVCaptureDevice), system audio (private TCC `kTCCServiceAudioCapture`
    via dlopen), notifications.
  - `Support.swift`: disk space, flock single instance, main-thread watchdog, Core Audio device-change
    notifications, the distributed-notification command channel.
  - `Transcriber.swift`: after a recording is saved, a job file goes to Application Support/uploads; a
    serial queue sends one `POST /recording` (multipart: the sidecar, `ChannelLevels` (dBFS per
    100 ms for both channels, decoded from the `.m4a`), then the `.m4a` last). Unreachable server: jobs wait, probed every
    minute, logged once. Other failures: backoff, give up after 12 into `uploads/failed/`.
  - `CLI.swift`: `--diagnose`, `--command`, `--transcribe <file>`, agent registration.

## Build, install, debug

- `make build`: swift build, then the bundle, then codesign (`SIGN_IDENTITY` defaults to the Fundraise Up Developer ID).
- `make install`: stop, copy to `~/Applications`, `open`. The manual launch registers the agent and runs `launchctl kickstart`.
- `make logs`, `make status`, `make diagnose`, `make record-start` / `make record-stop`.
- Log file: `~/Library/Logs/MeetingRecorder/MeetingRecorder.log`. Config:
  `~/Library/Application Support/MeetingRecorder/config.json`. Recordings: `~/CallRecordings`.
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
- Hono app (`src/index.ts`): `POST /recording` and `GET /` (the app's probe) stay at the root; the JSON API
  is under `/api`; any other GET is the interface from the `ASSETS` binding (single-page app). The interface
  is `web/` (its own package: React, react-router, Tailwind v4, shadcn/ui components in `web/src/components/ui`),
  built by Vite into `dist/web` (gitignored; `npm run build`, run by `dev` and `deploy`).
- Bindings: D1 `DB` (database `meeting-recordings`, id in `wrangler.jsonc`: people, recordings with the whole dialogue as one text in
  `transcript`, recording_speakers, voices = ElevenLabs speaker library profiles; schema in `migrations/`, applied by
  `npm run dev`), R2 `FILES` (audio, levels, raw ElevenLabs transcripts, relabeled when a voice is named). Local state: `.wrangler/state/`.
- Ids (`src/ids.ts`): `<kind>_<Unix seconds in base62><4 random base62>`, e.g. `rec_1xagMG9f3J`; kinds `rec`
  (recordings), `per` (people), `voi` (voice profiles registered here; older or website-made profiles keep
  their ElevenLabs speaker ids). A recording keeps the app's own id as `source_id`: uploads are matched by it
  and the R2 files are named after it (`audio/<source_id>.m4a`, `levels/…`, `transcripts/…`).
- Recordings have a `title` (the call's name: from the app, the upload form, or edited in the interface; an edited
  one survives a re-upload, `title_edited`). `GET /api/recordings/:id/audio` serves the whole file with Range support. `src/deletion.ts` deletes
  recordings (rows and R2 files) and people (with their library profiles). A profile's registered sample is kept in
  R2 as `samples/<voice id>.aac` (ElevenLabs cannot return it); older profiles are cut again from a recording.
- `src/recordings.ts`: upload (the app's `POST /recording`, and the browser form's R2 multipart upload under
  `/api/uploads`, `.m4a`/`.mp4`/`.mov` only), transcription, reading recordings. Every recording must carry when the
  call started (`started_at`, ISO 8601 with a zone; `src/time.ts`); it is stored in UTC. The app fills it from the
  sidecar, else the session id or file name (`Transcriber.callStart`). `src/voices.ts`: naming voices, registering
  samples in the speaker library, linking and deleting library profiles. `src/people.ts`: people. `src/elevenlabs.ts`: `POST /v1/speech-to-text` with
  `diarize=true` and `use_speaker_library=true`, plus the speaker library calls; the audio streamed from R2 into a hand-built multipart body. `src/multipart.ts`: streaming parser of the
  `POST /recording` body (the audio part must be last; it goes to R2 without being buffered). `src/store.ts`: D1,
  linking voices to people. `src/dialogue.ts`: pure logic (utterances, "which voice is me" from
  the channel levels, the voice sample: one window of up to a minute from the cleanest monologue, relabeling). `src/mp4.ts`: cuts AAC frames out of the `.m4a` into ADTS
  without decoding (Workers have no ffmpeg). Both unit-tested with `node --test` (`npm test`). Short samples
  are padded with silent AAC frames (mono/stereo) to pass the library's 10-second minimum.
- Secrets (`ELEVENLABS_API_KEY`, `INGEST_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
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
  (no filler words); `keyterms` cost about 20% more.

## Rules and gotchas

- Keep the signing identity stable. Microphone and System Audio permissions are bound to the
  signature; ad-hoc builds lose them on every rebuild.
- Never hold the microphone longer than the call app does (`micWanted`, and no call app means no
  microphone in an automatic recording), and never open an input device the call app is not using.
  Opening a Bluetooth mic forces the headset into low-quality call mode. The one exception: when the call
  app's device is invisible to us (a private voice-processing device), `CA.fallbackInputDevice()` picks the
  default input, but a built-in mic instead of a Bluetooth one.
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

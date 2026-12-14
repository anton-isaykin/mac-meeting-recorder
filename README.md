# MeetingRecorder

A small macOS menu bar app that records every call automatically.

As soon as any app starts using the microphone (Zoom, Slack huddles, Telegram, Google Meet in
a browser, FaceTime, …), MeetingRecorder records two channels — your microphone and the
system audio (everyone else) — until the call app lets go of the microphone. Each call
becomes one stereo `.m4a` file, named after when it started, the app and the call's name.

Next to the app lives a Cloudflare Worker (`worker/`, deployed at `https://mr.isaykin.com`).
Right after a recording is saved, the app uploads it to the worker, which keeps a copy in R2,
transcribes it with ElevenLabs in the background (separating the speakers) and stores the dialogue, with the
exact time the call started. Recordings made elsewhere (an iPhone Voice Memo, a Zoom cloud
recording) can be uploaded through the worker's web page, with the start typed in Madrid or New York time. Only the
app (with its bearer token) and a browser signed in with an allowed Google account can reach it.
With `transcriptionServer` empty, nothing leaves this Mac.

## Repository layout

| Folder | What |
|---|---|
| `macos/` | the menu bar app (Swift package, `Makefile`, `Resources/`) |
| `worker/` | the transcription worker (TypeScript, Cloudflare Workers, run with `wrangler dev`) |

The `Makefile` in the root runs the app targets in `macos/` and the worker targets.

> Recording people without their consent is illegal in some places. Check the rules that apply to your calls.

## Requirements

- macOS 14.4 or later (built and tested on macOS 26, Apple Silicon)
- Xcode 26 or later (Swift 5.10+; its `actool` compiles the app icon, the Command Line Tools alone do not have it)
- A code-signing identity (see [Signing](#signing))

## Install

```bash
make install
```

This builds the app, signs it, copies it to `~/Applications/MeetingRecorder.app`, registers
it as a login agent and starts it. On the first start macOS asks for four permissions —
allow all of them:

| Permission | Why |
|---|---|
| Microphone | records your voice |
| System Audio Recording Only | records the other participants (no Screen Recording permission needed) |
| Notifications | "Recording started / saved" banners (optional) |
| Accessibility | reads the name of the call from the call app's window (optional): Zoom's meeting topic, a Google Meet tab's title, a Teams meeting or a Slack huddle. Turn it on in System Settings › Privacy & Security › Accessibility, or from the menu: Permissions › Call Titles |

macOS also shows "Background item added" — that is the login agent. If you turn it off in
System Settings › General › Login Items, the app will not start at login.

## How it works

- **Detection.** Once a second the app asks the audio server which processes are capturing
  from an input device. Helper processes are mapped to the app you see (Chrome's audio
  helper → Google Chrome). A recording starts when an app that counts as a call takes the
  microphone. Dictation tools and recorders are ignored (see [Settings](#settings)). Plain
  background system processes never count.
- **Microphone channel.** Recorded from the same device the call app uses. If the call app
  switches microphones, or a headset is disconnected, recording follows within about a
  second. While the call app does not hold the microphone, MeetingRecorder does not hold it either.
- **System audio channel.** A Core Audio process tap of everything the Mac plays, except
  MeetingRecorder itself. It does not change your output device and does not force
  Bluetooth headsets into call mode. If the tap delivers pure digital silence for more than
  20 seconds while another app is playing audio, the tap is recreated (then after 40 s, 80 s…
  up to 5 minutes while the silence lasts). Each restart is written to the log.
- **End of a call.** When the call app releases the microphone, the call is over: the recording
  is saved and sent for transcription 3 seconds later (some apps release the mic for a moment,
  e.g. when they switch devices; if the mic comes back within those seconds, the same recording
  goes on).
- **Slack huddles.** Slack releases the microphone while you are muted, so for Slack the
  microphone alone does not end the call: as long as Slack is heard (MeetingRecorder listens to
  that app's own sound), the call counts as ongoing. It is over when Slack has neither used the
  microphone nor been heard for 60 seconds; the icon is orange while that minute runs. The file
  is trimmed to 5 seconds after the call ended. Other apps that behave like this can be added
  in the [Settings](#settings) (`muteReleasesMicBundleIDs`).
- **One call straight after another.** If you leave a call and join the next one within the
  waiting time, they still become two recordings. Another app taking the microphone is another
  call at once. In the same app, it is another call when the app shows another call's name than
  before the microphone paused (the Zoom topic, the Meet tab's name or code; needs the
  Accessibility permission). The call that ended is saved and sent for transcription right
  away, while the next one is being recorded.
- **Short recordings.** Calls shorter than 30 seconds are deleted automatically (Telegram
  voice messages, mic checks). Recordings you start by hand, and calls you end with
  **Stop and Save Recording**, are always kept.
- **Not a call.** A recording in which nobody else is heard (less than 3 seconds of sound in the
  system audio) is deleted too: dictating to a web page or an assistant takes the microphone like a
  call does, but nobody answers. Recordings started or saved by hand are kept.
- **Crash safety.** While recording, each channel is written as raw PCM to
  `~/Library/Application Support/MeetingRecorder/sessions/<id>/`, forced to disk every 5 seconds. That format stays readable after a crash or power loss. When
  the call ends, it is encoded into the final file. If the app crashes, is killed, or the
  Mac reboots mid-call, the next launch finishes the interrupted recording.
- **Keeping it running.** launchd starts the app at login and restarts it within about 10 seconds
  if it crashes or is killed. A watchdog aborts the app if its main thread hangs for 90
  seconds, so launchd restarts it too. **Quit** from the menu really quits — until the next
  login, or until you open the app again.
- **Sleep.** The current recording is saved when the Mac goes to sleep.
- **Disk space.** No recording starts with less than 2 GB free. A running recording is
  saved and stopped below 0.5 GB.

## Output

```
~/CallRecordings/
  2026-12/
    2026-12-07 14-30-05 +0100 Zoom - Weekly sync.m4a
    2026-12-07 15-02-41 +0100 Google Chrome.m4a
```

The folder holds nothing else. The name is when the call started (on the Mac's clock, followed by
how far that clock was ahead of UTC, so the name stays exact when you travel), the app, and the
call's name when the app shows one.

- `.m4a`: AAC, 48 kHz, 64 kbps (about 29 MB per hour). Stereo when both channels have sound in them;
  mono (the microphone alone) when nothing was heard in system audio, as in a conversation in a room
  recorded by hand.
  **Left channel = your microphone, right channel = system audio (the other participants).**
  The two channels are aligned in time.
- What happened during a recording (device switches, mic released, and so on) is in the log,
  under the recording's id.

To split the channels yourself: `ffmpeg -i call.m4a -map_channel 0.0.0 me.wav -map_channel 0.0.1 them.wav`.

## Transcription

The app sends recordings to `transcriptionServer` with `transcriptionToken` (the worker's
`INGEST_TOKEN`), both in `config.json`. In a browser, `https://mr.isaykin.com` asks for a Google
sign-in; only the emails in the worker's `ALLOWED_EMAILS` get in. To run the worker on this Mac
instead (`transcriptionServer` = `http://127.0.0.1:8787`, every call printed in that terminal):

```bash
cp worker/.dev.vars.example worker/.dev.vars   # once; fill in the keys
make worker                                    # runs the worker on http://127.0.0.1:8787
```

The flow:

1. A recording is saved. The app queues it in `~/Library/Application Support/MeetingRecorder/uploads/`
   and sends it to the worker: the `.m4a` in parts of 10 MB (a call of several hours is larger than
   one request may be), then the call's start, app and name and the loudness of both channels per
   100 ms.
2. The worker stores the audio (R2), sends it to ElevenLabs Speech-to-Text (`scribe_v3`,
   `diarize=true`, `use_speaker_library=true`; works for 1:1 and group calls alike) and gets every
   word with a speaker label.
3. Each voice is linked to a **person** with a stable id in the database (D1):
   - a voice ElevenLabs found in its **speaker library** comes back with that profile's id and
     goes to that profile's person;
   - **you** are the voice that is loud on the microphone channel and absent from system audio
     (call apps never play your own voice back). Laptop speakers are fine: the echo of a remote
     voice in your microphone stays much quieter than the same voice in system audio;
   - any other voice stays unknown (`speaker_N`) until you name it.
4. The dialogue goes back to the app (it is in the log) and is printed in the worker's console,
   with the people's names and a link to the recording's page.
5. In the browser interface (`https://mr.isaykin.com`, page Voices) you listen to each voice and say who it
   is. The transcript shows the name at once; an unknown voice is then registered in the ElevenLabs
   speaker library from the cleanest piece of the recording where it speaks alone (another sample can
   be picked by ear), and the next call with that person is recognized by itself. Details:
   [`worker/README.md`](worker/README.md).

The same from the terminal, with `MR_TOKEN` set to the `INGEST_TOKEN`:

```bash
alias mr='curl -s -H "authorization: Bearer $MR_TOKEN"'
mr https://mr.isaykin.com/api/people                                                      # everyone, with ids
mr -X PATCH https://mr.isaykin.com/api/people/per_1xb2Kq7mZp -d '{"name":"Maria Ivanova"}'  # rename
mr -X POST https://mr.isaykin.com/api/people/per_1xb3Ab12Cd/merge -d '{"into":"per_1xb2Kq7mZp"}'  # the same person
mr -X PUT https://mr.isaykin.com/api/recordings/rec_1xagMG9f3J/speakers/speaker_2 -d '{"name":"Boris"}'  # name one voice
mr -X POST https://mr.isaykin.com/api/recordings/rec_1xagMG9f3J/speakers/speaker_2/register -d '{"sample":0}'  # and add it to the speaker library
mr 'https://mr.isaykin.com/api/recordings/rec_1xagMG9f3J?format=text'                     # print a dialogue again
```

All endpoints: [`worker/README.md`](worker/README.md).

- **The worker is not running:** recordings wait in the queue; the app checks every minute and
  sends them once the worker answers. The menu shows "Transcription: N waiting for the server".
- **Older recordings:** `make transcribe FILE="$HOME/CallRecordings/2026-12/2026-12-07 14-30-05 +0100 Zoom - Weekly sync.m4a"`
  sends one now and prints its dialogue.
- **Speaker library:** the worker manages it through endpoints of the ElevenLabs website that are
  not in the public API reference, so they may change. Profiles can also be added or deleted on
  the ElevenLabs website; a new one is picked up by the next call it recognizes.
- **Deploy:** `cd worker && npm run deploy` (applies new migrations, then deploys). Secrets:
  `npm run secrets` uploads `worker/.dev.vars`. Details in [`worker/README.md`](worker/README.md).

## Menu

The icon is a small cassette:

- outline — waiting for a call
- solid red — recording
- solid orange — a Slack huddle seems to be over; the recording is saved unless it resumes
- crossed out — auto-recording paused
- with a **!** badge — something needs attention (a permission, an error)

If you cannot see it, see [Troubleshooting](#troubleshooting).

From the menu you can stop and save, discard, discard and always ignore the current app,
start a recording by hand, pause auto-recording (1 h, 3 h, until tomorrow 06:00), see how many
recordings wait for transcription, open the recordings folder, see which apps use the microphone and why they do or do not count, check
permissions, and open the settings file.

## Settings

`~/Library/Application Support/MeetingRecorder/config.json` is created on first launch. It holds
only the settings you changed: a key that is not in it has its default. Changes are picked up
within a few seconds.

| Key | Default | Meaning |
|---|---|---|
| `recordingsFolder` | `~/CallRecordings` | where recordings go |
| `minimumCallSeconds` | `30` | shorter calls are deleted |
| `micReleaseGraceSeconds` | `3` | how long to wait after the mic is released before the call is saved |
| `muteReleasesMicBundleIDs` | Slack | apps that release the mic while you are muted: their call goes on while the app is heard (prefix match) |
| `mutedCallGraceSeconds` | `60` | for those apps: how long the app must neither use the mic nor be heard |
| `tailAfterMicReleaseSeconds` | `5` | audio kept after the mic was released |
| `ignoredBundleIDs` | Spokenly, ChatGPT, Claude, Raycast, OBS, Voice Memos, QuickTime, Photo Booth, Siri, terminals | apps that never trigger a recording (prefix match) |
| `alwaysRecordBundleIDs` | FaceTime / `avconferenced` | background processes that do count as calls |
| `aacBitRate` | `64000` | bit rate of the output file |
| `notifications` | `true` | start / saved banners |
| `minimumFreeDiskGB` | `2` | do not start below this free space |
| `transcriptionServer` | `http://127.0.0.1:8787` | where recordings are sent for transcription; empty turns it off |
| `transcriptionToken` | empty | the worker's `INGEST_TOKEN`, sent as a bearer token (required: the worker refuses requests without it) |

To find an app's bundle ID: `osascript -e 'id of app "Zoom"'`, or look at
**Microphone Activity** in the menu while the app uses the mic. You can also run `make diagnose`.

## Commands

| Command | What it does |
|---|---|
| `make build` | compile and sign `macos/build/MeetingRecorder.app` |
| `make install` | build, install to `~/Applications`, (re)start the login agent |
| `make status` | login agent state and PID |
| `make logs` | follow `~/Library/Logs/MeetingRecorder/MeetingRecorder.log` |
| `make diagnose` | which processes use the mic, and the verdict for each |
| `make record-start` / `make record-stop` | start / stop a recording from the terminal |
| `make restart` | restart the agent |
| `make uninstall` | remove the login agent and the app (recordings and settings stay) |
| `make worker` | run the transcription worker locally (installs its dependencies first) |
| `make worker-test` | unit tests and type check of the worker |
| `make transcribe FILE=…` | send one recording to the worker now |

## Signing

macOS ties the Microphone and System Audio permissions to the app's code signature. With a
stable identity, the permissions survive rebuilds. The Makefile signs with
`Developer ID Application: Fundraise Up Inc. (67H7R3K56N)`. To use another identity:

```bash
make install SIGN_IDENTITY="Apple Development: Your Name (TEAMID)"
```

List the available identities with `security find-identity -v -p codesigning`. Ad-hoc
signing (`SIGN_IDENTITY=-`) works, but macOS asks for the permissions again after every build.
The app is not notarized; that is fine for a build made on this Mac.

## Troubleshooting

- **Nothing is recorded during a call:** open **Microphone Activity** in the menu, or run
  `make diagnose` during the call, to see how the call app is classified. Check **Permissions**.
- **The right channel is silent:** System Audio Recording permission is missing. Fix it in System
  Settings › Privacy & Security › Screen & System Audio Recording › System Audio Recording Only.
  If permission is fine, look for `system audio capture restarted` in the log.
- **The menu bar icon is missing:** with many menu bar icons, macOS hides the ones that do not fit
  beside the notch. On first launch the icon is placed near the right end. ⌘-drag it to move it;
  the position is remembered. The log line `Menu bar icon at x=… visible|HIDDEN` shows where it is.
- **Who holds the microphone:** every change is logged as `Microphone users: App [bundle id] → call`
  or `→ ignored (reason)`.
- **A recording was not transcribed:** look for `transcri` in the log. Recordings waiting for the
  worker are in `~/Library/Application Support/MeetingRecorder/uploads/`; ones that failed 12 times
  or could not be read are in its `failed/` folder with the reason (send them again with `make transcribe`).
- **The app is not running:** run `make status`. Opening `~/Applications/MeetingRecorder.app`
  re-registers and starts the agent. It is in your own Applications folder (`~/Applications`), not the
  one Finder's sidebar shows; Spotlight finds it.
- **Logs:** `~/Library/Logs/MeetingRecorder/MeetingRecorder.log`, or Console.app with subsystem
  `dev.local.MeetingRecorder`.
- **Unfinished audio:** `~/Library/Application Support/MeetingRecorder/sessions` holds recordings in
  progress or interrupted ones; `failed-sessions` next to it holds raw tracks that could not be
  encoded: 16-bit little-endian
  mono PCM at 48 kHz, readable with
  `ffmpeg -f s16le -ar 48000 -ac 1 -i mic.pcm mic.wav`.

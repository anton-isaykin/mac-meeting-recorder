# MeetingRecorder

A small macOS menu bar app that records every call automatically.

As soon as any app starts using the microphone (Zoom, Slack huddles, Telegram, Google Meet in
a browser, FaceTime, …), MeetingRecorder records two channels — your microphone and the
system audio (everyone else) — until the call app lets go of the microphone. Each call
becomes one stereo `.m4a` file plus a `.json` file with details, ready for transcription.

Everything stays on this Mac. Nothing is uploaded anywhere.

> Recording people without their consent is illegal in some places. Check the rules that apply to your calls.

## Requirements

- macOS 14.4 or later (built and tested on macOS 26, Apple Silicon)
- Xcode or the Xcode Command Line Tools (Swift 5.10+)
- A code-signing identity (see [Signing](#signing))

## Install

```bash
make install
```

This builds the app, signs it, copies it to `~/Applications/MeetingRecorder.app`, registers
it as a login agent and starts it. On the first start macOS asks for three permissions —
allow all of them:

| Permission | Why |
|---|---|
| Microphone | records your voice |
| System Audio Recording Only | records the other participants (no Screen Recording permission needed) |
| Notifications | "Recording started / saved" banners (optional) |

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
  up to 5 minutes while the silence lasts). Each restart is listed in the recording's `events`.
- **End of a call.** When the call app releases the microphone, the app waits 60 seconds
  (some apps release the mic for a moment). If the mic comes back, the same recording goes
  on. Some apps (e.g. Slack huddles) release the microphone while you are muted: as long as the
  call app keeps playing audio, the call counts as ongoing and the 60 seconds start only after
  it stops. Browsers are the exception (one browser process plays every tab), so for calls in a
  browser only the microphone counts. The file is trimmed to 5 seconds after the call ended.
- **Short recordings.** Calls shorter than 30 seconds are deleted automatically (Telegram
  voice messages, mic checks). Recordings you start by hand, and calls you end with
  **Stop and Save Recording**, are always kept.
- **Crash safety.** While recording, each channel is written as raw PCM to
  `~/CallRecordings/.inprogress/<id>/`, forced to disk every 5 seconds. That format stays readable after a crash or power loss. When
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
    2026-12-07 14-30 Zoom.m4a
    2026-12-07 14-30 Zoom.json
```

- `.m4a`: AAC, 48 kHz, stereo, 96 kbps (about 45 MB per hour).
  **Left channel = your microphone, right channel = system audio (the other participants).**
  The two channels are aligned in time.
- `.json`: app, all apps that used the mic, start and end time, duration, microphone
  devices, and a timeline of events (device switches, mic released, and so on).

### Transcribing with ElevenLabs

The stereo layout works for both ElevenLabs Speech-to-Text modes:

- **1:1 calls:** send the file with `use_multi_channel=true` (and `diarize=false`). Each channel is
  transcribed separately: channel 0 is you, channel 1 is the other person. Note: each channel
  is billed for the full duration, so this costs 2×.
- **Group calls:** send the same file without multichannel and with `diarize=true`. ElevenLabs
  mixes it down and separates all speakers itself (1× cost). Multichannel mode cannot do this,
  because it treats the whole right channel as a single speaker.

```bash
curl -s https://api.elevenlabs.io/v1/speech-to-text \
  -H "xi-api-key: $ELEVENLABS_API_KEY" \
  -F model_id=scribe_v1 \
  -F diarize=true \
  -F file=@"$HOME/CallRecordings/2026-12/2026-12-07 14-30 Zoom.m4a"
```

To split the channels yourself: `ffmpeg -i call.m4a -map_channel 0.0.0 me.wav -map_channel 0.0.1 them.wav`.

**Echo:** if you use laptop speakers instead of headphones, your microphone also picks up the
other participants. The left channel then contains their voices too, so prefer the diarize mode for such calls.

## Menu

The icon is a small cassette:

- outline — waiting for a call
- solid red — recording
- solid orange — the call seems to be over; the recording is saved unless it resumes
- crossed out — auto-recording paused
- with a **!** badge — something needs attention (a permission, an error)

If you cannot see it, see [Troubleshooting](#troubleshooting).

From the menu you can stop and save, discard, discard and always ignore the current app,
start a recording by hand, pause auto-recording (1 h, 3 h, until tomorrow 06:00), open the
recordings folder, see which apps use the microphone and why they do or do not count, check
permissions, and open the settings file.

## Settings

`~/Library/Application Support/MeetingRecorder/config.json` is created on first launch.
Changes are picked up within a few seconds; missing keys fall back to defaults.

| Key | Default | Meaning |
|---|---|---|
| `recordingsFolder` | `~/CallRecordings` | where recordings go |
| `minimumCallSeconds` | `30` | shorter calls are deleted |
| `micReleaseGraceSeconds` | `60` | how long to wait after the mic is released |
| `tailAfterMicReleaseSeconds` | `5` | audio kept after the mic was released |
| `ignoredBundleIDs` | Spokenly, ChatGPT, Claude, Raycast, OBS, Voice Memos, QuickTime, Photo Booth, Siri, terminals | apps that never trigger a recording (prefix match) |
| `alwaysRecordBundleIDs` | FaceTime / `avconferenced` | background processes that do count as calls |
| `browserBundleIDs` | Chrome, Safari, Firefox, Arc, Edge, Brave, Opera, Vivaldi, Chromium | apps whose playing audio does not keep a call going after the mic is released |
| `aacBitRate` | `96000` | bit rate of the output file |
| `notifications` | `true` | start / saved banners |
| `minimumFreeDiskGB` | `2` | do not start below this free space |

To find an app's bundle ID: `osascript -e 'id of app "Zoom"'`, or look at
**Microphone Activity** in the menu while the app uses the mic. You can also run `make diagnose`.

## Commands

| Command | What it does |
|---|---|
| `make build` | compile and sign `build/MeetingRecorder.app` |
| `make install` | build, install to `~/Applications`, (re)start the login agent |
| `make status` | login agent state and PID |
| `make logs` | follow `~/Library/Logs/MeetingRecorder/MeetingRecorder.log` |
| `make diagnose` | which processes use the mic, and the verdict for each |
| `make record-start` / `make record-stop` | start / stop a recording from the terminal |
| `make restart` | restart the agent |
| `make uninstall` | remove the login agent and the app (recordings and settings stay) |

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
- **The app is not running:** run `make status`. Opening `~/Applications/MeetingRecorder.app`
  re-registers and starts the agent.
- **Logs:** `~/Library/Logs/MeetingRecorder/MeetingRecorder.log`, or Console.app with subsystem
  `dev.local.MeetingRecorder`.
- **Unfinished audio:** `~/CallRecordings/.inprogress` holds recordings in progress or interrupted
  ones. `~/CallRecordings/.failed` holds raw tracks that could not be encoded: 16-bit little-endian
  mono PCM at 48 kHz, readable with
  `ffmpeg -f s16le -ar 48000 -ac 1 -i mic.pcm mic.wav`.

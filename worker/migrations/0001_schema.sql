-- The whole schema. It starts from nothing: whatever an earlier version of the worker kept is dropped.
DROP TABLE IF EXISTS recording_speakers;
DROP TABLE IF EXISTS voices;
DROP TABLE IF EXISTS person_aliases;
DROP TABLE IF EXISTS utterances;
DROP TABLE IF EXISTS recordings;
DROP TABLE IF EXISTS people;

-- People heard in calls. Ids are "<kind>_<Unix seconds in base62><4 random characters>" (src/ids.ts).
CREATE TABLE people (
  id TEXT PRIMARY KEY,             -- per_...
  name TEXT,                       -- NULL until known
  name_key TEXT,                   -- lowercased name, for matching
  name_source TEXT,                -- 'user' (set by hand) or 'library' (the speaker library's name)
  is_me INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX people_single_me ON people (is_me) WHERE is_me = 1;
CREATE INDEX people_name_key ON people (name_key);

-- One call. Its files are in R2 under recordings/<id>/: audio, levels.json (loudness of both channels,
-- from the app) and transcript.json (every word with its voice and timings: what was said is kept
-- there and nowhere else).
CREATE TABLE recordings (
  id TEXT PRIMARY KEY,             -- rec_..., carries when the call started
  source_id TEXT UNIQUE,           -- the macOS app's id for it: uploading it again replaces the recording. NULL: uploaded in the browser
  started_at TEXT NOT NULL,        -- UTC, "2026-12-07T21:34:52Z"
  utc_offset_minutes INTEGER NOT NULL,  -- the clock where the call was recorded, ahead of UTC: 60 = 22:34 there
  duration_seconds REAL,
  app TEXT,                        -- "Zoom"
  title TEXT,                      -- the call's name, "Weekly sync"
  title_edited INTEGER NOT NULL DEFAULT 0,  -- renamed by hand: an upload of the same call keeps the title
  status TEXT NOT NULL,            -- 'uploaded', 'transcribing', 'transcribed', 'failed'
  error TEXT,
  language TEXT,
  transcription_cost_usd REAL,     -- what ElevenLabs charged for it, summed over repeated transcriptions; NULL: unknown
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX recordings_started ON recordings (started_at);

-- The voices ElevenLabs found in one recording, and who they are.
CREATE TABLE recording_speakers (
  recording_id TEXT NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
  label TEXT NOT NULL,             -- the voice in the transcript: speaker_N, or the library profile ElevenLabs recognized
  voice_id TEXT,                   -- its profile in the speaker library (recognized, or registered from this recording); NULL: none
  person_id TEXT REFERENCES people (id) ON DELETE SET NULL,
  match TEXT NOT NULL,             -- 'library', 'enrolled', 'me', 'manual', 'unknown', 'minor', 'skipped'
  mic_share REAL,                  -- share of this voice's speech that was on the microphone channel
  words INTEGER NOT NULL,
  seconds REAL NOT NULL,
  PRIMARY KEY (recording_id, label)
);
CREATE INDEX recording_speakers_person ON recording_speakers (person_id);
CREATE INDEX recording_speakers_voice ON recording_speakers (voice_id);

-- Voice profiles in the ElevenLabs speaker library, and whose voice each is. A person can have
-- several. The sample a profile was registered from is in R2 as voices/<id>.aac.
CREATE TABLE voices (
  id TEXT PRIMARY KEY,             -- the ElevenLabs speaker_id (voi_... when registered here)
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  recording_id TEXT,               -- where the sample was cut from; NULL: registered on the ElevenLabs website
  sample_seconds REAL
);
CREATE INDEX voices_person ON voices (person_id);

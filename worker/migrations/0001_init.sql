-- People heard in calls. Every voice in a transcribed call is linked to a person,
-- which can be renamed or merged with another person.
CREATE TABLE people (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,                       -- NULL until known
  name_key TEXT,                   -- lowercased name, for matching
  name_source TEXT,                -- 'user' (set by hand) or 'inferred' (heard in a call)
  is_me INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE UNIQUE INDEX people_single_me ON people (is_me) WHERE is_me = 1;
CREATE INDEX people_name_key ON people (name_key);

-- Other names a person was called by in calls (kept when a person is renamed or merged),
-- so the next call that mentions the same name links to the same person.
CREATE TABLE person_aliases (
  person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  alias_key TEXT NOT NULL,
  PRIMARY KEY (person_id, alias_key)
);
CREATE INDEX person_aliases_key ON person_aliases (alias_key);

CREATE TABLE recordings (
  id TEXT PRIMARY KEY,             -- the app's session id
  file TEXT,
  app TEXT,
  started_at TEXT,
  duration_seconds REAL,
  audio_bytes INTEGER,
  status TEXT NOT NULL,            -- 'uploaded', 'transcribing', 'transcribed', 'failed'
  error TEXT,
  language TEXT,
  transcription_id TEXT,
  metadata TEXT,                   -- the app's JSON sidecar
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- The voices ElevenLabs found in one recording (speaker_0, speaker_1, ...) and who they are.
CREATE TABLE recording_speakers (
  recording_id TEXT NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  person_id INTEGER REFERENCES people (id) ON DELETE SET NULL,
  inferred_name TEXT,
  match TEXT NOT NULL,             -- 'me', 'name', 'new', 'manual', 'minor'
  mic_share REAL,                  -- share of this voice's speech that was on the microphone channel
  words INTEGER NOT NULL,
  seconds REAL NOT NULL,
  PRIMARY KEY (recording_id, label)
);
CREATE INDEX recording_speakers_person ON recording_speakers (person_id);

-- The dialogue: consecutive words of one voice form an utterance.
CREATE TABLE utterances (
  recording_id TEXT NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  label TEXT NOT NULL,
  start_seconds REAL NOT NULL,
  end_seconds REAL NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (recording_id, seq)
);

-- Ids become "<kind>_<Unix seconds in base62><4 random base62 characters>", e.g. "rec_VJ8sF902md"
-- (see src/ids.ts): recordings "rec_", people "per_", voice profiles registered from now on "voi_".
-- A recording keeps the app's id as source_id: the app uploads by it, and the files in R2 are named
-- after it. Voice profile ids stay as they are: they are the speaker ids in the ElevenLabs library.
PRAGMA defer_foreign_keys = true;

CREATE TABLE id_map (kind TEXT NOT NULL, old TEXT NOT NULL, new TEXT NOT NULL, PRIMARY KEY (kind, old));

INSERT INTO id_map (kind, old, new)
WITH RECURSIVE digits (kind, old, n, s) AS (
  SELECT kind, old, ts, '' FROM (
    SELECT 'rec' AS kind, id AS old, CAST(strftime('%s', COALESCE(started_at, created_at)) AS INTEGER) AS ts FROM recordings
    UNION ALL
    SELECT 'per', CAST(id AS TEXT), CAST(strftime('%s', created_at) AS INTEGER) FROM people
  )
  UNION ALL
  SELECT kind, old, n / 62, substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', n % 62 + 1, 1) || s
  FROM digits WHERE n > 0
)
SELECT kind, old, kind || '_' || substr('000000' || s, -6)
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', abs(random() % 62) + 1, 1)
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', abs(random() % 62) + 1, 1)
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', abs(random() % 62) + 1, 1)
  || substr('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', abs(random() % 62) + 1, 1)
FROM digits WHERE n = 0;

-- The old tables move aside, so the new ones are created under their final names and the foreign
-- keys of the copied rows are checked against the copied parents.
ALTER TABLE recording_speakers RENAME TO recording_speakers_old;
ALTER TABLE voices RENAME TO voices_old;
ALTER TABLE person_aliases RENAME TO person_aliases_old;
ALTER TABLE recordings RENAME TO recordings_old;
ALTER TABLE people RENAME TO people_old;

CREATE TABLE people (
  id TEXT PRIMARY KEY,             -- per_...
  name TEXT,                       -- NULL until known
  name_key TEXT,                   -- lowercased name, for matching
  name_source TEXT,                -- 'user' (set by hand) or 'library' (the speaker library's name)
  is_me INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
INSERT INTO people (id, name, name_key, name_source, is_me, created_at)
SELECT m.new, p.name, p.name_key, p.name_source, p.is_me, p.created_at
FROM people_old p JOIN id_map m ON m.kind = 'per' AND m.old = CAST(p.id AS TEXT);

CREATE TABLE person_aliases (
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  alias_key TEXT NOT NULL,
  PRIMARY KEY (person_id, alias_key)
);
INSERT INTO person_aliases (person_id, alias_key)
SELECT m.new, a.alias_key FROM person_aliases_old a JOIN id_map m ON m.kind = 'per' AND m.old = CAST(a.person_id AS TEXT);

CREATE TABLE recordings (
  id TEXT PRIMARY KEY,             -- rec_...
  source_id TEXT NOT NULL UNIQUE,  -- the app's id for the recording; names its files in R2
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
  transcript TEXT,                 -- the dialogue as text, one "Name: words" line per turn
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
INSERT INTO recordings (id, source_id, file, app, started_at, duration_seconds, audio_bytes, status, error, language,
                            transcription_id, metadata, transcript, created_at, updated_at)
SELECT m.new, r.id, r.file, r.app, r.started_at, r.duration_seconds, r.audio_bytes, r.status, r.error, r.language,
       r.transcription_id, r.metadata, r.transcript, r.created_at, r.updated_at
FROM recordings_old r JOIN id_map m ON m.kind = 'rec' AND m.old = r.id;

CREATE TABLE recording_speakers (
  recording_id TEXT NOT NULL REFERENCES recordings (id) ON DELETE CASCADE,
  label TEXT NOT NULL,             -- ElevenLabs' label: speaker_N, or a library speaker id
  person_id TEXT REFERENCES people (id) ON DELETE SET NULL,
  match TEXT NOT NULL,             -- 'library', 'enrolled', 'me', 'manual', 'unknown', 'minor'
  mic_share REAL,                  -- share of this voice's speech that was on the microphone channel
  words INTEGER NOT NULL,
  seconds REAL NOT NULL,
  PRIMARY KEY (recording_id, label)
);
INSERT INTO recording_speakers (recording_id, label, person_id, match, mic_share, words, seconds)
SELECT r.new, s.label, p.new, s.match, s.mic_share, s.words, s.seconds
FROM recording_speakers_old s
JOIN id_map r ON r.kind = 'rec' AND r.old = s.recording_id
LEFT JOIN id_map p ON p.kind = 'per' AND p.old = CAST(s.person_id AS TEXT);

CREATE TABLE voices (
  id TEXT PRIMARY KEY,             -- the ElevenLabs speaker_id (voi_... when registered here)
  person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  recording_id TEXT,               -- where the sample was cut from; NULL: registered on the ElevenLabs website
  label TEXT,                      -- the voice's label in that recording before it was registered
  sample_seconds REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
INSERT INTO voices (id, person_id, recording_id, label, sample_seconds, created_at)
SELECT v.id, p.new, r.new, v.label, v.sample_seconds, v.created_at
FROM voices_old v
JOIN id_map p ON p.kind = 'per' AND p.old = CAST(v.person_id AS TEXT)
LEFT JOIN id_map r ON r.kind = 'rec' AND r.old = v.recording_id;

DROP TABLE recording_speakers_old;
DROP TABLE voices_old;
DROP TABLE person_aliases_old;
DROP TABLE recordings_old;
DROP TABLE people_old;
DROP TABLE id_map;

CREATE UNIQUE INDEX people_single_me ON people (is_me) WHERE is_me = 1;
CREATE INDEX people_name_key ON people (name_key);
CREATE INDEX person_aliases_key ON person_aliases (alias_key);
CREATE INDEX recording_speakers_person ON recording_speakers (person_id);
CREATE INDEX voices_person ON voices (person_id);

-- Voices are now identified by the ElevenLabs speaker library instead of names guessed from the
-- conversation, and the dialogue is kept as one text instead of one row per utterance.

-- The whole dialogue as text ("[mm:ss] Name: words", one line per turn), with the current names.
-- Written again whenever a voice is assigned or a person renamed or merged.
ALTER TABLE recordings ADD COLUMN transcript TEXT;
DROP TABLE utterances;

-- Voice profiles in the ElevenLabs speaker library. A transcript labels a recognized voice with
-- the profile id, so this table says whose voice it is. A person can have several profiles: every
-- time a voice is named by hand, a new sample is registered.
CREATE TABLE voices (
  id TEXT PRIMARY KEY,             -- the ElevenLabs speaker_id
  person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
  recording_id TEXT,               -- where the sample was cut from; NULL: registered on the ElevenLabs website
  label TEXT,                      -- the voice's label in that recording before it was registered
  sample_seconds REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX voices_person ON voices (person_id);

-- Names are no longer guessed from the conversation.
ALTER TABLE recording_speakers DROP COLUMN inferred_name;

-- Old names of people were kept as aliases while voices were named from the conversation, so that
-- the next call that used the same name found the same person. Voices are now recognized by the
-- speaker library, and a person is picked by id, so an old name no longer means anyone.
DROP INDEX IF EXISTS person_aliases_key;
DROP TABLE person_aliases;

-- The name of the call ("Weekly sync"): read by the app from the call app's window, typed into the
-- upload form, or edited in the interface. A title edited by hand is kept when the app uploads the
-- same recording again.
ALTER TABLE recordings ADD COLUMN title TEXT;
ALTER TABLE recordings ADD COLUMN title_edited INTEGER NOT NULL DEFAULT 0;
UPDATE recordings SET title = json_extract(metadata, '$.title') WHERE json_extract(metadata, '$.title') IS NOT NULL;

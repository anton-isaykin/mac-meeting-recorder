-- Call start times are kept in UTC ("2026-12-07T21:34:52Z") instead of the recording laptop's
-- local time with an offset, so recordings made in different zones sort correctly. SQLite applies
-- the "+01:00" suffix when it converts. A recording without one takes it from its sidecar.
UPDATE recordings
SET started_at = strftime('%Y-%m-%dT%H:%M:%SZ', COALESCE(started_at, json_extract(metadata, '$.started_at')))
WHERE COALESCE(started_at, json_extract(metadata, '$.started_at')) IS NOT NULL
  AND strftime('%Y-%m-%dT%H:%M:%SZ', COALESCE(started_at, json_extract(metadata, '$.started_at'))) IS NOT NULL;

-- Up to three users chosen to collect a sample in the field
-- (comma-separated names, like assigned_to). Empty = any collector or analyst.
ALTER TABLE samples ADD COLUMN assigned_collectors TEXT DEFAULT '';

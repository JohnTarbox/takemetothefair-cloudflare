-- OPE-1893 — the recurring schedule an organizer stated, in their own words
-- ("Sundays June 14 – September 27, plus Thursdays July 2 – August 27").
--
-- Kept as text on purpose: a year-less weekly pattern is a rule, not a date
-- range, and resolving it into dated rows is how wrong dates get invented
-- (F-14). `recurrence_rule` is the machine RRULE and stays separate.
--
-- NULL on every existing row; nothing is backfilled. No-op on an empty
-- database: a nullable column, no default.
ALTER TABLE events ADD COLUMN schedule_text TEXT;

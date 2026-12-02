-- Timed Scheduled Date support: a Master Tasks entry with a Scheduled Date that carries a time is treated as a
-- calendar-like event (shown in the day's schedule, never "overdue"). Times are Qatar-local HH:MM.
ALTER TABLE task_cache ADD COLUMN scheduled_time TEXT;
ALTER TABLE task_cache ADD COLUMN scheduled_end TEXT;

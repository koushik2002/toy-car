-- Event times (client decision, 27 Dec 2026): the super admin sets when an event starts and
-- ends. At the start it goes live by itself; at the end it closes by itself and every piece not
-- sold goes back on the website. The calendar days follow the times, in India.
ALTER TABLE events
  ADD COLUMN starts_at timestamptz,
  ADD COLUMN ends_at timestamptz,
  ADD COLUMN auto_closed boolean NOT NULL DEFAULT false;
UPDATE events SET
  starts_at = starts_on::timestamp AT TIME ZONE 'Asia/Kolkata',
  ends_at = (ends_on + 1)::timestamp AT TIME ZONE 'Asia/Kolkata' - interval '1 minute';
ALTER TABLE events
  ALTER COLUMN starts_at SET NOT NULL,
  ALTER COLUMN ends_at SET NOT NULL,
  ADD CONSTRAINT events_times_order CHECK (ends_at > starts_at);
CREATE INDEX events_clock_idx ON events(ends_at) WHERE status <> 'closed';

-- Rows written with days only run from the start of the first day to the end of the last.
CREATE FUNCTION events_days_from_times() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.starts_at IS NULL THEN
    NEW.starts_at := NEW.starts_on::timestamp AT TIME ZONE 'Asia/Kolkata';
  END IF;
  IF NEW.ends_at IS NULL THEN
    NEW.ends_at := (NEW.ends_on + 1)::timestamp AT TIME ZONE 'Asia/Kolkata' - interval '1 minute';
  END IF;
  NEW.starts_on := (NEW.starts_at AT TIME ZONE 'Asia/Kolkata')::date;
  NEW.ends_on := (NEW.ends_at AT TIME ZONE 'Asia/Kolkata')::date;
  RETURN NEW;
END $$;
CREATE TRIGGER events_days_from_times BEFORE INSERT OR UPDATE OF starts_at, ends_at ON events
  FOR EACH ROW EXECUTE FUNCTION events_days_from_times();

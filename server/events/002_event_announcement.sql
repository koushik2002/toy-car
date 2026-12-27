-- What shoppers see on the event days is built from a template the super admin fills in:
-- the stall, a map link for directions, opening hours and an offer at the stall. The free note
-- (home_message) stays optional.
ALTER TABLE events
  ADD COLUMN stall text NOT NULL DEFAULT '' CHECK (char_length(stall) <= 80),
  -- Only https links, so the "Get directions" button can never run a script.
  ADD COLUMN map_url text NOT NULL DEFAULT '' CHECK (map_url = '' OR (map_url ~ '^https://' AND char_length(map_url) <= 500)),
  ADD COLUMN timings text NOT NULL DEFAULT '' CHECK (char_length(timings) <= 80),
  ADD COLUMN highlight text NOT NULL DEFAULT '' CHECK (char_length(highlight) <= 200);

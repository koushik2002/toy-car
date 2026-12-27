-- Events (exhibitions, fairs, pop-up stalls). Store stock stays in catalogue_products.available
-- (shared by the website and the shop counter). Taking an item to an event moves it from the
-- store into event_stock, so it can no longer be bought online; bringing it back returns it.
CREATE TABLE events (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  venue text NOT NULL DEFAULT '' CHECK (char_length(venue) <= 200),
  starts_on date NOT NULL,
  ends_on date NOT NULL CHECK (ends_on >= starts_on),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'live', 'closed')),
  -- Shown to shoppers on the home page during the event days when switched on.
  home_message text NOT NULL DEFAULT '' CHECK (char_length(home_message) <= 300),
  show_message boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid REFERENCES identity_users(id),
  closed_at timestamptz
);
CREATE INDEX events_dates_idx ON events(starts_on, ends_on) WHERE status <> 'closed';

CREATE TABLE event_stock (
  event_id uuid NOT NULL REFERENCES events(id),
  product_id uuid NOT NULL REFERENCES catalogue_products(id),
  quantity integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  PRIMARY KEY (event_id, product_id)
);
CREATE INDEX event_stock_product_idx ON event_stock(product_id) WHERE quantity > 0;

-- A numbered unit at an event belongs to that event until it is sold or brought back.
ALTER TABLE inventory_units ADD COLUMN event_id uuid REFERENCES events(id);
CREATE INDEX inventory_units_event_idx ON inventory_units(event_id) WHERE event_id IS NOT NULL;

-- Every change of event stock, append-only: taken out, brought back, sold, written off.
CREATE TABLE event_movements (
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES events(id),
  product_id uuid NOT NULL REFERENCES catalogue_products(id),
  unit_id uuid REFERENCES inventory_units(id),
  kind text NOT NULL CHECK (kind IN ('out', 'back', 'sold', 'written_off')),
  quantity integer NOT NULL CHECK (quantity > 0),
  reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 500),
  invoice_id uuid REFERENCES billing_invoices(id),
  source_key text NOT NULL UNIQUE,
  actor_id uuid REFERENCES identity_users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX event_movements_event_idx ON event_movements(event_id, created_at DESC);
CREATE TRIGGER event_movement_immutable BEFORE UPDATE OR DELETE ON event_movements
  FOR EACH ROW EXECUTE FUNCTION inventory_protect_movement();

ALTER TABLE billing_invoices ADD COLUMN event_id uuid REFERENCES events(id);

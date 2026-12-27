-- Payments that could not be matched automatically (late, mismatched, or for a closed order) are
-- listed for staff. Resolving one is a separate record; the payment event itself never changes.
CREATE TABLE commerce_payment_review_resolutions (
  event_key char(64) PRIMARY KEY REFERENCES commerce_payment_events(body_sha256),
  note text NOT NULL CHECK (char_length(note) BETWEEN 3 AND 500),
  resolved_by uuid NOT NULL REFERENCES identity_users(id),
  resolved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER commerce_payment_review_resolution_immutable
  BEFORE UPDATE OR DELETE ON commerce_payment_review_resolutions
  FOR EACH ROW EXECUTE FUNCTION commerce_protect_financial_entry();
CREATE INDEX commerce_payment_events_review_idx
  ON commerce_payment_events(received_at DESC) WHERE outcome='requires_review';

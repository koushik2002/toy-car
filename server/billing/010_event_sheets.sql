-- Events become spreadsheet-style: nothing is mandatory except what is technically needed.
ALTER TABLE billing_events ALTER COLUMN name DROP NOT NULL;
ALTER TABLE billing_events ALTER COLUMN event_date DROP NOT NULL;
ALTER TABLE billing_events DROP CONSTRAINT IF EXISTS billing_events_name_check;
ALTER TABLE billing_events ADD CONSTRAINT billing_events_name_check
  CHECK (name IS NULL OR length(name) BETWEEN 1 AND 120);
ALTER TABLE billing_event_expenses ALTER COLUMN description DROP NOT NULL;
ALTER TABLE billing_event_expenses DROP CONSTRAINT IF EXISTS billing_event_expenses_description_check;
ALTER TABLE billing_event_expenses ADD CONSTRAINT billing_event_expenses_description_check
  CHECK (description IS NULL OR length(description) BETWEEN 1 AND 200);
ALTER TABLE billing_event_cash_adjustments ALTER COLUMN reason DROP NOT NULL;
ALTER TABLE billing_event_cash_adjustments DROP CONSTRAINT IF EXISTS billing_event_cash_adjustments_reason_check;
ALTER TABLE billing_event_cash_adjustments ADD CONSTRAINT billing_event_cash_adjustments_reason_check
  CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500);

-- Owner-defined columns: values per row, definitions per sheet.
ALTER TABLE billing_events ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE billing_event_stock ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE billing_event_expenses ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE billing_event_sheet_settings (
  scope text PRIMARY KEY CHECK (scope IN ('events','stock','expenses')),
  settings jsonb NOT NULL DEFAULT '{"columns":[],"hidden":[]}'::jsonb
);
INSERT INTO billing_event_sheet_settings(scope) VALUES ('events'),('stock'),('expenses');

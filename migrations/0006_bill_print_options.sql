-- Each settings version carries its own presentation options. Issued invoices
-- already store a snapshot, so no existing invoice needs to be rewritten.
ALTER TABLE billing_settings ADD COLUMN print_options TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(print_options) AND json_type(print_options) = 'object');

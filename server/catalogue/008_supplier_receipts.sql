CREATE TABLE catalogue_supplier_receipts (
  id uuid PRIMARY KEY,
  file_sha256 text NOT NULL UNIQUE CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  received_by uuid NOT NULL REFERENCES identity_users(id),
  received_at timestamptz NOT NULL DEFAULT now()
);

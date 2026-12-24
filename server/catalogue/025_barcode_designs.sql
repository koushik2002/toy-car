-- One custom barcode label design per printer size, shared by every staff member.
CREATE TABLE catalogue_barcode_designs (
  size_id text PRIMARY KEY CHECK (size_id IN ('t50x25','t38x25','a4-65','a4-24')),
  design jsonb NOT NULL,
  updated_by uuid REFERENCES identity_users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

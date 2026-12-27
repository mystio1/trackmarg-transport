-- Admin-managed catalog of GST rate presets per tenant group.
CREATE TABLE IF NOT EXISTS "TaxRate" (
  "id"         TEXT NOT NULL,
  "groupId"    TEXT NOT NULL,
  "name"       TEXT NOT NULL,
  "percent"    DECIMAL(5, 2) NOT NULL DEFAULT 0,
  "isActive"   BOOLEAN NOT NULL DEFAULT true,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TaxRate_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "TaxRate_groupId_name_key" ON "TaxRate"("groupId", "name");
CREATE INDEX IF NOT EXISTS "TaxRate_groupId_isActive_idx" ON "TaxRate"("groupId", "isActive");

ALTER TABLE "TaxRate"
  ADD CONSTRAINT "TaxRate_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

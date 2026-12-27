-- Add bill-theme columns to Branding. 'original' preserves the pre-theme printable layout
-- for every existing business until they pick a theme.
ALTER TABLE "Branding"
  ADD COLUMN IF NOT EXISTS "billThemeId"    TEXT NOT NULL DEFAULT 'original',
  ADD COLUMN IF NOT EXISTS "billThemeColor" TEXT NOT NULL DEFAULT '#1f4e8c';

-- Soft-delete flag for Group. Nullable: NULL = active, non-NULL = deleted at that time.
ALTER TABLE "Group" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "Group_deletedAt_idx" ON "Group"("deletedAt");

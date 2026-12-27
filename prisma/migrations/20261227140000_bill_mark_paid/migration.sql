-- Admin-flipped "paid" flag on Bill. Null = outstanding; non-null = marked paid at that time
-- by that user. Does not change the bill's own received/netPayable math.
ALTER TABLE "Bill" ADD COLUMN IF NOT EXISTS "markedPaidAt" TIMESTAMP(3);
ALTER TABLE "Bill" ADD COLUMN IF NOT EXISTS "markedPaidBy" TEXT;
CREATE INDEX IF NOT EXISTS "Bill_groupId_markedPaidAt_idx" ON "Bill"("groupId", "markedPaidAt");

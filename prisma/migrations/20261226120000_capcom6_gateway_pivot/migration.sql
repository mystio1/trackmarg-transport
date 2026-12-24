-- Pivot from the custom poll-based Android sender to the capcom6/android-sms-gateway
-- flow (REST API on the phone + webhooks back). All changes are additive; existing
-- rows (SENT / FAILED ReminderLog entries, legacy device* fields on ReminderSettings)
-- are preserved and continue to work.

-- 1. ReminderGatewayMode enum (local | cloud | private).
CREATE TYPE "ReminderGatewayMode" AS ENUM ('local', 'cloud', 'private');

-- 2. Extend ReminderStatus with QUEUED and DELIVERED (SENT / FAILED stay as-is).
ALTER TYPE "ReminderStatus" ADD VALUE IF NOT EXISTS 'QUEUED';
ALTER TYPE "ReminderStatus" ADD VALUE IF NOT EXISTS 'DELIVERED';

-- 3. Extend SystemEventSource with GATEWAY / SCHEDULER / WEBHOOK.
ALTER TYPE "SystemEventSource" ADD VALUE IF NOT EXISTS 'GATEWAY';
ALTER TYPE "SystemEventSource" ADD VALUE IF NOT EXISTS 'SCHEDULER';
ALTER TYPE "SystemEventSource" ADD VALUE IF NOT EXISTS 'WEBHOOK';

-- 4. ReminderSettings: gateway + health columns.
ALTER TABLE "ReminderSettings"
  ADD COLUMN IF NOT EXISTS "shopName"             TEXT,
  ADD COLUMN IF NOT EXISTS "gatewayMode"          "ReminderGatewayMode",
  ADD COLUMN IF NOT EXISTS "gatewayBaseUrl"       TEXT,
  ADD COLUMN IF NOT EXISTS "gatewayUsername"      TEXT,
  ADD COLUMN IF NOT EXISTS "gatewayPasswordEnc"   TEXT,
  ADD COLUMN IF NOT EXISTS "gatewaySimNumber"     INTEGER,
  ADD COLUMN IF NOT EXISTS "webhookSecret"        TEXT,
  ADD COLUMN IF NOT EXISTS "encryptionPassphrase" TEXT,
  ADD COLUMN IF NOT EXISTS "lastOkAt"             TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lastError"            TEXT,
  ADD COLUMN IF NOT EXISTS "lastErrorAt"          TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deviceInfo"           TEXT;

-- 5. ReminderLog: gateway message id, attempts, updatedAt.
ALTER TABLE "ReminderLog"
  ADD COLUMN IF NOT EXISTS "gatewayMessageId" TEXT,
  ADD COLUMN IF NOT EXISTS "attempts"         INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "updatedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS "ReminderLog_gatewayMessageId_idx" ON "ReminderLog"("gatewayMessageId");
CREATE INDEX IF NOT EXISTS "ReminderLog_status_idx"           ON "ReminderLog"("status");

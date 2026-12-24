-- Reminders: OkCredit-style SMS payment reminders sent from the admin's own Android phone.
-- Scheduling, device heartbeat, activity logs. See backend/src/services/reminders.ts.

-- Enums --
CREATE TYPE "ReminderStatus"    AS ENUM ('SENT', 'FAILED');
CREATE TYPE "SystemEventLevel"  AS ENUM ('INFO', 'WARN', 'ERROR');
CREATE TYPE "SystemEventSource" AS ENUM ('DEVICE', 'SYSTEM', 'ADMIN');

-- Per-customer scheduler fields --
ALTER TABLE "Customer"
  ADD COLUMN "reminderEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "intervalDays"    INTEGER,
  ADD COLUMN "optedOut"        BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "lastRemindedAt"  TIMESTAMP(3),
  ADD COLUMN "nextRemindedAt"  TIMESTAMP(3),
  ADD COLUMN "claimedUntil"    TIMESTAMP(3);

CREATE INDEX "Customer_groupId_nextRemindedAt_idx"
  ON "Customer" ("groupId", "nextRemindedAt");

-- Per-group reminder settings. One row per Group (1:1) — createOrGet in the repository.
CREATE TABLE "ReminderSettings" (
  "id"                   TEXT        NOT NULL,
  "groupId"              TEXT        NOT NULL,
  "remindersEnabled"     BOOLEAN     NOT NULL DEFAULT true,
  "defaultIntervalDays"  INTEGER     NOT NULL DEFAULT 7,
  "windowStartMinutes"   INTEGER     NOT NULL DEFAULT 540,   -- 09:00 IST
  "windowEndMinutes"     INTEGER     NOT NULL DEFAULT 1200,  -- 20:00 IST
  "maxPerRun"            INTEGER     NOT NULL DEFAULT 25,
  "messageTemplate"      TEXT        NOT NULL DEFAULT 'Namaste {name}, Rs {amount} is pending at {shop}. Please pay at the earliest. - {shop}',
  "deviceName"           TEXT,
  "deviceSim"            TEXT,
  "deviceAppVersion"     TEXT,
  "deviceLastSeenAt"     TIMESTAMP(3),
  "deviceError"          TEXT,
  "lastRunAt"            TIMESTAMP(3),
  "lastRunSummary"       TEXT,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"            TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ReminderSettings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReminderSettings_groupId_key" ON "ReminderSettings" ("groupId");
ALTER TABLE "ReminderSettings"
  ADD CONSTRAINT "ReminderSettings_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "Group" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Per-SMS attempt audit trail --
CREATE TABLE "ReminderLog" (
  "id"         TEXT             NOT NULL,
  "groupId"    TEXT             NOT NULL,
  "customerId" TEXT,
  "toPhone"    TEXT             NOT NULL,
  "sender"     TEXT             NOT NULL DEFAULT '',
  "message"    TEXT             NOT NULL,
  "status"     "ReminderStatus" NOT NULL,
  "error"      TEXT,
  "createdAt"  TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReminderLog_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ReminderLog_groupId_createdAt_idx" ON "ReminderLog" ("groupId", "createdAt");
CREATE INDEX "ReminderLog_customerId_idx"        ON "ReminderLog" ("customerId");
ALTER TABLE "ReminderLog"
  ADD CONSTRAINT "ReminderLog_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "Group" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Freeform event stream (device transitions + admin toggles) merged into the Activity feed --
CREATE TABLE "SystemEvent" (
  "id"        TEXT                NOT NULL,
  "groupId"   TEXT                NOT NULL,
  "level"     "SystemEventLevel"  NOT NULL,
  "source"    "SystemEventSource" NOT NULL,
  "message"   TEXT                NOT NULL,
  "createdAt" TIMESTAMP(3)        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SystemEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SystemEvent_groupId_createdAt_idx" ON "SystemEvent" ("groupId", "createdAt");
CREATE INDEX "SystemEvent_groupId_level_idx"     ON "SystemEvent" ("groupId", "level");
ALTER TABLE "SystemEvent"
  ADD CONSTRAINT "SystemEvent_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "Group" ("id") ON DELETE CASCADE ON UPDATE CASCADE;

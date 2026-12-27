-- Cross-tenant support-console password lockout state. Singleton row.
CREATE TABLE IF NOT EXISTS "SupportLockState" (
  "id"             TEXT NOT NULL DEFAULT 'singleton',
  "failedAttempts" INTEGER NOT NULL DEFAULT 0,
  "firstFailedAt"  TIMESTAMP(3),
  "lockedUntil"    TIMESTAMP(3),
  "updatedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupportLockState_pkey" PRIMARY KEY ("id")
);

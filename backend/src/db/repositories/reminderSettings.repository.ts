import type { ReminderSettings } from '@prisma/client';
import { prisma, type DbClient } from '../prisma.js';

// First-read creates the row with defaults — matches how Branding is lazily seeded. Keeps the
// schema simple (no "every group must have this row at signup" invariant to maintain).
export async function findOrCreateByGroup(groupId: string, client: DbClient = prisma): Promise<ReminderSettings> {
  const existing = await client.reminderSettings.findUnique({ where: { groupId } });
  if (existing) return existing;
  return client.reminderSettings.create({ data: { groupId } });
}

export function findByGroup(groupId: string, client: DbClient = prisma): Promise<ReminderSettings | null> {
  return client.reminderSettings.findUnique({ where: { groupId } });
}

// Partial update of the admin-owned fields. Server-side the PUT /reminders/settings route is the
// single caller — it validates each field itself and passes the already-sanitised patch here.
export async function updateByGroup(
  groupId: string,
  patch: {
    remindersEnabled?: boolean;
    defaultIntervalDays?: number;
    windowStartMinutes?: number;
    windowEndMinutes?: number;
    maxPerRun?: number;
    messageTemplate?: string;
  },
  client: DbClient = prisma,
): Promise<ReminderSettings> {
  await findOrCreateByGroup(groupId, client); // guarantees the row exists
  return client.reminderSettings.update({ where: { groupId }, data: patch });
}

// Owned by the device heartbeat — the admin never sees or edits these directly. Nullable error
// field (clear it by passing `null`, not by omitting it, so "I had an error and now I don't"
// is distinguishable from "I didn't say anything about errors").
export async function recordHeartbeat(
  groupId: string,
  patch: {
    deviceName?: string | null;
    deviceSim?: string | null;
    deviceAppVersion?: string | null;
    deviceError?: string | null;
    deviceLastSeenAt: Date;
    lastRunAt?: Date | null;
    lastRunSummary?: string | null;
  },
  client: DbClient = prisma,
): Promise<ReminderSettings> {
  await findOrCreateByGroup(groupId, client);
  return client.reminderSettings.update({ where: { groupId }, data: patch });
}

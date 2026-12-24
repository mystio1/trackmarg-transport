import type { ReminderLog, ReminderStatus } from '@prisma/client';
import { prisma, type DbClient } from '../prisma.js';

export function create(
  data: {
    groupId: string;
    customerId: string | null;
    toPhone: string;
    sender: string;
    message: string;
    status: ReminderStatus;
    gatewayMessageId?: string | null;
    attempts?: number;
    error: string | null;
  },
  client: DbClient = prisma,
): Promise<ReminderLog> {
  return client.reminderLog.create({ data });
}

// Terminal-state helper so the poll/webhook paths don't repeat boilerplate. Flipping to a
// terminal status is permanent — markTerminal is the only path that sets DELIVERED, and FAILED
// only moves back to QUEUED if a manual retry does it (not a feature yet).
export function markTerminal(
  id: string,
  status: 'DELIVERED' | 'FAILED',
  error: string | null,
  client: DbClient = prisma,
): Promise<ReminderLog> {
  return client.reminderLog.update({ where: { id }, data: { status, error } });
}

export function update(
  id: string,
  data: Partial<{ status: ReminderStatus; attempts: number; error: string | null }>,
  client: DbClient = prisma,
): Promise<ReminderLog> {
  return client.reminderLog.update({ where: { id }, data });
}

// Recent attempts for one group, newest first. Used by the Activity feed and by its "Recent
// errors" subtable (filtered by status=FAILED).
export function listRecent(
  groupId: string,
  options: { limit?: number; onlyFailed?: boolean } = {},
  client: DbClient = prisma,
): Promise<ReminderLog[]> {
  const take = Math.min(Math.max(options.limit ?? 50, 1), 200);
  return client.reminderLog.findMany({
    where: { groupId, ...(options.onlyFailed ? { status: 'FAILED' } : {}) },
    orderBy: { createdAt: 'desc' },
    take,
  });
}

// Today-so-far counts (IST calendar day) for the Activity tab's stat cards. We cut the day in
// UTC using an IST-adjusted "start of day" so a 10 PM IST send still counts toward today's
// number even though it's post-midnight UTC.
export function countsForToday(
  groupId: string,
  istDayStartUtc: Date,
  client: DbClient = prisma,
): Promise<{ sent: number; failed: number }> {
  return Promise.all([
    client.reminderLog.count({ where: { groupId, status: 'SENT',   createdAt: { gte: istDayStartUtc } } }),
    client.reminderLog.count({ where: { groupId, status: 'FAILED', createdAt: { gte: istDayStartUtc } } }),
  ]).then(([sent, failed]) => ({ sent, failed }));
}

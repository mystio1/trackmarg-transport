import type { SystemEvent, SystemEventLevel, SystemEventSource } from '@prisma/client';
import { prisma, type DbClient } from '../prisma.js';

export function create(
  data: { groupId: string; level: SystemEventLevel; source: SystemEventSource; message: string },
  client: DbClient = prisma,
): Promise<SystemEvent> {
  return client.systemEvent.create({ data });
}

export function listRecent(
  groupId: string,
  options: { limit?: number } = {},
  client: DbClient = prisma,
): Promise<SystemEvent[]> {
  const take = Math.min(Math.max(options.limit ?? 50, 1), 200);
  return client.systemEvent.findMany({
    where: { groupId },
    orderBy: { createdAt: 'desc' },
    take,
  });
}

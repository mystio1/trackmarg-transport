import type { TaxRate } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { prisma, type DbClient } from '../prisma.js';

export function listByGroup(groupId: string, client: DbClient = prisma): Promise<TaxRate[]> {
  return client.taxRate.findMany({
    where: { groupId },
    orderBy: [{ isActive: 'desc' }, { percent: 'asc' }, { name: 'asc' }],
  });
}

export function findByIdAndGroup(id: string, groupId: string, client: DbClient = prisma): Promise<TaxRate | null> {
  return client.taxRate.findFirst({ where: { id, groupId } });
}

export async function create(
  groupId: string,
  data: { name: string; percent: number; isActive?: boolean },
  client: DbClient = prisma,
): Promise<TaxRate | 'duplicate'> {
  try {
    return await client.taxRate.create({
      data: {
        groupId,
        name: data.name,
        percent: new Prisma.Decimal(data.percent),
        isActive: data.isActive ?? true,
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return 'duplicate';
    throw err;
  }
}

export async function update(
  id: string,
  groupId: string,
  patch: { name?: string; percent?: number; isActive?: boolean },
  client: DbClient = prisma,
): Promise<TaxRate | null | 'duplicate'> {
  const existing = await client.taxRate.findFirst({ where: { id, groupId } });
  if (!existing) return null;
  try {
    return await client.taxRate.update({
      where: { id },
      data: {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.percent !== undefined ? { percent: new Prisma.Decimal(patch.percent) } : {}),
        ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
      },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return 'duplicate';
    throw err;
  }
}

export async function remove(id: string, groupId: string, client: DbClient = prisma): Promise<boolean> {
  const { count } = await client.taxRate.deleteMany({ where: { id, groupId } });
  return count > 0;
}

const DEFAULT_SEEDS: Array<{ name: string; percent: number }> = [
  { name: 'Exempt', percent: 0 },
  { name: 'GST 5%', percent: 5 },
  { name: 'GST 12%', percent: 12 },
  { name: 'GST 18%', percent: 18 },
  { name: 'GST 28%', percent: 28 },
];

export async function ensureDefaults(groupId: string, client: DbClient = prisma): Promise<void> {
  const existing = await client.taxRate.count({ where: { groupId } });
  if (existing > 0) return;
  await client.taxRate.createMany({
    data: DEFAULT_SEEDS.map(s => ({ groupId, name: s.name, percent: new Prisma.Decimal(s.percent) })),
    skipDuplicates: true,
  });
}

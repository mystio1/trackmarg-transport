import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import * as taxRatesRepo from '../db/repositories/taxRates.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { serializeTaxRate } from '../services/serializers.js';
import { toNumber } from '../services/util.js';
import { broadcast } from '../services/sse.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError } from '../middleware/errorHandler.js';

export const taxRatesRouter = Router();

// Admin-managed catalog of GST rate presets per tenant group. Drives the dropdown on GST bill
// forms. On first read, seeds defaults (Exempt, GST 5/12/18/28%) so every group starts useful.

function parsePercent(value: unknown): number {
  const n = toNumber(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, 'Percent must be between 0 and 100');
  return Math.round(n * 100) / 100;
}

function parseName(value: unknown): string {
  const name = String(value || '').trim();
  if (!name) throw new HttpError(400, 'Name is required');
  if (name.length > 50) throw new HttpError(400, 'Name is too long');
  return name;
}

taxRatesRouter.get('/', async (req, res, next) => {
  try {
    await taxRatesRepo.ensureDefaults(req.auth!.groupId);
    const rows = await taxRatesRepo.listByGroup(req.auth!.groupId);
    res.status(200).json({ taxRates: rows.map(serializeTaxRate) });
  } catch (err) { next(err); }
});

taxRatesRouter.post('/', requireRole('admin'), async (req, res, next) => {
  try {
    const name = parseName(req.body?.name);
    const percent = parsePercent(req.body?.percent);
    const isActive = req.body?.isActive === undefined ? true : Boolean(req.body.isActive);
    const result = await taxRatesRepo.create(req.auth!.groupId, { name, percent, isActive });
    if (result === 'duplicate') throw new HttpError(409, 'A tax with this name already exists');
    await auditLogsRepo.create(prisma, req.auth!.user, req.auth!.groupId, 'taxRate.create', result.id, { name, percent });
    const serialized = serializeTaxRate(result);
    broadcast(req.auth!.groupId, 'data-changed', { type: 'taxRate.create', taxRate: serialized });
    res.status(201).json({ taxRate: serialized });
  } catch (err) { next(err); }
});

taxRatesRouter.patch('/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const patch: { name?: string; percent?: number; isActive?: boolean } = {};
    if (Object.prototype.hasOwnProperty.call(body, 'name')) patch.name = parseName(body.name);
    if (Object.prototype.hasOwnProperty.call(body, 'percent')) patch.percent = parsePercent(body.percent);
    if (Object.prototype.hasOwnProperty.call(body, 'isActive')) patch.isActive = Boolean(body.isActive);
    if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
    const result = await taxRatesRepo.update(String(req.params.id), req.auth!.groupId, patch);
    if (result === null) throw new HttpError(404, 'Tax rate not found');
    if (result === 'duplicate') throw new HttpError(409, 'A tax with this name already exists');
    await auditLogsRepo.create(prisma, req.auth!.user, req.auth!.groupId, 'taxRate.edit', result.id, patch);
    const serialized = serializeTaxRate(result);
    broadcast(req.auth!.groupId, 'data-changed', { type: 'taxRate.edit', taxRate: serialized });
    res.status(200).json({ taxRate: serialized });
  } catch (err) { next(err); }
});

taxRatesRouter.delete('/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const existed = await taxRatesRepo.remove(id, req.auth!.groupId);
    if (!existed) throw new HttpError(404, 'Tax rate not found');
    await auditLogsRepo.create(prisma, req.auth!.user, req.auth!.groupId, 'taxRate.delete', id);
    broadcast(req.auth!.groupId, 'data-changed', { type: 'taxRate.delete', taxRateId: id });
    res.status(200).json({ ok: true });
  } catch (err) { next(err); }
});

import crypto from 'node:crypto';
import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import * as groupsRepo from '../db/repositories/groups.repository.js';
import * as usersRepo from '../db/repositories/users.repository.js';
import * as sessionsRepo from '../db/repositories/sessions.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { issueSession } from '../services/authSession.js';
import { broadcast } from '../services/sse.js';
import { createSupportToken, verifySupportToken } from '../services/supportTokens.js';
import { hashPassword } from '../services/passwords.js';
import { serializeUser, serializeGroup } from '../services/serializers.js';
import { normalizeGroupCode } from '../services/util.js';
import { config } from '../env.js';
import { rateLimiter } from '../middleware/rateLimit.js';
import { HttpError } from '../middleware/errorHandler.js';
import { trySupportPassword, supportLockedMessage } from '../services/supportLock.js';
import type { Request } from 'express';

export const supportRouter = Router();

// Master password for the cross-tenant /support console (see frontend's SupportConsole.tsx) —
// lets us look up any client business by its group code and open its admin account directly,
// for remote troubleshooting. Not reachable from anywhere in the normal client-facing UI, and
// disabled entirely (every route here 404s) unless SUPPORT_ACCESS_PASSWORD is configured.
const supportLoginLimiter = rateLimiter(5, 15 * 60 * 1000, 'Too many attempts. Please wait 15 minutes and try again.');

function hasValidSupportToken(req: Request): boolean {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return Boolean(token) && verifySupportToken(token, config.sessionSecret);
}

supportRouter.post('/login', supportLoginLimiter, async (req, res, next) => {
  try {
    if (!config.supportPassword) throw new HttpError(404, 'Not found');
    const password = String(req.body?.password || '');

    // Constant-time compare so response timing can't leak how many characters matched.
    const isCorrect = () => {
      const provided = Buffer.from(password.padEnd(config.supportPassword.length, '\0'));
      const expected = Buffer.from(config.supportPassword.padEnd(password.length, '\0'));
      return password.length === config.supportPassword.length && crypto.timingSafeEqual(provided, expected);
    };

    // Global lockout after 3 wrong tries — the password is one shared secret, so an IP-scoped
    // limiter alone isn't enough. See services/supportLock.ts for the full reasoning.
    const result = await trySupportPassword(isCorrect);
    if (result.outcome === 'locked') {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      throw new HttpError(423, supportLockedMessage(result.retryAfterSec));
    }
    if (result.outcome === 'wrong') {
      throw new HttpError(401, `Incorrect password. ${result.triesLeft} ${result.triesLeft === 1 ? 'try' : 'tries'} left before lockout.`);
    }

    res.status(200).json({ token: createSupportToken(config.sessionSecret) });
  } catch (err) { next(err); }
});

supportRouter.get('/groups', async (req, res, next) => {
  try {
    if (!hasValidSupportToken(req)) throw new HttpError(401, 'Support session expired — log in again');
    // `?filter=active` (default) | `deleted` | `all` — Active lets support find a live business
    // fast without scrolling past archived ones; Deleted shows what can be restored.
    const filter = String(req.query.filter || 'active');
    const where =
      filter === 'deleted' ? { deletedAt: { not: null } } :
      filter === 'all' ? {} :
      { deletedAt: null };
    const groups = await prisma.group.findMany({ where, orderBy: { name: 'asc' } });
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const summaries = await Promise.all(groups.map(async (group) => {
      const [adminCount, driverCount, customerCount, tripCount, billsToday] = await Promise.all([
        prisma.user.count({ where: { groupId: group.id, role: 'admin', active: true } }),
        prisma.user.count({ where: { groupId: group.id, role: 'driver', active: true } }),
        prisma.customer.count({ where: { groupId: group.id } }),
        prisma.trip.count({ where: { groupId: group.id } }),
        auditLogsRepo.countSinceByActions(prisma, group.id, auditLogsRepo.BILL_GENERATION_ACTIONS, startOfToday),
      ]);
      return {
        code: group.code, name: group.name, createdAt: group.createdAt.toISOString(),
        adminCount, driverCount, customerCount, tripCount, frozen: group.frozen,
        maxDrivers: group.maxDrivers, maxAdmins: group.maxAdmins, maxBillsPerDay: group.maxBillsPerDay,
        billsToday,
        deletedAt: group.deletedAt ? group.deletedAt.toISOString() : null,
      };
    }));
    res.status(200).json({ groups: summaries });
  } catch (err) { next(err); }
});

// Soft-delete / restore a business. Deleted groups keep every row intact and can be restored
// from the Deleted tab; while deleted, login is refused for the same reason frozen groups are
// blocked (see routes/auth.routes.ts), and every open device is kicked via the SSE channel.
supportRouter.post('/set-deleted', async (req, res, next) => {
  try {
    if (!hasValidSupportToken(req)) throw new HttpError(401, 'Support session expired — log in again');
    const groupCode = normalizeGroupCode(req.body?.groupCode);
    const deleted = Boolean(req.body?.deleted);
    const group = await groupsRepo.findByCode(groupCode);
    if (!group) throw new HttpError(404, 'No business found with that code');

    const updated = await prisma.group.update({
      where: { id: group.id },
      data: { deletedAt: deleted ? new Date() : null },
    });

    const adminUser = await usersRepo.findFirstActiveAdminByGroup(group.id);
    if (adminUser) {
      await auditLogsRepo.create(prisma, adminUser, group.id, deleted ? 'support.delete' : 'support.restore', group.id);
    }

    // Same SSE event drivers/admins already handle as "you're out" so a deleted group doesn't
    // sit indefinitely on an already-open page.
    if (deleted) broadcast(group.id, 'account-frozen', {});
    else broadcast(group.id, 'account-unfrozen', {});

    res.status(200).json({
      group: {
        ...serializeGroup(updated),
        deletedAt: updated.deletedAt ? updated.deletedAt.toISOString() : null,
      },
    });
  } catch (err) { next(err); }
});

supportRouter.post('/impersonate', async (req, res, next) => {
  try {
    if (!hasValidSupportToken(req)) throw new HttpError(401, 'Support session expired — log in again');
    const groupCode = normalizeGroupCode(req.body?.groupCode);
    const group = await groupsRepo.findByCode(groupCode);
    if (!group) throw new HttpError(404, 'No business found with that code');
    const adminUser = await usersRepo.findFirstActiveAdminByGroup(group.id);
    if (!adminUser) throw new HttpError(404, 'This business has no active admin account to access');

    // Real session, same as a normal login — the rest of the app needs no special-casing to
    // work once support is "in" as this admin. Logged so there's always a trace of when and
    // which business support accessed.
    const token = await issueSession(
      { id: adminUser.id, groupId: adminUser.groupId, role: adminUser.role },
      prisma,
      { userAgent: req.headers['user-agent'], ip: req.ip },
    );
    await auditLogsRepo.create(prisma, adminUser, group.id, 'support.impersonate', adminUser.id);
    res.status(200).json({ token, user: serializeUser(adminUser, group.code), group: serializeGroup(group) });
  } catch (err) { next(err); }
});

// Locks/unlocks a business from support — instantly pushed (via the same SSE channel normal
// data-changes use) to every admin/driver device currently open on that group code, and enforced
// server-side too (see middleware/auth.ts's blockIfFrozen) so it can't be bypassed by a stale
// frontend. A fresh login is also refused while frozen (see routes/auth.routes.ts).
supportRouter.post('/set-frozen', async (req, res, next) => {
  try {
    if (!hasValidSupportToken(req)) throw new HttpError(401, 'Support session expired — log in again');
    const groupCode = normalizeGroupCode(req.body?.groupCode);
    const frozen = Boolean(req.body?.frozen);
    const group = await groupsRepo.findByCode(groupCode);
    if (!group) throw new HttpError(404, 'No business found with that code');

    const updated = await groupsRepo.setFrozen(group.id, frozen);

    // Best-effort audit trail attributed to the business's own admin (mirrors /impersonate) —
    // a business with no active admin left can still be frozen/unfrozen, it just won't have an
    // audit entry to attribute the action to.
    const adminUser = await usersRepo.findFirstActiveAdminByGroup(group.id);
    if (adminUser) {
      await auditLogsRepo.create(prisma, adminUser, group.id, frozen ? 'support.freeze' : 'support.unfreeze', group.id);
    }

    // Keyed by groupId, matching how every device's /api/events connection subscribes (see
    // routes/events.routes.ts) — every OTHER broadcast() call in this codebase already uses
    // groupId for the same reason; group.code would silently reach zero connected clients.
    broadcast(group.id, frozen ? 'account-frozen' : 'account-unfrozen', {});
    res.status(200).json({ group: serializeGroup(updated) });
  } catch (err) { next(err); }
});

// A number of 0 or less is nonsensical for a "how many can there be" cap (nobody could ever
// sign up or bill anything), so it's rejected rather than silently treated as unlimited or as
// zero — both of which a support operator fat-fingering the field would find surprising.
function parseLimit(value: unknown, label: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${label} must be a positive whole number, or left blank for unlimited`);
  return n;
}

// Support-set usage caps for a business — max active drivers, max active admins, and max bills
// generated per calendar day. `null`/blank means unlimited. Enforced server-side at driver/admin
// signup (routes/auth.routes.ts) and bill creation (routes/bills.routes.ts) respectively.
supportRouter.post('/set-limits', async (req, res, next) => {
  try {
    if (!hasValidSupportToken(req)) throw new HttpError(401, 'Support session expired — log in again');
    const groupCode = normalizeGroupCode(req.body?.groupCode);
    const group = await groupsRepo.findByCode(groupCode);
    if (!group) throw new HttpError(404, 'No business found with that code');

    const maxDrivers = parseLimit(req.body?.maxDrivers, 'Max drivers');
    const maxAdmins = parseLimit(req.body?.maxAdmins, 'Max admins');
    const maxBillsPerDay = parseLimit(req.body?.maxBillsPerDay, 'Max bills per day');

    const updated = await groupsRepo.setLimits(group.id, { maxDrivers, maxAdmins, maxBillsPerDay });

    const adminUser = await usersRepo.findFirstActiveAdminByGroup(group.id);
    if (adminUser) {
      await auditLogsRepo.create(prisma, adminUser, group.id, 'support.setLimits', group.id, {
        maxDrivers, maxAdmins, maxBillsPerDay,
      });
    }

    res.status(200).json({
      group: { ...serializeGroup(updated), maxDrivers: updated.maxDrivers, maxAdmins: updated.maxAdmins, maxBillsPerDay: updated.maxBillsPerDay },
    });
  } catch (err) { next(err); }
});

// Resets the password for every active admin of a business. Used when the admin has lost access
// to their account (forgotten password, no email/phone to receive an OTP) — support sets a
// temporary password they can log in with and change afterwards. Every existing session for each
// reset admin is revoked in the same transaction so an older token can't continue working.
supportRouter.post('/reset-admin-password', async (req, res, next) => {
  try {
    if (!hasValidSupportToken(req)) throw new HttpError(401, 'Support session expired — log in again');
    const groupCode = normalizeGroupCode(req.body?.groupCode);
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 6) throw new HttpError(400, 'Password must be at least 6 characters');

    const group = await groupsRepo.findByCode(groupCode);
    if (!group) throw new HttpError(404, 'No business found with that code');

    // Target every active admin on the group — a business can legitimately have more than one
    // (seats permitting), and support resetting "the admin password" should apply to all of them
    // so the operator doesn't have to guess which one the user remembers. If there are zero
    // active admins, surface that rather than silently doing nothing.
    const admins = await prisma.user.findMany({
      where: { groupId: group.id, role: 'admin', active: true },
    });
    if (admins.length === 0) throw new HttpError(404, 'This business has no active admin account to reset');

    // Fresh hash per admin so two admins resharing one temporary password still have different
    // stored hashes (different random salts) — one compromised hash doesn't reveal the other.
    await prisma.$transaction(async (tx) => {
      for (const admin of admins) {
        await usersRepo.updatePasswordHash(admin.id, hashPassword(newPassword), tx);
        await sessionsRepo.revokeAllForUser(admin.id, tx);
        await auditLogsRepo.create(tx, admin, group.id, 'support.resetAdminPassword', admin.id);
      }
    });

    res.status(200).json({ ok: true, resetCount: admins.length });
  } catch (err) { next(err); }
});

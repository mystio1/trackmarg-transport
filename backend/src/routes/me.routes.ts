import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import * as usersRepo from '../db/repositories/users.repository.js';
import * as groupsRepo from '../db/repositories/groups.repository.js';
import * as sessionsRepo from '../db/repositories/sessions.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import { hashPassword, verifyPassword } from '../services/passwords.js';
import { serializeUser, serializeGroup } from '../services/serializers.js';
import { isValidEmail } from '../services/util.js';
import { HttpError } from '../middleware/errorHandler.js';

export const meRouter = Router();

meRouter.get('/', async (req, res, next) => {
  try {
    const group = await groupsRepo.findById(req.auth!.groupId);
    res.status(200).json({
      user: serializeUser(req.auth!.user, req.auth!.groupCode),
      group: group ? serializeGroup(group) : null,
    });
  } catch (err) { next(err); }
});

// Lets an admin set/update the recovery email used by "Forgot password?" on the login screen.
meRouter.patch('/', async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (email && !isValidEmail(email)) throw new HttpError(400, 'Enter a valid email address');
    const user = await usersRepo.updateEmail(req.auth!.user.id, email);
    res.status(200).json({ user: serializeUser(user, req.auth!.groupCode) });
  } catch (err) { next(err); }
});

// Self-service password change for the currently-logged-in user — admin or driver. Requires the
// current password so that a stolen session token on an unlocked device can't change the password
// out from under the real owner. On success, every OTHER session for this user is revoked so a
// compromised token on another device stops working, while this call's own session stays live
// (the caller shouldn't be signed out of the same tab they just used to change their password).
// Mounted under /me so it stays reachable alongside GET /me — but a frozen group is still refused
// here, since once support has frozen a tenant the account owner shouldn't be rotating credentials.
meRouter.post('/change-password', async (req, res, next) => {
  try {
    if (req.auth!.groupFrozen) {
      throw new HttpError(423, 'This account has been frozen by our support console. Your data is safe — contact support for recovery.', 'ACCOUNT_FROZEN');
    }
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (!currentPassword) throw new HttpError(400, 'Enter your current password');
    if (newPassword.length < 6) throw new HttpError(400, 'New password must be at least 6 characters');
    if (newPassword === currentPassword) throw new HttpError(400, 'New password must be different from your current password');

    const user = req.auth!.user;
    if (!verifyPassword(currentPassword, user.passwordHash)) {
      throw new HttpError(400, 'Current password is incorrect');
    }

    // Revoke every session (same pattern as /auth/reset-password) — a stolen token on another
    // device stops working immediately. The caller's own tab will be signed out too; the frontend
    // catches the next 401 and bounces to the login screen.
    await prisma.$transaction(async (tx) => {
      await usersRepo.updatePasswordHash(user.id, hashPassword(newPassword), tx);
      await auditLogsRepo.create(tx, user, user.groupId, 'user.password.change', user.id);
      await sessionsRepo.revokeAllForUser(user.id, tx);
    });
    res.status(200).json({ ok: true });
  } catch (err) { next(err); }
});

// Cross-tenant support-console password lockout.
//
// One shared password opens every business on the platform, so three wrong tries lock the
// WHOLE console (not just the caller's IP, which an attacker can change) for one hour, and
// SUPPORT_OWNER_EMAIL is notified if configured.
//
// State lives in SupportLockState (singleton row) so it is persisted across restarts and
// shared by every server instance. While locked the password is not looked at: even the
// right one is refused, so a lock never tells a guesser that they found it. Tries made
// while locked neither extend the lock nor send another e-mail.
//
// Note: this is intentionally a lighter-weight port than excavator's RateLimitBucket-backed
// design, since trackmarg's support console is single-process and the full advisory-lock
// transaction dance would need its own buckets table and isn't justified at this scale.

import { prisma } from '../db/prisma.js';
import { sendMail, isMailConfigured } from './mailer.js';
import { config } from '../env.js';

export const SUPPORT_MAX_TRIES = 3;
export const SUPPORT_LOCK_MS = 60 * 60 * 1000;
const FAILURE_MEMORY_MS = 24 * 60 * 60 * 1000;
const SINGLETON_ID = 'singleton';

export type SupportLoginResult =
  | { outcome: 'ok' }
  | { outcome: 'wrong'; triesLeft: number }
  | { outcome: 'locked'; retryAfterSec: number; lockedUntil: Date; justLocked: boolean };

async function readState() {
  return prisma.supportLockState.upsert({
    where: { id: SINGLETON_ID },
    create: { id: SINGLETON_ID },
    update: {},
  });
}

function isFailureStale(firstFailedAt: Date | null, now: number): boolean {
  return firstFailedAt === null || now - firstFailedAt.getTime() > FAILURE_MEMORY_MS;
}

export async function trySupportPassword(isCorrect: () => boolean): Promise<SupportLoginResult> {
  const now = Date.now();
  const state = await readState();

  if (state.lockedUntil && state.lockedUntil.getTime() > now) {
    const retryAfterSec = Math.max(1, Math.ceil((state.lockedUntil.getTime() - now) / 1000));
    return { outcome: 'locked', retryAfterSec, lockedUntil: state.lockedUntil, justLocked: false };
  }

  if (isCorrect()) {
    await prisma.supportLockState.update({
      where: { id: SINGLETON_ID },
      data: { failedAttempts: 0, firstFailedAt: null, lockedUntil: null },
    });
    return { outcome: 'ok' };
  }

  const resetWindow = isFailureStale(state.firstFailedAt, now);
  const nextCount = (resetWindow ? 0 : state.failedAttempts) + 1;

  if (nextCount >= SUPPORT_MAX_TRIES) {
    const lockedUntil = new Date(now + SUPPORT_LOCK_MS);
    await prisma.supportLockState.update({
      where: { id: SINGLETON_ID },
      data: { failedAttempts: nextCount, firstFailedAt: new Date(now), lockedUntil },
    });
    await notifyOwnerAsync(lockedUntil);
    return { outcome: 'locked', retryAfterSec: SUPPORT_LOCK_MS / 1000, lockedUntil, justLocked: true };
  }

  await prisma.supportLockState.update({
    where: { id: SINGLETON_ID },
    data: {
      failedAttempts: nextCount,
      firstFailedAt: resetWindow ? new Date(now) : state.firstFailedAt,
      lockedUntil: null,
    },
  });
  return { outcome: 'wrong', triesLeft: SUPPORT_MAX_TRIES - nextCount };
}

async function notifyOwnerAsync(lockedUntil: Date): Promise<void> {
  if (!config.supportOwnerEmail || !isMailConfigured()) {
    console.warn('[supportLock] locked after 3 wrong passwords (no owner email configured)');
    return;
  }
  try {
    await sendMail({
      to: config.supportOwnerEmail,
      subject: 'TrackMarg support console locked',
      text: [
        'The cross-tenant /support console has been locked after 3 wrong password attempts.',
        '',
        `It will unlock automatically at ${lockedUntil.toISOString()}.`,
        '',
        'If this was not you, the shared SUPPORT_ACCESS_PASSWORD may be compromised — rotate it.',
      ].join('\n'),
      fromName: 'TrackMarg Support',
    });
  } catch (err) {
    console.error('[supportLock] failed to send lock notice:', err);
  }
}

export function supportLockedMessage(retryAfterSec: number): string {
  const minutes = Math.ceil(retryAfterSec / 60);
  return `The support console is locked after 3 wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

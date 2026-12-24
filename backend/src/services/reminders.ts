// The reminder scheduler. Single source of truth for every "when does the next SMS go out?"
// rule in the spec. Every mutation path that could change a customer's outstanding balance
// must call scheduleOnBalanceChange(tx, customerId, groupId) inside its own transaction — the
// hooks live at the end of each repository's write functions, see trips.repository.ts /
// bills.repository.ts / customers.repository.ts.
import type { Customer, ReminderSettings } from '@prisma/client';
import { prisma, type DbClient } from '../db/prisma.js';
import * as settingsRepo from '../db/repositories/reminderSettings.repository.js';
import * as logsRepo from '../db/repositories/reminderLogs.repository.js';
import { normalizeIndianPhone } from './reminderPhone.js';
import { renderTemplate } from './reminderTemplate.js';
import { isInWindow, minutesUntilWindowOpens } from './istTime.js';
import { toNumber } from './util.js';

// Claim lock: once a claim is handed out it holds for this long, so a failing device (crashed,
// phone out of range before posting a result) doesn't block the customer forever. 15 min matches
// the spec and gives plenty of headroom over the Android WorkManager's 15 min poll.
const CLAIM_HOLD_MINUTES = 15;

// Failed-send retry delay — enough to not hammer the SMS gateway (a saturated SIM burst cools
// down in about 20-30 min under Android's 30-msg/30-s limit).
const FAIL_RETRY_MINUTES = 60;

// How long before a device is considered offline. Mirrors the spec's PHONE_OFFLINE threshold.
export const PHONE_OFFLINE_THRESHOLD_MS = 35 * 60 * 1000;

// Computes the customer's outstanding amount. Balance in this app isn't a scalar column — it's
// derived from unpaid trips, unpaid bills, and the customer's prepaid advanceBalance. Floored at
// zero: an overpaid customer (advance > owed) doesn't need SMS reminders.
//
// NOTE: when a trip has been billed, its amount already contributes via the Bill row — summing
// both would double-count. We treat trips with a BillTripLine row as "already in a bill" and
// exclude them from the unpaid-trip sum.
export async function computeOutstanding(
  customerId: string,
  groupId: string,
  client: DbClient = prisma,
): Promise<number> {
  const [unpaidTrips, unpaidBills, customer] = await Promise.all([
    client.trip.findMany({
      where: {
        customerId, groupId, isPaid: false,
        // Rejected trips never became an obligation; excluded. Pending trips DO count — a driver
        // has delivered the material and the customer owes for it even if admin hasn't formally
        // approved the record yet.
        status: { not: 'rejected' },
        // A trip that's been rolled into a Bill is already represented by the bill's netPayable
        // below — summing both would double-count.
        billTripLines: { none: {} },
      },
      select: { amount: true, paidAmount: true },
    }),
    client.bill.findMany({
      where: { customerId, groupId, deleted: false },
      select: { netPayable: true, received: true },
    }),
    client.customer.findFirst({
      where: { id: customerId, groupId },
      select: { advanceBalance: true },
    }),
  ]);

  const tripsDue = unpaidTrips.reduce(
    (sum, t) => sum + Math.max(0, toNumber(t.amount) - toNumber(t.paidAmount)),
    0,
  );
  const billsDue = unpaidBills.reduce(
    (sum, b) => sum + Math.max(0, toNumber(b.netPayable) - toNumber(b.received)),
    0,
  );
  const advance = customer ? toNumber(customer.advanceBalance) : 0;
  return Math.max(0, tripsDue + billsDue - advance);
}

// Default scheduling delay for this customer, in ms.
function intervalMs(customer: Pick<Customer, 'intervalDays'>, settings: Pick<ReminderSettings, 'defaultIntervalDays'>): number {
  const days = customer.intervalDays ?? settings.defaultIntervalDays;
  return Math.max(1, days) * 24 * 60 * 60 * 1000;
}

// Called whenever a customer's balance might have changed. Rules:
//   - Balance -> 0: nextRemindedAt = NULL (reminders stop).
//   - Balance went from 0 to >0 (or we're seeding a customer that was never scheduled): schedule
//     the next reminder `interval` into the future.
//   - Balance stays positive: don't overwrite an already-scheduled nextRemindedAt (don't push it
//     back every time a trip is added), just make sure one exists.
export async function scheduleOnBalanceChange(
  tx: DbClient,
  customerId: string,
  groupId: string,
): Promise<void> {
  const customer = await tx.customer.findFirst({
    where: { id: customerId, groupId },
    select: {
      id: true, intervalDays: true, lastRemindedAt: true, nextRemindedAt: true,
      reminderEnabled: true, optedOut: true,
    },
  });
  if (!customer) return;

  const outstanding = await computeOutstanding(customerId, groupId, tx);
  if (outstanding <= 0) {
    if (customer.nextRemindedAt) {
      await tx.customer.update({
        where: { id: customerId },
        data: { nextRemindedAt: null, claimedUntil: null },
      });
    }
    return;
  }

  // Already queued? Leave it alone so adding a second trip doesn't push the reminder back.
  if (customer.nextRemindedAt) return;

  const settings = await settingsRepo.findOrCreateByGroup(groupId, tx);
  const base = customer.lastRemindedAt ?? new Date();
  const next = new Date(base.getTime() + intervalMs(customer, settings));
  await tx.customer.update({
    where: { id: customerId },
    data: { nextRemindedAt: next, claimedUntil: null },
  });
}

// Admin edited the customer's interval (or reset it to use default). Spec: reschedule relative
// to (lastRemindedAt or now) + newInterval, and if that's already in the past the next run
// picks it up.
export async function rescheduleAfterIntervalChange(
  tx: DbClient,
  customerId: string,
  groupId: string,
): Promise<void> {
  const customer = await tx.customer.findFirst({
    where: { id: customerId, groupId },
    select: { id: true, intervalDays: true, lastRemindedAt: true },
  });
  if (!customer) return;
  const outstanding = await computeOutstanding(customerId, groupId, tx);
  if (outstanding <= 0) {
    await tx.customer.update({
      where: { id: customerId },
      data: { nextRemindedAt: null, claimedUntil: null },
    });
    return;
  }
  const settings = await settingsRepo.findOrCreateByGroup(groupId, tx);
  const base = customer.lastRemindedAt ?? new Date();
  const next = new Date(base.getTime() + intervalMs(customer, settings));
  await tx.customer.update({
    where: { id: customerId },
    data: { nextRemindedAt: next, claimedUntil: null },
  });
}

// Admin changed the group default_interval_days. Reschedule every customer whose intervalDays
// is NULL (they inherit the default) AND who's currently owing money. Keep lastRemindedAt as
// the anchor so we don't accidentally re-send right away.
export async function rescheduleAllInheritedDefaults(
  tx: DbClient,
  groupId: string,
): Promise<void> {
  const customers = await tx.customer.findMany({
    where: { groupId, intervalDays: null, reminderEnabled: true, optedOut: false },
    select: { id: true, lastRemindedAt: true },
  });
  const settings = await settingsRepo.findOrCreateByGroup(groupId, tx);
  const now = new Date();
  for (const c of customers) {
    const outstanding = await computeOutstanding(c.id, groupId, tx);
    if (outstanding <= 0) continue;
    const base = c.lastRemindedAt ?? now;
    const next = new Date(base.getTime() + settings.defaultIntervalDays * 24 * 60 * 60 * 1000);
    await tx.customer.update({ where: { id: c.id }, data: { nextRemindedAt: next, claimedUntil: null } });
  }
}

export interface DueItem {
  customerId: string;
  name: string;
  toPhone: string;
  amount: number;
  message: string;
}

// Called by the Android app via GET /reminders/due. Hands out at most `maxPerRun` customers
// whose nextRemindedAt is in the past and aren't currently claimed by another poll, stamps
// claimedUntil so a second overlapping poll won't re-hand-out the same rows, and returns the
// rendered message + normalised phone. Does NOT mark anything as sent — that's /result's job.
export async function claimDue(groupId: string): Promise<{
  settings: ReminderSettings;
  items: DueItem[];
  inWindow: boolean;
}> {
  const settings = await settingsRepo.findOrCreateByGroup(groupId);
  const inWindow = isInWindow(settings.windowStartMinutes, settings.windowEndMinutes);
  if (!settings.remindersEnabled || !inWindow) {
    return { settings, items: [], inWindow };
  }

  // Branding (for the {shop} placeholder). Fetched outside the transaction — it rarely changes
  // and isn't part of the claim's correctness.
  const [branding, group] = await Promise.all([
    prisma.branding.findUnique({ where: { groupId } }),
    prisma.group.findUnique({ where: { id: groupId }, select: { name: true } }),
  ]);
  const shopName = branding?.companyName || group?.name || '';

  // Claim inside a single transaction so another poll landing at the same instant can't pick
  // the same rows — the SELECT ... FOR UPDATE semantics come from Prisma's interactive tx.
  const now = new Date();
  const claimedUntil = new Date(now.getTime() + CLAIM_HOLD_MINUTES * 60 * 1000);
  const take = Math.max(1, settings.maxPerRun);

  const candidates = await prisma.$transaction(async (tx) => {
    const rows = await tx.customer.findMany({
      where: {
        groupId,
        reminderEnabled: true,
        optedOut: false,
        nextRemindedAt: { lte: now },
        OR: [{ claimedUntil: null }, { claimedUntil: { lt: now } }],
      },
      orderBy: { nextRemindedAt: 'asc' },
      take,
      select: { id: true, name: true, phone: true },
    });
    if (rows.length === 0) return [] as Array<{ id: string; name: string; phone: string }>;
    await tx.customer.updateMany({
      where: { id: { in: rows.map(r => r.id) } },
      data: { claimedUntil },
    });
    return rows;
  });

  // Build the DueItem list. computeOutstanding + normalisePhone + renderTemplate happen OUTSIDE
  // the claim transaction — the claim doesn't care about the latest-balance-to-the-paisa, just
  // "was it owing something when the row was queued?". A customer whose balance dropped to zero
  // between the schedule and now is left for /result to handle idempotently (send result SENT
  // just records the attempt).
  const items: DueItem[] = [];
  for (const row of candidates) {
    const toPhone = normalizeIndianPhone(row.phone);
    if (!toPhone) continue; // skip silently — the "no phone" case is visible on the Activity tab
    const amount = await computeOutstanding(row.id, groupId);
    if (amount <= 0) continue;
    let message: string;
    try {
      message = renderTemplate(settings.messageTemplate, { name: row.name, amount, shop: shopName });
    } catch {
      continue; // bad template — handled by the settings PUT guard; silent-skip here is defensive
    }
    items.push({ customerId: row.id, name: row.name, toPhone, amount, message });
  }
  return { settings, items, inWindow };
}

// Called by the Android app via POST /reminders/result for each send.
// SENT: reset lastRemindedAt, push nextRemindedAt forward by interval, clear claim.
// FAILED: push nextRemindedAt out 1h, clear claim (same customer retried on next run).
export async function applySendResult(
  groupId: string,
  input: {
    customerId: string;
    status: 'SENT' | 'FAILED';
    sender: string;
    message: string;
    error: string | null;
  },
): Promise<void> {
  const customer = await prisma.customer.findFirst({
    where: { id: input.customerId, groupId },
    select: { id: true, phone: true, intervalDays: true },
  });
  if (!customer) return; // nothing to update — log the attempt anyway below

  const now = new Date();
  const settings = await settingsRepo.findOrCreateByGroup(groupId);

  if (input.status === 'SENT') {
    const next = new Date(now.getTime() + intervalMs(customer, settings));
    await prisma.$transaction(async (tx) => {
      await tx.customer.update({
        where: { id: customer.id },
        data: { lastRemindedAt: now, nextRemindedAt: next, claimedUntil: null },
      });
      await logsRepo.create({
        groupId, customerId: customer.id,
        toPhone: normalizeIndianPhone(customer.phone) ?? customer.phone ?? '',
        sender: input.sender, message: input.message, status: 'SENT', error: null,
      }, tx);
    });
  } else {
    const retry = new Date(now.getTime() + FAIL_RETRY_MINUTES * 60 * 1000);
    await prisma.$transaction(async (tx) => {
      await tx.customer.update({
        where: { id: customer.id },
        data: { nextRemindedAt: retry, claimedUntil: null },
      });
      await logsRepo.create({
        groupId, customerId: customer.id,
        toPhone: normalizeIndianPhone(customer.phone) ?? customer.phone ?? '',
        sender: input.sender, message: input.message, status: 'FAILED', error: input.error,
      }, tx);
    });
  }
}

export type StatusCode = 'OFF' | 'NOT_CONFIGURED' | 'GATEWAY_DOWN' | 'GATEWAY_ERROR' | 'WAITING' | 'RUNNING';

// Spec-defined priority: OFF > NOT_CONFIGURED > GATEWAY_DOWN > GATEWAY_ERROR > WAITING > RUNNING.
// Health-job keeps settings.lastOkAt / lastError / lastErrorAt fresh; this is a pure function of
// those plus master switch + window.
export const GATEWAY_DOWN_THRESHOLD_MS = 15 * 60 * 1000;

export function computeStatus(settings: ReminderSettings, now: Date = new Date()): {
  code: StatusCode;
  message: string;
  nextCheckApproxMinutes: number;
} {
  if (!settings.remindersEnabled) {
    return { code: 'OFF', message: 'Master switch is OFF. No reminders are being sent.', nextCheckApproxMinutes: 0 };
  }
  if (!settings.gatewayMode || !settings.gatewayBaseUrl || !settings.gatewayUsername || !settings.gatewayPasswordEnc) {
    return { code: 'NOT_CONFIGURED', message: 'Gateway is not configured. Enter the Android SMS Gateway details in Settings.', nextCheckApproxMinutes: 0 };
  }
  const okMs = settings.lastOkAt ? now.getTime() - settings.lastOkAt.getTime() : Infinity;
  if (okMs > GATEWAY_DOWN_THRESHOLD_MS) {
    const human = Number.isFinite(okMs) ? `${Math.round(okMs / 60000)} min ago` : 'never';
    return { code: 'GATEWAY_DOWN', message: `Gateway hasn't responded OK since ${human}.`, nextCheckApproxMinutes: 0 };
  }
  // A lastError newer than lastOkAt means "something failed after the last OK" — surface it.
  if (settings.lastError && settings.lastErrorAt && (!settings.lastOkAt || settings.lastErrorAt > settings.lastOkAt)) {
    return { code: 'GATEWAY_ERROR', message: settings.lastError, nextCheckApproxMinutes: 0 };
  }
  const inWindow = isInWindow(settings.windowStartMinutes, settings.windowEndMinutes, now);
  if (!inWindow) {
    const mins = minutesUntilWindowOpens(settings.windowStartMinutes, settings.windowEndMinutes, now);
    return { code: 'WAITING', message: `Outside send window — next check in about ${mins} min.`, nextCheckApproxMinutes: mins };
  }
  // Send job runs every 5 min.
  return { code: 'RUNNING', message: 'Reminders are being sent on schedule.', nextCheckApproxMinutes: 5 };
}

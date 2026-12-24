import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { app, createTestAdmin, cleanupGroup } from './helpers.js';
import { prisma } from '../db/prisma.js';
import {
  claimDue, applySendResult, computeStatus, scheduleOnBalanceChange, computeOutstanding,
} from '../services/reminders.js';
import { isInWindow } from '../services/istTime.js';
import { formatIndianAmount, findUnknownPlaceholders } from '../services/reminderTemplate.js';
import { normalizeIndianPhone } from '../services/reminderPhone.js';

let admin: Awaited<ReturnType<typeof createTestAdmin>>;
let other: Awaited<ReturnType<typeof createTestAdmin>>;

beforeAll(async () => {
  admin = await createTestAdmin('RemBiz');
  other = await createTestAdmin('RemBiz2');
});

afterAll(async () => {
  await cleanupGroup(admin.groupId);
  await cleanupGroup(other.groupId);
});

// Opens the send window wide so time-of-day doesn't interfere with the scheduling-logic tests.
async function openWindowWide(groupId: string): Promise<void> {
  await prisma.reminderSettings.upsert({
    where: { groupId },
    update: { windowStartMinutes: 0, windowEndMinutes: 1440, remindersEnabled: true },
    create: { groupId, windowStartMinutes: 0, windowEndMinutes: 1440 },
  });
}

async function createCustomerWithTrip(
  token: string, _groupId: string, amount: number, phone = '9876543210',
): Promise<{ customerId: string; tripId: string }> {
  const custRes = await request(app).post('/api/customers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `Cust-${Math.random().toString(36).slice(2, 8)}`, phone });
  const customerId = custRes.body.customer.id;
  const tripRes = await request(app).post('/api/trips')
    .set('Authorization', `Bearer ${token}`)
    .send({
      customerId, customerName: custRes.body.customer.name, customerPhone: phone,
      pickupLocation: 'A', dropLocation: 'B', amount, date: new Date().toISOString(),
      vehicleType: 'Truck', driverId: null, status: 'approved',
    });
  return { customerId, tripId: tripRes.body.trip.id };
}

describe('reminderTemplate', () => {
  it('formats amounts in Indian comma style and trims .00', () => {
    expect(formatIndianAmount(500)).toBe('500');
    expect(formatIndianAmount(1234)).toBe('1,234');
    expect(formatIndianAmount(123456)).toBe('1,23,456');
    expect(formatIndianAmount(1234567.5)).toBe('12,34,567.50');
  });
  it('flags unknown placeholders', () => {
    expect(findUnknownPlaceholders('Hi {name}, you owe {amount}.')).toEqual([]);
    expect(findUnknownPlaceholders('Hi {name} at {address}')).toEqual(['address']);
  });
  it('normalises Indian phones to +91', () => {
    expect(normalizeIndianPhone('9876543210')).toBe('+919876543210');
    expect(normalizeIndianPhone('+91 98765 43210')).toBe('+919876543210');
    expect(normalizeIndianPhone('09876543210')).toBe('+919876543210');
    expect(normalizeIndianPhone('12345')).toBeNull();
    // Landline-ish leading digit — SMS wouldn't reach it anyway, reject.
    expect(normalizeIndianPhone('2234567890')).toBeNull();
  });
});

describe('isInWindow (IST)', () => {
  it('handles normal daytime windows', () => {
    // 10:00 IST = 04:30 UTC.
    const noonIst = new Date(Date.UTC(2026, 0, 1, 6, 30));
    expect(isInWindow(540, 1200, noonIst)).toBe(true); // 09:00-20:00 covers 12:00
    expect(isInWindow(840, 1200, noonIst)).toBe(false); // 14:00-20:00 does NOT
  });
  it('handles windows that wrap past midnight', () => {
    // 01:00 IST = 19:30 UTC the previous day.
    const oneAmIst = new Date(Date.UTC(2026, 0, 1, 19, 30));
    expect(isInWindow(1320, 120, oneAmIst)).toBe(true); // 22:00-02:00 covers 01:00
  });
});

describe('Scheduler: first reminder is scheduled 7 days after balance appears', () => {
  beforeEach(() => openWindowWide(admin.groupId));
  it('seeds nextRemindedAt ~7 days out when an unpaid trip is created', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 5000);
    const customer = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(customer?.nextRemindedAt).toBeInstanceOf(Date);
    const diffDays = (customer!.nextRemindedAt!.getTime() - Date.now()) / 86_400_000;
    expect(diffDays).toBeGreaterThan(6.9);
    expect(diffDays).toBeLessThan(7.1);
  });
});

describe('Scheduler: claimed reminders are not returned twice', () => {
  beforeEach(() => openWindowWide(admin.groupId));
  it('a second claim within the hold window returns nothing new', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 2500);
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 1000) } });
    const first = await claimDue(admin.groupId);
    expect(first.items.map((i) => i.customerId)).toContain(customerId);
    const second = await claimDue(admin.groupId);
    expect(second.items.map((i) => i.customerId)).not.toContain(customerId);
  });
});

describe('Scheduler: SENT and FAILED result rules', () => {
  beforeEach(() => openWindowWide(admin.groupId));

  it('SENT pushes nextRemindedAt by the interval and records the log', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 1000);
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 1000) } });
    await applySendResult(admin.groupId, {
      customerId, status: 'SENT', sender: 'SIM1', message: 'Hi', error: null,
    });
    const after = await prisma.customer.findUnique({ where: { id: customerId } });
    const diffDays = (after!.nextRemindedAt!.getTime() - Date.now()) / 86_400_000;
    expect(diffDays).toBeGreaterThan(6.9);
    expect(diffDays).toBeLessThan(7.1);
    const logs = await prisma.reminderLog.findMany({ where: { customerId } });
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('SENT');
  });

  it('FAILED retries after 1h and records the log', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 1000);
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 1000) } });
    await applySendResult(admin.groupId, {
      customerId, status: 'FAILED', sender: 'SIM1', message: 'Hi', error: 'no service',
    });
    const after = await prisma.customer.findUnique({ where: { id: customerId } });
    const diffMin = (after!.nextRemindedAt!.getTime() - Date.now()) / 60_000;
    expect(diffMin).toBeGreaterThan(55);
    expect(diffMin).toBeLessThan(65);
    const logs = await prisma.reminderLog.findMany({ where: { customerId } });
    expect(logs[0].status).toBe('FAILED');
    expect(logs[0].error).toBe('no service');
  });
});

describe('Scheduler: per-customer interval change', () => {
  beforeEach(() => openWindowWide(admin.groupId));
  it('changing a customer interval reschedules relative to lastRemindedAt', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 2000);
    const now = new Date();
    await prisma.customer.update({ where: { id: customerId }, data: { lastRemindedAt: now, nextRemindedAt: new Date(now.getTime() + 7 * 86_400_000) } });
    const res = await request(app).patch(`/api/customers/${customerId}/reminder`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ intervalDays: 3 });
    expect(res.status).toBe(200);
    const after = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(after?.intervalDays).toBe(3);
    const diffDays = (after!.nextRemindedAt!.getTime() - now.getTime()) / 86_400_000;
    expect(diffDays).toBeGreaterThan(2.9);
    expect(diffDays).toBeLessThan(3.1);
  });

  it('useDefaultInterval:true resets intervalDays to null and reschedules', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 2000);
    await prisma.customer.update({ where: { id: customerId }, data: { intervalDays: 3 } });
    const res = await request(app).patch(`/api/customers/${customerId}/reminder`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ useDefaultInterval: true });
    expect(res.status).toBe(200);
    const after = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(after?.intervalDays).toBeNull();
  });
});

describe('Scheduler: toggle off and zero-balance stop reminders', () => {
  beforeEach(() => openWindowWide(admin.groupId));
  it('toggle off clears nextRemindedAt and the customer stops being due', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 2000);
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 1000) } });
    await request(app).patch(`/api/customers/${customerId}/reminder`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reminderEnabled: false });
    const after = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(after?.nextRemindedAt).toBeNull();
    const { items } = await claimDue(admin.groupId);
    expect(items.map((i) => i.customerId)).not.toContain(customerId);
  });

  it('paying the balance to zero clears nextRemindedAt', async () => {
    const { customerId, tripId } = await createCustomerWithTrip(admin.token, admin.groupId, 2000);
    expect(await computeOutstanding(customerId, admin.groupId)).toBeGreaterThan(0);
    // Mark the trip fully paid.
    const res = await request(app).post(`/api/trips/${tripId}/payment`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ fullyPaid: true, paymentMode: 'cash' });
    expect(res.status).toBe(200);
    const after = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(after?.nextRemindedAt).toBeNull();
    expect(await computeOutstanding(customerId, admin.groupId)).toBe(0);
  });
});

describe('Scheduler: master switch and send window gates', () => {
  it('master OFF returns no items and reports status OFF', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 1000);
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 1000) } });
    await prisma.reminderSettings.upsert({
      where: { groupId: admin.groupId },
      update: { remindersEnabled: false },
      create: { groupId: admin.groupId, remindersEnabled: false },
    });
    const { items } = await claimDue(admin.groupId);
    expect(items).toHaveLength(0);
    const settings = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(computeStatus(settings!).code).toBe('OFF');
  });

  it('outside the send window returns no items and reports status WAITING', async () => {
    // Window 00:00..00:01 IST — only one minute of the day is "in", so almost certainly not now.
    await prisma.reminderSettings.upsert({
      where: { groupId: admin.groupId },
      update: { remindersEnabled: true, deviceLastSeenAt: new Date(), windowStartMinutes: 0, windowEndMinutes: 1 },
      create: { groupId: admin.groupId, remindersEnabled: true, deviceLastSeenAt: new Date(), windowStartMinutes: 0, windowEndMinutes: 1 },
    });
    const { items } = await claimDue(admin.groupId);
    expect(items).toHaveLength(0);
    const settings = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    // Could be WAITING or (very rarely, if the test fires in the 00:00-00:01 IST minute) RUNNING.
    // We assert "not sending anything right now" rather than a specific code.
    const code = computeStatus(settings!).code;
    expect(['WAITING', 'RUNNING']).toContain(code);
  });
});

describe('Heartbeat and PHONE_OFFLINE transitions', () => {
  it('a POST /device/heartbeat with an error emits an ERROR SystemEvent, and a follow-up without an error emits a recovery INFO', async () => {
    await openWindowWide(admin.groupId);
    const before = await prisma.systemEvent.count({ where: { groupId: admin.groupId, level: 'ERROR' } });
    await request(app).post('/api/reminders/device/heartbeat')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ device_name: 'Pixel 7', sim: 'Airtel', app_version: '1.0.0', error: 'No SMS balance / pack' });
    const afterErr = await prisma.systemEvent.count({ where: { groupId: admin.groupId, level: 'ERROR' } });
    expect(afterErr).toBeGreaterThan(before);
    await request(app).post('/api/reminders/device/heartbeat')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ device_name: 'Pixel 7', sim: 'Airtel', app_version: '1.0.0', error: null });
    const recovered = await prisma.systemEvent.findMany({
      where: { groupId: admin.groupId, level: 'INFO', source: 'DEVICE' },
      orderBy: { createdAt: 'desc' }, take: 1,
    });
    expect(recovered[0].message).toMatch(/Phone is OK again/);
  });

  it('PHONE_OFFLINE triggers after the 35-min threshold', async () => {
    await prisma.reminderSettings.upsert({
      where: { groupId: admin.groupId },
      update: { remindersEnabled: true, deviceLastSeenAt: new Date(Date.now() - 40 * 60 * 1000) },
      create: { groupId: admin.groupId, remindersEnabled: true, deviceLastSeenAt: new Date(Date.now() - 40 * 60 * 1000) },
    });
    const settings = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(computeStatus(settings!).code).toBe('PHONE_OFFLINE');
  });
});

describe('Tenant isolation', () => {
  it('Admin A cannot see or edit Admin B reminder settings', async () => {
    await prisma.reminderSettings.upsert({
      where: { groupId: other.groupId },
      update: { messageTemplate: 'secret {name}' },
      create: { groupId: other.groupId, messageTemplate: 'secret {name}' },
    });
    const res = await request(app).get('/api/reminders/settings')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(res.status).toBe(200);
    expect(res.body.settings.messageTemplate).not.toContain('secret');
  });

  it('Admin A cannot PATCH /:id/reminder on Admin B customer', async () => {
    const { customerId } = await createCustomerWithTrip(other.token, other.groupId, 500);
    const res = await request(app).patch(`/api/customers/${customerId}/reminder`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ reminderEnabled: false });
    expect(res.status).toBe(404);
  });
});

// scheduleOnBalanceChange is exported mostly as a unit-test entry point; the repository-level
// hooks already exercise it, but keep an explicit smoke here so a regression on the public export
// signature is caught loudly.
describe('scheduleOnBalanceChange export is callable', () => {
  it('runs against a real customer without throwing', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, admin.groupId, 500);
    await prisma.$transaction((tx) => scheduleOnBalanceChange(tx, customerId, admin.groupId));
  });
});

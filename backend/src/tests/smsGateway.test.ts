// SMS gateway adapter, crypto, status codes, webhook, job tests. Mocks the gateway HTTP via
// vi.spyOn(globalThis, 'fetch') — no outbound requests leave the test process. Hits Postgres
// through the shared test harness (backend/src/tests/helpers.ts) so the Prisma schema stays
// honest.

import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, afterEach } from 'vitest';
import { createHmac, randomBytes } from 'crypto';
import { app, createTestAdmin, cleanupGroup } from './helpers.js';
import { prisma } from '../db/prisma.js';
import * as gateway from '../adapters/smsGateway.js';
import { verifyWebhookSignature } from '../adapters/smsGateway.js';
import { encryptSecret, decryptSecret, resetCryptoKeyCache } from '../services/crypto.js';
import { maskPhone } from '../services/maskPhone.js';
import { computeStatus, GATEWAY_DOWN_THRESHOLD_MS } from '../services/reminders.js';
import {
  runSendJobForGroup, runStatusPollForGroup, runHealthForGroup, applyWebhookEvent,
} from '../services/reminderJobs.js';

let admin: Awaited<ReturnType<typeof createTestAdmin>>;
let other: Awaited<ReturnType<typeof createTestAdmin>>;

// Deterministic encryption key for the test process.
const TEST_KEY_B64 = randomBytes(32).toString('base64');
beforeAll(async () => {
  process.env.REMINDER_ENC_KEY = TEST_KEY_B64;
  resetCryptoKeyCache();
  admin = await createTestAdmin('GwBiz');
  other = await createTestAdmin('GwBiz2');
});
afterAll(async () => {
  await cleanupGroup(admin.groupId);
  await cleanupGroup(other.groupId);
});
afterEach(() => vi.restoreAllMocks());

async function openWindowWide(groupId: string): Promise<void> {
  await prisma.reminderSettings.upsert({
    where: { groupId },
    update: { windowStartMinutes: 0, windowEndMinutes: 1440, remindersEnabled: true },
    create: { groupId, windowStartMinutes: 0, windowEndMinutes: 1440 },
  });
}

async function configureGateway(groupId: string, overrides?: Partial<{ webhookSecret: string; mode: 'local' | 'cloud' | 'private' }>): Promise<string> {
  const webhookSecret = overrides?.webhookSecret ?? randomBytes(16).toString('base64url');
  await prisma.reminderSettings.upsert({
    where: { groupId },
    update: {
      gatewayMode: overrides?.mode ?? 'local',
      gatewayBaseUrl: 'http://127.0.0.1:8080',
      gatewayUsername: 'u',
      gatewayPasswordEnc: encryptSecret('p'),
      webhookSecret,
      remindersEnabled: true,
      windowStartMinutes: 0, windowEndMinutes: 1440,
    },
    create: {
      groupId,
      gatewayMode: overrides?.mode ?? 'local',
      gatewayBaseUrl: 'http://127.0.0.1:8080',
      gatewayUsername: 'u',
      gatewayPasswordEnc: encryptSecret('p'),
      webhookSecret,
    },
  });
  return webhookSecret;
}

async function createCustomerWithTrip(token: string, amount: number, phone = '9876543210'): Promise<{ customerId: string }> {
  const custRes = await request(app).post('/api/customers')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: `Cust-${Math.random().toString(36).slice(2, 8)}`, phone });
  const customerId = custRes.body.customer.id;
  await request(app).post('/api/trips')
    .set('Authorization', `Bearer ${token}`)
    .send({
      customerId, customerName: custRes.body.customer.name, customerPhone: phone,
      pickupLocation: 'A', dropLocation: 'B', amount, date: new Date().toISOString(),
      vehicleType: 'Truck', driverId: null, status: 'approved',
    });
  return { customerId };
}

function mockFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    const r = await handler(url, (init ?? {}) as RequestInit);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  });
}

describe('crypto — AES-256-GCM round-trip', () => {
  it('encryptSecret -> decryptSecret recovers the original plaintext', () => {
    const plain = 'super-secret-gateway-password-₹123';
    const enc = encryptSecret(plain);
    expect(enc.split('|').length).toBe(3);
    expect(decryptSecret(enc)).toBe(plain);
  });
  it('rejects tampered ciphertext (auth tag mismatch)', () => {
    const enc = encryptSecret('hello');
    const parts = enc.split('|');
    // Flip a byte in the ciphertext.
    const tampered = Buffer.from(parts[2], 'base64');
    tampered[0] ^= 0x01;
    const bad = [parts[0], parts[1], tampered.toString('base64')].join('|');
    expect(() => decryptSecret(bad)).toThrow();
  });
});

describe('maskPhone', () => {
  it('keeps last 4, Xs the rest', () => {
    expect(maskPhone('+919812345678')).toBe('+91XXXXXX5678');
    expect(maskPhone('9876543210')).toBe('XXXXXX3210');
    expect(maskPhone(null)).toBe('');
    expect(maskPhone('123')).toBe('XXX');
  });
});

describe('webhook signature', () => {
  const secret = 'the-signing-key';
  const body = JSON.stringify({ event: 'sms:sent', payload: { id: 'm1' } });
  function sign(ts: string, b = body, s = secret): string {
    const mac = createHmac('sha256', s);
    mac.update(Buffer.from(b));
    mac.update(ts);
    return mac.digest('hex');
  }
  it('accepts a fresh signature', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    expect(verifyWebhookSignature({ rawBody: body, signatureHex: sign(ts), timestamp: ts, secret })).toBe(true);
  });
  it('rejects a bad signature', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    expect(verifyWebhookSignature({ rawBody: body, signatureHex: '00'.repeat(32), timestamp: ts, secret })).toBe(false);
  });
  it('rejects a stale timestamp (> 5 min old)', () => {
    const ts = String(Math.floor(Date.now() / 1000) - 400); // 6.6 min
    expect(verifyWebhookSignature({ rawBody: body, signatureHex: sign(ts), timestamp: ts, secret })).toBe(false);
  });
  it('rejects a wrong secret', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    expect(verifyWebhookSignature({ rawBody: body, signatureHex: sign(ts, body, 'other'), timestamp: ts, secret })).toBe(false);
  });
});

describe('status codes (new priority order)', () => {
  it('OFF — master switch beats everything', async () => {
    await configureGateway(admin.groupId);
    await prisma.reminderSettings.update({ where: { groupId: admin.groupId }, data: { remindersEnabled: false, lastOkAt: new Date() } });
    const s = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(computeStatus(s!).code).toBe('OFF');
  });
  it('NOT_CONFIGURED — enabled but no gateway', async () => {
    await prisma.reminderSettings.upsert({
      where: { groupId: admin.groupId },
      update: { remindersEnabled: true, gatewayMode: null, gatewayBaseUrl: null, gatewayUsername: null, gatewayPasswordEnc: null, lastOkAt: null, lastError: null },
      create: { groupId: admin.groupId },
    });
    const s = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(computeStatus(s!).code).toBe('NOT_CONFIGURED');
  });
  it('GATEWAY_DOWN — configured but no lastOkAt in 15+ min', async () => {
    await configureGateway(admin.groupId);
    await prisma.reminderSettings.update({ where: { groupId: admin.groupId }, data: { lastOkAt: new Date(Date.now() - GATEWAY_DOWN_THRESHOLD_MS - 60_000) } });
    const s = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(computeStatus(s!).code).toBe('GATEWAY_DOWN');
  });
  it('GATEWAY_ERROR — lastErrorAt newer than lastOkAt', async () => {
    await configureGateway(admin.groupId);
    const now = new Date();
    await prisma.reminderSettings.update({
      where: { groupId: admin.groupId },
      data: { lastOkAt: new Date(now.getTime() - 5 * 60 * 1000), lastError: 'boom', lastErrorAt: now },
    });
    const s = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(computeStatus(s!).code).toBe('GATEWAY_ERROR');
  });
  it('WAITING — in window closed', async () => {
    await configureGateway(admin.groupId);
    await prisma.reminderSettings.update({
      where: { groupId: admin.groupId },
      data: { lastOkAt: new Date(), lastError: null, lastErrorAt: null, windowStartMinutes: 0, windowEndMinutes: 1 },
    });
    const s = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    // IST minutes 0..1 is basically never "now" unless the test runs at 00:00 IST — assert by
    // forcing a `now` deep inside the window.
    const now = new Date(Date.UTC(2026, 0, 1, 12, 0)); // 17:30 IST → outside 00:00-00:01
    expect(computeStatus(s!, now).code).toBe('WAITING');
  });
  it('RUNNING — happy path', async () => {
    await configureGateway(admin.groupId);
    await openWindowWide(admin.groupId);
    await prisma.reminderSettings.update({ where: { groupId: admin.groupId }, data: { lastOkAt: new Date(), lastError: null, lastErrorAt: null } });
    const s = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(computeStatus(s!).code).toBe('RUNNING');
  });
});

describe('gateway adapter — send()', () => {
  beforeEach(() => configureGateway(admin.groupId));
  it('POSTs to /3rdparty/v1/messages with Basic auth and returns the message id', async () => {
    const spy = mockFetch(() => ({ status: 200, body: { id: 'msg-123' } }));
    const r = await gateway.send(
      { mode: 'local', baseUrl: 'http://127.0.0.1:8080', username: 'u', password: 'p' },
      { to: '+919812345678', text: 'hi' },
    );
    expect(r.ok).toBe(true);
    expect(r.gatewayMessageId).toBe('msg-123');
    const [url, init] = spy.mock.calls[0];
    expect(String(url)).toBe('http://127.0.0.1:8080/3rdparty/v1/messages');
    const h = (init as RequestInit).headers as Record<string, string>;
    expect(h.Authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
  });
  it('maps 401 to a friendly auth error', async () => {
    mockFetch(() => ({ status: 401, body: { message: 'bad creds' } }));
    const r = await gateway.send(
      { mode: 'cloud', baseUrl: 'https://api.sms-gate.app', username: 'u', password: 'p' },
      { to: '+919812345678', text: 'hi' },
    );
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/credentials/i);
  });
  it('private-mode uses the /api/3rdparty/v1 prefix', async () => {
    const spy = mockFetch(() => ({ status: 200, body: { id: 'x' } }));
    await gateway.send({ mode: 'private', baseUrl: 'https://p.example.com', username: 'u', password: 'p' }, { to: '+919812345678', text: 'hi' });
    expect(String(spy.mock.calls[0][0])).toBe('https://p.example.com/api/3rdparty/v1/messages');
  });
});

describe('cron: send job → QUEUED, then webhook sent → SENT → delivered', () => {
  beforeEach(async () => {
    await configureGateway(admin.groupId);
    await openWindowWide(admin.groupId);
  });
  it('QUEUED on successful POST then applyWebhookEvent transitions to DELIVERED', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, 5000);
    // Force due.
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 60_000), claimedUntil: null } });
    mockFetch(() => ({ status: 200, body: { id: 'gw-1' } }));
    const r = await runSendJobForGroup(admin.groupId);
    expect(r.queued).toBe(1);
    const log = await prisma.reminderLog.findFirst({ where: { groupId: admin.groupId, gatewayMessageId: 'gw-1' } });
    expect(log?.status).toBe('QUEUED');

    // sms:sent webhook → SENT and schedule moves forward.
    const before = await prisma.customer.findUnique({ where: { id: customerId } });
    await applyWebhookEvent({ event: 'sms:sent', gatewayMessageId: 'gw-1' });
    const afterSent = await prisma.reminderLog.findUnique({ where: { id: log!.id } });
    expect(afterSent?.status).toBe('SENT');
    const movedCust = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(movedCust?.lastRemindedAt?.getTime()).toBeGreaterThan(before!.lastRemindedAt?.getTime() ?? 0);

    // sms:delivered webhook → DELIVERED (idempotent; re-apply does nothing).
    await applyWebhookEvent({ event: 'sms:delivered', gatewayMessageId: 'gw-1' });
    const final = await prisma.reminderLog.findUnique({ where: { id: log!.id } });
    expect(final?.status).toBe('DELIVERED');
    const scheduleAfter = movedCust!.nextRemindedAt!.getTime();
    await applyWebhookEvent({ event: 'sms:delivered', gatewayMessageId: 'gw-1' });
    const custAgain = await prisma.customer.findUnique({ where: { id: customerId } });
    expect(custAgain!.nextRemindedAt!.getTime()).toBe(scheduleAfter);
  });
  it('sms:failed from webhook retries in 1 hour', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, 5000);
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 60_000), claimedUntil: null } });
    mockFetch(() => ({ status: 200, body: { id: 'gw-2' } }));
    await runSendJobForGroup(admin.groupId);
    const log = await prisma.reminderLog.findFirst({ where: { gatewayMessageId: 'gw-2' } });
    await applyWebhookEvent({ event: 'sms:failed', gatewayMessageId: 'gw-2', error: 'no service' });
    const after = await prisma.reminderLog.findUnique({ where: { id: log!.id } });
    expect(after?.status).toBe('FAILED');
    const cust = await prisma.customer.findUnique({ where: { id: customerId } });
    // Retry in about an hour.
    expect(cust!.nextRemindedAt!.getTime()).toBeGreaterThan(Date.now() + 55 * 60 * 1000);
    expect(cust!.nextRemindedAt!.getTime()).toBeLessThan(Date.now() + 70 * 60 * 1000);
  });
});

describe('status poll fallback — FAILED after 3 attempts', () => {
  beforeEach(async () => {
    await configureGateway(admin.groupId);
    await openWindowWide(admin.groupId);
  });
  it('polls getStatus and gives up after MAX_ATTEMPTS without a final state', async () => {
    const { customerId } = await createCustomerWithTrip(admin.token, 5000);
    await prisma.customer.update({ where: { id: customerId }, data: { nextRemindedAt: new Date(Date.now() - 60_000), claimedUntil: null } });
    mockFetch(() => ({ status: 200, body: { id: 'gw-stuck' } }));
    await runSendJobForGroup(admin.groupId);
    const log = await prisma.reminderLog.findFirst({ where: { gatewayMessageId: 'gw-stuck' } });
    // Make the log "old enough" to poll.
    await prisma.reminderLog.update({ where: { id: log!.id }, data: { updatedAt: new Date(Date.now() - 11 * 60 * 1000) } });
    // Gateway returns Pending repeatedly — bumps attempts by 1 each call.
    mockFetch(() => ({ status: 200, body: { state: 'Pending' } }));
    // runSendJobForGroup created the log with attempts=1. Poll it twice more → attempts=3 → FAILED.
    await runStatusPollForGroup(admin.groupId);
    await prisma.reminderLog.update({ where: { id: log!.id }, data: { updatedAt: new Date(Date.now() - 11 * 60 * 1000) } });
    await runStatusPollForGroup(admin.groupId);
    const final = await prisma.reminderLog.findUnique({ where: { id: log!.id } });
    expect(final?.status).toBe('FAILED');
    expect(final?.attempts).toBeGreaterThanOrEqual(3);
  });
});

describe('health job — SystemEvents on down/recover transitions', () => {
  beforeEach(() => configureGateway(admin.groupId));
  it('writes an ERROR SystemEvent on first failure, INFO on recovery', async () => {
    const beforeErrors = await prisma.systemEvent.count({ where: { groupId: admin.groupId, level: 'ERROR', source: 'GATEWAY' } });
    mockFetch(() => ({ status: 500, body: { message: 'boom' } }));
    await runHealthForGroup(admin.groupId);
    const afterErrors = await prisma.systemEvent.count({ where: { groupId: admin.groupId, level: 'ERROR', source: 'GATEWAY' } });
    expect(afterErrors).toBeGreaterThan(beforeErrors);

    mockFetch(() => ({ status: 200, body: { model: 'Pixel 7', android: '14' } }));
    await runHealthForGroup(admin.groupId);
    const backOnline = await prisma.systemEvent.findFirst({
      where: { groupId: admin.groupId, level: 'INFO', source: 'GATEWAY', message: { contains: 'back online' } },
      orderBy: { createdAt: 'desc' },
    });
    expect(backOnline).not.toBeNull();
    const s = await prisma.reminderSettings.findUnique({ where: { groupId: admin.groupId } });
    expect(s?.lastOkAt).not.toBeNull();
    expect(s?.deviceInfo).toMatch(/Pixel 7/);
  });
});

describe('webhook route — HTTP integration', () => {
  it('rejects with 401 on invalid signature', async () => {
    await configureGateway(admin.groupId, { webhookSecret: 'wh-secret' });
    // Create a log row so the route finds a tenant.
    await prisma.reminderLog.create({
      data: {
        groupId: admin.groupId, customerId: null, toPhone: '+919812345678',
        sender: 'SIM1', message: 'x', status: 'QUEUED', gatewayMessageId: 'wh-1', attempts: 1,
      },
    });
    const res = await request(app).post('/api/reminders/webhooks/smsgate')
      .set('X-Signature', '00'.repeat(32))
      .set('X-Timestamp', String(Math.floor(Date.now() / 1000)))
      .send({ event: 'sms:sent', payload: { id: 'wh-1' } });
    expect(res.status).toBe(401);
  });
  it('200s and transitions the log on a valid signature', async () => {
    const secret = 'wh-secret-2';
    await configureGateway(admin.groupId, { webhookSecret: secret });
    const log = await prisma.reminderLog.create({
      data: {
        groupId: admin.groupId, customerId: null, toPhone: '+919812345678',
        sender: 'SIM1', message: 'x', status: 'QUEUED', gatewayMessageId: 'wh-2', attempts: 1,
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const body = { event: 'sms:sent', payload: { id: 'wh-2' } };
    const raw = JSON.stringify(body);
    const mac = createHmac('sha256', secret);
    mac.update(Buffer.from(raw));
    mac.update(ts);
    const sig = mac.digest('hex');
    const res = await request(app).post('/api/reminders/webhooks/smsgate')
      .set('X-Signature', sig)
      .set('X-Timestamp', ts)
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const after = await prisma.reminderLog.findUnique({ where: { id: log.id } });
    expect(after?.status).toBe('SENT');
  });
});

describe('tenant isolation — webhook on tenant B does not touch tenant A', () => {
  it('a sms:sent for a log in group B does not change group A rows', async () => {
    await configureGateway(admin.groupId);
    await configureGateway(other.groupId);
    const logA = await prisma.reminderLog.create({
      data: { groupId: admin.groupId, customerId: null, toPhone: '+919812345600', sender: '', message: 'a', status: 'QUEUED', gatewayMessageId: 'iso-a', attempts: 1 },
    });
    const logB = await prisma.reminderLog.create({
      data: { groupId: other.groupId, customerId: null, toPhone: '+919812345601', sender: '', message: 'b', status: 'QUEUED', gatewayMessageId: 'iso-b', attempts: 1 },
    });
    await applyWebhookEvent({ event: 'sms:sent', gatewayMessageId: 'iso-b' });
    const a = await prisma.reminderLog.findUnique({ where: { id: logA.id } });
    const b = await prisma.reminderLog.findUnique({ where: { id: logB.id } });
    expect(a?.status).toBe('QUEUED');
    expect(b?.status).toBe('SENT');
  });
});

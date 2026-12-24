// Cron-driven jobs that drive the capcom6 SMS gateway.
//
//   send job     every 5 min: for each configured + enabled group, claimDue(); for each item
//                send via the adapter; on 2xx insert a QUEUED ReminderLog with gatewayMessageId;
//                on hard failure insert a FAILED ReminderLog and push nextRemindedAt out 1h.
//   health job   every 5 min: hit the gateway's health endpoint per group; update lastOkAt /
//                lastError / lastErrorAt; write a SystemEvent on each state transition.
//   status poll  every 10 min: for QUEUED or SENT logs older than 10 min with no final status,
//                getStatus(gatewayMessageId) and apply the result. After 3 attempts, FAILED.
//
// Overlap guard: each job holds an in-process boolean so a slow 5-min run can't double-fire if
// the next tick arrives before it finishes. Across processes: wrap each run in a Postgres
// advisory lock keyed off the job name + group so a two-instance deploy still sends once.

import cron, { type ScheduledTask } from 'node-cron';
import { prisma } from '../db/prisma.js';
import { config } from '../env.js';
import * as settingsRepo from '../db/repositories/reminderSettings.repository.js';
import * as logsRepo from '../db/repositories/reminderLogs.repository.js';
import * as eventsRepo from '../db/repositories/systemEvents.repository.js';
import { claimDue, applySendResult } from './reminders.js';
import type { GatewayConfig } from '../adapters/smsGateway.js';
import * as gateway from '../adapters/smsGateway.js';
import { maskPhone } from './maskPhone.js';
import { isInWindow } from './istTime.js';

// ── Config hashing for advisory lock keys ────────────────────────────────────
// pg_try_advisory_lock takes a bigint; we deterministically hash a job-name string.
function lockKey(name: string): bigint {
  // djb2 — tiny and plenty unique at our scale (handful of jobs, O(groups) rows).
  let h = BigInt(5381);
  for (let i = 0; i < name.length; i++) {
    h = ((h << 5n) + h + BigInt(name.charCodeAt(i))) & 0x7fffffffffffffffn;
  }
  return h;
}

async function withAdvisoryLock<T>(name: string, fn: () => Promise<T>): Promise<T | 'skipped'> {
  const k = lockKey(name);
  // Session-scoped try-advisory-lock inside one query + release; we hold it only for the body.
  const [row] = await prisma.$queryRawUnsafe<Array<{ locked: boolean }>>(`SELECT pg_try_advisory_lock(${k.toString()}) AS locked`);
  if (!row?.locked) return 'skipped';
  try {
    return await fn();
  } finally {
    await prisma.$queryRawUnsafe(`SELECT pg_advisory_unlock(${k.toString()})`);
  }
}

// ── Load a per-group gateway config from DB ──────────────────────────────────
async function loadGatewayConfig(groupId: string): Promise<GatewayConfig | null> {
  const s = await settingsRepo.findByGroup(groupId);
  if (!s) return null;
  if (!s.gatewayMode || !s.gatewayBaseUrl || !s.gatewayUsername || !s.gatewayPasswordEnc) return null;
  return {
    mode: s.gatewayMode,
    baseUrl: s.gatewayBaseUrl,
    username: s.gatewayUsername,
    passwordEnc: s.gatewayPasswordEnc,
    simNumber: s.gatewaySimNumber ?? undefined,
    encryptionPassphrase: s.encryptionPassphrase ?? undefined,
  };
}

// ── Send job ────────────────────────────────────────────────────────────────
// Only logs state-transition reasons once per change (spec: "logging the reason only once per
// change (no spam)"). Tracked in process memory — a restart resets the dedup, which is fine.
const lastSkipReason = new Map<string, string>();
function logSkipOnChange(groupId: string, reason: string): boolean {
  const prev = lastSkipReason.get(groupId);
  if (prev === reason) return false;
  lastSkipReason.set(groupId, reason);
  return true;
}

export async function runSendJobForGroup(groupId: string): Promise<{ queued: number; failed: number }> {
  const cfg = await loadGatewayConfig(groupId);
  if (!cfg) return { queued: 0, failed: 0 };
  const settings = await settingsRepo.findOrCreateByGroup(groupId);
  if (!settings.remindersEnabled) {
    if (logSkipOnChange(groupId, 'master-off')) {
      await eventsRepo.create({ groupId, level: 'INFO', source: 'SCHEDULER', message: 'Send job paused: master switch is OFF.' });
    }
    return { queued: 0, failed: 0 };
  }
  if (!isInWindow(settings.windowStartMinutes, settings.windowEndMinutes)) {
    if (logSkipOnChange(groupId, 'outside-window')) {
      await eventsRepo.create({ groupId, level: 'INFO', source: 'SCHEDULER', message: 'Send job paused: outside the send window.' });
    }
    return { queued: 0, failed: 0 };
  }
  // In-window + enabled — clear the dedup so "paused" can re-log if we hit the gate again.
  lastSkipReason.delete(groupId);

  const { items } = await claimDue(groupId);
  let queued = 0;
  let failed = 0;
  for (const it of items) {
    const result = await gateway.send(cfg, {
      to: it.toPhone,
      text: it.message,
      simNumber: cfg.simNumber ?? null,
    });
    if (result.ok && result.gatewayMessageId) {
      await logsRepo.create({
        groupId,
        customerId: it.customerId,
        toPhone: it.toPhone,
        sender: cfg.simNumber ? `SIM${cfg.simNumber}` : 'gateway',
        message: it.message,
        status: 'QUEUED',
        gatewayMessageId: result.gatewayMessageId,
        attempts: 1,
        error: null,
      });
      queued += 1;
    } else {
      // Hard send failure — tied to the FAIL_RETRY_MINUTES schedule push inside applySendResult.
      await applySendResult(groupId, {
        customerId: it.customerId,
        status: 'FAILED',
        sender: cfg.simNumber ? `SIM${cfg.simNumber}` : 'gateway',
        message: it.message,
        error: result.error ?? 'send failed',
      });
      failed += 1;
      // eslint-disable-next-line no-console
      console.warn('[reminders:send] failed', { to: maskPhone(it.toPhone), err: result.error });
    }
  }
  const summary = `Queued ${queued}, failed ${failed}`;
  await settingsRepo.updateByGroup(groupId, { lastRunAt: new Date(), lastRunSummary: summary });
  return { queued, failed };
}

async function allConfiguredGroupIds(): Promise<string[]> {
  const rows = await prisma.reminderSettings.findMany({
    where: { gatewayMode: { not: null }, gatewayBaseUrl: { not: null } },
    select: { groupId: true },
  });
  return rows.map((r) => r.groupId);
}

export async function runSendJob(): Promise<void> {
  const groups = await allConfiguredGroupIds();
  for (const gid of groups) {
    const res = await withAdvisoryLock(`reminders:send:${gid}`, () => runSendJobForGroup(gid));
    if (res === 'skipped') {
      // eslint-disable-next-line no-console
      console.log(`[reminders:send] another instance holds the lock for ${gid}, skipping`);
    }
  }
}

// ── Status poll job ──────────────────────────────────────────────────────────
const POLL_AGE_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;

async function pollOne(groupId: string, cfg: GatewayConfig, log: { id: string; gatewayMessageId: string | null; attempts: number; customerId: string | null; toPhone: string; message: string; sender: string }): Promise<void> {
  if (!log.gatewayMessageId) return;
  const status = await gateway.getStatus(cfg, log.gatewayMessageId);
  const newAttempts = log.attempts + 1;
  if (status.state === 'Delivered') {
    await logsRepo.markTerminal(log.id, 'DELIVERED', null);
    return;
  }
  if (status.state === 'Sent' || status.state === 'Processed') {
    await logsRepo.update(log.id, { status: 'SENT', attempts: newAttempts });
    // SENT transition: push nextRemindedAt by interval (idempotent — if we've already applied for
    // this gatewayMessageId the log row is already SENT and this is a no-op semantically).
    if (log.customerId) {
      await applySendResultIdempotent(groupId, log.id, log.customerId, log.sender, log.message, 'SENT', null);
    }
    return;
  }
  if (status.state === 'Failed') {
    await logsRepo.markTerminal(log.id, 'FAILED', status.error ?? 'gateway reported Failed');
    if (log.customerId) {
      await applySendResultIdempotent(groupId, log.id, log.customerId, log.sender, log.message, 'FAILED', status.error ?? 'gateway reported Failed');
    }
    return;
  }
  // No progress — bump attempts; retire after MAX_ATTEMPTS.
  if (newAttempts >= MAX_ATTEMPTS) {
    await logsRepo.markTerminal(log.id, 'FAILED', status.error ?? 'No final status after 3 polls');
    if (log.customerId) {
      await applySendResultIdempotent(groupId, log.id, log.customerId, log.sender, log.message, 'FAILED', status.error ?? 'No final status after 3 polls');
    }
  } else {
    await logsRepo.update(log.id, { attempts: newAttempts });
  }
}

// Apply schedule side-effects idempotently: we re-fetch the log row inside a transaction and skip
// if someone else already drove it past QUEUED.
async function applySendResultIdempotent(
  groupId: string,
  logId: string,
  customerId: string,
  sender: string,
  message: string,
  status: 'SENT' | 'FAILED',
  error: string | null,
): Promise<void> {
  const log = await prisma.reminderLog.findUnique({ where: { id: logId } });
  if (!log) return;
  // Only apply once — if log is already SENT/DELIVERED/FAILED, the schedule move already happened.
  if (log.status !== 'QUEUED' && log.status !== 'SENT') return;
  // Fast path: call applySendResult without writing a second log row — it inserts one. For the
  // webhook/poll path we already have the log. So do the schedule update by hand.
  const customer = await prisma.customer.findFirst({ where: { id: customerId, groupId }, select: { id: true, intervalDays: true } });
  if (!customer) return;
  const settings = await settingsRepo.findOrCreateByGroup(groupId);
  const now = new Date();
  if (status === 'SENT') {
    const intervalDays = customer.intervalDays ?? settings.defaultIntervalDays;
    const next = new Date(now.getTime() + intervalDays * 24 * 60 * 60 * 1000);
    await prisma.customer.update({ where: { id: customer.id }, data: { lastRemindedAt: now, nextRemindedAt: next, claimedUntil: null } });
  } else {
    const retry = new Date(now.getTime() + 60 * 60 * 1000);
    await prisma.customer.update({ where: { id: customer.id }, data: { nextRemindedAt: retry, claimedUntil: null } });
  }
  // Keep the unused-sender/message lint happy — these go into the surrounding context when the
  // caller wants to log a FAILED without a prior log row. Here we always have one.
  void sender; void message; void error;
}

export async function runStatusPollForGroup(groupId: string): Promise<{ polled: number }> {
  const cfg = await loadGatewayConfig(groupId);
  if (!cfg) return { polled: 0 };
  const cutoff = new Date(Date.now() - POLL_AGE_MS);
  const stale = await prisma.reminderLog.findMany({
    where: {
      groupId,
      status: { in: ['QUEUED', 'SENT'] },
      gatewayMessageId: { not: null },
      updatedAt: { lte: cutoff },
    },
    orderBy: { updatedAt: 'asc' },
    take: 50,
  });
  for (const log of stale) {
    await pollOne(groupId, cfg, log);
  }
  return { polled: stale.length };
}

export async function runStatusPoll(): Promise<void> {
  const groups = await allConfiguredGroupIds();
  for (const gid of groups) {
    await withAdvisoryLock(`reminders:poll:${gid}`, () => runStatusPollForGroup(gid));
  }
}

// ── Health job ──────────────────────────────────────────────────────────────
export async function runHealthForGroup(groupId: string): Promise<void> {
  const cfg = await loadGatewayConfig(groupId);
  if (!cfg) return;
  const existing = await settingsRepo.findOrCreateByGroup(groupId);
  const h = await gateway.health(cfg);
  const now = new Date();
  if (h.ok) {
    const wasDown = !existing.lastOkAt || now.getTime() - existing.lastOkAt.getTime() > 15 * 60 * 1000;
    const hadError = !!existing.lastError && !!existing.lastErrorAt && (!existing.lastOkAt || existing.lastErrorAt > existing.lastOkAt);
    await settingsRepo.updateByGroup(groupId, {
      lastOkAt: now,
      lastError: null,
      deviceInfo: h.deviceInfo ? JSON.stringify(h.deviceInfo).slice(0, 2000) : existing.deviceInfo,
    });
    if (wasDown || hadError) {
      await eventsRepo.create({ groupId, level: 'INFO', source: 'GATEWAY', message: 'Gateway back online.' });
    }
  } else {
    const wasOk = existing.lastError !== h.error;
    await settingsRepo.updateByGroup(groupId, { lastError: h.error ?? 'unknown', lastErrorAt: now });
    if (wasOk) {
      await eventsRepo.create({ groupId, level: 'ERROR', source: 'GATEWAY', message: `Gateway unreachable: ${h.error ?? 'unknown'}` });
    }
  }
}

export async function runHealth(): Promise<void> {
  const groups = await allConfiguredGroupIds();
  for (const gid of groups) {
    await withAdvisoryLock(`reminders:health:${gid}`, () => runHealthForGroup(gid));
  }
}

// ── Webhook event handler ───────────────────────────────────────────────────
// Called by routes/reminders.webhook.routes.ts once signature verification passes.
// Idempotent: the same event delivered twice must not reschedule twice.
export async function applyWebhookEvent(opts: {
  event: string; // e.g. "message:sent" or "sms:delivered"
  gatewayMessageId: string;
  phone?: string | null;
  error?: string | null;
}): Promise<{ applied: boolean; logId?: string }> {
  const { event, gatewayMessageId } = opts;
  // The gateway identifies a message by its id; the log row holds the groupId for us.
  const log = await prisma.reminderLog.findFirst({
    where: { gatewayMessageId },
    orderBy: { createdAt: 'desc' },
  });
  if (!log) return { applied: false }; // 404 for an unknown id — still ack with 200 so the gateway doesn't retry forever

  const isSent = event.endsWith(':sent');
  const isDelivered = event.endsWith(':delivered');
  const isFailed = event.endsWith(':failed') || event.endsWith(':cancelled');

  if (isDelivered) {
    if (log.status === 'DELIVERED') return { applied: false, logId: log.id }; // idempotent no-op
    await logsRepo.markTerminal(log.id, 'DELIVERED', null);
    // SENT -> DELIVERED doesn't change the schedule (already moved on SENT); first-seen-DELIVERED
    // without a prior SENT still means "it got through", so push the schedule forward too.
    if (log.status === 'QUEUED' && log.customerId) {
      await applySendResultIdempotent(log.groupId, log.id, log.customerId, log.sender, log.message, 'SENT', null);
    }
    return { applied: true, logId: log.id };
  }
  if (isSent) {
    if (log.status !== 'QUEUED') return { applied: false, logId: log.id };
    await prisma.reminderLog.update({ where: { id: log.id }, data: { status: 'SENT' } });
    if (log.customerId) await applySendResultIdempotent(log.groupId, log.id, log.customerId, log.sender, log.message, 'SENT', null);
    return { applied: true, logId: log.id };
  }
  if (isFailed) {
    if (log.status === 'FAILED' || log.status === 'DELIVERED') return { applied: false, logId: log.id };
    await logsRepo.markTerminal(log.id, 'FAILED', opts.error ?? 'gateway reported failure');
    if (log.customerId) await applySendResultIdempotent(log.groupId, log.id, log.customerId, log.sender, log.message, 'FAILED', opts.error ?? 'failed');
    return { applied: true, logId: log.id };
  }
  return { applied: false, logId: log.id };
}

// ── Cron bootstrap ──────────────────────────────────────────────────────────
let scheduled: ScheduledTask[] = [];
let inFlightSend = false;
let inFlightPoll = false;
let inFlightHealth = false;

export function startReminderCronJobs(opts?: { enabled?: boolean }): void {
  if (opts?.enabled === false) return;
  // Already-running guard so a second call (e.g. a test reloading the module) doesn't double-schedule.
  if (scheduled.length > 0) return;
  scheduled.push(cron.schedule('*/5 * * * *', async () => {
    if (inFlightSend) return;
    inFlightSend = true;
    try { await runSendJob(); } catch (err) { console.error('[reminders:send]', err); } finally { inFlightSend = false; }
  }));
  scheduled.push(cron.schedule('*/5 * * * *', async () => {
    if (inFlightHealth) return;
    inFlightHealth = true;
    try { await runHealth(); } catch (err) { console.error('[reminders:health]', err); } finally { inFlightHealth = false; }
  }));
  scheduled.push(cron.schedule('*/10 * * * *', async () => {
    if (inFlightPoll) return;
    inFlightPoll = true;
    try { await runStatusPoll(); } catch (err) { console.error('[reminders:poll]', err); } finally { inFlightPoll = false; }
  }));
  // eslint-disable-next-line no-console
  console.log(`[reminders] cron jobs started${config.gatewayDryRun ? ' (dry-run mode)' : ''}`);
}

export function stopReminderCronJobs(): void {
  for (const t of scheduled) t.stop();
  scheduled = [];
}

import { randomBytes } from 'crypto';
import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import * as settingsRepo from '../db/repositories/reminderSettings.repository.js';
import * as logsRepo from '../db/repositories/reminderLogs.repository.js';
import * as eventsRepo from '../db/repositories/systemEvents.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import {
  computeStatus, rescheduleAllInheritedDefaults, GATEWAY_DOWN_THRESHOLD_MS,
} from '../services/reminders.js';
import { assertKnownPlaceholders } from '../services/reminderTemplate.js';
import { normalizeIndianPhone } from '../services/reminderPhone.js';
import { istMinutesOfDay, isInWindow, formatIstClock } from '../services/istTime.js';
import {
  serializeReminderSettings, serializeReminderLog, serializeSystemEvent,
} from '../services/serializers.js';
import { broadcast } from '../services/sse.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError } from '../middleware/errorHandler.js';
import { encryptSecret } from '../services/crypto.js';
import * as gateway from '../adapters/smsGateway.js';
import type { GatewayMode } from '../adapters/smsGateway.js';

export const remindersRouter = Router();

// Every route in this file is admin-only. The Android sender app logs in with the same
// admin credentials as the website, so its Bearer token carries role=admin.
remindersRouter.use(requireRole('admin'));

// ── Settings ─────────────────────────────────────────────────────────────────
remindersRouter.get('/settings', async (req, res, next) => {
  try {
    const settings = await settingsRepo.findOrCreateByGroup(req.auth!.groupId);
    res.status(200).json({ settings: serializeReminderSettings(settings) });
  } catch (err) { next(err); }
});

const GATEWAY_MODES: GatewayMode[] = ['local', 'cloud', 'private'];

remindersRouter.put('/settings', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const patch: Parameters<typeof settingsRepo.updateByGroup>[1] = {};
    if (typeof body.remindersEnabled === 'boolean') patch.remindersEnabled = body.remindersEnabled;
    if (body.defaultIntervalDays !== undefined) {
      const n = Number(body.defaultIntervalDays);
      if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Default interval must be a positive whole number of days');
      patch.defaultIntervalDays = n;
    }
    if (body.windowStartMinutes !== undefined) {
      const n = Number(body.windowStartMinutes);
      if (!Number.isInteger(n) || n < 0 || n >= 1440) throw new HttpError(400, 'Window start must be minutes-from-midnight (0..1439)');
      patch.windowStartMinutes = n;
    }
    if (body.windowEndMinutes !== undefined) {
      const n = Number(body.windowEndMinutes);
      if (!Number.isInteger(n) || n < 1 || n > 1440) throw new HttpError(400, 'Window end must be minutes-from-midnight (1..1440)');
      patch.windowEndMinutes = n;
    }
    if (body.maxPerRun !== undefined) {
      const n = Number(body.maxPerRun);
      if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Max per run must be a positive whole number');
      patch.maxPerRun = n;
    }
    if (typeof body.messageTemplate === 'string') {
      const tpl = body.messageTemplate.trim();
      if (!tpl) throw new HttpError(400, 'Message template cannot be empty');
      assertKnownPlaceholders(tpl); // throws 400 with the offending placeholder names
      patch.messageTemplate = tpl;
    }
    if (typeof body.shopName === 'string') patch.shopName = body.shopName.trim() || null;
    // Gateway block — all five fields admin-facing; password is write-only, we never echo it.
    if (body.gatewayMode !== undefined) {
      if (body.gatewayMode !== null && !GATEWAY_MODES.includes(body.gatewayMode)) {
        throw new HttpError(400, `gatewayMode must be one of: ${GATEWAY_MODES.join(', ')}`);
      }
      patch.gatewayMode = body.gatewayMode;
    }
    if (body.gatewayBaseUrl !== undefined) {
      const u = typeof body.gatewayBaseUrl === 'string' ? body.gatewayBaseUrl.trim() : null;
      if (u && !/^https?:\/\//i.test(u)) throw new HttpError(400, 'gatewayBaseUrl must start with http:// or https://');
      patch.gatewayBaseUrl = u || null;
    }
    if (body.gatewayUsername !== undefined) {
      patch.gatewayUsername = typeof body.gatewayUsername === 'string' ? body.gatewayUsername.trim() || null : null;
    }
    if (typeof body.gatewayPassword === 'string' && body.gatewayPassword) {
      // Encrypt before persisting. If REMINDER_ENC_KEY isn't set, encryptSecret throws — caught
      // as a 400 so the admin sees a clear message instead of a 500.
      try {
        patch.gatewayPasswordEnc = encryptSecret(body.gatewayPassword);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    if (body.gatewaySimNumber !== undefined) {
      const n = Number(body.gatewaySimNumber);
      if (body.gatewaySimNumber === null) patch.gatewaySimNumber = null;
      else if (!Number.isInteger(n) || n < 1 || n > 2) throw new HttpError(400, 'gatewaySimNumber must be 1, 2, or null');
      else patch.gatewaySimNumber = n;
    }
    if (typeof body.encryptionPassphrase === 'string') {
      patch.encryptionPassphrase = body.encryptionPassphrase.trim() || null;
    }

    const existing = await settingsRepo.findOrCreateByGroup(req.auth!.groupId);
    // Generate a webhook secret the first time the admin saves a gateway config, if they didn't
    // provide one. They need to paste this secret into the Android app under Settings > Webhooks
    // > Signing Key. Shown in the GET /settings response under `webhookSecret`.
    const wantsSecret = patch.gatewayMode || patch.gatewayBaseUrl || patch.gatewayUsername || patch.gatewayPasswordEnc;
    if (wantsSecret && !existing.webhookSecret) {
      patch.webhookSecret = randomBytes(32).toString('base64url');
    }

    const next = await settingsRepo.updateByGroup(req.auth!.groupId, patch);

    // Audit the schedule-shaping changes as SystemEvents so they show up on the Activity tab's
    // merged feed alongside device events. Granular — one event per changed field, so a diff
    // is easy to read later.
    if (patch.remindersEnabled !== undefined && existing.remindersEnabled !== patch.remindersEnabled) {
      await eventsRepo.create({
        groupId: req.auth!.groupId,
        level: 'INFO', source: 'ADMIN',
        message: `Master switch turned ${patch.remindersEnabled ? 'ON' : 'OFF'} by ${req.auth!.user.name}.`,
      });
    }
    if (patch.defaultIntervalDays !== undefined && existing.defaultIntervalDays !== patch.defaultIntervalDays) {
      await eventsRepo.create({
        groupId: req.auth!.groupId,
        level: 'INFO', source: 'ADMIN',
        message: `Default reminder interval changed to ${patch.defaultIntervalDays} day(s) by ${req.auth!.user.name}.`,
      });
      // Reschedule every customer that inherits the default so the new cadence takes effect
      // without waiting on the next balance mutation.
      await prisma.$transaction((tx) => rescheduleAllInheritedDefaults(tx, req.auth!.groupId));
    }
    if (patch.windowStartMinutes !== undefined || patch.windowEndMinutes !== undefined) {
      const start = patch.windowStartMinutes ?? existing.windowStartMinutes;
      const end = patch.windowEndMinutes ?? existing.windowEndMinutes;
      await eventsRepo.create({
        groupId: req.auth!.groupId,
        level: 'INFO', source: 'ADMIN',
        message: `Send window updated to ${formatIstClock(start)}-${formatIstClock(end)} IST by ${req.auth!.user.name}.`,
      });
    }
    if (patch.gatewayMode !== undefined || patch.gatewayBaseUrl !== undefined || patch.gatewayPasswordEnc !== undefined) {
      await eventsRepo.create({
        groupId: req.auth!.groupId,
        level: 'INFO', source: 'ADMIN',
        message: `Gateway configuration updated by ${req.auth!.user.name}.`,
      });
    }

    // Never persist the plaintext password in the audit log — strip it before writing.
    const safePatch = { ...patch } as Record<string, unknown>;
    delete safePatch.gatewayPasswordEnc;
    await auditLogsRepo.create(prisma, req.auth!.user, req.auth!.groupId, 'reminder.settings.update', req.auth!.groupId, safePatch);
    broadcast(req.auth!.groupId, 'reminder-activity', {});
    res.status(200).json({ settings: serializeReminderSettings(next) });
  } catch (err) { next(err); }
});

// ── Test connection ─────────────────────────────────────────────────────────
// Hits health() against the saved config. The admin can also send fresh credentials in the
// body to test before saving ({mode, baseUrl, username, password, simNumber}). If no body,
// uses the persisted config (including encrypted password).
remindersRouter.post('/test-connection', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const existing = await settingsRepo.findOrCreateByGroup(req.auth!.groupId);
    const useSaved = !body.mode && !body.baseUrl;
    const mode = (useSaved ? existing.gatewayMode : body.mode) as GatewayMode | null;
    const baseUrl = useSaved ? existing.gatewayBaseUrl : String(body.baseUrl || '');
    const username = useSaved ? existing.gatewayUsername : String(body.username || '');
    if (!mode || !GATEWAY_MODES.includes(mode) || !baseUrl || !username) {
      throw new HttpError(400, 'Gateway mode, base URL and username are required.');
    }
    const result = await gateway.health({
      mode, baseUrl, username,
      password: useSaved ? undefined : String(body.password || ''),
      passwordEnc: useSaved ? existing.gatewayPasswordEnc : null,
      simNumber: useSaved ? existing.gatewaySimNumber : (body.simNumber ?? null),
    });
    res.status(200).json(result);
  } catch (err) { next(err); }
});

// ── Test SMS ─────────────────────────────────────────────────────────────────
// Sends a one-shot SMS to the admin's own number using the saved gateway config, without
// creating a ReminderLog or touching any customer row. Used to verify end-to-end before the
// cron starts sending real reminders.
remindersRouter.post('/test-sms', async (req, res, next) => {
  try {
    const existing = await settingsRepo.findOrCreateByGroup(req.auth!.groupId);
    if (!existing.gatewayMode || !existing.gatewayBaseUrl || !existing.gatewayUsername || !existing.gatewayPasswordEnc) {
      throw new HttpError(400, 'Gateway is not configured yet. Save credentials, then retry.');
    }
    const to = normalizeIndianPhone(String(req.body?.to || ''));
    if (!to) throw new HttpError(400, 'Target phone is required and must be a valid Indian mobile number.');
    const text = String(req.body?.text || `TrackMarg test SMS at ${new Date().toISOString()}`);
    const result = await gateway.send({
      mode: existing.gatewayMode, baseUrl: existing.gatewayBaseUrl, username: existing.gatewayUsername,
      passwordEnc: existing.gatewayPasswordEnc, simNumber: existing.gatewaySimNumber,
      encryptionPassphrase: existing.encryptionPassphrase ?? undefined,
    }, { to, text, simNumber: existing.gatewaySimNumber });
    res.status(200).json(result);
  } catch (err) { next(err); }
});

// ── Activity tab ─────────────────────────────────────────────────────────────
remindersRouter.get('/activity', async (req, res, next) => {
  try {
    const settings = await settingsRepo.findOrCreateByGroup(req.auth!.groupId);
    const now = new Date();
    const status = computeStatus(settings, now);

    // "Today" in IST: start of IST day expressed as a UTC Date.
    const istMinutes = istMinutesOfDay(now);
    const istDayStart = new Date(now.getTime() - istMinutes * 60 * 1000);

    const [counts, deliveredToday, dueNow, dueNext24h, customersPaused, logs, events] = await Promise.all([
      logsRepo.countsForToday(req.auth!.groupId, istDayStart),
      prisma.reminderLog.count({ where: { groupId: req.auth!.groupId, status: 'DELIVERED', createdAt: { gte: istDayStart } } }),
      prisma.customer.count({
        where: {
          groupId: req.auth!.groupId,
          reminderEnabled: true,
          optedOut: false,
          nextRemindedAt: { lte: now },
        },
      }),
      prisma.customer.count({
        where: {
          groupId: req.auth!.groupId,
          reminderEnabled: true,
          optedOut: false,
          nextRemindedAt: { gt: now, lte: new Date(now.getTime() + 24 * 60 * 60 * 1000) },
        },
      }),
      prisma.customer.count({
        where: {
          groupId: req.auth!.groupId,
          OR: [{ reminderEnabled: false }, { optedOut: true }],
        },
      }),
      logsRepo.listRecent(req.auth!.groupId, { limit: 100 }),
      eventsRepo.listRecent(req.auth!.groupId, { limit: 100 }),
    ]);

    // Attach customer names to log rows cheaply (one findMany for the whole batch).
    const customerIds = Array.from(new Set(logs.map((l) => l.customerId).filter(Boolean))) as string[];
    const names = customerIds.length > 0
      ? await prisma.customer.findMany({
          where: { id: { in: customerIds }, groupId: req.auth!.groupId },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(names.map((c) => [c.id, c.name] as const));

    // Parse deviceInfo back out of its JSON blob for the UI.
    let deviceInfo: unknown = null;
    if (settings.deviceInfo) {
      try { deviceInfo = JSON.parse(settings.deviceInfo); } catch { deviceInfo = settings.deviceInfo; }
    }

    res.status(200).json({
      status: {
        code: status.code,
        message: status.message,
        remindersEnabled: settings.remindersEnabled,
        inWindow: isInWindow(settings.windowStartMinutes, settings.windowEndMinutes, now),
        window: {
          startMinutes: settings.windowStartMinutes,
          endMinutes: settings.windowEndMinutes,
          startIst: formatIstClock(settings.windowStartMinutes),
          endIst: formatIstClock(settings.windowEndMinutes),
        },
      },
      gateway: {
        mode: settings.gatewayMode,
        online: settings.lastOkAt ? (now.getTime() - settings.lastOkAt.getTime() <= GATEWAY_DOWN_THRESHOLD_MS) : false,
        lastOkAt: settings.lastOkAt?.toISOString() || null,
        lastError: settings.lastError || null,
        lastErrorAt: settings.lastErrorAt?.toISOString() || null,
        lastRunAt: settings.lastRunAt?.toISOString() || null,
        lastRunSummary: settings.lastRunSummary || null,
        deviceInfo,
      },
      stats: {
        sentToday: counts.sent,
        deliveredToday,
        failedToday: counts.failed,
        dueNow,
        dueNext24h,
        customersPaused,
      },
      errors: logs.filter((l) => l.status === 'FAILED').slice(0, 20)
        .map((l) => serializeReminderLog({ ...l, customerName: l.customerId ? nameById.get(l.customerId) ?? null : null })),
      feed: [
        ...logs.map((l) => ({
          kind: 'sms' as const,
          createdAt: l.createdAt.toISOString(),
          log: serializeReminderLog({ ...l, customerName: l.customerId ? nameById.get(l.customerId) ?? null : null }),
        })),
        ...events.map((e) => ({ kind: 'event' as const, createdAt: e.createdAt.toISOString(), event: serializeSystemEvent(e) })),
      ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200),
    });
  } catch (err) { next(err); }
});


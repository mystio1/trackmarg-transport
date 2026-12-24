import { Router } from 'express';
import { prisma } from '../db/prisma.js';
import * as settingsRepo from '../db/repositories/reminderSettings.repository.js';
import * as logsRepo from '../db/repositories/reminderLogs.repository.js';
import * as eventsRepo from '../db/repositories/systemEvents.repository.js';
import * as auditLogsRepo from '../db/repositories/auditLogs.repository.js';
import {
  computeStatus, rescheduleAllInheritedDefaults, PHONE_OFFLINE_THRESHOLD_MS,
} from '../services/reminders.js';
import { assertKnownPlaceholders } from '../services/reminderTemplate.js';
import { istMinutesOfDay, isInWindow, formatIstClock } from '../services/istTime.js';
import {
  serializeReminderSettings, serializeReminderLog, serializeSystemEvent,
} from '../services/serializers.js';
import { broadcast } from '../services/sse.js';
import { requireRole } from '../middleware/auth.js';
import { HttpError } from '../middleware/errorHandler.js';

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

remindersRouter.put('/settings', async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};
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

    const existing = await settingsRepo.findOrCreateByGroup(req.auth!.groupId);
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
      const start = (patch.windowStartMinutes as number | undefined) ?? existing.windowStartMinutes;
      const end = (patch.windowEndMinutes as number | undefined) ?? existing.windowEndMinutes;
      await eventsRepo.create({
        groupId: req.auth!.groupId,
        level: 'INFO', source: 'ADMIN',
        message: `Send window updated to ${formatIstClock(start)}-${formatIstClock(end)} IST by ${req.auth!.user.name}.`,
      });
    }

    await auditLogsRepo.create(prisma, req.auth!.user, req.auth!.groupId, 'reminder.settings.update', req.auth!.groupId, patch);
    broadcast(req.auth!.groupId, 'reminder-activity', {});
    res.status(200).json({ settings: serializeReminderSettings(next) });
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

    const [counts, dueNow, dueNext24h, customersPaused, logs, events] = await Promise.all([
      logsRepo.countsForToday(req.auth!.groupId, istDayStart),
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
      phone: {
        name: settings.deviceName || null,
        sim: settings.deviceSim || null,
        online: settings.deviceLastSeenAt
          ? (now.getTime() - settings.deviceLastSeenAt.getTime() <= PHONE_OFFLINE_THRESHOLD_MS)
          : false,
        lastSeen: settings.deviceLastSeenAt?.toISOString() || null,
        error: settings.deviceError || null,
        nextCheckApproxMinutes: status.nextCheckApproxMinutes,
        lastRunAt: settings.lastRunAt?.toISOString() || null,
        lastRunSummary: settings.lastRunSummary || null,
        appVersion: settings.deviceAppVersion || null,
      },
      stats: {
        sentToday: counts.sent,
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


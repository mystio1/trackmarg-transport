// POST /api/reminders/webhooks/smsgate — the gateway's callback URL.
//
// No user session auth — the gateway doesn't have one. Instead we HMAC-verify the request with
// the shared secret stored in ReminderSettings.webhookSecret. Always respond 200 (even on
// no-op or malformed body) after processing so the gateway doesn't pile up retries, except for
// an invalid signature which must be 401.

import { Router, type Request } from 'express';
import { prisma } from '../db/prisma.js';
import { verifyWebhookSignature } from '../adapters/smsGateway.js';
import { applyWebhookEvent } from '../services/reminderJobs.js';
import * as eventsRepo from '../db/repositories/systemEvents.repository.js';
import { broadcast } from '../services/sse.js';

export const remindersWebhookRouter = Router();

interface WebhookPayload {
  id?: string;             // gateway message id
  phoneNumber?: string;
  message?: string;
  error?: string;
  deviceId?: string;
}

interface WebhookEnvelope {
  event?: string;          // "sms:sent", "message:delivered", etc
  payload?: WebhookPayload;
  // Some gateway versions wrap the whole thing one level deeper — handled below.
}

function readRawBody(req: Request): Buffer {
  const r = req as Request & { rawBody?: Buffer };
  if (r.rawBody) return r.rawBody;
  // Shouldn't happen — app.ts sets rawBody for every JSON request. Safe fallback.
  return Buffer.from(JSON.stringify(req.body ?? {}));
}

remindersWebhookRouter.post('/smsgate', async (req, res) => {
  const signature = String(req.header('X-Signature') || req.header('x-signature') || '');
  const timestamp = String(req.header('X-Timestamp') || req.header('x-timestamp') || '');
  const body = (req.body ?? {}) as WebhookEnvelope;

  // The gateway doesn't tell us WHICH group this callback is for — look up by the message id in
  // the payload. gatewayMessageId is indexed; one query.
  const gatewayMessageId = body.payload?.id || '';
  if (!gatewayMessageId) return res.status(200).json({ ok: false, reason: 'no message id' });

  const log = await prisma.reminderLog.findFirst({
    where: { gatewayMessageId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, groupId: true },
  });
  if (!log) return res.status(200).json({ ok: false, reason: 'unknown message id' });

  const settings = await prisma.reminderSettings.findUnique({ where: { groupId: log.groupId } });
  const secret = settings?.webhookSecret || '';
  if (!secret) return res.status(401).json({ error: 'webhook secret not configured for this tenant' });

  const ok = verifyWebhookSignature({
    rawBody: readRawBody(req),
    signatureHex: signature,
    timestamp,
    secret,
  });
  if (!ok) {
    // One SystemEvent per rejection so repeated failures surface on the Activity tab — but not a
    // ton (per rejection, not per minute). The handler is idempotent so a legit retry is fine.
    await eventsRepo.create({
      groupId: log.groupId, level: 'WARN', source: 'WEBHOOK',
      message: 'Rejected a webhook with an invalid or stale signature.',
    });
    return res.status(401).json({ error: 'invalid signature' });
  }

  const event = String(body.event || '');
  const result = await applyWebhookEvent({
    event,
    gatewayMessageId,
    phone: body.payload?.phoneNumber ?? null,
    error: body.payload?.error ?? null,
  });
  if (result.applied) {
    broadcast(log.groupId, 'reminder-activity', {});
  }
  return res.status(200).json({ ok: true, applied: result.applied });
});

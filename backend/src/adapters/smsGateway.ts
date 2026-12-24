// Adapter for capcom6/android-sms-gateway (docs.sms-gate.app).
//
// Three connection modes the admin picks in Settings:
//   local   — phone exposes the API on the LAN, http://<phone-ip>:8080
//   cloud   — https://api.sms-gate.app (the author's relay)
//   private — self-hosted gateway server (same API as cloud)
//
// Verified against docs.sms-gate.app and the capcom6/android-sms-gateway repo in the
// commit that introduced this file. Any deviation from the live docs is marked TODO.
//
// Auth: HTTP Basic (username + password shown inside the Android app). JWT via
//   /3rdparty/v1/auth/token is also supported by the gateway; not used here.
//
// Endpoints (3rd-party API, prefix differs per mode):
//   local:   http://<phone>:8080/3rdparty/v1
//   cloud:   https://api.sms-gate.app/3rdparty/v1
//   private: https://<host>/api/3rdparty/v1          (confirm with your deployment)
//     - TODO: private-mode path prefix comes from docs search hints, not a direct docs
//       page read. Check your private deploy's /api vs. /3rdparty root before shipping.
//
// Webhook events (new names; the legacy sms:* names also fire): message:sent,
// message:delivered, message:failed, message:cancelled. The adapter registers the legacy
// names too for compatibility with gateway versions < v1.20 — TODO: drop sms:* once prod
// settles on a version >= whatever renamed them.
//
// Signature: X-Signature hex HMAC-SHA256, X-Timestamp Unix seconds. Signed over
// (raw body + timestamp) with the Signing Key configured in the Android app's
// Settings > Webhooks > Signing Key. We generate that key server-side when the admin
// first configures the gateway and ask them to paste it into the app.

import { setTimeout as delay } from 'timers/promises';
import { config } from '../env.js';
import { decryptSecret } from '../services/crypto.js';
import { maskPhone } from '../services/maskPhone.js';

export type GatewayMode = 'local' | 'cloud' | 'private';

export interface GatewayConfig {
  mode: GatewayMode;
  baseUrl: string;     // e.g. http://192.168.1.42:8080 OR https://api.sms-gate.app OR https://my-private.example.com
  username: string;
  // Either a plaintext password (for test-connection before persisting) or an encrypted
  // blob from DB; adapter falls back to decrypting if it doesn't look like plaintext.
  password?: string;
  passwordEnc?: string | null;
  simNumber?: number | null;
  encryptionPassphrase?: string | null;
}

export interface SendRequest {
  to: string;          // normalized +91XXXXXXXXXX
  text: string;
  simNumber?: number | null;
}

export interface SendResult {
  ok: boolean;
  gatewayMessageId?: string;
  error?: string;
}

export interface GetStatusResult {
  state?: 'Pending' | 'Processed' | 'Sent' | 'Delivered' | 'Failed' | string;
  error?: string;
}

export interface HealthResult {
  ok: boolean;
  error?: string;
  deviceInfo?: unknown;
}

// Default HTTP timeout. Phones on LAN usually answer well under a second; cloud is <2s. 10s
// matches the spec and gives a slow 4G link time to connect.
const DEFAULT_TIMEOUT_MS = 10_000;

// Helpers ─────────────────────────────────────────────────────────────────────
function pathPrefix(mode: GatewayMode): string {
  if (mode === 'private') return '/api/3rdparty/v1';
  return '/3rdparty/v1';
}

function joinUrl(base: string, path: string): string {
  const b = base.endsWith('/') ? base.slice(0, -1) : base;
  const p = path.startsWith('/') ? path : `/${path}`;
  return b + p;
}

function basicAuth(cfg: GatewayConfig): string {
  // Decrypt on demand; if `password` is already plaintext (test-connection flow) use it.
  const pwd = cfg.password ?? (cfg.passwordEnc ? decryptSecret(cfg.passwordEnc) : '');
  if (!cfg.username || !pwd) throw new Error('Gateway credentials are not configured');
  return `Basic ${Buffer.from(`${cfg.username}:${pwd}`).toString('base64')}`;
}

async function request(
  cfg: GatewayConfig,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ status: number; json: unknown; text: string }> {
  const url = joinUrl(cfg.baseUrl, pathPrefix(cfg.mode) + path);
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'Authorization': basicAuth(cfg),
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error pages */ }
    return { status: res.status, json, text };
  } catch (err) {
    const e = err as Error & { name?: string; code?: string };
    if (e.name === 'AbortError') throw new Error('Gateway did not respond in time (10s)');
    throw new Error(`Gateway unreachable: ${e.message || String(err)}`);
  } finally {
    clearTimeout(t);
  }
}

function friendlyError(status: number, json: unknown, text: string): string {
  if (status === 401 || status === 403) return 'Gateway rejected credentials (check username and password in the Android app).';
  if (status === 400 && json && typeof json === 'object') {
    const msg = (json as { message?: string }).message;
    if (msg) return `Gateway said: ${msg}`;
  }
  if (status >= 500) return `Gateway server error (${status})`;
  return text?.slice(0, 200) || `Gateway returned HTTP ${status}`;
}

// Public API ──────────────────────────────────────────────────────────────────

/**
 * Enqueue an SMS at the gateway. On success, returns the gateway's message id — used later by
 * webhook / status-poll to attribute the final state back to the ReminderLog row.
 *
 * Dry-run mode (env GATEWAY_DRY_RUN=true): skip the HTTP, log the intent, pretend it succeeded.
 */
export async function send(cfg: GatewayConfig, req: SendRequest): Promise<SendResult> {
  if (config.gatewayDryRun) {
    // eslint-disable-next-line no-console
    console.log('[gateway:dry-run] send', maskPhone(req.to), `text=${req.text.slice(0, 40)}...`);
    return { ok: true, gatewayMessageId: `dryrun-${Date.now()}` };
  }
  try {
    const body: Record<string, unknown> = {
      message: req.text,
      phoneNumbers: [req.to],
    };
    const sim = req.simNumber ?? cfg.simNumber;
    if (sim) body.simNumber = sim;
    if (cfg.encryptionPassphrase) body.encryptionPassphrase = cfg.encryptionPassphrase;
    const r = await request(cfg, 'POST', '/messages', body);
    if (r.status >= 200 && r.status < 300 && r.json && typeof r.json === 'object') {
      const id = (r.json as { id?: string }).id;
      if (id) return { ok: true, gatewayMessageId: String(id) };
      return { ok: false, error: 'Gateway response had no message id' };
    }
    return { ok: false, error: friendlyError(r.status, r.json, r.text) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function getStatus(cfg: GatewayConfig, gatewayMessageId: string): Promise<GetStatusResult> {
  if (config.gatewayDryRun) return { state: 'Sent' };
  try {
    const r = await request(cfg, 'GET', `/messages/${encodeURIComponent(gatewayMessageId)}`);
    if (r.status === 404) return { error: 'Gateway has no record of that message id' };
    if (r.status >= 200 && r.status < 300 && r.json && typeof r.json === 'object') {
      const state = (r.json as { state?: string }).state;
      return { state };
    }
    return { error: friendlyError(r.status, r.json, r.text) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/**
 * Health check. Returns ok=true when the gateway responds to an authenticated request.
 * Hits GET /device so the deviceInfo (battery, Android version, etc.) can be surfaced on
 * the Activity tab's Sender phone card. Some gateway builds don't expose /device at the
 * 3rd-party path — fall back to GET /health or /webhooks (existence proves auth).
 */
export async function health(cfg: GatewayConfig): Promise<HealthResult> {
  if (config.gatewayDryRun) return { ok: true, deviceInfo: { dryRun: true } };
  try {
    // Try /device first (returns phone metadata); on 404 fall back to /webhooks which is
    // guaranteed by the auth docs.
    let r = await request(cfg, 'GET', '/device', undefined, 7_000);
    if (r.status === 404) r = await request(cfg, 'GET', '/webhooks', undefined, 7_000);
    if (r.status >= 200 && r.status < 300) {
      return { ok: true, deviceInfo: r.json };
    }
    return { ok: false, error: friendlyError(r.status, r.json, r.text) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * Register our webhook URL with the gateway for each event we care about, idempotently.
 * The gateway accepts one URL per event, so we:
 *   1. GET /webhooks — list existing registrations.
 *   2. For every event we need, if a webhook with the same (event, url) already exists,
 *      leave it alone. Otherwise POST /webhooks to create it.
 *
 * Events: the new `message:*` names are preferred (per docs changelog), but we also register
 * the legacy `sms:*` names so a gateway at an older version still delivers events.
 */
const EVENT_NAMES = [
  // Prefer the new names; the gateway rejects unknown ones with 400 and we just skip those.
  'message:sent', 'message:delivered', 'message:failed', 'message:cancelled',
  // Legacy — safe to co-register on older gateways; newer ones ignore the deprecated name.
  'sms:sent', 'sms:delivered', 'sms:failed',
] as const;

export async function registerWebhooks(cfg: GatewayConfig, webhookUrl: string): Promise<{ registered: string[]; skipped: string[]; errors: Array<{ event: string; error: string }> }> {
  if (config.gatewayDryRun) return { registered: [], skipped: [...EVENT_NAMES], errors: [] };
  const existing = await request(cfg, 'GET', '/webhooks').catch(() => ({ status: 0, json: [], text: '' }));
  const list = Array.isArray(existing.json) ? (existing.json as Array<{ event?: string; url?: string; id?: string }>) : [];
  const registered: string[] = [];
  const skipped: string[] = [];
  const errors: Array<{ event: string; error: string }> = [];
  for (const event of EVENT_NAMES) {
    const already = list.find((w) => w.event === event && w.url === webhookUrl);
    if (already) { skipped.push(event); continue; }
    try {
      const r = await request(cfg, 'POST', '/webhooks', { event, url: webhookUrl });
      if (r.status >= 200 && r.status < 300) registered.push(event);
      else if (r.status === 400) skipped.push(event); // gateway doesn't know this event name (old or new) — fine
      else errors.push({ event, error: friendlyError(r.status, r.json, r.text) });
    } catch (err) {
      errors.push({ event, error: (err as Error).message });
    }
    await delay(50); // be nice to the gateway's rate limiter
  }
  return { registered, skipped, errors };
}

/**
 * Verify an incoming webhook signature. See the "Webhooks" docs page:
 *   - X-Signature: hex-encoded HMAC-SHA256
 *   - X-Timestamp: Unix seconds, used in signature + optional freshness check
 *   - Signing input: raw request body bytes + timestamp string
 *
 * Returns true on match. Uses constant-time comparison via crypto.timingSafeEqual.
 * Reject stale timestamps too (default window: 5 minutes) — a replayed capture of an old
 * callback should not be able to retrigger our scheduling logic.
 */
export function verifyWebhookSignature(opts: {
  rawBody: Buffer | string;
  signatureHex: string;
  timestamp: string;
  secret: string;
  maxAgeSeconds?: number;
  now?: number; // test seam
}): boolean {
  const { rawBody, signatureHex, timestamp, secret } = opts;
  if (!signatureHex || !timestamp || !secret) return false;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const maxAge = opts.maxAgeSeconds ?? 300;
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) return false;
  if (Math.abs(now - tsNum) > maxAge) return false;
  // HMAC-SHA256(secret, body || timestamp) — note the gateway concatenates the timestamp
  // string to the raw body bytes, not JSON-wrapped.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createHmac, timingSafeEqual } = require('crypto') as typeof import('crypto');
  const mac = createHmac('sha256', secret);
  mac.update(typeof rawBody === 'string' ? Buffer.from(rawBody) : rawBody);
  mac.update(String(timestamp));
  const expected = mac.digest();
  let provided: Buffer;
  try { provided = Buffer.from(signatureHex, 'hex'); } catch { return false; }
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(expected, provided);
}

// Kept as a separate export so tests + the test-connection endpoint can hit it without going
// through the DB-backed config load.
export async function testConnection(cfg: GatewayConfig): Promise<HealthResult> {
  return health(cfg);
}

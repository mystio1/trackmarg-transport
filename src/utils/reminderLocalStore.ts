// Local-only reminder store — keeps every bit of reminder state (settings, per-customer prefs,
// activity logs, device heartbeat) in localStorage, so the Reminder Activity tab works without
// needing the matching backend migration to be deployed yet. The scheduler logic here mirrors
// backend/src/services/reminders.ts one-for-one; switching to the real backend later just means
// swapping these function bodies in AppContext back to apiRequest(...) calls — the exported
// signatures match the backend's wire shape on purpose.
//
// All times are UTC Date / ISO; IST is handled only for the send-window check.
import type {
  Customer, Trip, SavedBill, ReminderActivity, ReminderLog, ReminderSettings, ReminderStatusCode,
  SystemEvent, ReminderFeedRow,
} from '../types';

// ── Keys ─────────────────────────────────────────────────────────────────────
// Scoped by group code so if an admin signs out of one business and into another on the same
// machine, each business keeps its own local reminder state.
const prefix = (groupCode: string, key: string) => `reminders:${groupCode}:${key}`;
const KEY_SETTINGS = 'settings';
const KEY_CUSTOMER_PREFS = 'customers';
const KEY_LOGS = 'logs';
const KEY_EVENTS = 'events';
const KEY_DEVICE = 'device';

// ── Shapes ───────────────────────────────────────────────────────────────────
interface LocalCustomerPrefs {
  reminderEnabled: boolean;
  intervalDays: number | null; // null = inherit group default
  optedOut: boolean;
  lastRemindedAt: string | null;
  nextRemindedAt: string | null;
  claimedUntil: string | null;
}

interface LocalDeviceHeartbeat {
  name: string | null;
  sim: string | null;
  appVersion: string | null;
  lastSeenAt: string | null;
  error: string | null;
  lastRunAt: string | null;
  lastRunSummary: string | null;
}

interface LocalStoreGroup {
  settings: ReminderSettings;
  customerPrefs: Record<string, LocalCustomerPrefs>;
  logs: ReminderLog[];
  events: SystemEvent[];
  device: LocalDeviceHeartbeat;
}

const DEFAULT_SETTINGS: ReminderSettings = {
  remindersEnabled: true,
  defaultIntervalDays: 7,
  windowStartMinutes: 540,
  windowEndMinutes: 1200,
  maxPerRun: 25,
  messageTemplate: 'Namaste {name}, Rs {amount} is pending at {shop}. Please pay at the earliest. - {shop}',
  gateway: { mode: null, hasPassword: false, simNumber: null, encryptionPassphraseSet: false },
  health: {},
};

const DEFAULT_PREFS: LocalCustomerPrefs = {
  reminderEnabled: true,
  intervalDays: null,
  optedOut: false,
  lastRemindedAt: null,
  nextRemindedAt: null,
  claimedUntil: null,
};

// ── Persistence helpers (silently tolerate quota errors / disabled storage) ──
function read<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch { return fallback; }
}

function write(key: string, value: unknown): void {
  try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
}

function loadGroup(groupCode: string): LocalStoreGroup {
  return {
    settings: read<ReminderSettings>(prefix(groupCode, KEY_SETTINGS), DEFAULT_SETTINGS),
    customerPrefs: read<Record<string, LocalCustomerPrefs>>(prefix(groupCode, KEY_CUSTOMER_PREFS), {}),
    logs: read<ReminderLog[]>(prefix(groupCode, KEY_LOGS), []),
    events: read<SystemEvent[]>(prefix(groupCode, KEY_EVENTS), []),
    device: read<LocalDeviceHeartbeat>(prefix(groupCode, KEY_DEVICE), {
      name: null, sim: null, appVersion: null,
      lastSeenAt: null, error: null, lastRunAt: null, lastRunSummary: null,
    }),
  };
}

function saveSettings(groupCode: string, settings: ReminderSettings): void {
  write(prefix(groupCode, KEY_SETTINGS), settings);
}
function saveCustomerPrefs(groupCode: string, prefs: Record<string, LocalCustomerPrefs>): void {
  write(prefix(groupCode, KEY_CUSTOMER_PREFS), prefs);
}
function saveLogs(groupCode: string, logs: ReminderLog[]): void {
  write(prefix(groupCode, KEY_LOGS), logs.slice(0, 300));
}
function saveEvents(groupCode: string, events: SystemEvent[]): void {
  write(prefix(groupCode, KEY_EVENTS), events.slice(0, 300));
}
function saveDevice(groupCode: string, device: LocalDeviceHeartbeat): void {
  write(prefix(groupCode, KEY_DEVICE), device);
}

// ── Time + template helpers (copies of the backend helpers, kept here so this module is
// self-contained and can be dropped into the backend swap later) ──
const IST_OFFSET_MINUTES = 330;
function istMinutesOfDay(date: Date = new Date()): number {
  const utc = date.getUTCHours() * 60 + date.getUTCMinutes();
  return ((utc + IST_OFFSET_MINUTES) % 1440 + 1440) % 1440;
}
function isInWindow(startMinutes: number, endMinutes: number, date: Date = new Date()): boolean {
  const m = istMinutesOfDay(date);
  if (startMinutes <= endMinutes) return m >= startMinutes && m < endMinutes;
  return m >= startMinutes || m < endMinutes;
}
function minutesUntilWindowOpens(startMinutes: number, endMinutes: number, now: Date = new Date()): number {
  if (isInWindow(startMinutes, endMinutes, now)) return 0;
  const m = istMinutesOfDay(now);
  if (startMinutes <= endMinutes) {
    if (m < startMinutes) return startMinutes - m;
    return 1440 - m + startMinutes;
  }
  return startMinutes - m;
}
function formatIstClock(minutes: number): string {
  const h = Math.floor(minutes / 60), mn = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(mn).padStart(2, '0')}`;
}
function formatIndianAmount(amount: number): string {
  const whole = Math.trunc(Math.abs(amount));
  const frac = Math.round((Math.abs(amount) - whole) * 100);
  const wholeStr = String(whole);
  const last3 = wholeStr.slice(-3);
  const rest = wholeStr.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
  const sign = amount < 0 ? '-' : '';
  if (frac === 0) return `${sign}${grouped}`;
  return `${sign}${grouped}.${String(frac).padStart(2, '0')}`;
}
const PLACEHOLDER_RE = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;
const ALLOWED_PLACEHOLDERS = new Set(['name', 'amount', 'shop']);
export function findUnknownPlaceholders(template: string): string[] {
  const out = new Set<string>();
  for (const m of template.matchAll(PLACEHOLDER_RE)) {
    if (!ALLOWED_PLACEHOLDERS.has(m[1])) out.add(m[1]);
  }
  return [...out];
}
function renderTemplate(template: string, values: { name: string; amount: number; shop: string }): string {
  const resolved: Record<string, string> = {
    name: values.name, amount: formatIndianAmount(values.amount), shop: values.shop,
  };
  return template.replace(PLACEHOLDER_RE, (_, key: string) => resolved[key] ?? '');
}

// ── Outstanding-balance computation (derived from in-memory trips + bills + advance) ─────────
// Mirrors backend/src/services/reminders.ts's computeOutstanding, but reads from whatever the
// AppContext already has in state — no extra fetch.
export function computeOutstandingLocal(
  customerId: string,
  trips: Trip[],
  bills: SavedBill[],
  customers: Customer[],
): number {
  // The frontend's SavedBill wire shape doesn't carry per-bill paidAmount directly — it uses
  // 'received'. Same for netPayable. See src/types/index.ts.
  const unpaidTripSum = trips
    .filter(t => t.customerId === customerId && !t.isPaid && t.status !== 'rejected'
      // billed trips are counted via their Bill row below, not twice
      && !bills.some(b => !b.deleted && b.trips?.some(l => l.tripId === t.id)))
    .reduce((s, t) => s + Math.max(0, Number(t.amount || 0) - Number(t.paidAmount || 0)), 0);
  const unpaidBillSum = bills
    .filter(b => b.customerId === customerId && !b.deleted)
    .reduce((s, b) => s + Math.max(0, Number(b.netPayable || 0) - Number(b.received || 0)), 0);
  const advance = customers.find(c => c.id === customerId)?.advanceBalance || 0;
  return Math.max(0, unpaidTripSum + unpaidBillSum - Number(advance));
}

// ── Public API (methods consumed by AppContext) ──────────────────────────────

export function getSettings(groupCode: string): ReminderSettings {
  return loadGroup(groupCode).settings;
}

export function setSettings(groupCode: string, patch: Partial<ReminderSettings>): ReminderSettings {
  if (patch.messageTemplate) {
    const bad = findUnknownPlaceholders(patch.messageTemplate);
    if (bad.length > 0) {
      throw new Error(`Unknown placeholder${bad.length === 1 ? '' : 's'} in template: ${bad.map(n => `{${n}}`).join(', ')}. Allowed: {name}, {amount}, {shop}.`);
    }
  }
  const prev = loadGroup(groupCode).settings;
  const next: ReminderSettings = { ...prev, ...patch };
  saveSettings(groupCode, next);

  // Audit the schedule-shaping fields so the admin can see what's changed on the Activity feed.
  if (patch.remindersEnabled !== undefined && patch.remindersEnabled !== prev.remindersEnabled) {
    pushEvent(groupCode, 'INFO', 'ADMIN', `Master switch turned ${patch.remindersEnabled ? 'ON' : 'OFF'}.`);
  }
  if (patch.defaultIntervalDays !== undefined && patch.defaultIntervalDays !== prev.defaultIntervalDays) {
    pushEvent(groupCode, 'INFO', 'ADMIN', `Default reminder interval changed to ${patch.defaultIntervalDays} day(s).`);
  }
  if (patch.windowStartMinutes !== undefined || patch.windowEndMinutes !== undefined) {
    pushEvent(groupCode, 'INFO', 'ADMIN', `Send window updated to ${formatIstClock(next.windowStartMinutes)}-${formatIstClock(next.windowEndMinutes)} IST.`);
  }
  return next;
}

export function getCustomerPrefs(groupCode: string, customerId: string): LocalCustomerPrefs {
  const map = loadGroup(groupCode).customerPrefs;
  return map[customerId] ?? DEFAULT_PREFS;
}

export function setCustomerPrefs(
  groupCode: string,
  customerId: string,
  patch: {
    reminderEnabled?: boolean;
    intervalDays?: number | null;
    useDefaultInterval?: boolean;
    optedOut?: boolean;
  },
  context: { trips: Trip[]; bills: SavedBill[]; customers: Customer[] },
): LocalCustomerPrefs {
  const group = loadGroup(groupCode);
  const prev = group.customerPrefs[customerId] ?? { ...DEFAULT_PREFS };
  const next: LocalCustomerPrefs = { ...prev };

  if (typeof patch.reminderEnabled === 'boolean') next.reminderEnabled = patch.reminderEnabled;
  if (typeof patch.optedOut === 'boolean') next.optedOut = patch.optedOut;

  let intervalChanged = false;
  if (patch.useDefaultInterval) {
    if (next.intervalDays !== null) intervalChanged = true;
    next.intervalDays = null;
  } else if (patch.intervalDays !== undefined) {
    const n = patch.intervalDays === null ? null : Number(patch.intervalDays);
    if (n !== null && (!Number.isInteger(n) || n <= 0)) {
      throw new Error('intervalDays must be a positive whole number or null');
    }
    if (n !== next.intervalDays) intervalChanged = true;
    next.intervalDays = n;
  }

  // Apply the same rules as the backend's setReminderPrefs.
  if (patch.reminderEnabled === false || patch.optedOut === true) {
    next.nextRemindedAt = null;
    next.claimedUntil = null;
  } else if (intervalChanged) {
    const outstanding = computeOutstandingLocal(customerId, context.trips, context.bills, context.customers);
    if (outstanding <= 0) {
      next.nextRemindedAt = null; next.claimedUntil = null;
    } else {
      const interval = (next.intervalDays ?? group.settings.defaultIntervalDays) * 24 * 60 * 60 * 1000;
      const anchor = next.lastRemindedAt ? Date.parse(next.lastRemindedAt) : Date.now();
      next.nextRemindedAt = new Date(anchor + interval).toISOString();
      next.claimedUntil = null;
    }
  }

  group.customerPrefs[customerId] = next;
  saveCustomerPrefs(groupCode, group.customerPrefs);
  return next;
}

export function scheduleOnBalanceChange(
  groupCode: string,
  customerId: string,
  context: { trips: Trip[]; bills: SavedBill[]; customers: Customer[] },
): void {
  const group = loadGroup(groupCode);
  const prefs = group.customerPrefs[customerId] ?? { ...DEFAULT_PREFS };
  const outstanding = computeOutstandingLocal(customerId, context.trips, context.bills, context.customers);
  if (outstanding <= 0) {
    if (prefs.nextRemindedAt || prefs.claimedUntil) {
      group.customerPrefs[customerId] = { ...prefs, nextRemindedAt: null, claimedUntil: null };
      saveCustomerPrefs(groupCode, group.customerPrefs);
    }
    return;
  }
  // Already queued — leave it alone (matches the backend: adding a second trip doesn't push the
  // reminder back).
  if (prefs.nextRemindedAt) return;
  const interval = (prefs.intervalDays ?? group.settings.defaultIntervalDays) * 24 * 60 * 60 * 1000;
  const anchor = prefs.lastRemindedAt ? Date.parse(prefs.lastRemindedAt) : Date.now();
  group.customerPrefs[customerId] = { ...prefs, nextRemindedAt: new Date(anchor + interval).toISOString(), claimedUntil: null };
  saveCustomerPrefs(groupCode, group.customerPrefs);
}

export function remindNow(
  groupCode: string,
  customerId: string,
  context: { trips: Trip[]; bills: SavedBill[]; customers: Customer[] },
): void {
  const outstanding = computeOutstandingLocal(customerId, context.trips, context.bills, context.customers);
  if (outstanding <= 0) throw new Error('This customer has no outstanding balance to remind about.');
  const group = loadGroup(groupCode);
  const prefs = group.customerPrefs[customerId] ?? { ...DEFAULT_PREFS };
  group.customerPrefs[customerId] = { ...prefs, reminderEnabled: true, nextRemindedAt: new Date().toISOString(), claimedUntil: null };
  saveCustomerPrefs(groupCode, group.customerPrefs);
}

// ── Simulated device + send flow (local only) ────────────────────────────────
// With no real Android app on the other end, these two methods exist so the admin can drive the
// activity tab themself: click "Simulate check-in" to flip the status to RUNNING; click
// "Simulate send all due" to burn through the queue and generate SENT log rows.

export function simulateDeviceCheckIn(groupCode: string): void {
  const now = new Date().toISOString();
  const group = loadGroup(groupCode);
  const wasOffline = !group.device.lastSeenAt ||
    (Date.now() - Date.parse(group.device.lastSeenAt) > 35 * 60 * 1000);
  const next: LocalDeviceHeartbeat = {
    ...group.device,
    name: group.device.name ?? 'Simulated phone',
    sim: group.device.sim ?? 'Local simulator',
    appVersion: group.device.appVersion ?? '1.0.0-local',
    lastSeenAt: now,
    error: null,
  };
  saveDevice(groupCode, next);
  if (wasOffline) pushEvent(groupCode, 'INFO', 'DEVICE', 'Phone is back online.');
}

export function simulateSendAllDue(
  groupCode: string,
  context: { trips: Trip[]; bills: SavedBill[]; customers: Customer[] },
): { sent: number; failed: number } {
  const group = loadGroup(groupCode);
  // Bring the device online before this run so the status is RUNNING.
  simulateDeviceCheckIn(groupCode);
  if (!group.settings.remindersEnabled) return { sent: 0, failed: 0 };
  if (!isInWindow(group.settings.windowStartMinutes, group.settings.windowEndMinutes)) return { sent: 0, failed: 0 };

  const now = Date.now();
  const due = context.customers.filter(c => {
    const prefs = group.customerPrefs[c.id] ?? DEFAULT_PREFS;
    if (!prefs.reminderEnabled || prefs.optedOut) return false;
    if (!prefs.nextRemindedAt || Date.parse(prefs.nextRemindedAt) > now) return false;
    if (prefs.claimedUntil && Date.parse(prefs.claimedUntil) > now) return false;
    return true;
  }).slice(0, group.settings.maxPerRun);

  const groupName = group.device.name || 'Your Business';
  let sent = 0;
  for (const c of due) {
    const amount = computeOutstandingLocal(c.id, context.trips, context.bills, context.customers);
    if (amount <= 0) continue;
    const message = renderTemplate(group.settings.messageTemplate, { name: c.name, amount, shop: groupName });
    const nowIso = new Date().toISOString();
    const log: ReminderLog = {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      customerId: c.id,
      customerName: c.name,
      toPhone: c.phone || '',
      sender: group.device.sim || 'Local simulator',
      message,
      status: 'SENT',
      attempts: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    group.logs.unshift(log);
    const prefs = group.customerPrefs[c.id] ?? { ...DEFAULT_PREFS };
    const interval = (prefs.intervalDays ?? group.settings.defaultIntervalDays) * 24 * 60 * 60 * 1000;
    group.customerPrefs[c.id] = {
      ...prefs,
      lastRemindedAt: new Date().toISOString(),
      nextRemindedAt: new Date(Date.now() + interval).toISOString(),
      claimedUntil: null,
    };
    sent += 1;
  }

  group.device.lastRunAt = new Date().toISOString();
  group.device.lastRunSummary = `Sent ${sent}, failed 0`;
  saveLogs(groupCode, group.logs);
  saveCustomerPrefs(groupCode, group.customerPrefs);
  saveDevice(groupCode, group.device);
  return { sent, failed: 0 };
}

function pushEvent(groupCode: string, level: SystemEvent['level'], source: SystemEvent['source'], message: string): void {
  const group = loadGroup(groupCode);
  group.events.unshift({
    id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    level, source, message, createdAt: new Date().toISOString(),
  });
  saveEvents(groupCode, group.events);
}

// ── Activity (what the Reminder Activity page renders) ────────────────────────
export function buildActivity(
  groupCode: string,
  context: { trips: Trip[]; bills: SavedBill[]; customers: Customer[] },
): ReminderActivity {
  const group = loadGroup(groupCode);
  const now = new Date();
  const istMinutes = istMinutesOfDay(now);
  const istDayStart = new Date(now.getTime() - istMinutes * 60 * 1000);

  // Map the local device simulator onto the new gateway-centric status codes.
  const statusCode = ((): ReminderStatusCode => {
    if (!group.settings.remindersEnabled) return 'OFF';
    if (!group.device.lastSeenAt) return 'NOT_CONFIGURED';
    if (now.getTime() - Date.parse(group.device.lastSeenAt) > 15 * 60 * 1000) return 'GATEWAY_DOWN';
    if (group.device.error) return 'GATEWAY_ERROR';
    if (!isInWindow(group.settings.windowStartMinutes, group.settings.windowEndMinutes, now)) return 'WAITING';
    return 'RUNNING';
  })();

  const statusMessage = (() => {
    switch (statusCode) {
      case 'OFF': return 'Master switch is OFF. No reminders are being sent.';
      case 'NOT_CONFIGURED': return 'Gateway not configured. Tap "Simulate check-in" below to try the flow locally.';
      case 'GATEWAY_DOWN': {
        const mins = Math.round((now.getTime() - Date.parse(group.device.lastSeenAt!)) / 60000);
        return `Gateway hasn't responded OK for ${mins} minutes.`;
      }
      case 'GATEWAY_ERROR': return group.device.error!;
      case 'WAITING': {
        const mins = minutesUntilWindowOpens(group.settings.windowStartMinutes, group.settings.windowEndMinutes, now);
        return `Outside send window — next check in about ${mins} min.`;
      }
      case 'RUNNING': return 'Reminders are being sent on schedule.';
    }
  })();

  // Stat counts.
  const todayStart = istDayStart.getTime();
  const sentToday = group.logs.filter(l => l.status === 'SENT' && Date.parse(l.createdAt) >= todayStart).length;
  const deliveredToday = group.logs.filter(l => l.status === 'DELIVERED' && Date.parse(l.createdAt) >= todayStart).length;
  const failedToday = group.logs.filter(l => l.status === 'FAILED' && Date.parse(l.createdAt) >= todayStart).length;
  let dueNow = 0;
  let dueNext24h = 0;
  let customersPaused = 0;
  for (const c of context.customers) {
    const prefs = group.customerPrefs[c.id] ?? DEFAULT_PREFS;
    if (!prefs.reminderEnabled || prefs.optedOut) {
      customersPaused += 1; continue;
    }
    if (prefs.nextRemindedAt) {
      const t = Date.parse(prefs.nextRemindedAt);
      if (t <= now.getTime()) dueNow += 1;
      else if (t <= now.getTime() + 24 * 60 * 60 * 1000) dueNext24h += 1;
    }
  }

  // Feed: merge logs + events, newest first.
  const feed: ReminderFeedRow[] = [
    ...group.logs.map(l => ({ kind: 'sms' as const, createdAt: l.createdAt, log: l })),
    ...group.events.map(e => ({ kind: 'event' as const, createdAt: e.createdAt, event: e })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 200);

  return {
    status: {
      code: statusCode,
      message: statusMessage,
      remindersEnabled: group.settings.remindersEnabled,
      inWindow: isInWindow(group.settings.windowStartMinutes, group.settings.windowEndMinutes, now),
      window: {
        startMinutes: group.settings.windowStartMinutes,
        endMinutes: group.settings.windowEndMinutes,
        startIst: formatIstClock(group.settings.windowStartMinutes),
        endIst: formatIstClock(group.settings.windowEndMinutes),
      },
    },
    gateway: {
      mode: null,
      online: group.device.lastSeenAt
        ? (now.getTime() - Date.parse(group.device.lastSeenAt) <= 15 * 60 * 1000)
        : false,
      lastOkAt: group.device.lastSeenAt,
      lastError: group.device.error,
      lastErrorAt: group.device.error ? group.device.lastSeenAt : null,
      lastRunAt: group.device.lastRunAt,
      lastRunSummary: group.device.lastRunSummary,
      deviceInfo: group.device.appVersion ? { appVersion: group.device.appVersion } : null,
    },
    stats: { sentToday, deliveredToday, failedToday, dueNow, dueNext24h, customersPaused },
    errors: group.logs.filter(l => l.status === 'FAILED').slice(0, 20),
    feed,
  };
}

// Convenience export so AppContext can overlay the local reminder prefs onto a Customer.
export function overlayPrefsOnCustomer(groupCode: string, customer: Customer): Customer {
  const prefs = getCustomerPrefs(groupCode, customer.id);
  return {
    ...customer,
    reminderEnabled: prefs.reminderEnabled,
    intervalDays: prefs.intervalDays,
    optedOut: prefs.optedOut,
    lastRemindedAt: prefs.lastRemindedAt ?? undefined,
    nextRemindedAt: prefs.nextRemindedAt ?? undefined,
  };
}

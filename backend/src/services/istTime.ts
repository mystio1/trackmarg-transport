// Asia/Kolkata = UTC+5:30, no DST. Used for the reminder send window check and for formatting
// activity timestamps on the wire. Doing the offset arithmetic by hand (rather than Intl.DateTimeFormat
// with a timeZone option) keeps this testable with deterministic inputs — the formatter would
// otherwise depend on the running process's ICU data.
const IST_OFFSET_MINUTES = 330; // 5h30m

// Minutes-from-midnight IST for the given UTC Date. Range 0..1439.
export function istMinutesOfDay(date: Date = new Date()): number {
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  return ((utcMinutes + IST_OFFSET_MINUTES) % 1440 + 1440) % 1440;
}

// Is the given moment inside [startMinutes, endMinutes] IST? Endpoints inclusive on start,
// exclusive on end — matching how a "09:00 to 20:00" window is normally read ("close at 8 PM",
// not "last send at 8 PM sharp").
export function isInWindow(startMinutes: number, endMinutes: number, date: Date = new Date()): boolean {
  const m = istMinutesOfDay(date);
  // Normal daytime window.
  if (startMinutes <= endMinutes) return m >= startMinutes && m < endMinutes;
  // Window wraps past midnight (e.g. 22:00 to 02:00) — then "inside" means m >= start OR m < end.
  return m >= startMinutes || m < endMinutes;
}

// Pretty IST clock, e.g. "14:35". Used by activity messages on the wire.
export function formatIstClock(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// Number of minutes until the next time the window opens, counted from `now`. Returns 0 when
// already inside the window. Caller uses this to compute an approximate "next check" the device
// can display when the window is currently closed.
export function minutesUntilWindowOpens(
  startMinutes: number,
  endMinutes: number,
  now: Date = new Date(),
): number {
  if (isInWindow(startMinutes, endMinutes, now)) return 0;
  const m = istMinutesOfDay(now);
  // Normal window: before start today, or after end today (open tomorrow at start).
  if (startMinutes <= endMinutes) {
    if (m < startMinutes) return startMinutes - m;
    return 1440 - m + startMinutes;
  }
  // Wrapping window (start > end): outside means endMinutes <= m < startMinutes.
  return startMinutes - m;
}

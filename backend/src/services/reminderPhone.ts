// Normalize an Indian phone number to the E.164 `+91XXXXXXXXXX` shape the SMS sender expects.
// Returns null when the input can't be reduced to a 10-digit mobile number — the caller then
// decides whether that's a validation error (admin-side input) or a silent skip (scheduler).
//
// Accepts, in order:
//   - leading "+91" or "91" country code (trimmed off)
//   - leading "0" trunk prefix (trimmed off)
//   - interior spaces, dashes, parens (stripped)
// Rejects anything that isn't exactly 10 digits after cleanup, or that starts with 0-5 (the
// first digit of an Indian mobile is 6-9 — a landline won't be reachable by SMS anyway).
export function normalizeIndianPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // Strip every non-digit except the leading +.
  const cleaned = String(raw).replace(/[^0-9+]/g, '');
  let digits = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
  if (digits.startsWith('91') && digits.length === 12) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  if (!/^[6-9]/.test(digits)) return null;
  return `+91${digits}`;
}

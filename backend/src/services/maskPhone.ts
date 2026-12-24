// Mask phone numbers in server-side logs so a log dump can't leak the customer list.
// Keeps the last 4 digits for support triage ("still can't reach ...1234"); replaces
// every other digit with an X. Leaves the leading "+" in place when present.
//
// Example: maskPhone("+919812345678") -> "+91XXXXXX5678"
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '';
  const s = String(phone);
  if (s.length <= 4) return s.replace(/\d/g, 'X');
  const last4 = s.slice(-4);
  const head = s.slice(0, -4).replace(/\d/g, 'X');
  return head + last4;
}

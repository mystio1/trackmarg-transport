import { HttpError } from '../middleware/errorHandler.js';

// Allowed placeholders in a reminder message template. New ones must be added here AND to
// renderTemplate's `values` object, so an admin who typos `{address}` gets a clear 400 instead
// of a silently-unreplaced token going out over SMS.
export const TEMPLATE_PLACEHOLDERS = ['name', 'amount', 'shop'] as const;
export type TemplatePlaceholder = typeof TEMPLATE_PLACEHOLDERS[number];

const PLACEHOLDER_RE = /\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g;

// Indian comma grouping: 1,23,456 (not 123,456). Trailing .00 trimmed.
export function formatIndianAmount(amount: number): string {
  const whole = Math.trunc(Math.abs(amount));
  const frac = Math.round((Math.abs(amount) - whole) * 100);
  const wholeStr = String(whole);
  // Group: last 3 digits, then pairs. e.g. 1234567 -> 12,34,567.
  const last3 = wholeStr.slice(-3);
  const rest = wholeStr.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
  const sign = amount < 0 ? '-' : '';
  if (frac === 0) return `${sign}${grouped}`;
  return `${sign}${grouped}.${String(frac).padStart(2, '0')}`;
}

// Validate a template against the known-placeholder set. Returns the list of offenders so the
// API can name them in the error; empty means the template is safe to store.
export function findUnknownPlaceholders(template: string): string[] {
  const unknown = new Set<string>();
  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    const name = match[1];
    if (!(TEMPLATE_PLACEHOLDERS as readonly string[]).includes(name)) unknown.add(name);
  }
  return [...unknown];
}

// Throws HttpError(400) for an unknown placeholder — called by the settings PUT route AND by
// renderTemplate (so a bad template that somehow made it into the DB can't silently garble an
// outbound SMS).
export function assertKnownPlaceholders(template: string): void {
  const unknown = findUnknownPlaceholders(template);
  if (unknown.length > 0) {
    throw new HttpError(
      400,
      `Unknown placeholder${unknown.length === 1 ? '' : 's'} in template: ${unknown.map(n => `{${n}}`).join(', ')}. Allowed: ${TEMPLATE_PLACEHOLDERS.map(n => `{${n}}`).join(', ')}.`,
    );
  }
}

export function renderTemplate(
  template: string,
  values: { name: string; amount: number; shop: string },
): string {
  assertKnownPlaceholders(template);
  const resolved: Record<TemplatePlaceholder, string> = {
    name: values.name,
    amount: formatIndianAmount(values.amount),
    shop: values.shop,
  };
  return template.replace(PLACEHOLDER_RE, (_, key: string) => resolved[key as TemplatePlaceholder] ?? '');
}

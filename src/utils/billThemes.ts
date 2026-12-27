// Bill theme catalog + colour helpers. Ported from excavator-manager's src/lib/bill-themes.ts
// (same author's sister project), with the free/premium gating and Zod schema stripped — this
// codebase doesn't have plans, so every theme is available to every admin.

export const BILL_THEMES = [
  { id: 'classic', name: 'Classic', hint: 'Coloured table header and total' },
  { id: 'ledger',  name: 'Ledger',  hint: 'Full black grid' },
  { id: 'clean',   name: 'Clean',   hint: 'Thin lines, minimal ink' },
  { id: 'compact', name: 'Compact', hint: 'Small spacing for long bills' },
  { id: 'slip',    name: 'Slip',    hint: 'Narrow slip for thermal printers' },
  { id: 'banner',  name: 'Banner',  hint: 'Full-width coloured header' },
  { id: 'side',    name: 'Side strip', hint: 'Colour strip down the left edge' },
  { id: 'twin',    name: 'Twin rule',  hint: 'Double rules and serif headings' },
  { id: 'hazard',  name: 'Hazard',  hint: 'Site stripes at top and bottom' },
  { id: 'route',   name: 'Route',   hint: 'Timeline of stops, for transport' },
  { id: 'blocks',  name: 'Blocks',  hint: 'Soft rounded panels' },
  { id: 'total',   name: 'Big total', hint: 'Large title and total' },
  { id: 'letter',  name: 'Letterhead', hint: 'Framed, with a centred letterhead' },
] as const;

export type ThemeId = (typeof BILL_THEMES)[number]['id'];
/** Preserves the pre-theme printable layout — the default until an admin picks a theme. */
export const ORIGINAL_LOOK = 'original';
export type BillThemeChoice = typeof ORIGINAL_LOOK | ThemeId;

export const COLOR_PRESETS = [
  { value: '#1f4e8c', name: 'Blue' },
  { value: '#166534', name: 'Green' },
  { value: '#b45309', name: 'Amber' },
  { value: '#9f1239', name: 'Red' },
  { value: '#1f2937', name: 'Charcoal' },
  { value: '#0B2B5E', name: 'Shivam navy' }, // matches the existing primaryColor default
] as const;

export function isKnownTheme(id: string): boolean {
  return id === ORIGINAL_LOOK || BILL_THEMES.some(t => t.id === id);
}

export function normalizeThemeId(id: unknown): BillThemeChoice {
  if (typeof id === 'string' && isKnownTheme(id)) return id as BillThemeChoice;
  return ORIGINAL_LOOK;
}

export function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

// ── Colour helpers (WCAG-accurate, no 3rd-party dep) ─────────────────────────
const rgb = (hex: string): number[] => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = (parts: number[]): string =>
  '#' + parts.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

export function luminance(color: string): number {
  const [r, g, b] = rgb(color).map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Black or white, whichever reads better on `color` (always at least 4.5:1). */
export const textOn = (color: string): string =>
  contrast('#ffffff', color) >= contrast('#000000', color) ? '#ffffff' : '#000000';

/** `color` darkened until it can be read on white (≥ 4.5:1). */
export function inkOf(color: string): string {
  let parts = rgb(color);
  let safety = 24;
  while (contrast('#ffffff', toHex(parts)) < 4.5 && safety-- > 0) {
    parts = parts.map(v => v * 0.9);
  }
  return toHex(parts);
}

/** A pale version of `color` for a tinted panel behind black text. */
export const tintOf = (color: string): string => toHex(rgb(color).map(v => v + (255 - v) * 0.9));

// ── Branding helpers ─────────────────────────────────────────────────────────
export interface BillThemeConfig {
  themeId: BillThemeChoice;
  color: string;
}

/** Reads a branding record's bill-theme choice, falling back to the original layout. */
export function readBillTheme(branding: { billThemeId?: string; billThemeColor?: string } | null | undefined): BillThemeConfig {
  const themeId = normalizeThemeId(branding?.billThemeId);
  const color = isValidHexColor(branding?.billThemeColor) ? branding!.billThemeColor! : COLOR_PRESETS[0].value;
  return { themeId, color };
}

// ── Theme rendering ──────────────────────────────────────────────────────────
// The existing bill HTML (see src/pages/CustomerDetails.tsx) is kept as the layout; each theme
// supplies: the resolved primary/accent colours and a block of CSS overrides appended after the
// base stylesheet. Overrides target `body[data-theme="..."]` so only the chosen theme applies.
//
// Keeping layout identical means rate tables, breakdown rows, bank footer and signature keep
// their existing markup — themes shape header, borders, chrome and accents. That's deliberate:
// a bill must still be legible and printable no matter the theme.
export interface BillThemeStyles {
  /** The resolved colour the base CSS uses — fall back for original/unknown theme. */
  primaryColor: string;
  accentColor: string;
  /** Extra CSS appended after the base stylesheet. Targets body[data-theme="..."]. */
  extraCss: string;
  /** data-theme attribute value to put on <body> so the overrides take effect. */
  bodyAttr: string;
}

export function resolveBillThemeStyles(
  themeId: BillThemeChoice,
  color: string,
  fallback: { primaryColor: string; accentColor: string },
): BillThemeStyles {
  if (themeId === ORIGINAL_LOOK) {
    return { primaryColor: fallback.primaryColor, accentColor: fallback.accentColor, extraCss: '', bodyAttr: 'original' };
  }
  const ink = inkOf(color);
  const text = textOn(color);
  const tint = tintOf(color);
  const base: BillThemeStyles = { primaryColor: ink, accentColor: color, extraCss: '', bodyAttr: themeId };

  const prefix = `body[data-theme="${themeId}"]`;
  switch (themeId) {
    case 'classic':
      return { ...base, extraCss: `
        ${prefix} .tt th { background:${color}; color:${text}; }
        ${prefix} .net-row td { background:${tint}; color:${ink}; }
        ${prefix} .accent-bar { background:${color}; }` };
    case 'ledger':
      return { ...base, primaryColor: '#111', accentColor: '#111', extraCss: `
        ${prefix} .accent-bar { background:#111; }
        ${prefix} .tt th { background:#111; color:#fff; border-color:#111; }
        ${prefix} .tt td, ${prefix} .tt th { border-color:#111; }
        ${prefix} .net-row td { background:#fff; color:#111; border-top:2px solid #111; }
        ${prefix} .header { border-bottom-color:#111; }` };
    case 'clean':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { display:none; }
        ${prefix} .tt th { background:transparent; color:${ink}; border:none; border-bottom:2px solid ${ink}; }
        ${prefix} .tt td { border:none; border-bottom:1px solid #eee; }
        ${prefix} .tt tbody tr:nth-child(even) { background:transparent; }
        ${prefix} .header { border-bottom:1px solid #ddd; }
        ${prefix} .net-row td { background:transparent; color:${ink}; border-top:2px solid ${ink}; border-bottom:none; }` };
    case 'compact':
      return { ...base, extraCss: `
        ${prefix} .tt th, ${prefix} .tt td { padding:3px 5px; font-size:8.5pt; }
        ${prefix} .info-col td { font-size:8.5pt; padding:1px 0; }
        ${prefix} .tt th { background:${color}; color:${text}; }
        ${prefix} .accent-bar { background:${color}; height:3px; }` };
    case 'slip':
      return { ...base, extraCss: `
        @page { size:80mm auto; margin:4mm; }
        ${prefix} .page { max-width:72mm; }
        ${prefix} .company-name { font-size:14pt; }
        ${prefix} .tt th, ${prefix} .tt td { padding:3px 2px; font-size:8pt; }
        ${prefix} .info-grid { flex-direction:column; gap:4px; }
        ${prefix} .footer-row { flex-direction:column; gap:8px; }
        ${prefix} .tt th { background:${color}; color:${text}; }` };
    case 'banner':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { display:none; }
        ${prefix} .header { background:${color}; color:${text}; padding:16px 18px; margin:-14mm -12mm 16px; border-bottom:none; border-radius:0 0 8px 8px; }
        ${prefix} .company-name { color:${text}; }
        ${prefix} .tagline { color:${text}; opacity:0.85; }
        ${prefix} .contact-line, ${prefix} .address-line { color:${text}; opacity:0.75; }
        ${prefix} .tt th { background:${color}; color:${text}; }` };
    case 'side':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { display:none; }
        ${prefix} .page { border-left:8px solid ${color}; padding-left:10mm; }
        ${prefix} .company-name { color:${ink}; }
        ${prefix} .tt th { background:${color}; color:${text}; }
        ${prefix} .net-row td { background:${tint}; color:${ink}; }` };
    case 'twin':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { display:none; }
        ${prefix} .header { border-bottom:3px double ${ink}; border-top:3px double ${ink}; padding:12px 0; }
        ${prefix} .company-name { font-family:Georgia,'Times New Roman',serif; color:${ink}; }
        ${prefix} .tt th { background:transparent; color:${ink}; border:none; border-top:2px solid ${ink}; border-bottom:2px solid ${ink}; }
        ${prefix} .tt td { border-left:none; border-right:none; }` };
    case 'hazard':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { background:repeating-linear-gradient(135deg,${color},${color} 10px,#111 10px,#111 20px); height:8px; }
        ${prefix} .footer-note::before { content:''; display:block; height:8px; background:repeating-linear-gradient(135deg,${color},${color} 10px,#111 10px,#111 20px); margin-bottom:10px; }
        ${prefix} .tt th { background:${color}; color:${text}; }` };
    case 'route':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { background:${color}; }
        ${prefix} .tt tbody tr td:nth-child(2) { position:relative; padding-left:22px; }
        ${prefix} .tt tbody tr td:nth-child(2)::before {
          content:''; position:absolute; left:8px; top:10px; width:6px; height:6px; border-radius:50%; background:${color};
        }
        ${prefix} .tt tbody tr td:nth-child(3) { position:relative; padding-left:22px; }
        ${prefix} .tt tbody tr td:nth-child(3)::before {
          content:'→'; position:absolute; left:6px; top:4px; color:${ink}; font-weight:700;
        }
        ${prefix} .tt th { background:${color}; color:${text}; }` };
    case 'blocks':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { display:none; }
        ${prefix} .header, ${prefix} .info-grid, ${prefix} .footer-row { background:${tint}; padding:14px 16px; border-radius:12px; }
        ${prefix} .info-grid { margin-bottom:14px; }
        ${prefix} .tt { border-radius:10px; overflow:hidden; }
        ${prefix} .tt th { background:${color}; color:${text}; }
        ${prefix} .tt td { border-color:transparent; }
        ${prefix} .net-row td { background:${tint}; color:${ink}; }` };
    case 'total':
      return { ...base, extraCss: `
        ${prefix} .company-name { font-size:32pt; }
        ${prefix} .accent-bar { background:${color}; height:6px; }
        ${prefix} .tt th { background:${color}; color:${text}; }
        ${prefix} .net-row td { background:${color}; color:${text}; font-size:14pt; padding:12px 8px; }` };
    case 'letter':
      return { ...base, extraCss: `
        ${prefix} .accent-bar { display:none; }
        ${prefix} .page { border:2px solid ${color}; padding:12mm; }
        ${prefix} .header { justify-content:center; border-bottom:1px solid ${color}; }
        ${prefix} .header-image-slot { display:none; }
        ${prefix} .tt th { background:${color}; color:${text}; }` };
  }
  return base;
}


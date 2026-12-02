/**
 * Parsing for numeric text fields (pure). The rules the whole UI relies on:
 * - a field that is empty or holds something that is not a finite number NEVER reaches the
 *   store; the last valid value stays in effect;
 * - typed text is committed when the user is done with it (Enter or leaving the field), not on
 *   every keystroke: typing "256" must not pass through 2 and 25 (each clamped to the field's
 *   minimum and each rebuilding the model) on the way.
 */
export interface NumberSpec {
  min?: number;
  max?: number;
  /** round to a whole number */
  integer?: boolean;
  /** decimals kept when formatting / rounding (default 2) */
  decimals?: number;
}

/**
 * Parse user text. Accepts surrounding spaces and a trailing unit, a decimal point, or a single
 * decimal comma ("1,5"). Returns null for anything that is not one unambiguous finite number:
 * "1,000" and "10,250" (thousands separator or decimal comma?), "1.000,5" / "1,000.5" (both
 * separators) and "1,2,3" are rejected rather than guessed. "0,125" is fine: nobody writes a
 * thousands separator after a zero.
 */
export function parseNumberText(text: string): number | null {
  let t = text.trim().replace(/\s*(mm|°|deg|px|u|%)\s*$/i, '').trim();
  if (t === '' || t === '-' || t === '.' || t === '-.' || t === ',') return null;
  const commas = (t.match(/,/g) ?? []).length;
  if (commas > 1) return null;
  if (commas === 1) {
    if (t.includes('.') || /e/i.test(t)) return null;
    const [intPart = '', frac = ''] = t.replace(/^[+-]/, '').split(',');
    if (frac.length === 3 && /^[1-9]\d{0,2}$/.test(intPart)) return null; // looks like 1,000: ambiguous
    t = t.replace(',', '.');
  }
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(t)) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
}

export function clampNumber(v: number, spec: NumberSpec): number {
  let out = v;
  if (spec.integer) out = Math.round(out);
  else {
    const f = 10 ** (spec.decimals ?? 2);
    out = Math.round(out * f) / f;
  }
  if (spec.min !== undefined && out < spec.min) out = spec.min;
  if (spec.max !== undefined && out > spec.max) out = spec.max;
  return out === 0 ? 0 : out;
}

/**
 * The value to commit for `text`, or null when nothing should be committed (invalid text).
 * Out-of-range numbers are clamped.
 */
export function commitNumberText(text: string, spec: NumberSpec): number | null {
  const v = parseNumberText(text);
  if (v === null) return null;
  return clampNumber(v, spec);
}

export function formatNumber(v: number, spec: NumberSpec = {}): string {
  if (!Number.isFinite(v)) return '';
  if (spec.integer) return String(Math.round(v));
  const d = spec.decimals ?? 2;
  const s = v.toFixed(d);
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
}

/** Most sizes a list of hole sizes may hold (holes per row the geometry builds). */
export const MAX_SIZE_LIST = 200;

/**
 * A list of sizes as typed: "2, 2.5, 3" (commas between them), or with semicolons, spaces or new
 * lines between them, in which case a comma is a decimal comma: "2,5; 3,5" and "2,5 3,5" are
 * 2.5 and 3.5. Values that are not positive numbers are left out; at most MAX_SIZE_LIST.
 */
export function parseSizeList(text: string): number[] {
  const t = text.trim();
  const tokens = t.split(/\s+/).filter(Boolean);
  // commas are decimal commas when something else separates the values: a semicolon or a new
  // line, or spaces with no comma next to a space ("2,5 3,5", but not "1, 1.5, 2")
  const decimalComma = /[;\n]/.test(t) || (tokens.length > 1 && !/\s,|,\s/.test(t));
  const parts = decimalComma ? t.split(/[;\s]+/) : t.split(/[,;\s]+/);
  return parts
    .map((part) => parseNumberText(part.trim()))
    .filter((v): v is number => v !== null && v > 0)
    .slice(0, MAX_SIZE_LIST);
}

/**
 * Sizes from `from` to `to` (inclusive) in steps of `step`, at most MAX_SIZE_LIST of them;
 * `truncated` says the range had more and was cut short.
 */
export function rangeSizes(from: number, to: number, step: number): { sizes: number[]; truncated: boolean } {
  const sizes: number[] = [];
  if (!(step > 0) || !(to >= from)) return { sizes, truncated: false };
  for (let i = 0; i < MAX_SIZE_LIST; i++) {
    const v = from + i * step;
    if (v > to + 1e-9) return { sizes, truncated: false };
    sizes.push(Math.round(v * 1000) / 1000);
  }
  return { sizes, truncated: from + MAX_SIZE_LIST * step <= to + 1e-9 };
}

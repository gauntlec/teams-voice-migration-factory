/**
 * Matching typed or pasted text to phone-number choices, for the searchable number pickers. Only digits count, so
 * "+1 (555) 010-0123", "15550100123" and "555-010-0123" all find the same number.
 */

export const digitsOf = (v: string | null | undefined): string => String(v ?? '').replace(/\D/g, '');

/** Last 10 significant digits, for loose number matching (same rule as numKey in the Design & Build pages). */
const last10 = (digits: string): string => digits.slice(-10);

/**
 * Whether a choice's label matches what was typed: its digits contain the typed digits, or, for a whole number typed in another
 * format (a national prefix instead of the country code), the last 10 digits are the same. Text with no digits in it is matched
 * as words instead (case ignored), and empty text matches everything.
 */
export function matchesTyped(label: string, typed: string): boolean {
  const q = digitsOf(typed);
  if (!q) {
    const words = typed.trim().toLowerCase();
    return !words || label.toLowerCase().includes(words);
  }
  const d = digitsOf(label);
  if (!d) return false;
  return d.includes(q) || (q.length >= 10 && last10(d) === last10(q));
}

export function filterChoicesByTyped<T extends { label: string }>(choices: readonly T[], typed: string): T[] {
  return choices.filter((c) => matchesTyped(c.label, typed));
}

/**
 * The one choice that is the whole number typed or pasted (all its digits, or the same last 10 digits), or null when none or
 * several are. Used to select a number as soon as it has been pasted or typed in full.
 */
export function exactChoiceByDigits<T extends { label: string }>(choices: readonly T[], typed: string): T | null {
  const q = digitsOf(typed);
  if (!q) return null;
  const hits = choices.filter((c) => {
    const d = digitsOf(c.label);
    return !!d && (d === q || (q.length >= 10 && d.length >= 10 && last10(d) === last10(q)));
  });
  return hits.length === 1 ? hits[0]! : null;
}

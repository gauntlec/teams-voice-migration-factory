/**
 * Public holidays for a call flow (R7 of a site review: "ask about public holidays for the site's country when the auto attendant has
 * business hours"). The web looks the days up for the site's country (and region) with the date-holidays package; everything here is
 * pure, so it can be tested: the days grouped into holidays, the ones that fit (a call flow holds up to 10), and the holidays both
 * wizards save. See docs/CALL-FLOWS-WIZARD.md, "Public holidays".
 */
import { usStateFromAddress, type VisualCallFlow, type VisualHoliday, type VisualPath } from './call-flows-visual';
import type { AutoAttendantWizardAnswers, WizardCallFlow } from './wizard';

/** The most holidays one call flow holds here (the wizards' and Design & Build's own limit). */
export const MAX_CALL_FLOW_HOLIDAYS = 10;

/** One public holiday on one day (YYYY-MM-DD), as the lookup gives it. */
export interface PublicHolidayDay {
  date: string;
  name: string;
}

/** Public holidays on days next to each other, as one holiday: its name, first and last day (inclusive), and the holiday days in it. */
export interface PublicHolidayRange {
  name: string;
  start: string;
  end: string;
  days: string[];
}

/** A part of a country with holidays of its own (a US state, a German Land, a UK nation): its code, and its names. */
export interface HolidayRegion {
  code: string;
  name: string;
  /** the name in the country's own language too ("Bayern" for "Bavaria"), to find it in an address */
  otherNames?: string[];
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayMs = 86_400_000;
const toMs = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** A day plus (or minus) some days. */
export const addDays = (d: string, n: number) => fromMs(toMs(d) + n * dayMs);
/** 0 = Sunday ... 6 = Saturday. */
const weekday = (d: string) => new Date(toMs(d)).getUTCDay();

/** The next 12 months from a day: `from` itself up to, not including, the same day a year later. */
export function nextTwelveMonths(today: string): { from: string; to: string } {
  const [y, m, d] = [Number(today.slice(0, 4)), today.slice(5, 7), today.slice(8, 10)];
  // 29 February: a year later is 1 March
  const to = fromMs(Date.UTC(y + 1, Number(m) - 1, Number(d)));
  return { from: today, to };
}

/** Today in the browser's own calendar, as YYYY-MM-DD. */
export function localToday(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const WEEKDAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

/** The days of the week the business is closed all day (0 = Sunday), from the opening hours. Open all the time: none. */
export function closedWeekdays(hours: VisualCallFlow['hours']): number[] {
  if (hours.type === 'always') return [];
  if (hours.type === 'standard') return [0, 6];
  return WEEKDAY_KEYS.flatMap((k, i) => (hours.weekly[k]?.length ? [] : [i]));
}

/** The classic wizard's hours, as the visual model's. */
export function wizardHoursAsVisual(a: Pick<AutoAttendantWizardAnswers, 'hoursType' | 'customHours'>): VisualCallFlow['hours'] {
  if (a.hoursType === 'custom' && a.customHours) return { type: 'custom', weekly: a.customHours };
  return a.hoursType === 'always' ? { type: 'always' } : { type: 'standard' };
}

const SUBSTITUTE = / \((substitute day|observed)\)$/i;

/** "Christmas Day", "Christmas Day and Boxing Day", "A, B and C"; a substitute day is left out when its holiday is named already. */
function joinNames(names: string[]): string {
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  const kept = unique.filter((n) => !SUBSTITUTE.test(n) || !unique.includes(n.replace(SUBSTITUTE, '')));
  const words = kept.length <= 1 ? (kept[0] ?? 'Public holiday') : `${kept.slice(0, -1).join(', ')} and ${kept.at(-1)}`;
  return words.length > 160 ? `${words.slice(0, 159)}…` : words;
}

/**
 * The public holidays from `from` up to (not including) `to`, as holidays: days next to each other are one holiday ("Christmas Day and
 * Boxing Day", 25 to 26 Dec), and so are days with only closed days between them (Good Friday to Easter Monday, over a weekend the
 * business is closed anyway), so they take fewer of the 10 places. A gap of more than 3 days is never bridged.
 */
export function publicHolidayRanges(days: PublicHolidayDay[], opts: { from: string; to: string; closedWeekdays?: number[] }): PublicHolidayRange[] {
  const closed = new Set(opts.closedWeekdays ?? []);
  const byDay = new Map<string, string[]>();
  for (const d of days) {
    if (!ISO_DAY.test(d.date) || d.date < opts.from || d.date >= opts.to) continue;
    byDay.set(d.date, [...(byDay.get(d.date) ?? []), d.name]);
  }
  const ranges: { start: string; end: string; days: string[]; names: string[] }[] = [];
  for (const date of [...byDay.keys()].sort()) {
    const last = ranges.at(-1);
    if (last) {
      const gap = (toMs(date) - toMs(last.end)) / dayMs - 1;
      const between = Array.from({ length: Math.max(gap, 0) }, (_, i) => addDays(last.end, i + 1));
      if (gap <= 3 && between.every((d) => closed.has(weekday(d)))) {
        last.end = date;
        last.days.push(date);
        last.names.push(...byDay.get(date)!);
        continue;
      }
    }
    ranges.push({ start: date, end: date, days: [date], names: [...byDay.get(date)!] });
  }
  return ranges.map((r) => ({ name: joinNames(r.names), start: r.start, end: r.end, days: r.days }));
}

const overlaps = (a: { start: string; end: string }, b: { start: string; end: string }) => a.start <= b.end && b.start <= a.end;

/**
 * Which public holidays go into the call flow. `off`: the ones unticked (by first day). `existing`: holidays already in the flow (typed by
 * hand), which come first: a public holiday on the same days is left out as already there, and only the places left are filled, nearest
 * first. `over` are the ones that didn't fit.
 */
export function choosePublicHolidays(
  ranges: PublicHolidayRange[],
  opts: { off?: string[]; existing?: { start: string; end: string }[]; room: number },
): { kept: PublicHolidayRange[]; over: PublicHolidayRange[]; already: PublicHolidayRange[]; off: PublicHolidayRange[] } {
  const off = new Set(opts.off ?? []);
  const existing = (opts.existing ?? []).filter((e) => ISO_DAY.test(e.start) && ISO_DAY.test(e.end));
  const already = ranges.filter((r) => existing.some((e) => overlaps(r, e)));
  const unticked = ranges.filter((r) => off.has(r.start) && !already.includes(r));
  const wanted = ranges.filter((r) => !already.includes(r) && !unticked.includes(r));
  const room = Math.max(0, opts.room);
  return { kept: wanted.slice(0, room), over: wanted.slice(room), already, off: unticked };
}

/** The public holidays as the Call Flows (preview) wizard's holidays, each doing what `path` does. */
export function publicHolidaysToVisual(ranges: PublicHolidayRange[], path: VisualPath): VisualHoliday[] {
  return ranges.map((r) => ({ name: r.name, start: r.start, end: r.end, path }));
}

/** The public holidays as the classic Auto Attendant wizard's holidays, each with its own copy of `flow`. */
export function publicHolidaysToWizard(ranges: PublicHolidayRange[], flow: WizardCallFlow): NonNullable<AutoAttendantWizardAnswers['holidays']> {
  return ranges.map((r) => ({ name: r.name, dateRange: { start: r.start, end: r.end }, flow: JSON.parse(JSON.stringify(flow)) as WizardCallFlow }));
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/**
 * The region whose holidays a site keeps, from its country and address, or null (the country's own holidays only):
 * - a US state from the address, as the time zone is found;
 * - the country written as a part of it ("Scotland" for the United Kingdom);
 * - a region's name in the address, in English or the country's own language ("Bayern", "New South Wales");
 * - a region's code in capitals just before a postcode, or at the end ("Sydney NSW 2000", "Toronto, ON M5V 2T6").
 */
export function guessHolidayRegion(regions: HolidayRegion[], site: { country?: string | null; address?: string | null }, countryIso: string): string | null {
  if (!regions.length) return null;
  const has = (code: string | null | undefined) => (code && regions.some((r) => r.code === code) ? code : null);
  if (countryIso === 'US') return has(usStateFromAddress(site.address));
  const namesOf = (r: HolidayRegion) => [r.name, ...(r.otherNames ?? [])].map(norm).filter((n) => n.length >= 3);
  const country = norm(site.country ?? '');
  const byCountry = regions.find((r) => namesOf(r).includes(country));
  if (byCountry) return byCountry.code;
  const address = ` ${norm(site.address ?? '')} `;
  let best: { code: string; length: number } | null = null;
  for (const r of regions) for (const n of namesOf(r)) if (address.includes(` ${n} `) && (!best || n.length > best.length)) best = { code: r.code, length: n.length };
  if (best) return best.code;
  const words = (site.address ?? '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  let code: string | null = null;
  words.forEach((w, i) => {
    const next = words[i + 1];
    if (w.length >= 2 && w === w.toUpperCase() && /^[A-Z]+$/.test(w) && (next === undefined || /\d/.test(next))) code = has(w) ?? code;
  });
  return code;
}

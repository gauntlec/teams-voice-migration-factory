/**
 * The public holidays of a country (and region) for the next 12 months, from the date-holidays package (holiday code ISC, holiday data
 * CC BY-SA 4.0, https://github.com/commenthol/date-holidays). Only "public" days, not observances, bank-only or school days.
 *
 * This file is only ever loaded with import(), so the holiday data (about 1 MB) is its own download, fetched when a wizard first asks
 * for public holidays, and not part of the app's main bundle.
 */
import Holidays, { type HolidaysTypes } from 'date-holidays';
import { guessHolidayRegion, type HolidayRegion, type PublicHolidayDay } from '@tvmf/shared';

type TimezoneAdapter = NonNullable<HolidaysTypes.Options['timezoneAdapter']>;

/** A date and time's parts in a time zone ("Europe/London", or "+08:00"), read with Intl, which every browser has. */
function partsIn(date: Date, timezone: string) {
  const fixed = /^([+-])(\d{2}):(\d{2})$/.exec(timezone);
  if (fixed || !timezone) {
    const minutes = fixed ? (fixed[1] === '-' ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3])) : 0;
    const d = new Date(date.getTime() + minutes * 60_000);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() };
  }
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, Number(x.value)]));
    return { year: p.year!, month: p.month!, day: p.day!, hour: p.hour! % 24, minute: p.minute!, second: p.second! };
  } catch {
    // a time zone this browser doesn't know: the dates are what matter here, so read it as UTC
    return partsIn(date, '');
  }
}

/**
 * date-holidays uses moment-timezone in Node and the Temporal API in browsers, which not every browser has yet. Only the days matter
 * here, so this small adapter on Intl does the same job everywhere.
 */
export const intlTimezoneAdapter: TimezoneAdapter = {
  toTimezone(dateStr: string, timezone: string) {
    const [day = '', time = '00:00:00'] = dateStr.trim().split(/[ T]/);
    const [y, m, d] = day.split('-').map(Number);
    const [hh = 0, mm = 0, ss = 0] = time.split(':').map(Number);
    const wall = Date.UTC(y!, m! - 1, d!, hh, mm, ss);
    const p = partsIn(new Date(wall), timezone);
    const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - wall;
    return new Date(wall - offset);
  },
  fromTimezone: (date: Date, timezone: string) => partsIn(date, timezone),
};

export interface PublicHolidayLookup {
  /** the country's code (GB) and name in English (United Kingdom) */
  country: string;
  countryName: string;
  /** the parts of the country with holidays of their own, if any */
  regions: HolidayRegion[];
  /** the region whose holidays these are, or null for the country's own only */
  region: string | null;
  /** true when `region` was found from the site's country and address, not chosen */
  guessed: boolean;
  days: PublicHolidayDay[];
}

/**
 * The public holidays from `from` up to (not including) `to`, for a country by its two-letter code. `region`: a region's code, '' for
 * the country's own holidays only, or undefined to find the region from the site's country and address. null: no holidays known for
 * this country.
 */
export function lookUpPublicHolidays(
  countryIso: string,
  opts: { region?: string; site: { country?: string | null; address?: string | null }; from: string; to: string },
): PublicHolidayLookup | null {
  const all = new Holidays({ timezoneAdapter: intlTimezoneAdapter });
  const countryName = all.getCountries('en')[countryIso];
  if (!countryName) return null;
  const english = all.getStates(countryIso, 'en') ?? {};
  const own = all.getStates(countryIso) ?? {};
  const regions: HolidayRegion[] = Object.entries(english)
    .map(([code, name]) => ({ code, name, ...(own[code] && own[code] !== name ? { otherNames: [own[code]] } : {}) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const guessed = opts.region === undefined;
  const region = guessed ? guessHolidayRegion(regions, opts.site, countryIso) : regions.some((r) => r.code === opts.region) ? opts.region! : null;

  const hd = new Holidays({ country: countryIso, ...(region ? { state: region } : {}) }, { languages: ['en'], types: ['public'], timezoneAdapter: intlTimezoneAdapter });
  const days: PublicHolidayDay[] = [];
  for (let year = Number(opts.from.slice(0, 4)); year <= Number(opts.to.slice(0, 4)); year++) {
    for (const h of hd.getHolidays(year)) {
      if (h.type !== 'public') continue;
      const first = h.date.slice(0, 10);
      // most are one day; a few last longer
      const length = Math.max(1, Math.round((h.end.getTime() - h.start.getTime()) / 86_400_000));
      for (let i = 0; i < length; i++) {
        const date = new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)) - 1, Number(first.slice(8, 10)) + i)).toISOString().slice(0, 10);
        if (date >= opts.from && date < opts.to) days.push({ date, name: h.name });
      }
    }
  }
  return { country: countryIso, countryName, regions, region, guessed: guessed && !!region, days };
}

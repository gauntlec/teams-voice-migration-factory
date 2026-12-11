import { describe, expect, it } from 'vitest';
import { nextTwelveMonths, publicHolidayRanges } from '@tvmf/shared';
import { intlTimezoneAdapter, lookUpPublicHolidays } from './publicHolidays';

const window = nextTwelveMonths('2026-12-11');

describe('public holiday lookup', () => {
  it('reads a time zone with Intl, so no browser needs the Temporal API', () => {
    // 1 July in London is summer time, an hour ahead of UTC
    expect(intlTimezoneAdapter.toTimezone('2027-07-01 00:00', 'Europe/London').toISOString()).toBe('2027-06-30T23:00:00.000Z');
    expect(intlTimezoneAdapter.toTimezone('2027-01-01 00:00', '+08:00').toISOString()).toBe('2026-12-31T16:00:00.000Z');
    expect(intlTimezoneAdapter.fromTimezone(new Date('2027-06-30T23:00:00Z'), 'Europe/London')).toMatchObject({ year: 2027, month: 7, day: 1, hour: 0 });
    expect(intlTimezoneAdapter.fromTimezone(new Date('2027-06-30T23:00:00Z'), 'Not/AZone')).toMatchObject({ day: 30, hour: 23 });
  });

  it('finds England’s public holidays for the next 12 months, and Scotland’s from the site’s country', () => {
    const england = lookUpPublicHolidays('GB', { site: { country: 'United Kingdom', address: '1 Example Road, London' }, ...window, region: 'ENG' })!;
    expect(england.countryName).toBe('United Kingdom');
    expect(england.region).toBe('ENG');
    expect(england.guessed).toBe(false);
    expect(england.days.map((d) => d.date)).toEqual(['2026-12-25', '2026-12-26', '2026-12-28', '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30']);
    expect(publicHolidayRanges(england.days, { ...window, closedWeekdays: [0, 6] })[0]).toMatchObject({ name: 'Christmas Day and Boxing Day', start: '2026-12-25', end: '2026-12-28' });

    const scotland = lookUpPublicHolidays('GB', { site: { country: 'Scotland', address: '1 Example Street, Edinburgh' }, ...window })!;
    expect(scotland.region).toBe('SCT');
    expect(scotland.guessed).toBe(true);
    expect(scotland.days.some((d) => d.name.startsWith('St Andrew'))).toBe(true);
  });

  it('only gives public holidays, with a region from the address, or the country’s own', () => {
    const texas = lookUpPublicHolidays('US', { site: { country: 'USA', address: '1 Example Ave, Austin, TX 78701' }, ...window })!;
    expect(texas.region).toBe('TX');
    expect(texas.days.find((d) => d.date === '2027-07-04')?.name).toBe('Independence Day');
    const nationwide = lookUpPublicHolidays('DE', { site: { country: 'Germany', address: 'Beispielstraße 1, 80331 München' }, ...window })!;
    expect(nationwide.region).toBeNull();
    expect(nationwide.regions.length).toBeGreaterThan(10);
    // Corpus Christi is a holiday in some Länder only
    expect(nationwide.days.some((d) => d.name === 'Corpus Christi')).toBe(false);
    const bavaria = lookUpPublicHolidays('DE', { site: { country: 'Germany', address: 'Beispielstraße 1, 80331 München, Bayern' }, ...window })!;
    expect(bavaria.region).toBe('BY');
    expect(bavaria.days.some((d) => d.name === 'Corpus Christi')).toBe(true);
    expect(lookUpPublicHolidays('ZZ', { site: {}, ...window })).toBeNull();
  });
});

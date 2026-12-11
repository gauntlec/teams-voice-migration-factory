import { describe, expect, it } from 'vitest';
import {
  choosePublicHolidays,
  closedWeekdays,
  guessHolidayRegion,
  nextTwelveMonths,
  publicHolidayRanges,
  publicHolidaysToVisual,
  publicHolidaysToWizard,
  wizardHoursAsVisual,
  type PublicHolidayDay,
} from './public-holidays';
import { toCaptures, visualCallFlowProblem, type VisualCallFlow, type VisualPath } from './call-flows-visual';

// England, December 2026 to December 2027 (Boxing Day is a Saturday, so its substitute day is Monday 28th)
const ENGLAND: PublicHolidayDay[] = [
  { date: '2026-08-31', name: 'Summer bank holiday' },
  { date: '2026-12-25', name: 'Christmas Day' },
  { date: '2026-12-26', name: 'Boxing Day' },
  { date: '2026-12-28', name: 'Boxing Day (substitute day)' },
  { date: '2027-01-01', name: 'New Year’s Day' },
  { date: '2027-03-26', name: 'Good Friday' },
  { date: '2027-03-29', name: 'Easter Monday' },
  { date: '2027-05-03', name: 'Early May bank holiday' },
  { date: '2027-05-31', name: 'Spring bank holiday' },
  { date: '2027-08-30', name: 'Summer bank holiday' },
  { date: '2027-12-27', name: 'Christmas Day (substitute day)' },
];
const WINDOW = nextTwelveMonths('2026-12-11');

describe('public holidays', () => {
  it('looks 12 months ahead, and copes with 29 February', () => {
    expect(nextTwelveMonths('2026-12-11')).toEqual({ from: '2026-12-11', to: '2027-12-11' });
    expect(nextTwelveMonths('2028-02-29')).toEqual({ from: '2028-02-29', to: '2029-03-01' });
  });

  it('knows the days a business is closed all day', () => {
    expect(closedWeekdays({ type: 'always' })).toEqual([]);
    expect(closedWeekdays({ type: 'standard' })).toEqual([0, 6]);
    const open = [{ start: '09:00', end: '17:00' }];
    expect(closedWeekdays({ type: 'custom', weekly: { monday: open, tuesday: open, wednesday: open, thursday: open, friday: open, saturday: open, sunday: [] } })).toEqual([0]);
    expect(wizardHoursAsVisual({ hoursType: 'standard' })).toEqual({ type: 'standard' });
    expect(wizardHoursAsVisual({ hoursType: 'always' })).toEqual({ type: 'always' });
  });

  it('groups days next to each other, and over a closed weekend, into one holiday', () => {
    const r = publicHolidayRanges(ENGLAND, { ...WINDOW, closedWeekdays: [0, 6] });
    expect(r.map((x) => [x.name, x.start, x.end])).toEqual([
      // the substitute day is not named again
      ['Christmas Day and Boxing Day', '2026-12-25', '2026-12-28'],
      ['New Year’s Day', '2027-01-01', '2027-01-01'],
      ['Good Friday and Easter Monday', '2027-03-26', '2027-03-29'],
      ['Early May bank holiday', '2027-05-03', '2027-05-03'],
      ['Spring bank holiday', '2027-05-31', '2027-05-31'],
      ['Summer bank holiday', '2027-08-30', '2027-08-30'],
    ]);
    // the days themselves, without the weekend between them
    expect(r[2]!.days).toEqual(['2027-03-26', '2027-03-29']);
  });

  it('doesn’t bridge a weekend the business is open', () => {
    const r = publicHolidayRanges(ENGLAND, { ...WINDOW, closedWeekdays: [] });
    expect(r.map((x) => [x.start, x.end]).slice(0, 3)).toEqual([
      ['2026-12-25', '2026-12-26'],
      ['2026-12-28', '2026-12-28'],
      ['2027-01-01', '2027-01-01'],
    ]);
    expect(r[1]!.name).toBe('Boxing Day (substitute day)');
  });

  it('keeps only the next 12 months, and joins two holidays on one day', () => {
    const r = publicHolidayRanges(
      [
        { date: '2026-12-10', name: 'Yesterday' },
        { date: '2027-04-01', name: 'A' },
        { date: '2027-04-01', name: 'B' },
        { date: '2027-04-02', name: 'C' },
        { date: '2027-12-11', name: 'A year on' },
        { date: 'not a day', name: 'Broken' },
      ],
      WINDOW,
    );
    expect(r).toEqual([{ name: 'A, B and C', start: '2027-04-01', end: '2027-04-02', days: ['2027-04-01', '2027-04-02'] }]);
  });

  it('keeps the nearest ones that fit, leaves out unticked ones and ones already typed in', () => {
    const ranges = publicHolidayRanges(ENGLAND, { ...WINDOW, closedWeekdays: [0, 6] });
    const all = choosePublicHolidays(ranges, { room: 10 });
    expect(all.kept).toHaveLength(6);
    expect(all.over).toEqual([]);
    const some = choosePublicHolidays(ranges, { room: 3, off: ['2027-01-01'], existing: [{ start: '2026-12-24', end: '2026-12-25' }, { start: '', end: '' }] });
    expect(some.already.map((r) => r.start)).toEqual(['2026-12-25']);
    expect(some.off.map((r) => r.start)).toEqual(['2027-01-01']);
    expect(some.kept.map((r) => r.start)).toEqual(['2027-03-26', '2027-05-03', '2027-05-31']);
    expect(some.over.map((r) => r.start)).toEqual(['2027-08-30']);
    expect(choosePublicHolidays(ranges, { room: -1 }).kept).toEqual([]);
  });

  it('makes holidays both wizards save, and a flow that passes the checks and saves them', () => {
    const ranges = publicHolidayRanges(ENGLAND, { ...WINDOW, closedWeekdays: [0, 6] }).slice(0, 2);
    const closed: VisualPath = { greeting: 'We are closed today.', then: { kind: 'hangup' } };
    const holidays = publicHolidaysToVisual(ranges, closed);
    expect(holidays[0]).toEqual({ name: 'Christmas Day and Boxing Day', start: '2026-12-25', end: '2026-12-28', path: closed });
    const flow: VisualCallFlow = {
      name: 'Main Line',
      languageId: 'en-GB',
      timeZoneId: 'GMT Standard Time',
      hours: { type: 'standard' },
      business: { then: { kind: 'forward', number: '+442079460000' } },
      afterHours: closed,
      holidays,
    };
    expect(visualCallFlowProblem(flow)).toBeNull();
    const a = toCaptures(flow, { attendantFlowId: 'aa' }).top;
    expect(a.kind === 'auto_attendant' && a.capture.answers.holidays?.map((h) => h.dateRange)).toEqual([
      { start: '2026-12-25', end: '2026-12-28' },
      { start: '2027-01-01', end: '2027-01-01' },
    ]);

    const wizard = publicHolidaysToWizard(ranges, { mode: 'disconnect', greeting: 'Closed' });
    expect(wizard[1]).toEqual({ name: 'New Year’s Day', dateRange: { start: '2027-01-01', end: '2027-01-01' }, flow: { mode: 'disconnect', greeting: 'Closed' } });
    // each its own copy, so changing one doesn't change the others
    expect(wizard[0]!.flow).not.toBe(wizard[1]!.flow);
  });

  it('finds the region from the site', () => {
    const gb = [
      { code: 'ENG', name: 'England' },
      { code: 'NIR', name: 'Northern Ireland' },
      { code: 'SCT', name: 'Scotland' },
      { code: 'WLS', name: 'Wales' },
    ];
    expect(guessHolidayRegion(gb, { country: 'Scotland', address: '1 Example Street, Edinburgh' }, 'GB')).toBe('SCT');
    expect(guessHolidayRegion(gb, { country: 'United Kingdom', address: '1 Example Road, Belfast, Northern Ireland, BT1 1AA' }, 'GB')).toBe('NIR');
    expect(guessHolidayRegion(gb, { country: 'UK', address: '1 Example Road, London' }, 'GB')).toBeNull();

    const de = [
      { code: 'BY', name: 'Bavaria', otherNames: ['Bayern'] },
      { code: 'BW', name: 'Baden-Württemberg' },
      { code: 'NW', name: 'Nordrhein-Westfalen' },
    ];
    expect(guessHolidayRegion(de, { country: 'Germany', address: 'Beispielstraße 1, 80331 München, Bayern' }, 'DE')).toBe('BY');
    expect(guessHolidayRegion(de, { country: 'Germany', address: 'Beispielweg 2, 70173 Stuttgart, Baden-Wurttemberg' }, 'DE')).toBe('BW');
    expect(guessHolidayRegion(de, { country: 'Germany', address: 'Beispielstraße 1, 80331 München' }, 'DE')).toBeNull();

    const au = [
      { code: 'NSW', name: 'New South Wales' },
      { code: 'WA', name: 'Western Australia' },
    ];
    expect(guessHolidayRegion(au, { country: 'Australia', address: '1 Example St, Sydney NSW 2000' }, 'AU')).toBe('NSW');
    expect(guessHolidayRegion(au, { country: 'Australia', address: '1 Example St, Perth, Western Australia' }, 'AU')).toBe('WA');

    const us = [
      { code: 'TX', name: 'Texas' },
      { code: 'UT', name: 'Utah' },
    ];
    expect(guessHolidayRegion(us, { country: 'US', address: '1 Example Ave, Austin, TX 78701' }, 'US')).toBe('TX');
    expect(guessHolidayRegion(us, { country: 'USA', address: '1 Example Ave, West Valley City, Utah, 84119' }, 'US')).toBe('UT');
    expect(guessHolidayRegion(us, { country: 'USA', address: '1 Example Ave, Denver, CO 80202' }, 'US')).toBeNull();
    expect(guessHolidayRegion([], { country: 'France', address: 'Paris' }, 'FR')).toBeNull();
  });
});

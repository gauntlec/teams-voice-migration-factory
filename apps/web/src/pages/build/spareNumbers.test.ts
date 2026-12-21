import { describe, expect, it } from 'vitest';
import { shortfallConfirmLabel, shortfallMessage, spareNumbersDone, spareNumbersLabel } from './spareNumbers';

describe('give each ticked user a spare number: the words', () => {
  it('names the option for users and common area phones', () => {
    expect(spareNumbersLabel('users')).toBe('Give each ticked user a spare number from the site’s ranges');
    expect(spareNumbersLabel('caps')).toBe('Give each ticked common area phone a spare number from the site’s ranges');
  });

  it('says how many can and can’t be given a number when there are too few', () => {
    expect(shortfallMessage({ total: 5, canGive: 3, without: 2 }, 'users')).toBe(
      '3 of 5 users can be given a number; 2 will not be given a number as there are not enough spare numbers.',
    );
    expect(shortfallConfirmLabel({ canGive: 3 })).toBe('Give 3 numbers');
    expect(shortfallConfirmLabel({ canGive: 1 })).toBe('Give 1 number');
    expect(shortfallConfirmLabel({ canGive: 0 })).toBe('Go on without numbers');
  });

  it('says who was given a number and who wasn’t', () => {
    expect(spareNumbersDone({ status: 'done', given: [{ id: 'a', upn: 'a@contoso.test', e164: '+442079460001' }], notGiven: [] }, 'users')).toEqual({
      title: '1 user given a spare number',
    });
    expect(
      spareNumbersDone(
        { status: 'done', given: [{ id: 'a', upn: 'a@contoso.test', e164: '+442079460001' }], notGiven: [{ id: 'b', upn: 'b@contoso.test' }] },
        'users',
      ),
    ).toEqual({ title: '1 user given a spare number', body: 'Not enough spare numbers for 1: b@contoso.test.' });
  });
});

import { describe, expect, it } from 'vitest';
import { digitsOf, exactChoiceByDigits, filterChoicesByTyped, matchesTyped } from './numberSearch';

// 500 numbers in one range, as on the site in the bug report (placeholder numbers)
const range = Array.from({ length: 500 }, (_, i) => ({ value: `id-${i}`, label: `+1555010${String(i).padStart(4, '0')}` }));

describe('numberSearch', () => {
  it('keeps only the digits', () => {
    expect(digitsOf('+1 (555) 010-0123')).toBe('15550100123');
    expect(digitsOf(null)).toBe('');
  });

  it('matches on digits contained anywhere, whatever the format typed', () => {
    expect(matchesTyped('+15550100123', '0123')).toBe(true);
    expect(matchesTyped('+15550100123', '555-010')).toBe(true);
    expect(matchesTyped('+15550100123', '9999')).toBe(false);
  });

  it('matches a whole number written with a different prefix on its last 10 digits', () => {
    expect(matchesTyped('+445550100123', '05550100123')).toBe(true);
    expect(matchesTyped('+445550100123', '0555010012')).toBe(false);
  });

  it('matches words when nothing typed has digits, and everything when nothing is typed', () => {
    expect(matchesTyped('+15550100123 (requested)', 'request')).toBe(true);
    expect(matchesTyped('+15550100123', 'request')).toBe(false);
    expect(matchesTyped('+15550100123', '  ')).toBe(true);
  });

  it('finds a high number in a 500-number range', () => {
    expect(filterChoicesByTyped(range, '0499').map((c) => c.value)).toEqual(['id-499']);
    expect(filterChoicesByTyped(range, '01004')).toHaveLength(100);
  });

  it('picks the one choice that is the whole number pasted, in any format', () => {
    expect(exactChoiceByDigits(range, '+1 555 010 0499')?.value).toBe('id-499');
    expect(exactChoiceByDigits(range, '(555) 010-0499')?.value).toBe('id-499');
    expect(exactChoiceByDigits(range, '+15550100499 (current)')?.value).toBe('id-499');
  });

  it('does not pick while the number is only partly typed, or when it is not unique', () => {
    expect(exactChoiceByDigits(range, '155501004')).toBeNull();
    expect(exactChoiceByDigits(range, '')).toBeNull();
    const twice = [...range, { value: 'dup', label: '+15550100499' }];
    expect(exactChoiceByDigits(twice, '+15550100499')).toBeNull();
  });
});

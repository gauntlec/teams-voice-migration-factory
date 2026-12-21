import { describe, expect, it } from 'vitest';
import { differsSentence, personLabel, visibleCompareRows } from './compareText';

describe('compare text', () => {
  it('counts differences in plain words', () => {
    expect(differsSentence(0)).toBe('Nothing differs.');
    expect(differsSentence(1)).toBe('1 thing differs.');
    expect(differsSentence(4)).toBe('4 things differ.');
  });

  it('names a person by name and address, or the address alone', () => {
    expect(personLabel({ displayName: 'Alex Example', upn: 'alex@contoso.test' })).toBe('Alex Example (alex@contoso.test)');
    expect(personLabel({ displayName: null, upn: 'alex@contoso.test' })).toBe('alex@contoso.test');
    expect(personLabel({ displayName: 'ALEX@contoso.test', upn: 'alex@contoso.test' })).toBe('alex@contoso.test');
  });

  it('shows every row, or only the ones that differ', () => {
    const rows = [{ differs: true }, { differs: false }];
    expect(visibleCompareRows(rows, true)).toHaveLength(1);
    expect(visibleCompareRows(rows, false)).toHaveLength(2);
  });
});

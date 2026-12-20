import { describe, expect, it } from 'vitest';
import { rowIdsFromSelectParam, rowsToTick } from './deploySelect';

describe('deploySelect', () => {
  it('reads the row ids from ?select=, dropping blanks and repeats', () => {
    expect(rowIdsFromSelectParam('aa-1,cq-2,,cq-2, ra-3 ')).toEqual(['aa-1', 'cq-2', 'ra-3']);
    expect(rowIdsFromSelectParam(null)).toEqual([]);
    expect(rowIdsFromSelectParam('')).toEqual([]);
  });

  it('ticks only rows that are in the list of changes and selectable now', () => {
    const selectable = [{ rowId: 'aa-1' }, { rowId: 'ra-3' }];
    // cq-2 has nothing to change, or is still being read back from Teams
    expect(rowsToTick(['aa-1', 'cq-2', 'ra-3'], selectable)).toEqual(['aa-1', 'ra-3']);
    expect(rowsToTick(['gone'], selectable)).toEqual([]);
  });
});

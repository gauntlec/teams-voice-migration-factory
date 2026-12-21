import { describe, expect, it } from 'vitest';
import { LIST_FILTER_BLANK, LIST_FILTER_NOT_BLANK } from '@tvmf/shared';
import { clientListRows, columnValuesQuery, filterChipText, matchesFilter, serverListQuery, setFilterValues } from './listControls';
import { columnValuesEndpoint } from '../components/records';

describe('filter chips', () => {
  it('says what each filter keeps', () => {
    expect(filterChipText('Name', 'text', ['smith'])).toBe('Name contains "smith"');
    expect(filterChipText('Name', 'text', ['smith', LIST_FILTER_BLANK])).toBe('Name contains "smith" or empty');
    const label = (v: string) => ({ DirectRouting: 'Direct Routing', CallingPlan: 'Calling Plan' })[v] ?? v;
    expect(filterChipText('Number type', 'choice', ['DirectRouting', 'CallingPlan'], label)).toBe('Number type: Direct Routing or Calling Plan');
    expect(filterChipText('Wave', 'choice', [LIST_FILTER_BLANK])).toBe('Wave: empty');
    expect(filterChipText('Wave', 'choice', [LIST_FILTER_NOT_BLANK])).toBe('Wave: not empty');
  });

  it('adds, changes and removes one filter without touching the others', () => {
    const f = setFilterValues({}, 'upn', ['alex']);
    expect(f).toEqual({ upn: ['alex'] });
    expect(setFilterValues(f, 'wave', ['Wave1', ' '])).toEqual({ upn: ['alex'], wave: ['Wave1'] });
    expect(setFilterValues(f, 'upn', [])).toEqual({});
    expect(f).toEqual({ upn: ['alex'] });
  });
});

describe('lists that hold every row (Deployment)', () => {
  const rows = [
    { upn: 'cat@contoso.test', type: 'User', n: 10 },
    { upn: 'Ada@contoso.test', type: 'Common area phone', n: 2 },
    { upn: 'ben@contoso.test', type: 'User', n: null },
  ];
  const columns = {
    upn: { value: (r: (typeof rows)[number]) => r.upn, filter: 'text' as const },
    type: { value: (r: (typeof rows)[number]) => r.type, filter: 'choice' as const },
    n: { value: (r: (typeof rows)[number]) => r.n },
  };

  it('filters the way the server does: text contains (any case), a choice is one of the values, blanks on request', () => {
    expect(matchesFilter('Ada@contoso.test', 'text', ['ADA'])).toBe(true);
    expect(matchesFilter('User', 'choice', ['Common area phone', 'User'])).toBe(true);
    expect(matchesFilter('Users', 'choice', ['User'])).toBe(false);
    expect(matchesFilter(null, 'choice', [LIST_FILTER_BLANK])).toBe(true);
    expect(matchesFilter('', 'text', [LIST_FILTER_NOT_BLANK])).toBe(false);
    expect(clientListRows(rows, columns, null, { type: ['User'] }).map((r) => r.upn)).toEqual(['cat@contoso.test', 'ben@contoso.test']);
  });

  it('sorts every row, ignoring case, blanks last both ways, and keeps the order otherwise', () => {
    expect(clientListRows(rows, columns, null, {})).toBe(rows);
    expect(clientListRows(rows, columns, { key: 'upn', dir: 'asc' }, {}).map((r) => r.upn)).toEqual(['Ada@contoso.test', 'ben@contoso.test', 'cat@contoso.test']);
    expect(clientListRows(rows, columns, { key: 'n', dir: 'desc' }, {}).map((r) => r.n)).toEqual([10, 2, null]);
    expect(clientListRows(rows, columns, { key: 'n', dir: 'asc' }, {}).map((r) => r.n)).toEqual([2, 10, null]);
  });
});

describe('column values', () => {
  it('come from the list endpoint’s neighbour', () => {
    expect(columnValuesEndpoint('/t/abc/build/users')).toBe('/t/abc/build/column-values/users');
    expect(columnValuesEndpoint('/t/abc/discovery/number-ranges')).toBe('/t/abc/discovery/column-values/number-ranges');
  });
});

describe('lists the server sorts and filters (Discovery)', () => {
  it('builds one page’s query: the list’s own params, the sort, the filters, then the page', () => {
    const qs = serverListQuery({ includeDisabled: 'true', q: 'smith', type: undefined }, { key: 'display_name', dir: 'desc' }, { account_type: ['User', 'Guest'], upn: ['@contoso'] }, 3, 50);
    expect(qs).toBe('includeDisabled=true&q=smith&sort=display_name&dir=desc&f.account_type=User&f.account_type=Guest&f.upn=%40contoso&page=3&limit=50');
    expect(serverListQuery({ q: '' }, null, {})).toBe('');
  });

  it('asks for a column’s values with every other filter, but not its own', () => {
    const qs = columnValuesQuery({ type: 'phone_number' }, { 'data.number_type': ['CallingPlan'], object_key: ['+4420'] }, 'data.number_type');
    expect(qs).toBe('type=phone_number&column=data.number_type&f.object_key=%2B4420');
  });
});

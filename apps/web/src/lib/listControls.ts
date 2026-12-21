import { compareSorted, LIST_FILTER_BLANK, LIST_FILTER_NOT_BLANK, listQueryEntries, type ListFilterKind, type ListFilters, type ListSort, type SortValue } from '@tvmf/shared';

/**
 * The plain logic behind every list's sort arrows, column filters and filter chips (components/listControls.tsx). A server-paged list
 * (PagedSection) sends the sort and filters to its endpoint; a list that already holds every row (the Deployment page) applies them here
 * with the same meaning, so both behave alike.
 */

/** Sets one column's filter values; none removes the filter. Returns a new object. */
export function setFilterValues(filters: ListFilters, key: string, values: string[]): ListFilters {
  const next = { ...filters };
  const clean = values.map((v) => v.trim()).filter(Boolean);
  if (clean.length) next[key] = clean;
  else delete next[key];
  return next;
}

/** What a filter value reads as in a chip or a choice list. */
export function filterValueText(v: string, labelOf?: (v: string) => string): string {
  if (v === LIST_FILTER_BLANK) return 'empty';
  if (v === LIST_FILTER_NOT_BLANK) return 'not empty';
  return labelOf ? labelOf(v) : v;
}

/** The words on a filter chip: `Name contains "smith"`, `Number type: Direct Routing or Calling Plan`, `Wave: empty`. */
export function filterChipText(label: string, kind: ListFilterKind, values: string[], labelOf?: (v: string) => string): string {
  const plain = values.filter((v) => v !== LIST_FILTER_BLANK && v !== LIST_FILTER_NOT_BLANK);
  const special = values.filter((v) => v === LIST_FILTER_BLANK || v === LIST_FILTER_NOT_BLANK).map((v) => filterValueText(v));
  if (kind === 'text' && plain.length) return [`${label} contains "${plain[0]}"`, ...special.map((s) => `or ${s}`)].join(' ');
  return `${label}: ${[...plain.map((v) => filterValueText(v, labelOf)), ...special].join(' or ')}`;
}

/** The tooltip on a heading that sorts on the server (PagedSection): all of the list's rows, not just the page. */
export const SERVER_SORT_TITLE = 'Sorts the whole list, across every page';
/** The tooltip on a heading that sorts a list holding every row (CrudSection, the Deployment page, useSort). */
export const ALL_ROWS_SORT_TITLE = 'Sorts all the rows in this list';

/** One column of a list that holds every row: what it sorts and filters by. */
export interface ClientListColumn<T> {
  value: (row: T) => SortValue;
  filter?: ListFilterKind;
}

const isBlank = (v: SortValue) => v == null || String(v).trim() === '';

/** Whether a row passes one column's filter (the same meaning the server gives it: list-query.ts in the API). */
export function matchesFilter(value: SortValue, kind: ListFilterKind, values: string[]): boolean {
  const plain = values.filter((v) => v !== LIST_FILTER_BLANK && v !== LIST_FILTER_NOT_BLANK);
  if (values.includes(LIST_FILTER_BLANK) && isBlank(value)) return true;
  if (values.includes(LIST_FILTER_NOT_BLANK) && !isBlank(value)) return true;
  if (!plain.length || value == null) return false;
  const text = String(value);
  if (kind === 'text') return text.toLowerCase().includes(plain[0]!.toLowerCase());
  return plain.includes(text);
}

/** The rows that pass every filter, in the chosen order (stable: rows that compare equal keep the order they came in). */
export function clientListRows<T>(rows: T[], columns: Record<string, ClientListColumn<T>>, sort: ListSort | null, filters: ListFilters): T[] {
  let out = rows;
  for (const [key, values] of Object.entries(filters)) {
    const c = columns[key];
    if (!c?.filter) continue;
    out = out.filter((r) => matchesFilter(c.value(r), c.filter!, values));
  }
  const c = sort ? columns[sort.key] : undefined;
  if (sort && c) {
    const sign = sort.dir === 'asc' ? (1 as const) : (-1 as const);
    out = [...out].sort((a, b) => compareSorted(c.value(a), c.value(b), sign));
  }
  return out;
}

/**
 * The query string of a server-sorted list (useServerList): the list's own params (type, search, toggles; empty ones left out), then its
 * sort and column filters, then the page.
 */
export function serverListQuery(params: Record<string, string | undefined>, sort: ListSort | null, filters: ListFilters, page?: number, limit?: number): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
  for (const [k, v] of listQueryEntries(sort, filters)) qs.append(k, v);
  if (page) qs.set('page', String(page));
  if (limit) qs.set('limit', String(limit));
  return qs.toString();
}

/** The query for one choice filter's values: the list's params and every other filter (not the column's own), and the column. */
export function columnValuesQuery(params: Record<string, string | undefined>, filters: ListFilters, column: string): string {
  return serverListQuery({ ...params, column }, null, setFilterValues(filters, column, []));
}

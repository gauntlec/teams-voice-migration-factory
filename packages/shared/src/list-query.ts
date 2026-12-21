import { z } from 'zod';

/**
 * Sorting and column filters for the server-paged lists (Site Data, Design & Build), shared by the API (which turns them into SQL
 * through a per-list list of allowed columns: apps/api/src/common/list-query.ts) and the web (PagedSection's headings and chips).
 *
 * On the wire: `sort=<column>&dir=asc|desc`, and one `f.<column>=<value>` per filter value (repeat it for "any of these").
 */

/** A filter value meaning "nothing in this column". */
export const LIST_FILTER_BLANK = '__blank';
/** A filter value meaning "anything in this column". */
export const LIST_FILTER_NOT_BLANK = '__notblank';

export type ListSortDir = 'asc' | 'desc';
export interface ListSort {
  key: string;
  dir: ListSortDir;
}
/** Column key -> the values asked for. A text filter has one value ("contains"); a choice filter matches any of its values. */
export type ListFilters = Record<string, string[]>;

/** How a column is filtered: `text` = contains what was typed; `choice` = one of a list of values. */
export type ListFilterKind = 'text' | 'choice';

/** A column key: `upn`, `migration_wave`, or one level into a json column, `policies.dial_plan`. */
export const LIST_COLUMN_KEY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/;
const columnKey = z.string().max(80).regex(LIST_COLUMN_KEY, 'Not a column name');

/** The sort and filter fields every server-paged list query accepts. */
export const listSortFilterShape = {
  sort: columnKey.optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  filters: z
    .record(columnKey, z.array(z.string().trim().min(1).max(200)).min(1).max(50))
    .refine((f) => Object.keys(f).length <= 30, 'Too many column filters')
    .optional(),
};

/** Moves every `f.<column>` query parameter into `filters` (one value or several), dropping empty ones. */
export function gatherListFilters(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = {};
  const filters: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k.startsWith('f.')) {
      out[k] = v;
      continue;
    }
    const values = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    if (values.length) filters[k.slice(2)] = [...(filters[k.slice(2)] ?? []), ...values];
  }
  if (Object.keys(filters).length) out.filters = filters;
  return out;
}

/** A list query schema with sorting and column filters added (`f.<column>` parameters are gathered into `filters`). */
export function withListQuery<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  return z.preprocess(gatherListFilters, schema.extend(listSortFilterShape));
}

/** The query parameters for a sort and filters, in a stable order (for a URL, an export, or a cache key). */
export function listQueryEntries(sort: ListSort | null | undefined, filters: ListFilters | null | undefined): [string, string][] {
  const out: [string, string][] = [];
  if (sort) out.push(['sort', sort.key], ['dir', sort.dir]);
  for (const key of Object.keys(filters ?? {}).sort()) for (const v of filters![key]!) if (v.trim()) out.push([`f.${key}`, v]);
  return out;
}

/** A click on a column heading: first ascending, then descending, then back to the list's own order. */
export function nextListSort(current: ListSort | null | undefined, key: string): ListSort | null {
  if (current?.key !== key) return { key, dir: 'asc' };
  return current.dir === 'asc' ? { key, dir: 'desc' } : null;
}

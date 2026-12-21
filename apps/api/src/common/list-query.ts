import { BadRequestException } from '@nestjs/common';
import { sql, type RawBuilder, type SelectQueryBuilder, type SqlBool } from 'kysely';
import { LIST_FILTER_BLANK, LIST_FILTER_NOT_BLANK, type ListFilterKind, type ListFilters, type ListSortDir } from '@tvmf/shared';

/**
 * Server-side sorting and column filters for the paged lists (Site Data, Design & Build, Discovery). Each list says which of its columns can be
 * sorted or filtered and what SQL each one is: anything else is refused with a 400, so a query string can only ever reach SQL written
 * here. The web sends `sort=<column>&dir=asc|desc` and `f.<column>=<value>` (packages/shared/src/list-query.ts).
 */
export interface ListColumn {
  /**
   * The column's value as the list shows it. Leave out for a column worked out in code (Design & Build's Validation): the list
   * applies its filter itself, and it can't be sorted.
   */
  sql?: RawBuilder<unknown>;
  /** How it sorts: `text` (the default) ignores case; `number`, `boolean` and `date` sort by the value itself; blanks go last either way. */
  type?: 'text' | 'number' | 'boolean' | 'date';
  /**
   * The column holds a list of values (a text[], e.g. a user's Teams features). A choice filter keeps the rows holding any of the ticked
   * values, "empty" means an empty list, and its choice list is every value found in any row. It can't be sorted.
   */
  array?: boolean;
  /** false: not sortable (default: sortable when it has `sql`). */
  sort?: boolean;
  /** How it can be filtered; leave out for no filter. */
  filter?: ListFilterKind;
  /** A choice filter's only allowed values (anything else is refused). Leave out to allow any value. */
  options?: readonly string[];
}
export type ListColumns = Record<string, ListColumn>;

/** The sort and filters of a list query (after `withListQuery` has parsed it). */
export interface ListQueryParts {
  sort?: string;
  dir?: ListSortDir;
  filters?: ListFilters;
}

/** `%`, `_` and `\` typed into a filter are matched as themselves, not as wildcards. */
const likeContains = (v: string) => `%${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const asText = (e: RawBuilder<unknown>) => sql`(${e})::text`;
const blank = (e: RawBuilder<unknown>) => sql<SqlBool>`nullif(btrim(${asText(e)}), '') is null`;
const blankList = (e: RawBuilder<unknown>) => sql<SqlBool>`coalesce(cardinality(${e}), 0) = 0`;

/** Refuses (400) a sort or filter on a column the list doesn't offer it for, or a choice it doesn't have. */
export function assertListQuery(columns: ListColumns, q: ListQueryParts): void {
  if (q.sort) {
    const c = columns[q.sort];
    if (!c) throw new BadRequestException(`This list can't be sorted by "${q.sort}".`);
    if (!c.sql || c.sort === false) throw new BadRequestException(`This list can't be sorted by "${q.sort}": it is worked out for each row, not stored.`);
    if (c.array) throw new BadRequestException(`This list can't be sorted by "${q.sort}": each row can hold several values.`);
  }
  for (const [key, values] of Object.entries(q.filters ?? {})) {
    const c = columns[key];
    if (!c?.filter) throw new BadRequestException(`This list can't be filtered by "${key}".`);
    if (c.filter === 'text' && values.filter((v) => v !== LIST_FILTER_BLANK && v !== LIST_FILTER_NOT_BLANK).length > 1)
      throw new BadRequestException(`"${key}" is filtered by one piece of text.`);
    if (c.options) {
      const bad = values.filter((v) => v !== LIST_FILTER_BLANK && v !== LIST_FILTER_NOT_BLANK && !c.options!.includes(v));
      if (bad.length) throw new BadRequestException(`"${key}" can't be filtered by ${bad.map((b) => `"${b}"`).join(', ')}.`);
    }
  }
}

/** The SQL condition for one column's filter values (any of them matches). */
export function listFilterCondition(c: ListColumn, values: string[]): RawBuilder<SqlBool> | null {
  if (!c.sql || !c.filter) return null;
  const e = c.sql;
  const parts: RawBuilder<SqlBool>[] = [];
  const plain = values.filter((v) => v !== LIST_FILTER_BLANK && v !== LIST_FILTER_NOT_BLANK);
  const isBlank = c.array ? blankList(e) : blank(e);
  if (values.includes(LIST_FILTER_BLANK)) parts.push(isBlank);
  if (values.includes(LIST_FILTER_NOT_BLANK)) parts.push(sql<SqlBool>`not ${isBlank}`);
  if (plain.length && c.filter === 'text') parts.push(sql<SqlBool>`${c.array ? sql`array_to_string(${e}, ', ')` : asText(e)} ilike ${likeContains(plain[0]!)}`);
  if (plain.length && c.filter === 'choice') parts.push(c.array ? sql<SqlBool>`${e} && array[${sql.join(plain)}]::text[]` : sql<SqlBool>`${asText(e)} in (${sql.join(plain)})`);
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0]! : sql<SqlBool>`(${sql.join(parts, sql` or `)})`;
}

/** Adds the list's column filters to a query (all of them must match). `except` leaves one out (for that column's own choice list). */
export function whereListFilters<DB, TB extends keyof DB, O>(
  qb: SelectQueryBuilder<DB, TB, O>,
  columns: ListColumns,
  filters: ListFilters | undefined,
  except?: string,
): SelectQueryBuilder<DB, TB, O> {
  let out = qb;
  for (const [key, values] of Object.entries(filters ?? {})) {
    if (key === except) continue;
    const c = columns[key];
    const cond = c && listFilterCondition(c, values);
    if (cond) out = out.where(cond);
  }
  return out;
}

/**
 * The ORDER BY of a list: the chosen column (blanks last), then `tieBreak` so rows with the same value keep one order from page to page.
 * With no sort chosen, the list's own order (`defaults`) and then `tieBreak`.
 */
export function listOrder(columns: ListColumns, q: ListQueryParts, defaults: RawBuilder<unknown>[], tieBreak: RawBuilder<unknown>[]): RawBuilder<unknown>[] {
  const c = q.sort ? columns[q.sort] : undefined;
  if (!c?.sql || c.sort === false || c.array) return [...defaults, ...tieBreak];
  const dir = sql.raw(q.dir === 'desc' ? 'desc' : 'asc');
  const value = c.type === 'number' || c.type === 'boolean' || c.type === 'date' ? c.sql : sql`lower(nullif(btrim(${asText(c.sql)}), ''))`;
  return [sql`${value} ${dir} nulls last`, ...tieBreak];
}

/** Orders a query by `listOrder`'s expressions. */
export function orderByList<DB, TB extends keyof DB, O>(qb: SelectQueryBuilder<DB, TB, O>, order: RawBuilder<unknown>[]): SelectQueryBuilder<DB, TB, O> {
  let out = qb;
  for (const o of order) out = out.orderBy(o);
  return out;
}

/** At most this many values are offered in a column's choice list; past it the web offers a text box instead. */
export const COLUMN_VALUES_LIMIT = 100;

/**
 * The values in use in one choice column (for its filter's list), given the list's other filters: `{values, more}`, where `more` says
 * there were too many to list. A column with fixed `options` lists those.
 */
export async function listColumnValues<DB, TB extends keyof DB, O>(
  qb: SelectQueryBuilder<DB, TB, O>,
  columns: ListColumns,
  key: string,
): Promise<{ values: string[]; more: boolean }> {
  const c = columns[key];
  if (!c || c.filter !== 'choice') throw new BadRequestException(`"${key}" has no list of values.`);
  if (c.options) return { values: [...c.options], more: false };
  if (!c.sql) return { values: [], more: false };
  if (c.array) {
    // each value in any row's list (unnest in the select list, so the list's own joins and filters stay as they are)
    const listed = (await qb
      .clearSelect()
      .select(sql<string>`unnest(${c.sql})`.as('v'))
      .distinct()
      .orderBy(sql`1`)
      .limit(COLUMN_VALUES_LIMIT + 2)
      .execute()) as unknown as { v: string | null }[];
    const values = listed.map((r) => r.v).filter((v): v is string => !!v && v.trim() !== '');
    return { values: values.slice(0, COLUMN_VALUES_LIMIT), more: values.length > COLUMN_VALUES_LIMIT };
  }
  const rows = (await qb
    .clearSelect()
    .select(sql<string>`${asText(c.sql)}`.as('v'))
    .where(sql<SqlBool>`not ${blank(c.sql)}`)
    .distinct()
    .orderBy(sql`1`)
    .limit(COLUMN_VALUES_LIMIT + 1)
    .execute()) as unknown as { v: string }[];
  return { values: rows.slice(0, COLUMN_VALUES_LIMIT).map((r) => r.v), more: rows.length > COLUMN_VALUES_LIMIT };
}

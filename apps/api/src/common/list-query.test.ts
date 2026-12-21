import { BadRequestException } from '@nestjs/common';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { LIST_FILTER_BLANK, LIST_FILTER_NOT_BLANK } from '@tvmf/shared';
import { assertListQuery, listOrder, orderByList, whereListFilters, type ListColumns } from './list-query';

// Compiles queries without a database, to check the SQL a list query turns into.
const db = new Kysely<{ things: { id: string; upn: string; wave: string | null; size: number } }>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

const columns: ListColumns = {
  upn: { sql: sql.ref('things.upn'), filter: 'text' },
  wave: { sql: sql.ref('things.wave'), filter: 'choice' },
  kind: { sql: sql.ref('things.kind'), filter: 'choice', options: ['a', 'b'] },
  size: { sql: sql.ref('things.size'), type: 'number' },
  computed: { filter: 'choice', options: ['x'] },
  seen: { sql: sql.ref('things.seen'), type: 'date' },
  tags: { sql: sql.ref('things.tags'), array: true, filter: 'choice' },
};

const compile = (q: { sort?: string; dir?: 'asc' | 'desc'; filters?: Record<string, string[]> }) => {
  assertListQuery(columns, q);
  const base = whereListFilters(db.selectFrom('things').selectAll(), columns, q.filters);
  return orderByList(base, listOrder(columns, q, [sql.ref('things.upn')], [sql.ref('things.id')])).compile();
};

describe('list query (server side)', () => {
  it('keeps the list’s own order, then the id, when nothing is chosen', () => {
    expect(compile({}).sql).toBe('select * from "things" order by "things"."upn", "things"."id"');
  });

  it('sorts by the chosen column, ignoring case for text, blanks last, then the id so pages never overlap', () => {
    expect(compile({ sort: 'wave', dir: 'desc' }).sql).toBe(
      `select * from "things" order by lower(nullif(btrim(("things"."wave")::text), '')) desc nulls last, "things"."id"`,
    );
    expect(compile({ sort: 'size' }).sql).toBe('select * from "things" order by "things"."size" asc nulls last, "things"."id"');
  });

  it('filters text by "contains" (wildcards typed in are matched as themselves) and choices by any of the values', () => {
    const c = compile({ filters: { upn: ['50%_off'], wave: ['Wave1', 'Wave2'] } });
    expect(c.sql).toBe(`select * from "things" where ("things"."upn")::text ilike $1 and ("things"."wave")::text in ($2, $3) order by "things"."upn", "things"."id"`);
    expect(c.parameters).toEqual(['%50\\%\\_off%', 'Wave1', 'Wave2']);
  });

  it('filters by empty and not empty, alone or with values', () => {
    expect(compile({ filters: { wave: [LIST_FILTER_BLANK] } }).sql).toContain(`where nullif(btrim(("things"."wave")::text), '') is null`);
    expect(compile({ filters: { upn: [LIST_FILTER_NOT_BLANK] } }).sql).toContain(`where not nullif(btrim(("things"."upn")::text), '') is null`);
    expect(compile({ filters: { wave: ['Wave1', LIST_FILTER_BLANK] } }).sql).toContain(
      `where (nullif(btrim(("things"."wave")::text), '') is null or ("things"."wave")::text in ($1))`,
    );
  });

  it('refuses a column the list does not offer, with a 400', () => {
    expect(() => compile({ sort: 'password' })).toThrow(BadRequestException);
    expect(() => compile({ filters: { password: ['x'] } })).toThrow(BadRequestException);
    // sortable but not filterable
    expect(() => compile({ filters: { size: ['3'] } })).toThrow(BadRequestException);
    // worked out in code: filterable (by the list itself), never sortable
    expect(() => compile({ sort: 'computed' })).toThrow(/worked out for each row/);
    expect(() => compile({ filters: { computed: ['x'] } })).not.toThrow();
    // a choice that isn't on the column's list, and two pieces of text
    expect(() => compile({ filters: { kind: ['c'] } })).toThrow(BadRequestException);
    expect(() => compile({ filters: { upn: ['a', 'b'] } })).toThrow(BadRequestException);
  });

  it('leaves out a filter that the list applies itself, and one column when listing that column’s values', () => {
    const q = db.selectFrom('things').selectAll();
    expect(whereListFilters(q, columns, { computed: ['x'] }).compile().sql).toBe('select * from "things"');
    expect(whereListFilters(q, columns, { wave: ['Wave1'], upn: ['a'] }, 'wave').compile().sql).toBe(`select * from "things" where ("things"."upn")::text ilike $1`);
  });

  it('sorts a date by the date itself', () => {
    expect(compile({ sort: 'seen', dir: 'desc' }).sql).toBe('select * from "things" order by "things"."seen" desc nulls last, "things"."id"');
  });

  it('filters a list of values by any of the ticked ones, and "empty" as an empty list; it can never be sorted', () => {
    const c = compile({ filters: { tags: ['red', 'blue'] } });
    expect(c.sql).toBe(`select * from "things" where "things"."tags" && array[$1, $2]::text[] order by "things"."upn", "things"."id"`);
    expect(c.parameters).toEqual(['red', 'blue']);
    expect(compile({ filters: { tags: [LIST_FILTER_BLANK] } }).sql).toContain(`where coalesce(cardinality("things"."tags"), 0) = 0`);
    expect(compile({ filters: { tags: [LIST_FILTER_NOT_BLANK, 'red'] } }).sql).toContain(
      `where (not coalesce(cardinality("things"."tags"), 0) = 0 or "things"."tags" && array[$1]::text[])`,
    );
    expect(() => compile({ sort: 'tags' })).toThrow(/several values/);
    // and listOrder alone never sorts by it either
    expect(listOrder(columns, { sort: 'tags' }, [sql.ref('things.upn')], []).length).toBe(1);
  });
});

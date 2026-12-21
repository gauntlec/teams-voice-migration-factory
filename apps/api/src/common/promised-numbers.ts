import { sql, type Kysely } from 'kysely';
import type { DB } from '@tvmf/db';
import { SR_NEW_NUMBER_KEY, SR_NEW_NUMBERS_KEY, SR_OPEN_STATUSES } from '@tvmf/shared';

/**
 * Taking free numbers from a site's ranges in bulk: a new-users service request setting numbers aside, or Design & Build's
 * "Give each ticked user a spare number". Both take this lock first (inside their transaction), so two of them can never pick
 * the same free number at the same moment.
 */
export async function lockFreeNumbers(s: Kysely<DB>, schema: string) {
  await sql`select pg_advisory_xact_lock(hashtext(${schema} || ':sr_number'))`.execute(s);
}

/**
 * Numbers promised to open service requests: a single new number, the set aside for several new users, or numbers to park or
 * unpark. They still show as free in the inventory, so anything that hands out free numbers skips them.
 */
export async function numbersPromisedToRequests(s: Kysely<DB>): Promise<Set<string>> {
  const [single, multi, parking] = await Promise.all([
    s
      .selectFrom('service_requests')
      .select(sql<string>`details->>${SR_NEW_NUMBER_KEY}`.as('n'))
      .where('status', 'in', [...SR_OPEN_STATUSES])
      .where(sql<boolean>`details ? ${SR_NEW_NUMBER_KEY}`)
      .execute(),
    s
      .selectFrom('service_requests')
      .select(sql<Record<string, string>>`details->${SR_NEW_NUMBERS_KEY}`.as('m'))
      .where('status', 'in', [...SR_OPEN_STATUSES])
      .where(sql<boolean>`details ? ${SR_NEW_NUMBERS_KEY}`)
      .execute(),
    s
      .selectFrom('service_requests')
      .select(sql<string[] | null>`coalesce(details->'park_numbers', details->'unpark_numbers')`.as('p'))
      .where('status', 'in', [...SR_OPEN_STATUSES])
      .where('type', '=', 'change_number_state')
      .execute(),
  ]);
  return new Set([...single.map((r) => r.n), ...multi.flatMap((r) => Object.values(r.m ?? {})), ...parking.flatMap((r) => r.p ?? [])].filter(Boolean));
}

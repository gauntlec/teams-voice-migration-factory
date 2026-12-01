import { sql } from 'kysely';
import type { tenantDb } from '@tvmf/db';
import { E911_COLLECT_KINDS, E911_COLLECT_ITEM, E911_COLLECT_TABLE, E911_ITEMS, type E911Counts } from '@tvmf/shared';

type TenantDb = ReturnType<typeof tenantDb>;

const zero = (): E911Counts => Object.fromEntries(E911_ITEMS.map((i) => [i, 0])) as E911Counts;

/**
 * How many of each E911 item each site has (docs/E911-LOCATIONS.md, C1): the six Emergency locations lists, and internal subnets
 * from the Subnets list. Used by Site Data (what's still needed) and the home-page progress. A site with nothing has all zeros.
 */
export async function e911CountsBySite(s: TenantDb, siteIds: string[]): Promise<Map<string, E911Counts>> {
  const out = new Map<string, E911Counts>(siteIds.map((id) => [id, zero()]));
  if (!siteIds.length) return out;
  const perKind = await Promise.all(
    E911_COLLECT_KINDS.map(async (kind) => {
      const rows = await s
        .selectFrom(E911_COLLECT_TABLE[kind])
        .select(['site_id', sql<string>`count(*)`.as('n')])
        .where('site_id', 'in', siteIds)
        .groupBy('site_id')
        .execute();
      return { item: E911_COLLECT_ITEM[kind], rows };
    }),
  );
  for (const { item, rows } of perKind) for (const r of rows) out.get(r.site_id)![item] = Number(r.n);
  const subnets = await s
    .selectFrom('discovery_network')
    .select(['site_id', sql<string>`count(*)`.as('n')])
    .where('site_id', 'in', siteIds)
    .where('scope', '=', 'internal')
    .groupBy('site_id')
    .execute();
  for (const r of subnets) if (r.site_id) out.get(r.site_id)!.internal_subnets = Number(r.n);
  return out;
}

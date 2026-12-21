// How fast the Discovery Users list sorts and filters at the size of a big customer (50,000 users). Not part of the normal run: it seeds
// 50,000 rows and prints timings and query plans. Run it with LIST_SPEED=1 (tests/db: LIST_SPEED=1 npx vitest run src/lists/discovery-list-speed).
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { tenantColumnValuesQuerySchema, tenantObjectsQuerySchema, tenantPolicyColumnKey } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { seedCustomer, seedNumbers, seedSite, unused, useDb, type TestCustomer } from '../helpers';

const USERS = 50_000;
const handle = useDb();
let c: TestCustomer;
let svc: TenantDiscoveryService;

/** Best of three runs, in milliseconds (the first warms the cache). */
async function time(run: () => Promise<unknown>): Promise<number> {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    await run();
    best = Math.min(best, performance.now() - t0);
  }
  return Math.round(best);
}

describe.skipIf(!process.env.LIST_SPEED)('Discovery Users list at 50,000 users', () => {
  beforeAll(async () => {
    c = await seedCustomer(handle);
    svc = new TenantDiscoveryService(handle.db, unused('queue'), new AuditService(handle.db), unused('deployments'), unused('dataCollection'), unused('telephony'));
    await seedSite(c.s, { sitecode: 'LON01' });
    await seedNumbers(c.s, 'LON01', Array.from({ length: 200 }, (_, i) => `+44207946${String(i).padStart(4, '0')}`));
    const tbl = (n: string) => sql.table(`${c.t.schema}.${n}`);
    // 50,000 accounts: one in ten has a number (as on a real tenant), a spread of departments, countries and policies.
    await sql`
      insert into ${tbl('tenant_objects')} (object_type, object_key, display_name, data)
      select 'user', 'user' || g || '@contoso.test', 'Person ' || md5(g::text), '{}'::jsonb from generate_series(1, ${USERS}) g`.execute(handle.db);
    await sql`
      insert into ${tbl('tenant_users')} (object_id, upn, display_name, account_type, account_enabled, enterprise_voice_enabled, line_uri,
        feature_types, policies, department, usage_location, assigned_plans)
      select o.id, o.object_key, o.display_name,
        case when g % 50 = 0 then 'ResourceAccount' when g % 97 = 0 then 'Guest' else 'User' end,
        g % 40 <> 0,
        g % 10 = 0,
        case when g % 10 = 0 then 'tel:+44207946' || lpad((g % 10000)::text, 4, '0') end,
        case when g % 10 = 0 then array['PhoneSystem', 'Teams'] else array['Teams'] end,
        jsonb_build_object('TeamsCallingPolicy', 'Calling-' || (g % 12), 'TenantDialPlan', 'DP-' || (g % 30)),
        'Department ' || (g % 300),
        (array['GB', 'US', 'DE', 'FR', 'IE'])[1 + g % 5],
        -- a real account carries a couple of kilobytes of licence plans, which makes every row (and a full read) bigger
        (select jsonb_agg(jsonb_build_object('Capability', 'Plan' || p || '-' || g, 'CapabilityStatus', 'Enabled', 'ServicePlanId', md5(p::text || g::text))) from generate_series(1, 20) p)
      from ${tbl('tenant_objects')} o cross join lateral (select substring(o.object_key from 5 for position('@' in o.object_key) - 5)::int as g) x
      where o.object_type = 'user'`.execute(handle.db);
    await sql`
      insert into ${tbl('tenant_objects')} (object_type, object_key, display_name, data)
      select 'phone_number', '+44207946' || lpad(g::text, 4, '0'), null, jsonb_build_object('NumberType', case when g % 3 = 0 then 'CallingPlan' else 'DirectRouting' end)
      from generate_series(0, 9999) g`.execute(handle.db);
    await sql`analyze ${tbl('tenant_users')}`.execute(handle.db);
    await sql`analyze ${tbl('tenant_objects')}`.execute(handle.db);
  }, 300_000);

  it('prints the timings', async () => {
    const q = (raw: Record<string, unknown>) => tenantObjectsQuerySchema.parse({ includeDisabled: 'true', limit: '50', ...raw });
    const v = (raw: Record<string, unknown>) => tenantColumnValuesQuerySchema.parse({ includeDisabled: 'true', ...raw });
    const cases: [string, () => Promise<unknown>][] = [
      ['default order, page 1', () => svc.listUsers(c.t, q({}))],
      ['default order, page 500', () => svc.listUsers(c.t, q({ page: '500' }))],
      ['sort by department', () => svc.listUsers(c.t, q({ sort: 'department' }))],
      ['sort by name, last page', () => svc.listUsers(c.t, q({ sort: 'display_name', dir: 'desc', page: '1000' }))],
      ['sort by calling policy', () => svc.listUsers(c.t, q({ sort: tenantPolicyColumnKey('TeamsCallingPolicy') }))],
      ['sort by number type', () => svc.listUsers(c.t, q({ sort: 'number_type' }))],
      ['filter department contains', () => svc.listUsers(c.t, q({ 'f.department': 'ment 12' }))],
      ['filter calling policy + account type', () => svc.listUsers(c.t, q({ [`f.${tenantPolicyColumnKey('TeamsCallingPolicy')}`]: 'Calling-3', 'f.account_type': 'User' }))],
      ['filter feature', () => svc.listUsers(c.t, q({ 'f.feature_types': 'PhoneSystem' }))],
      ['filter number type', () => svc.listUsers(c.t, q({ 'f.number_type': 'CallingPlan' }))],
      ['filter site from number', () => svc.listUsers(c.t, q({ 'f.site_from_number': 'LON01' }))],
      ['values: department', () => svc.columnValues(c.t, 'users', v({ column: 'usage_location' }))],
      ['values: calling policy', () => svc.columnValues(c.t, 'users', v({ column: tenantPolicyColumnKey('TeamsCallingPolicy') }))],
      ['values: features', () => svc.columnValues(c.t, 'users', v({ column: 'feature_types' }))],
      ['values: number type', () => svc.columnValues(c.t, 'users', v({ column: 'number_type' }))],
    ];
    const out: string[] = [];
    for (const [name, run] of cases) out.push(`${name.padEnd(40)} ${String(await time(run)).padStart(6)} ms`);
    process.stdout.write(`\nDiscovery Users list, ${USERS.toLocaleString()} users (best of 3):\n${out.join('\n')}\n`);
    const plan = await sql<{ 'QUERY PLAN': string }>`explain analyze
      select u.id from ${sql.table(`${c.t.schema}.tenant_users`)} u where u.removed_at is null
      order by lower(nullif(btrim((u.department)::text), '')) asc nulls last, u.id limit 50`.execute(handle.db);
    process.stdout.write(plan.rows.map((r) => r['QUERY PLAN']).join('\n'));
    expect((await svc.listUsers(c.t, q({}))).total).toBe(USERS);
  }, 300_000);
});

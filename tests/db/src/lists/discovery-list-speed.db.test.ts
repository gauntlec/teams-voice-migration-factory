// How fast the Discovery Users list sorts and filters at the size of a big customer (50,000 users). Not part of the normal run: it seeds
// 50,000 rows and prints timings and query plans, and the call flow name lookup against reading every page. Run it with LIST_SPEED=1 (tests/db: LIST_SPEED=1 npx vitest run src/lists/discovery-list-speed).
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { tenantColumnValuesQuerySchema, tenantDiscoveryLookupSchema, tenantObjectsQuerySchema, tenantPolicyColumnKey } from '@tvmf/shared';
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
      insert into ${tbl('tenant_users')} (object_id, upn, entra_id, display_name, account_type, account_enabled, enterprise_voice_enabled, line_uri,
        feature_types, policies, department, usage_location, assigned_plans)
      select o.id, o.object_key, md5('entra' || g)::uuid::text, o.display_name,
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
    // A call flow: an attendant whose menu reaches a queue of 150 people and another attendant, in a tenant with 200 other voice apps.
    const entra = (g: number) => sql`md5('entra' || ${g}::int)::uuid::text`;
    const person = async (g: number) => (await sql<{ id: string }>`select ${entra(g)} as id`.execute(handle.db)).rows[0]!.id;
    const agents = await Promise.all(Array.from({ length: 150 }, (_, i) => person(1000 + i * 10)));
    const opt = (d: number, Id: string, Type: number) => ({ DtmfResponse: d, Action: 2, CallTarget: { Id, Type } });
    const aa = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const cq = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const voiceApps: [string, string, string, Record<string, unknown>][] = [
      ['auto_attendant', aa(1), 'Main line', { Identity: aa(1), DefaultCallFlow: { Id: 'cf', Menu: { MenuOptions: [opt(1, cq(1), 2), opt(2, aa(2), 1), opt(3, await person(10), 0)] } } }],
      ['auto_attendant', aa(2), 'Sales', { Identity: aa(2), DefaultCallFlow: { Id: 'cf', Menu: { MenuOptions: [opt(100, await person(20), 0)] } } }],
      ['call_queue', cq(1), 'Support', { Identity: cq(1), Agents: agents.map((ObjectId) => ({ ObjectId })) }],
      ...Array.from({ length: 200 }, (_, i): [string, string, string, Record<string, unknown>] => ['call_queue', cq(100 + i), `Other queue ${i}`, { Identity: cq(100 + i), Agents: [{ ObjectId: agents[i % 150] }] }]),
    ];
    for (const [type, key, name, data] of voiceApps) {
      await c.s.insertInto('tenant_objects').values({ object_type: type, object_key: key, display_name: name, data: JSON.stringify(data) } as never).execute();
    }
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

  it('prints the call flow lookup timing', async () => {
    const root = await c.s.selectFrom('tenant_objects').select('id').where('object_key', '=', 'a0000000-0000-4000-8000-000000000001').executeTakeFirstOrThrow();
    const body = tenantDiscoveryLookupSchema.parse({ from: root.id, follow: true });
    const lookupMs = await time(() => svc.lookup(c.t, body));
    // What the dialog did before: every page of the users list, 200 at a time (and the same again for each kind of voice app).
    const t0 = performance.now();
    let pages = 0;
    for (let page = 1; ; page++) {
      const res = await svc.listUsers(c.t, tenantObjectsQuerySchema.parse({ includeDisabled: 'true', limit: '200', page: String(page) }));
      pages++;
      if (page * 200 >= res.total) break;
    }
    const pagesMs = Math.round(performance.now() - t0);
    process.stdout.write(`\nCall flow names, ${USERS.toLocaleString()} users:\n${'one lookup (follow)'.padEnd(40)} ${String(lookupMs).padStart(6)} ms\n${`every users page (${pages} requests)`.padEnd(40)} ${String(pagesMs).padStart(6)} ms\n`);
    const found = await svc.lookup(c.t, body);
    expect(found.callQueues.map((r) => r.display_name)).toEqual(['Support']);
    expect(found.autoAttendants.map((r) => r.display_name)).toEqual(['Main line', 'Sales']);
    expect(found.users).toHaveLength(152);
  }, 300_000);
});

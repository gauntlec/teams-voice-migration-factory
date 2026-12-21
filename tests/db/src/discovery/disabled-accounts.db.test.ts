// Bug report: users whose accounts are disabled showed "not in tenant" because Discovery never read disabled accounts. A sync now
// reads them and keeps the ones licensed for Teams or already named in Site Data or Design & Build; they show as Disabled, are counted
// apart from the users, and are never offered in pickers, imported, suggested for a site or added to one from Discovery.
import type { Job } from 'bullmq';
import { beforeAll, describe, expect, it } from 'vitest';
import { siteSuggestions } from '@tvmf/db';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { handleTenantDiscoveryRun } from '../../../../apps/worker/src/discovery/run';
import type { TeamsExecutor } from '../../../../apps/worker/src/teams/executor';
import { seedConnection, seedCustomer, seedNumbers, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

type Rec = Record<string, unknown>;

const handle = useDb();
let c: TestCustomer;
let admin: Awaited<ReturnType<typeof seedUser>>;
let site: string;
let discovery: TenantDiscoveryService;
let telephony: TelephonyService;
let summary: Rec;
const filters: string[] = [];

const LICENSED = { AssignedPlan: [{ Capability: 'MCOEV', CapabilityStatus: 'Enabled' }] };
const UNLICENSED = { AssignedPlan: [{ Capability: 'exchange', CapabilityStatus: 'Enabled' }] };
const account = (n: number, upn: string, enabled: boolean, more: Rec): Rec => ({
  Identity: `id-${n}`,
  UserPrincipalName: upn,
  DisplayName: upn.split('@')[0],
  AccountType: 'User',
  AccountEnabled: enabled,
  LineUri: `tel:+1617555010${n}`,
  ...more,
});
const TENANT: Rec[] = [
  account(1, 'alex@contoso.test', true, LICENSED),
  account(2, 'sam@contoso.test', false, LICENSED), // disabled, still licensed: kept
  account(3, 'Jo.Leaver@contoso.test', false, UNLICENSED), // disabled, no licence, but in Site Data (another case): kept
  account(4, 'gone@contoso.test', false, UNLICENSED), // disabled, no licence, nobody names it: skipped
  account(5, 'kim@contoso.test', false, {}), // disabled, no licence data at all: skipped (no failing open for disabled)
];

const tenantUser = (upn: string) => c.s.selectFrom('tenant_users').select(['id', 'account_enabled']).where('upn', '=', upn).executeTakeFirst();

beforeAll(async () => {
  c = await seedCustomer(handle);
  admin = await seedUser(handle, 'SUPER_ADMIN');
  const connectionId = (await seedConnection(c.s, admin)).id;
  site = (await seedSite(c.s, { sitecode: 'BOS01' })).id;
  await seedNumbers(c.s, 'BOS01', ['+16175550101', '+16175550102', '+16175550103', '+16175550104', '+16175550105']);
  await c.s.insertInto('discovery_users').values({ site_id: site, upn: 'jo.leaver@CONTOSO.test', display_name: 'Jo' } as never).execute();
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  telephony = new TelephonyService(handle.db, audit, dc);
  discovery = new TenantDiscoveryService(handle.db, unused('queue'), audit, unused('deployments'), dc, telephony);

  const exec = {
    alive: true,
    graphAlive: false,
    lastUsedAt: Date.now(),
    queryMany: async () => [],
    query: async (command: string, params: Rec = {}) => {
      if (command !== 'Get-CsOnlineUser') return [];
      const f = String(params.Filter ?? '');
      filters.push(f);
      if (!f.includes("AccountType -eq 'User'")) return [];
      return TENANT.filter((u) => f.includes(`-like '${String(u.UserPrincipalName)[0].toLowerCase()}*'`));
    },
  } as unknown as TeamsExecutor;
  const row = await c.s
    .insertInto('tenant_discovery_runs')
    .values({ connection_id: connectionId, status: 'queued', started_by: admin.id, kind: 'sync', scope_types: ['user'] } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  // includeDisabled: what a job queued before the tick was retired carries - ignored
  const job = {
    data: { kind: 'tenant_discovery.run', tenantId: c.t.id, schema: c.t.schema, runId: row.id, connectionId, operatorUserId: admin.id, scopeTypes: ['user'], filterUsers: true, includeDisabled: false },
  } as unknown as Job;
  await handleTenantDiscoveryRun(job, handle.db, () => exec, async () => undefined);
  const run = await c.s.selectFrom('tenant_discovery_runs').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow();
  expect(run.status).toBe('completed');
  summary = run.summary as Rec;
});

describe('a sync and disabled accounts', () => {
  it('asks Teams for disabled accounts too', () => {
    expect(filters.length).toBeGreaterThan(0);
    for (const f of filters) expect(f).not.toMatch(/AccountEnabled/);
  });

  it('keeps disabled accounts that are licensed or named in Site Data, and skips the rest', async () => {
    expect(await tenantUser('alex@contoso.test')).toMatchObject({ account_enabled: true });
    expect(await tenantUser('sam@contoso.test')).toMatchObject({ account_enabled: false });
    expect(await tenantUser('Jo.Leaver@contoso.test')).toMatchObject({ account_enabled: false });
    expect(await tenantUser('gone@contoso.test')).toBeUndefined();
    expect(await tenantUser('kim@contoso.test')).toBeUndefined();
    expect(summary).toMatchObject({ skipped: { notLicensed: 2 }, disabledKept: 2 });
  });

  it('counts the disabled accounts apart from the users', async () => {
    const sm = await discovery.summary(c.t, admin);
    expect(sm.counts.user).toBe(1);
    expect(sm.disabledUsers).toBe(2);
  });
});

describe('where disabled accounts show, and where they never do', () => {
  const upns = (r: { items: unknown[] }) => (r.items as { upn: string }[]).map((u) => u.upn).sort();

  it('the users list leaves them out unless asked (pickers use the default)', async () => {
    const q = { page: 1, limit: 50 };
    expect(upns(await discovery.listUsers(c.t, q))).toEqual(['alex@contoso.test']);
    expect(upns(await discovery.listUsers(c.t, { ...q, includeDisabled: true }))).toEqual(['Jo.Leaver@contoso.test', 'alex@contoso.test', 'sam@contoso.test']);
  });

  it('the UPN lookup still finds one, and says it is disabled', async () => {
    expect(await discovery.lookupUser(c.t, 'SAM@contoso.test')).toMatchObject({ upn: 'sam@contoso.test', account_enabled: false });
  });

  it('import into Site Data and site suggestions leave them out', async () => {
    const preview = await discovery.importPreview(c.t, false);
    expect(preview.candidates.map((x) => x.upn)).toEqual(['alex@contoso.test']);
    const suggested = (await siteSuggestions(c.s)).items.map((i) => i.key);
    expect(suggested).toContain('alex@contoso.test');
    expect(suggested).not.toContain('sam@contoso.test');
  });

  it('Add to site from Discovery refuses one, and says why', async () => {
    const sam = (await tenantUser('sam@contoso.test'))!.id;
    const { results } = await discovery.captureSelected(c.t, admin, 'account', [{ id: sam, siteId: site }]);
    expect(results).toEqual([expect.objectContaining({ key: 'sam@contoso.test', dataCollection: 'disabled' })]);
    expect(await c.s.selectFrom('discovery_users').select('id').where('upn', '=', 'sam@contoso.test').executeTakeFirst()).toBeUndefined();
  });

  it('Site Data says Disabled for a user linked to a disabled account', async () => {
    await telephony.relinkUsers(c.t, admin, site, true);
    const list = await telephony.listUsers(c.t, { siteId: site, page: 1, limit: 50 } as never);
    expect(list.items).toEqual([expect.objectContaining({ upn: 'jo.leaver@CONTOSO.test', tenant_user_id: expect.any(String), tenant_account_enabled: false })]);
  });
});

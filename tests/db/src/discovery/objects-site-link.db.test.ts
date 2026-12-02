// Discovery > Voice Apps / Resource Accounts: an auto attendant, call queue or resource account that Site Data already holds lists
// the site it is on, so the page shows that site instead of offering "Add to site" again.
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let dc: DataCollectionService;
let tel: TelephonyService;
let discovery: TenantDiscoveryService;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let site: string;

const object = async (object_type: string, display_name: string) =>
  (
    await c.s
      .insertInto('tenant_objects')
      .values({ object_type, object_key: `${display_name.toLowerCase().replace(/\s+/g, '-')}@contoso.test`, display_name, data: JSON.stringify({}) as never, discovered_at: new Date().toISOString() })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  site = (await seedSite(c.s, { sitecode: 'TST01', name: 'Test site' })).id;
  const audit = new AuditService(handle.db);
  dc = new DataCollectionService(handle.db, audit);
  tel = new TelephonyService(handle.db, audit, dc);
  discovery = new TenantDiscoveryService(handle.db, unused('queue'), audit, unused('deployments'), dc, tel);
});

describe('Discovery lists which site an object is already on', () => {
  it('returns the site for a linked call queue and nothing for one not in Site Data', async () => {
    const linked = await object('call_queue', 'Linked Queue');
    const free = await object('call_queue', 'Free Queue');
    const flow = await dc.addFlow(c.t, engineer, { site_id: site, kind: 'call_queue', name: 'Linked Queue' } as never, true);
    await c.s.updateTable('discovery_voice_apps').set({ tenant_object_id: linked }).where('id', '=', flow.voice_app_id!).execute();

    const list = await discovery.listObjects(c.t, { type: 'call_queue', page: 1, limit: 50 } as never);
    expect(list.total).toBe(2);
    const byName = new Map((list.items as { display_name: string }[]).map((o) => [o.display_name, o]));
    expect(byName.get('Linked Queue')).toMatchObject({ id: linked, site_id: site, site_code: 'TST01', site_name: 'Test site', in_site_data: true });
    expect(byName.get('Free Queue')).toMatchObject({ id: free, site_id: null, in_site_data: false });
  });

  it('returns the site for a linked resource account, and search still works', async () => {
    const ra = await object('resource_account', 'Main Line');
    await object('resource_account', 'Other Line');
    const row = await tel.addResourceAccount(c.t, engineer, { site_id: site, name: 'Main Line', kind: 'auto_attendant', upn: 'main-line@contoso.test' } as never, true);
    await c.s.updateTable('discovery_resource_accounts').set({ tenant_object_id: ra }).where('id', '=', row.id).execute();

    const list = await discovery.listObjects(c.t, { type: 'resource_account', q: 'Main', page: 1, limit: 50 } as never);
    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({ id: ra, site_code: 'TST01', in_site_data: true });
  });
});

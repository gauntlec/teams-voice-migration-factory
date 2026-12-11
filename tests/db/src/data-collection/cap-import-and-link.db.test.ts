// Bug report: the Common area phones tab gets the same controls as Users - Import from Excel and Link to tenant. A phone with
// a UPN is linked to its tenant account (migration 0111, discovery_caps.tenant_user_id) when it is added, imported, given a
// new UPN, linked with the button or added from Discovery.
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { seedCustomer, seedNumbers, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let svc: TelephonyService;
let discovery: TenantDiscoveryService;
let pm: Awaited<ReturnType<typeof seedUser>>;
let lon: string;
let man: string;

const CAP_PLAN = [{ Capability: 'MCOCAP', CapabilityStatus: 'Enabled' }];
async function account(upn: string, name: string, plans: unknown[] = []) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  return (await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn, display_name: name, entra_id: `eid-${upn}`, account_enabled: true, enterprise_voice_enabled: false, assigned_plans: JSON.stringify(plans) } as never).returning('id').executeTakeFirstOrThrow()).id;
}
const cap = (name: string) => c.s.selectFrom('discovery_caps').selectAll().where('display_name', '=', name).executeTakeFirstOrThrow();
const numberOf = async (id: string) => (await c.s.selectFrom('phone_numbers').select('e164').where('holder_type', '=', 'cap').where('holder_id', '=', id).executeTakeFirst())?.e164 ?? null;

beforeAll(async () => {
  c = await seedCustomer(handle);
  pm = await seedUser(handle, 'PROJECT_MANAGER');
  lon = (await seedSite(c.s, { sitecode: 'LON01' })).id;
  man = (await seedSite(c.s, { sitecode: 'MAN01' })).id;
  await seedNumbers(c.s, 'LON01', ['+442079460101', '+442079460102']);
  await seedNumbers(c.s, 'MAN01', ['+441614960101']);
  await c.s.insertInto('discovery_calling_policies').values({ name: 'UK-Standard' } as never).execute();
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  svc = new TelephonyService(handle.db, audit, dc);
  discovery = new TenantDiscoveryService(handle.db, unused('queue'), audit, unused('deployments'), dc, svc);
  await account('lobby@contoso.test', 'Lobby Phone (Teams)', CAP_PLAN);
  await account('room1@contoso.test', 'Meeting Room 1', CAP_PLAN);
  await account('alex@contoso.test', 'Alex Example');
});

describe('a common area phone and its tenant account', () => {
  it('is linked when added or given a new UPN, and unlinked when the UPN goes', async () => {
    const added = await svc.addCap(c.t, pm, { site_id: lon, display_name: 'Lobby', upn: 'LOBBY@contoso.test' } as never, true);
    expect(added.tenant_user_id).toEqual(expect.any(String));
    const plain = await svc.addCap(c.t, pm, { site_id: lon, display_name: 'Hall' } as never, true);
    expect(plain.tenant_user_id).toBeNull();
    expect((await svc.updateCap(c.t, pm, plain.id, { upn: 'room1@contoso.test' }, true)).tenant_user_id).toEqual(expect.any(String));
    expect((await svc.updateCap(c.t, pm, plain.id, { upn: '' }, true)).tenant_user_id).toBeNull();
    // and listCaps returns it, for the Tenant column
    const list = await svc.listCaps(c.t, { siteId: lon } as never);
    expect(list.items.find((r) => r.display_name === 'Lobby')?.tenant_user_id).toBe(added.tenant_user_id);
  });

  it('Link to tenant links phones with a known UPN, takes the Teams name, and counts the rest', async () => {
    // phones made before the link existed
    await c.s.insertInto('discovery_caps').values([
      { site_id: man, display_name: 'Typed name', upn: 'Room1@contoso.test' },
      { site_id: man, display_name: 'Unknown', upn: 'nobody@contoso.test' },
      { site_id: man, display_name: 'No account yet', upn: null },
    ] as never).execute();
    const r = await svc.relinkCaps(c.t, pm, man, true);
    expect(r).toEqual({ linked: 1, unmatched: 1, noUpn: 1 });
    const linked = await c.s.selectFrom('discovery_caps').selectAll().where('upn', '=', 'Room1@contoso.test').executeTakeFirstOrThrow();
    expect(linked).toMatchObject({ display_name: 'Meeting Room 1', tenant_user_id: expect.any(String) });
    expect((await cap('No account yet')).tenant_user_id).toBeNull();
    // users are left alone by the phones' button, and the audit says which it was
    const audit = await c.s.selectFrom('audit_log').select('action').where('action', '=', 'discovery.caps_relinked').execute();
    expect(audit).toHaveLength(1);
    // running it again changes nothing
    expect(await svc.relinkCaps(c.t, pm, man, true)).toEqual({ linked: 0, unmatched: 1, noUpn: 1 });
  });

  it('is linked when added from Discovery as a common area phone', async () => {
    const id = await account('kitchen@contoso.test', 'Kitchen Phone', CAP_PLAN);
    await discovery.captureSelected(c.t, pm, 'account', [{ id, siteId: lon }]);
    expect(await cap('Kitchen Phone')).toMatchObject({ upn: 'kitchen@contoso.test', tenant_user_id: id });
  });
});

describe('importing common area phones from Excel', () => {
  it('creates new phones, skips ones already there, gives only free numbers and refuses a UPN that is a user', async () => {
    await c.s.insertInto('discovery_users').values({ site_id: lon, upn: 'alex@contoso.test' } as never).execute();
    const r = await svc.importCaps(c.t, pm, lon, [
      { display_name: 'Reception', upn: 'reception@contoso.test', phone_number: '+44 20 7946 0102', device_model: 'Yealink MP54', calling_policy: 'uk-standard', caller_id: 'main_number', access_port_id: 'A1', comments: 'Front desk' },
      { display_name: 'Lobby again', upn: 'lobby@contoso.test' }, // UPN already a phone (another case)
      { display_name: 'Hall' }, // no UPN, a phone of that name is already on the site
      { display_name: 'Loading bay', phone_number: '+441614960101' }, // Manchester's number: not given
      { display_name: 'Same number', phone_number: '+442079460102' }, // given to Reception already
      { display_name: 'Alex desk', upn: 'alex@contoso.test' },
      { display_name: 'Loading bay' }, // repeated in the file
    ] as never, true);
    expect(r).toMatchObject({ created: 3, skipped: 3, numbersNotGiven: 2 });
    expect(r.errors).toEqual([{ row: 6, name: 'Alex desk', message: expect.stringMatching(/already in site data as a user/i) }]);

    const reception = await cap('Reception');
    expect(reception).toMatchObject({ site_id: lon, upn: 'reception@contoso.test', device_model: 'Yealink MP54', caller_id: 'main_number', access_port_id: 'A1', comments: 'Front desk', calling_policy_id: expect.any(String), tenant_user_id: null });
    expect(await numberOf(reception.id)).toBe('+442079460102');
    expect(await numberOf((await cap('Loading bay')).id)).toBeNull();
    expect(await c.s.selectFrom('discovery_caps').select('id').where('display_name', '=', 'Lobby again').execute()).toHaveLength(0);

    const audit = await c.s.selectFrom('audit_log').select('action').where('action', '=', 'discovery.caps_imported').execute();
    expect(audit).toHaveLength(1);
  });

  it('links imported phones to their tenant account', async () => {
    await account('porch@contoso.test', 'Porch Phone', CAP_PLAN);
    await svc.importCaps(c.t, pm, man, [{ display_name: 'Porch', upn: 'Porch@contoso.test' }] as never, true);
    expect(await cap('Porch')).toMatchObject({ upn: 'porch@contoso.test', tenant_user_id: expect.any(String) });
  });

  it('gives the preview what it needs to check a sheet', async () => {
    const ctx = await svc.capImportContext(c.t, lon);
    expect(ctx.upns).toEqual(expect.arrayContaining(['lobby@contoso.test', 'reception@contoso.test']));
    expect(ctx.userUpns).toContain('alex@contoso.test');
    expect(ctx.names).toEqual(expect.arrayContaining(['lobby', 'hall', 'reception']));
    expect(ctx.names).not.toContain('typed name'); // on Manchester
    expect(ctx.freeNumbers).toEqual(['+442079460101']);
  });
});

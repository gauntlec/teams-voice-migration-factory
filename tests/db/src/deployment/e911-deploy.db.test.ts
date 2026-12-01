// E911 chunk C3 (docs/E911-LOCATIONS.md, section 6): what a deployment does for emergency calling at a site, the validation gate
// for number locations (section 4.5), the What-If preview, and planned policies moving to the live ones after a sync.
import { beforeAll, describe, expect, it } from 'vitest';
import { planE911SiteCalls, planIdentityRows, previewSiteChanges, promotePlannedPolicies } from '@tvmf/db';
import { plannedPolicyId, renderCommand } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildE911PoliciesService } from '../../../../apps/api/src/modules/build/build-e911-policies.service';
import { BuildE911Service } from '../../../../apps/api/src/modules/build/build-e911.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { E911CollectService } from '../../../../apps/api/src/modules/data-collection/e911-collect.service';
import { seedCustomer, seedUser, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let pm: Awaited<ReturnType<typeof seedUser>>;
let siteId: string;
let annexId: string;
let floor2: string;
let lobby: string;

const liveObject = (type: string, key: string, data: Record<string, unknown>) =>
  c.s.insertInto('tenant_objects').values({ object_type: type, object_key: key, display_name: key, data } as never).execute();

beforeAll(async () => {
  c = await seedCustomer(handle, { name: 'Contoso' });
  pm = await seedUser(handle, 'PROJECT_MANAGER');
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  const collect = new E911CollectService(handle.db, audit, dc);
  const addresses = new BuildE911Service(handle.db, audit);
  const policies = new BuildE911PoliciesService(handle.db, audit);
  const site = await dc.addSite(
    c.t,
    pm,
    { sitecode: 'US01', country: 'United States', address: '1 Main St, Springfield, IL 62701', additionalAddresses: [{ label: 'Annex', address: '3 Elm St, Springfield, IL 62701' }] },
    true,
  );
  siteId = site.id;
  annexId = site.additionalAddresses[0]!.id;
  await c.s.updateTable('discovery_sites').set({ latitude: 39.8, longitude: -89.6, overview: { licensingModel: 'DirectRouting' } } as never).where('id', '=', siteId).execute();
  await c.s.updateTable('discovery_site_addresses').set({ latitude: 39.81, longitude: -89.61 } as never).where('id', '=', annexId).execute();
  // In Teams: the main address (validated) with Floor 2; the annex isn't there.
  await liveObject('civic_address', 'ca-main', { CivicAddressId: 'ca-main', HouseNumber: '1', StreetName: 'Main', StreetSuffix: 'St', City: 'Springfield', StateOrProvince: 'IL', PostalCode: '62701', CountryOrRegion: 'US', ValidationStatus: 'Validated', DefaultLocationId: 'loc-main' });
  await liveObject('emergency_location', 'loc-f2', { LocationId: 'loc-f2', CivicAddressId: 'ca-main', Location: 'Floor 2' });
  await liveObject('pstn_usage', 'Emergency', { Usage: 'Emergency' });
  floor2 = (await collect.add(c.t, pm, 'places', { site_id: siteId, name: 'Floor 2' })).id;
  await collect.add(c.t, pm, 'places', { site_id: siteId, name: 'Floor 3' });
  lobby = (await collect.add(c.t, pm, 'places', { site_id: siteId, name: 'Lobby', address_id: annexId })).id;
  await addresses.split(c.t, pm, siteId, 'main');
  await addresses.split(c.t, pm, siteId, annexId);
  await policies.createCalling(c.t, pm, { site_id: siteId, notification_mode: 'NotificationOnly', notification_group: ['desk@contoso.test'] });
  await policies.createRouting(c.t, pm, { country: 'US', pstn_usage: 'Emergency' });
});

describe('the emergency step', () => {
  it('creates the policies, the annex and its place through the variable, and the missing place in the main address', async () => {
    const { calls, notDeployed } = await planE911SiteCalls(c.s, siteId);
    expect(notDeployed).toEqual([]);
    expect(calls.map((x) => `${x.objectType}:${x.cmdlet}`)).toEqual([
      'emergency_calling_policy:New-CsTeamsEmergencyCallingPolicy',
      'emergency_call_routing_policy:New-CsTeamsEmergencyCallRoutingPolicy',
      'lis_location:New-CsOnlineLisLocation',
      'civic_address:New-CsOnlineLisCivicAddress',
      'lis_location:New-CsOnlineLisLocation',
    ]);
    expect(calls[2]!.parameters).toMatchObject({ CivicAddressId: 'ca-main', Location: 'Floor 3' });
    expect(renderCommand(calls[4]!)).toMatch(/^\$vxLoc_\w+ = New-CsOnlineLisLocation -CivicAddressId \$vxAddr_\w+\.CivicAddressId -Location 'Lobby'$/);
  });

  it('leaves out an address with fields missing, and its places', async () => {
    await c.s.updateTable('build_e911_addresses').set({ company_name: '' }).where('address_id', '=', annexId).execute();
    const { calls, notDeployed } = await planE911SiteCalls(c.s, siteId);
    expect(calls.some((x) => x.objectType === 'civic_address')).toBe(false);
    expect(notDeployed.map((n) => `${n.objectType}:${n.name}`)).toEqual(['civic_address:Annex', 'lis_location:Lobby']);
    await c.s.updateTable('build_e911_addresses').set({ company_name: 'Contoso' }).where('address_id', '=', annexId).execute();
  });

  it('shows in the What-If preview first, named by what it is', async () => {
    const rows = await previewSiteChanges(c.s, { siteId, sheets: ['emergency'] });
    expect(rows.map((r) => `${r.objectType}:${r.upn}`)).toEqual([
      'emergency_calling_policy:E911-US01',
      'emergency_call_routing_policy:ECRP-US',
      'lis_location:Floor 3',
      'civic_address:3 Elm St Springfield',
      'lis_location:Lobby',
    ]);
  });

  it('does not create again what a deployment already created', async () => {
    await c.s.updateTable('build_e911_addresses').set({ live_civic_address_id: 'ca-annex', live_default_location_id: 'loc-annex' }).where('address_id', '=', annexId).execute();
    await c.s.insertInto('build_e911_places').values({ place_id: lobby, site_id: siteId, live_location_id: 'loc-lobby' }).execute();
    const { calls } = await planE911SiteCalls(c.s, siteId);
    expect(calls.map((x) => x.objectType)).toEqual(['emergency_calling_policy', 'emergency_call_routing_policy', 'lis_location']);
  });
});

describe("the numbers' locations (the validation gate)", () => {
  it('gives a number a place in a validated address, and waits for one that is not validated yet', async () => {
    const add = (upn: string, e164: string, emergency_place: string | null) =>
      c.s.insertInto('build_users').values({ site_id: siteId, upn, e164, number_type: 'DirectRouting', emergency_place } as never).returning('id').executeTakeFirstOrThrow();
    await add('main@contoso.test', '+12065550101', null);
    await add('floor2@contoso.test', '+12065550102', floor2);
    await add('lobby@contoso.test', '+12065550103', lobby);
    await add('none@contoso.test', '+12065550104', 'none');
    const rows = await planIdentityRows(c.s, 'build_users', 'user', siteId);
    const loc = (upn: string) => rows.find((r) => r.upn === upn)!.calls.find((x) => x.cmdlet === 'Set-CsPhoneNumberAssignment')?.parameters.LocationId ?? null;
    expect(loc('main@contoso.test')).toBe('loc-main');
    expect(loc('floor2@contoso.test')).toBe('loc-f2');
    // the annex was created by a deployment and isn't validated yet
    expect(loc('lobby@contoso.test')).toBeNull();
    expect(loc('none@contoso.test')).toBeNull();
  });

  it('sets only the location when the number is already right in Teams', async () => {
    await liveObject('phone_number', '+12065550102', { TelephoneNumber: '+12065550102', LocationId: 'loc-main' });
    const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: 'floor2@contoso.test', display_name: 'F', data: {} } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn: 'floor2@contoso.test', display_name: 'F', entra_id: 'eid-f2', account_enabled: true, enterprise_voice_enabled: true, voicemail_enabled: false, line_uri: 'tel:+12065550102' } as never).execute();
    const row = (await planIdentityRows(c.s, 'build_users', 'user', siteId)).find((r) => r.upn === 'floor2@contoso.test')!;
    expect(row.calls.filter((x) => x.cmdlet === 'Set-CsPhoneNumberAssignment').map((x) => x.parameters)).toEqual([{ TelephoneNumber: '+12065550102', LocationId: 'loc-f2' }]);
  });
});

describe('planned policies', () => {
  it('move to the live policy once Discovery finds it', async () => {
    const planned = await c.s.selectFrom('build_emergency_calling_policies').select('id').where('site_id', '=', siteId).executeTakeFirstOrThrow();
    const u = await c.s
      .insertInto('build_users')
      .values({ site_id: siteId, upn: 'pat@contoso.test', policies: { emergency_calling_policy: 'E911-US01' }, policy_ids: { emergency_calling_policy: plannedPolicyId('emergency_calling', planned.id) } } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    expect(await promotePlannedPolicies(c.s)).toBe(0);
    const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'policy', object_key: 'ecp', display_name: 'E911-US01', data: {} } as never).returning('id').executeTakeFirstOrThrow();
    const live = await c.s.insertInto('tenant_policies').values({ object_id: obj.id, policy_type: 'TeamsEmergencyCallingPolicy', identity: 'Tag:E911-US01', name: 'E911-US01', data: {} } as never).returning('id').executeTakeFirstOrThrow();
    expect(await promotePlannedPolicies(c.s)).toBeGreaterThan(0);
    const row = await c.s.selectFrom('build_users').select('policy_ids').where('id', '=', u.id).executeTakeFirstOrThrow();
    expect(row.policy_ids).toMatchObject({ emergency_calling_policy: live.id });
  });
});

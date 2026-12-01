// E911 chunk C1b (docs/E911-LOCATIONS.md, sections 3a and 4): Design & Build splits each site address, matches it and its places
// to what Discovery read from Teams, and lists what won't deploy on the Validation issues tab. Nothing changes Teams.
import { BadRequestException, ConflictException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildE911Service } from '../../../../apps/api/src/modules/build/build-e911.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { E911CollectService } from '../../../../apps/api/src/modules/data-collection/e911-collect.service';
import { seedCustomer, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let dc: DataCollectionService;
let collect: E911CollectService;
let svc: BuildE911Service;
let build: BuildService;
let pm: Awaited<ReturnType<typeof seedUser>>;
let siteId: string;
let annexId: string;

async function liveAddress(id: string, fields: Record<string, string>, status = 'Validated') {
  await c.s
    .insertInto('tenant_objects')
    .values({ object_type: 'civic_address', object_key: id, display_name: id, data: { CivicAddressId: id, CountryOrRegion: 'US', ValidationStatus: status, DefaultLocationId: `${id}-default`, ...fields } } as never)
    .execute();
}
async function liveLocation(id: string, civicAddressId: string, name: string) {
  await c.s.insertInto('tenant_objects').values({ object_type: 'emergency_location', object_key: id, display_name: name, data: { LocationId: id, CivicAddressId: civicAddressId, Location: name } } as never).execute();
}

beforeAll(async () => {
  c = await seedCustomer(handle, { name: 'Contoso' });
  pm = await seedUser(handle, 'PROJECT_MANAGER');
  const audit = new AuditService(handle.db);
  dc = new DataCollectionService(handle.db, audit);
  collect = new E911CollectService(handle.db, audit, dc);
  svc = new BuildE911Service(handle.db, audit);
  build = new BuildService(handle.db, audit, new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
  const site = await dc.addSite(
    c.t,
    pm,
    { sitecode: 'US01', country: 'United States', address: '1 North Main Street, Springfield, IL 62701', additionalAddresses: [{ label: 'Annex', address: '3 Main St, Springfield, IL 62701' }] },
    true,
  );
  siteId = site.id;
  annexId = site.additionalAddresses[0]!.id;
  await c.s.updateTable('discovery_sites').set({ latitude: 39.8, longitude: -89.6 } as never).where('id', '=', siteId).execute();
  await collect.add(c.t, pm, 'places', { site_id: siteId, name: 'Floor 2' });
  await collect.add(c.t, pm, 'places', { site_id: siteId, name: 'Floor 3' });
  // In Teams: the main address (written differently), with Floor 2; two copies of the annex.
  await liveAddress('ca-main', { HouseNumber: '1', StreetName: 'N. Main', StreetSuffix: 'St', City: 'Springfield', StateOrProvince: 'IL', PostalCode: '62701', CompanyName: 'Contoso' });
  await liveLocation('loc-f2', 'ca-main', 'floor 2');
  await liveLocation('loc-default', 'ca-main', '');
  await liveAddress('ca-annex-1', { HouseNumber: '3', StreetName: 'Main Street', City: 'Springfield', StateOrProvince: 'IL', PostalCode: '62701' });
  await liveAddress('ca-annex-2', { HouseNumber: '3', StreetName: 'Main', StreetSuffix: 'St', City: 'Springfield', StateOrProvince: 'IL', PostalCode: '62701-0003' }, 'NotValidated');
});

describe('splitting and matching addresses', () => {
  it('shows what splitting would give before anything is kept', async () => {
    const v = await svc.view(c.t, siteId);
    expect(v.on).toBe(true);
    const main = v.addresses.find((a) => a.ref === 'main')!;
    expect(main).toMatchObject({ split: false, match: { state: 'not_split' } });
    expect(main.fields).toMatchObject({ company_name: 'Contoso', house_number: '1', pre_directional: 'N', street_name: 'Main', street_suffix: 'St', city: 'Springfield', state_or_province: 'IL', postal_code: '62701', country_or_region: 'US' });
    const issues = (await build.siteIssues(c.t, siteId)).filter((i) => i.sheet === 'e911');
    expect(issues.map((i) => i.issue.label)).toEqual(['Address not split yet', 'Address not split yet']);
  });

  it('matches the split main address to Teams, and its places by name', async () => {
    const v = await svc.split(c.t, pm, siteId, 'main');
    const main = v.addresses.find((a) => a.ref === 'main')!;
    expect(main).toMatchObject({ split: true, changedInSiteData: false, missing: [], match: { state: 'in_teams', live: { id: 'ca-main', validationStatus: 'Validated', differences: [] } } });
    expect(main.places).toEqual([
      expect.objectContaining({ name: 'Floor 2', state: 'in_teams', liveLocationId: 'loc-f2' }),
      expect.objectContaining({ name: 'Floor 3', state: 'will_be_created', liveLocationId: null }),
    ]);
  });

  it('asks which one when several match, and keeps the choice', async () => {
    let v = await svc.split(c.t, pm, siteId, annexId);
    let annex = v.addresses.find((a) => a.ref === annexId)!;
    expect(annex.match.state).toBe('choose');
    expect(annex.match.candidates.map((x) => x.id).sort()).toEqual(['ca-annex-1', 'ca-annex-2']);
    expect((await build.siteIssues(c.t, siteId)).map((i) => i.issue.label)).toContain('Several matches in Teams');

    v = await svc.update(c.t, pm, siteId, annexId, { live_link: 'ca-annex-2' });
    annex = v.addresses.find((a) => a.ref === annexId)!;
    expect(annex.match).toMatchObject({ state: 'in_teams', live: { id: 'ca-annex-2', validationStatus: 'NotValidated' } });
    // The annex has no map pin, but it's already in Teams, so that doesn't block anything; not being validated is a warning.
    const labels = (await build.siteIssues(c.t, siteId)).filter((i) => i.sheet === 'e911').map((i) => `${i.issue.severity}:${i.issue.label}`);
    expect(labels).toContain('warning:Not validated in Teams');
    expect(labels).not.toContain('blocking:Address incomplete');
    await expect(svc.update(c.t, pm, siteId, annexId, { live_link: 'ca-gone' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('creates a new one when told to, and then needs every field', async () => {
    const v = await svc.update(c.t, pm, siteId, annexId, { live_link: 'new' });
    expect(v.addresses.find((a) => a.ref === annexId)!.match.state).toBe('will_be_created');
    const incomplete = (await build.siteIssues(c.t, siteId)).find((i) => i.issue.label === 'Address incomplete')!;
    expect(incomplete).toMatchObject({ sheet: 'e911', rowId: annexId, issue: { severity: 'blocking', code: 'e911_address' } });
    expect(incomplete.issue.detail).toContain('the map pin (latitude and longitude)');
  });

  it('keeps the engineer\'s corrections, and notices when Site Data changes the address', async () => {
    let v = await svc.update(c.t, pm, siteId, 'main', { city: 'Springfield Heights', state_or_province: 'il' });
    let main = v.addresses.find((a) => a.ref === 'main')!;
    expect(main.fields).toMatchObject({ city: 'Springfield Heights', state_or_province: 'IL' });
    expect(main.match.live?.differences).toEqual(['city']);
    await dc.updateSite(c.t, pm, siteId, { address: '1 North Main Street, Springfield, IL 62702' }, true);
    v = await svc.view(c.t, siteId);
    main = v.addresses.find((a) => a.ref === 'main')!;
    expect(main.changedInSiteData).toBe(true);
    expect((await build.siteIssues(c.t, siteId)).map((i) => i.issue.label)).toContain('Address changed in Site Data');
    await expect(svc.update(c.t, pm, siteId, 'main', { country_or_region: 'USA' })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('collected values that won\'t deploy', () => {
  it('lists them on the Validation issues tab, as the customer typed them', async () => {
    await dc.updateSite(c.t, pm, siteId, { e911_ask_switches: 'optional' }, true);
    await collect.add(c.t, pm, 'wifi_access_points', { site_id: siteId, bssid: '00-1A-2B-3C-4D-*' });
    await collect.add(c.t, pm, 'wifi_access_points', { site_id: siteId, bssid: 'not a bssid' });
    await collect.add(c.t, pm, 'switches', { site_id: siteId, chassis_id: '00:11:22:33:44:55' });
    await collect.add(c.t, pm, 'trusted_ips', { site_id: siteId, ip_address: '10.1.1.1', mask: 32 });
    await dc.addNetwork(c.t, pm, { site_id: siteId, scope: 'internal', subnet: '10.10.10.150', mask: 25 }, true);
    const lines = (await build.siteIssues(c.t, siteId)).filter((i) => i.issue.code === 'e911_value').map((i) => `${i.issue.severity}:${i.displayName}:${i.issue.label}`);
    expect(lines).toEqual(
      expect.arrayContaining([
        'blocking:Wi-Fi access point not a bssid:BSSID not valid',
        'warning:Trusted IP 10.1.1.1/32:Private address',
        'warning:Subnet 10.10.10.150/25:Not the network ID',
      ]),
    );
    expect(lines).toHaveLength(3);
    const view = await svc.view(c.t, siteId);
    expect(view.items.find((i) => i.item === 'wifi_access_points')).toMatchObject({ count: 2, problems: 1 });
  });
});

describe('a site with E911 off', () => {
  it('has no E911 issues and nothing to split', async () => {
    const uk = await dc.addSite(c.t, pm, { sitecode: 'UK01', country: 'United Kingdom', address: '10 High St, London SW1A 1AA', additionalAddresses: [] }, true);
    expect(await svc.view(c.t, uk.id)).toMatchObject({ on: false, addresses: [] });
    expect((await build.siteIssues(c.t, uk.id)).filter((i) => i.sheet === 'e911')).toEqual([]);
    await expect(svc.split(c.t, pm, uk.id, 'main')).rejects.toBeInstanceOf(ConflictException);
  });
});

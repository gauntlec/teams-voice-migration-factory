// E911 chunk C4 (docs/E911-LOCATIONS.md, section 6 step 3): the internal subnets, Wi-Fi access points, switches and ports Site
// Data collected, each mapped to its place in Teams, and the trusted IPs added. Only for a validated address; values that won't
// deploy are left out with the reason; what each pointed at before is recorded for rollback.
import { beforeAll, describe, expect, it } from 'vitest';
import { planE911SiteCalls, previewSiteChanges } from '@tvmf/db';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildE911Service } from '../../../../apps/api/src/modules/build/build-e911.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { E911CollectService } from '../../../../apps/api/src/modules/data-collection/e911-collect.service';
import { seedCustomer, seedUser, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let siteId: string;
let annexId: string;

const liveObject = (type: string, key: string, data: Record<string, unknown>) =>
  c.s.insertInto('tenant_objects').values({ object_type: type, object_key: key, display_name: key, data } as never).execute();

beforeAll(async () => {
  c = await seedCustomer(handle, { name: 'Contoso' });
  const pm = await seedUser(handle, 'PROJECT_MANAGER');
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  const collect = new E911CollectService(handle.db, audit, dc);
  const site = await dc.addSite(
    c.t,
    pm,
    { sitecode: 'US01', country: 'United States', address: '1 Main St, Springfield, IL 62701', additionalAddresses: [{ label: 'Annex', address: '3 Elm St, Springfield, IL 62701' }] },
    true,
  );
  siteId = site.id;
  annexId = site.additionalAddresses[0]!.id;
  await c.s.updateTable('discovery_sites').set({ latitude: 39.8, longitude: -89.6, overview: { licensingModel: 'DirectRouting' } } as never).where('id', '=', siteId).execute();
  await dc.updateSite(c.t, pm, siteId, { e911_ask_switches: 'optional', e911_ask_switch_ports: 'optional' }, true);
  await new BuildE911Service(handle.db, audit).split(c.t, pm, siteId, 'main');
  // In Teams: the main address, validated, with Floor 2; the subnet 10.20.0.0 already mapped to the main address's default location.
  await liveObject('civic_address', 'ca-main', { CivicAddressId: 'ca-main', HouseNumber: '1', StreetName: 'Main', StreetSuffix: 'St', City: 'Springfield', StateOrProvince: 'IL', PostalCode: '62701', CountryOrRegion: 'US', ValidationStatus: 'Validated', DefaultLocationId: 'loc-main' });
  await liveObject('emergency_location', 'loc-f2', { LocationId: 'loc-f2', CivicAddressId: 'ca-main', Location: 'Floor 2' });
  await liveObject('lis_subnet', '10.20.0.0', { Subnet: '10.20.0.0', LocationId: 'loc-main' });
  await liveObject('trusted_ip', '198.51.100.7', { IPAddress: '198.51.100.7', MaskBits: 32 });
  const floor2 = await collect.add(c.t, pm, 'places', { site_id: siteId, name: 'Floor 2' });
  await dc.addNetwork(c.t, pm, { site_id: siteId, scope: 'internal', subnet: '10.20.0.0', mask: 24 }, true);
  await dc.addNetwork(c.t, pm, { site_id: siteId, scope: 'internal', subnet: '10.21.0.130', mask: 25, place: floor2.id }, true);
  await dc.addNetwork(c.t, pm, { site_id: siteId, scope: 'internal', subnet: '10.22.0.0', mask: 24, place: `address:${annexId}` }, true);
  await collect.add(c.t, pm, 'wifi_access_points', { site_id: siteId, bssid: '00:1a:2b:3c:4d:5e', place: floor2.id });
  await collect.add(c.t, pm, 'wifi_access_points', { site_id: siteId, bssid: 'nonsense' });
  const sw = await collect.add(c.t, pm, 'switches', { site_id: siteId, chassis_id: '001122334455' });
  await collect.add(c.t, pm, 'switch_ports', { site_id: siteId, switch_id: sw.id, port_id: 'Gi1/0/12', place: floor2.id });
  await collect.add(c.t, pm, 'trusted_ips', { site_id: siteId, ip_address: '203.0.113.10', mask: 32 });
  await collect.add(c.t, pm, 'trusted_ips', { site_id: siteId, ip_address: '198.51.100.7', mask: 32 });
});

describe('step 3: the network identifiers and trusted IPs', () => {
  it('maps each to its place, leaves what Teams already has, and adds the trusted IP Teams lacks', async () => {
    const { calls, notDeployed, befores } = await planE911SiteCalls(c.s, siteId);
    const net = calls.map((x, i) => ({ x, before: befores[i] })).filter(({ x }) => x.objectType.startsWith('lis_') && x.objectType !== 'lis_location' || x.objectType === 'trusted_ip');
    expect(net.map(({ x }) => `${x.cmdlet} ${JSON.stringify(x.parameters)}`)).toEqual([
      // the host address is stored as its network ID
      'Set-CsOnlineLisSubnet {"Subnet":"10.21.0.128","LocationId":"loc-f2","Description":"US01 subnet 10.21.0.128"}',
      'Set-CsOnlineLisWirelessAccessPoint {"BSSID":"00-1A-2B-3C-4D-5E","LocationId":"loc-f2","Description":"US01 Wi-Fi access point"}',
      'Set-CsOnlineLisSwitch {"ChassisID":"00-11-22-33-44-55","LocationId":"loc-main","Description":"US01 switch"}',
      'Set-CsOnlineLisPort {"ChassisID":"00-11-22-33-44-55","PortID":"Gi1/0/12","LocationId":"loc-f2","Description":"US01 port Gi1/0/12"}',
      'New-CsTenantTrustedIPAddress {"IPAddress":"203.0.113.10","MaskBits":32,"Description":"US01 trusted IP"}',
    ]);
    expect(net[0]!.before).toEqual({ source: 'discovery_snapshot', locationId: null });
    expect(notDeployed.map((n) => `${n.objectType}:${n.name}:${n.reason.split('.')[0]}`)).toEqual(
      expect.arrayContaining(['lis_subnet:Subnet 10.22.0.0/24:Annex isn\'t in Teams yet', 'lis_wireless_access_point:Wi-Fi access point nonsense:BSSID not valid: "nonsense" isn\'t a BSSID']),
    );
  });

  it('moves an identifier Teams has at another place, recording where it was', async () => {
    await c.s.updateTable('tenant_objects').set({ data: { Subnet: '10.20.0.0', LocationId: 'loc-old' } } as never).where('object_type', '=', 'lis_subnet').execute();
    const { calls, befores } = await planE911SiteCalls(c.s, siteId);
    const i = calls.findIndex((x) => x.parameters.Subnet === '10.20.0.0');
    expect(calls[i]).toMatchObject({ cmdlet: 'Set-CsOnlineLisSubnet', parameters: { LocationId: 'loc-main' }, differences: [{ teams: 'loc-old' }] });
    expect(befores[i]).toEqual({ source: 'discovery_snapshot', locationId: 'loc-old' });
  });

  it('shows in the What-If preview by what it is', async () => {
    const rows = await previewSiteChanges(c.s, { siteId, sheets: ['emergency'] });
    expect(rows.filter((r) => r.calls.length).map((r) => r.upn)).toEqual(
      expect.arrayContaining(['Subnet 10.21.0.128', 'Wi-Fi access point 00-1A-2B-3C-4D-5E', 'Switch 00-11-22-33-44-55', 'Port Gi1/0/12 on 00-11-22-33-44-55', 'Trusted IP 203.0.113.10']),
    );
  });
});

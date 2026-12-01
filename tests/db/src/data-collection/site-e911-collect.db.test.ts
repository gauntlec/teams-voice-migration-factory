// E911 chunk C1 (docs/E911-LOCATIONS.md, section 3a): Site Data collects places, Wi-Fi access points, switches, ports, trusted IPs
// and network sites as typed, a place on each subnet, only what the site is asked for, and what's missing shows in its progress.
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { E911CollectService } from '../../../../apps/api/src/modules/data-collection/e911-collect.service';
import { ProgressService } from '../../../../apps/api/src/modules/progress/progress.service';
import { seedCustomer, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let dc: DataCollectionService;
let e911: E911CollectService;
let progress: ProgressService;
let pm: Awaited<ReturnType<typeof seedUser>>;
let us: { id: string };
let uk: { id: string };
let annexId: string;

beforeAll(async () => {
  c = await seedCustomer(handle);
  pm = await seedUser(handle, 'PROJECT_MANAGER');
  const audit = new AuditService(handle.db);
  dc = new DataCollectionService(handle.db, audit);
  e911 = new E911CollectService(handle.db, audit, dc);
  const build = new BuildService(handle.db, audit, new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
  progress = new ProgressService(handle.db, build);
  const site = await dc.addSite(
    c.t,
    pm,
    { sitecode: 'US01', country: 'United States', address: '1 Main St, Springfield, IL 62701', additionalAddresses: [{ label: 'Annex', address: '3 Main St, Springfield, IL 62701' }] },
    true,
  );
  us = site;
  annexId = site.additionalAddresses[0]!.id;
  uk = await dc.addSite(c.t, pm, { sitecode: 'UK01', country: 'United Kingdom', address: '10 High St, London', additionalAddresses: [] }, true);
});

describe('places and where things are', () => {
  it('adds places in the main address and another address, and offers them in the picker', async () => {
    await e911.add(c.t, pm, 'places', { site_id: us.id, name: 'Floor 2' });
    await e911.add(c.t, pm, 'places', { site_id: us.id, name: 'Lobby', address_id: annexId });
    const choices = await e911.placeChoices(c.t, us.id);
    expect(choices.map((x) => x.label)).toEqual(['Main address, whole building', 'Annex, whole building', 'Floor 2 (main address)', 'Lobby (Annex)']);
    const { items } = await e911.list(c.t, 'places', us.id);
    expect(items.map((x) => [x.name, x.address_label])).toEqual([
      ['Floor 2', 'Main address'],
      ['Lobby', 'Annex'],
    ]);
  });

  it('puts a subnet and an access point in a place; a place brings its own address', async () => {
    const lobby = (await e911.list(c.t, 'places', us.id)).items.find((x) => x.name === 'Lobby')!;
    const subnet = await dc.addNetwork(c.t, pm, { site_id: us.id, scope: 'internal', subnet: '10.20.0.0', mask: 24, place: lobby.id }, true);
    expect(subnet).toMatchObject({ place_id: lobby.id, address_id: annexId });
    const listed = (await dc.listNetwork(c.t, { siteId: us.id, page: 1, limit: 50 })).items[0]!;
    expect(listed).toMatchObject({ place: lobby.id, place_label: 'Lobby (Annex)' });
    await dc.updateNetwork(c.t, pm, subnet.id, { place: `address:${annexId}` }, true);
    expect((await dc.listNetwork(c.t, { siteId: us.id, page: 1, limit: 50 })).items[0]).toMatchObject({ place: `address:${annexId}`, place_label: 'Annex, whole building' });

    await e911.add(c.t, pm, 'wifi_access_points', { site_id: us.id, bssid: '00-1A-2B-3C-4D-*', place: lobby.id });
    expect((await e911.list(c.t, 'wifi_access_points', us.id)).items[0]).toMatchObject({ bssid: '00-1A-2B-3C-4D-*', place_label: 'Lobby (Annex)' });
  });

  it('refuses a place or address from another site', async () => {
    await dc.updateSite(c.t, pm, uk.id, { e911: 'on' }, true);
    const ukPlace = await e911.add(c.t, pm, 'places', { site_id: uk.id, name: 'Ground floor' });
    await expect(e911.add(c.t, pm, 'wifi_access_points', { site_id: us.id, bssid: 'AA-BB-CC-DD-EE-FF', place: ukPlace.id })).rejects.toBeInstanceOf(BadRequestException);
    await expect(e911.add(c.t, pm, 'places', { site_id: uk.id, name: 'Annex lobby', address_id: annexId })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps the address and its places when the site is saved again, with or without the address id', async () => {
    await dc.updateSite(c.t, pm, us.id, { additionalAddresses: [{ id: annexId, label: 'Annex B', address: '3 Main St, Springfield, IL 62701' }] }, true);
    await dc.updateSite(c.t, pm, us.id, { additionalAddresses: [{ label: 'Annex B', address: '3 Main St,  Springfield, IL 62701' }] }, true);
    const addresses = await c.s.selectFrom('discovery_site_addresses').select(['id', 'label']).where('site_id', '=', us.id).execute();
    expect(addresses).toEqual([{ id: annexId, label: 'Annex B' }]);
    expect((await e911.list(c.t, 'places', us.id)).items.map((x) => x.name)).toContain('Lobby');
  });

  it('removes a place and leaves what was in it at its address', async () => {
    const lobby = (await e911.list(c.t, 'places', us.id)).items.find((x) => x.name === 'Lobby')!;
    await e911.remove(c.t, pm, 'places', lobby.id);
    expect((await e911.list(c.t, 'wifi_access_points', us.id)).items[0]).toMatchObject({ place: `address:${annexId}`, place_label: 'Annex B, whole building' });
  });
});

describe('only what the site is asked for', () => {
  it('refuses a list the site is not asked for, and anything while E911 is off', async () => {
    // A Calling Plan site isn't asked for switches by default.
    await expect(e911.add(c.t, pm, 'switches', { site_id: us.id, chassis_id: '00-11-22-33-44-55' })).rejects.toBeInstanceOf(ConflictException);
    await dc.updateSite(c.t, pm, uk.id, { e911: 'off' }, true);
    await expect(e911.add(c.t, pm, 'places', { site_id: uk.id, name: 'Basement' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('takes switches and their ports once asked for, and keeps a site contact to their own sites', async () => {
    await dc.updateSite(c.t, pm, us.id, { e911_ask_switches: 'optional', e911_ask_switch_ports: 'optional' }, true);
    const sw = await e911.add(c.t, pm, 'switches', { site_id: us.id, chassis_id: '00-11-22-33-44-55', description: 'Comms room' });
    await e911.add(c.t, pm, 'switch_ports', { site_id: us.id, switch_id: sw.id, port_id: 'Gi1/0/12' });
    expect((await e911.list(c.t, 'switch_ports', us.id)).items[0]).toMatchObject({ switch_label: '00-11-22-33-44-55 (Comms room)', place_label: 'Main address, whole building' });
    await expect(e911.list({ ...c.t, siteScope: [uk.id] }, 'switches', us.id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(e911.remove({ ...c.t, siteScope: [uk.id] }, pm, 'switches', sw.id)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('records changes after the site is submitted', async () => {
    await c.s.updateTable('discovery_sites').set({ review_status: 'submitted' }).where('id', '=', us.id).execute();
    await e911.add(c.t, pm, 'trusted_ips', { site_id: us.id, ip_address: '203.0.113.10', mask: 32 });
    const changes = await c.s.selectFrom('discovery_site_changes').select(['entity', 'action', 'entity_label']).where('site_id', '=', us.id).execute();
    expect(changes).toContainEqual({ entity: 'E911: Trusted IP addresses', action: 'added', entity_label: '203.0.113.10' });
  });
});

describe("what's still needed", () => {
  it('lists the unconfirmed address and empty required items, on the site and in its progress', async () => {
    const fresh = await dc.addSite(c.t, pm, { sitecode: 'US02', country: 'USA', address: '5 Elm St, Dayton, OH 45402', additionalAddresses: [] }, true);
    let summary = (await dc.siteSummary(c.t, fresh.id)).e911;
    expect(summary.missing).toEqual(['the civic address confirmation', 'places']);
    let row = (await progress.progress(c.t, pm)).sites.find((x) => x.id === fresh.id)!;
    expect(row.blockers).toContainEqual({ stage: 'data_collection', message: 'E911 still needs the civic address confirmation, places' });

    await dc.confirmE911Address(c.t, pm, fresh.id, true);
    await e911.add(c.t, pm, 'places', { site_id: fresh.id, name: 'Floor 1' });
    summary = (await dc.siteSummary(c.t, fresh.id)).e911;
    expect(summary.missing).toEqual([]);
    expect(summary.counts).toMatchObject({ places: 1, internal_subnets: 0 });
    row = (await progress.progress(c.t, pm)).sites.find((x) => x.id === fresh.id)!;
    expect(row.blockers.some((b) => b.message.startsWith('E911'))).toBe(false);
  });

  it('asks nothing of a site with E911 off', async () => {
    expect((await dc.siteSummary(c.t, uk.id)).e911.missing).toEqual([]);
  });
});

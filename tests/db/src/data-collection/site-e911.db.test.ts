// E911 per site (docs/E911-LOCATIONS.md, C0): the switch and what the site is asked for on Tenancy > Sites, the site contact's
// confirmation of the civic address (cleared when the address changes), and who is notified of an emergency call.
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { seedCustomer, seedUser, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let svc: DataCollectionService;
let pm: Awaited<ReturnType<typeof seedUser>>;

beforeAll(async () => {
  c = await seedCustomer(handle);
  pm = await seedUser(handle, 'PROJECT_MANAGER');
  svc = new DataCollectionService(handle.db, new AuditService(handle.db));
});

const addSite = (sitecode: string, country: string, address = '1 Main St, Springfield, IL 62701') =>
  svc.addSite(c.t, pm, { sitecode, country, address, additionalAddresses: [] }, true);

const changesFor = (siteId: string) =>
  c.s.selectFrom('discovery_site_changes').select(['entity', 'action']).where('site_id', '=', siteId).execute();

describe('E911 switch and what the site is asked for', () => {
  it('is automatic: on for a US site, off for a UK one, with the defaults listed on the row', async () => {
    await addSite('US01', 'United States');
    await addSite('UK01', 'United Kingdom', '10 High St, London');
    const { sites } = await svc.get(c.t);
    const us = sites.find((x) => x.sitecode === 'US01')!;
    const uk = sites.find((x) => x.sitecode === 'UK01')!;
    expect(us).toMatchObject({ e911: 'automatic', e911_on: true, e911_label: 'Automatic (on, US site)', e911_confirmed: false, e911_ask_places: 'required' });
    expect(uk).toMatchObject({ e911: 'automatic', e911_on: false, e911_label: 'Automatic (off)' });
  });

  it('switches on for another site and stores only the asked-for choices that differ from the defaults', async () => {
    const uk = (await svc.get(c.t)).sites.find((x) => x.sitecode === 'UK01')!;
    const r = await svc.updateSite(c.t, pm, uk.id, { e911: 'on', e911_ask_places: 'required', e911_ask_network_site: 'optional', e911_ask_switches: '' }, true);
    expect(r).toMatchObject({ e911_enabled: true, e911_on: true, e911_label: 'On', e911_ask_network_site: 'optional', e911_ask_switches: 'not_asked' });
    const row = await c.s.selectFrom('discovery_sites').select('e911_requested').where('id', '=', uk.id).executeTakeFirstOrThrow();
    expect(row.e911_requested).toEqual({ network_site: 'optional' });
    const back = await svc.updateSite(c.t, pm, uk.id, { e911: 'automatic' }, true);
    expect(back).toMatchObject({ e911_enabled: null, e911_on: false });
  });
});

describe('the site contact confirms the address', () => {
  it('records who and when, and the address as it read', async () => {
    const us = (await svc.get(c.t)).sites.find((x) => x.sitecode === 'US01')!;
    const e = await svc.confirmE911Address(c.t, pm, us.id, true);
    expect(e.confirmation).toMatchObject({ byName: pm.displayName, text: '1 Main St, Springfield, IL 62701' });
    expect((await svc.siteSummary(c.t, us.id)).e911.confirmation).not.toBeNull();
  });

  it('keeps the confirmation when the site is saved with the same address, and clears it when the address changes', async () => {
    const us = (await svc.get(c.t)).sites.find((x) => x.sitecode === 'US01')!;
    await c.s.updateTable('discovery_sites').set({ review_status: 'submitted' }).where('id', '=', us.id).execute();
    let r = await svc.updateSite(c.t, pm, us.id, { name: 'Springfield', address: '1 Main St,  Springfield, IL 62701', additionalAddresses: [] }, true);
    expect(r.e911_confirmed).toBe(true);
    r = await svc.updateSite(c.t, pm, us.id, { additionalAddresses: [{ label: 'Warehouse', address: '5 Dock Rd, Springfield' }] }, true);
    expect(r.e911_confirmed).toBe(false);
    const row = await c.s.selectFrom('discovery_sites').select(['e911_address_confirmed_at', 'e911_address_confirmed_text']).where('id', '=', us.id).executeTakeFirstOrThrow();
    expect(row).toEqual({ e911_address_confirmed_at: null, e911_address_confirmed_text: null });
    expect(await changesFor(us.id)).toContainEqual({ entity: 'E911 address confirmation', action: 'removed' });
    // confirmed again, now covering both addresses
    const e = await svc.confirmE911Address(c.t, pm, us.id, true);
    expect(e.confirmation!.text).toBe('1 Main St,  Springfield, IL 62701\nWarehouse: 5 Dock Rd, Springfield');
    expect((await svc.confirmE911Address(c.t, pm, us.id, false)).confirmation).toBeNull();
  });

  it('refuses while E911 is off for the site, and outside a site contact\'s own sites', async () => {
    const { sites } = await svc.get(c.t);
    const uk = sites.find((x) => x.sitecode === 'UK01')!;
    const us = sites.find((x) => x.sitecode === 'US01')!;
    await expect(svc.confirmE911Address(c.t, pm, uk.id, true)).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.confirmE911Address({ ...c.t, siteScope: [uk.id] }, pm, us.id, true)).rejects.toBeInstanceOf(ForbiddenException);
    // a site contact limited to the US site can confirm it
    expect((await svc.confirmE911Address({ ...c.t, siteScope: [us.id] }, pm, us.id, true)).confirmation).not.toBeNull();
  });
});

describe('who is notified of an emergency call', () => {
  it('saves the requirement and drops the people when nobody is to be notified', async () => {
    const us = (await svc.get(c.t)).sites.find((x) => x.sitecode === 'US01')!;
    let e = await svc.setE911Notification(c.t, pm, us.id, { mode: 'conference_muted', notify: ['security@contoso.test'], dialOutNumber: '+15550100', note: 'Front desk too' });
    expect(e.notification).toEqual({ mode: 'conference_muted', notify: ['security@contoso.test'], dialOutNumber: '+15550100', note: 'Front desk too' });
    e = await svc.setE911Notification(c.t, pm, us.id, { mode: 'none', notify: ['security@contoso.test'], dialOutNumber: '+15550100' });
    expect(e.notification).toEqual({ mode: 'none', notify: [], dialOutNumber: '', note: '' });
    expect((await svc.siteSummary(c.t, us.id)).e911.notification?.mode).toBe('none');
  });
});

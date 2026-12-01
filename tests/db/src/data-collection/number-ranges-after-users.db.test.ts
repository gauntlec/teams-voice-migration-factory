// Bug reports "Users Entered before number ranges caused error" and "Unable to Edit Number Range".
// A number typed in for a user before the site had a range covering it is given to them once a range brings it in; and a range's
// start and end can be changed (the change used to be dropped without a word).
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { seedCustomer, seedNumbers, seedSite, seedUser, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let svc: TelephonyService;
let pm: Awaited<ReturnType<typeof seedUser>>;

beforeAll(async () => {
  const audit = new AuditService(handle.db);
  svc = new TelephonyService(handle.db, audit, new DataCollectionService(handle.db, audit));
  pm = await seedUser(handle, 'PROJECT_MANAGER');
});

const numberOf = async (c: TestCustomer, siteId: string) =>
  Object.fromEntries((await svc.listUsers(c.t, { siteId } as never)).items.map((u) => [u.upn, [u.phone_number, u.requested_number_state]]));
const rangeNumbers = async (c: TestCustomer, rangeId: string) =>
  (await c.s.selectFrom('phone_numbers').select('e164').where('range_id', '=', rangeId).orderBy('e164').execute()).map((n) => n.e164);

describe('users added before the site has number ranges', () => {
  it('get the number they asked for when a range covering it is added', async () => {
    const c = await seedCustomer(handle);
    const site = (await seedSite(c.s, { sitecode: 'LON01' })).id;
    await svc.importUsers(c.t, pm, site, [
      { upn: 'first@contoso.test', requested_number: '+442070000101' },
      // the same number asked for twice: the first user added gets it
      { upn: 'second@contoso.test', requested_number: '020 7000 0101' },
      { upn: 'other@contoso.test', requested_number: '+442070000102' },
      { upn: 'outside@contoso.test', requested_number: '+442070000999' },
    ] as never, true);
    expect((await numberOf(c, site))['first@contoso.test']).toEqual([null, 'outside_site_ranges']);

    await svc.addRange(c.t, pm, { sitecode: 'LON01', range_start: '+442070000100', range_end: '+442070000105', kind: 'new' } as never, true);
    expect(await numberOf(c, site)).toEqual({
      'first@contoso.test': ['+442070000101', null],
      'second@contoso.test': [null, 'taken'],
      'other@contoso.test': ['+442070000102', null],
      'outside@contoso.test': [null, 'outside_site_ranges'],
    });
  });

  it('get it from a range imported from Excel too, and a user who already has a number keeps it', async () => {
    const c = await seedCustomer(handle);
    const site = (await seedSite(c.s, { sitecode: 'MAN01' })).id;
    const [own] = await seedNumbers(c.s, 'MAN01', ['+441610000050']);
    const kept = await svc.addUser(c.t, pm, { site_id: site, upn: 'kept@contoso.test', requested_number: '+441610000101', phone_number_id: own.id } as never, true);
    await svc.addUser(c.t, pm, { site_id: site, upn: 'waiting@contoso.test', requested_number: '+441610000102' } as never, true);
    await svc.importRanges(c.t, pm, { site_id: site, kind: 'new', rows: [{ range_start: '+441610000100', range_end: '+441610000109' }] } as never, true);
    const state = await numberOf(c, site);
    expect(state['waiting@contoso.test']).toEqual(['+441610000102', null]);
    expect(state['kept@contoso.test'][0]).toBe('+441610000050');
    expect(kept.id).toBeTruthy();
  });

  it('are told a number is free but not theirs yet, not that it is in use, when it can’t be given (cooling off)', async () => {
    const c = await seedCustomer(handle);
    const site = (await seedSite(c.s, { sitecode: 'GLA01' })).id;
    const [n] = await seedNumbers(c.s, 'GLA01', ['+441410000101']);
    await c.s.updateTable('phone_numbers').set({ cooling_until: sql`now() + interval '5 days'` } as never).where('id', '=', n.id).execute();
    await svc.addUser(c.t, pm, { site_id: site, upn: 'cool@contoso.test', requested_number: '+441410000101' } as never, true);
    expect((await numberOf(c, site))['cool@contoso.test']).toEqual([null, 'not_assigned']);
  });

  it('already waiting are given their number by the update that ships this fix', async () => {
    const c = await seedCustomer(handle);
    const site = (await seedSite(c.s, { sitecode: 'EDI01' })).id;
    // the old behaviour: users first, then the range, and nobody got a number
    await svc.addUser(c.t, pm, { site_id: site, upn: 'a@contoso.test', requested_number: '+441310000101' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site, upn: 'b@contoso.test', requested_number: '+441310000101' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site, upn: 'live@contoso.test', requested_number: '+441310000102' } as never, true);
    const nums = await seedNumbers(c.s, 'EDI01', ['+441310000101', '+441310000102']);
    await c.s.updateTable('phone_numbers').set({ live_status: 'assigned' } as never).where('id', '=', nums[1].id).execute();

    const text = readFileSync(new URL('../../../../packages/db/migrations/tenant/0103_site_data_requested_numbers_from_new_ranges.sql', import.meta.url), 'utf8').replaceAll('{{SCHEMA}}', c.t.schema);
    await sql.raw(text).execute(handle.db);
    const state = await numberOf(c, site);
    expect(state['a@contoso.test']).toEqual(['+441310000101', null]);
    expect(state['b@contoso.test']).toEqual([null, 'taken']);
    // a number Teams has is left for an engineer to decide
    expect(state['live@contoso.test'][0]).toBeNull();
  });
});

describe('changing a number range’s start and end', () => {
  it('adds the numbers it now covers and removes free ones it no longer does', async () => {
    const c = await seedCustomer(handle);
    const site = (await seedSite(c.s, { sitecode: 'BRS01' })).id;
    const { range } = await svc.addRange(c.t, pm, { sitecode: 'BRS01', range_start: '+441170000100', range_end: '+441170000103', kind: 'new' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site, upn: 'later@contoso.test', requested_number: '+441170000105' } as never, true);

    const row = await svc.updateRange(c.t, pm, range.id, { range_start: '+441170000102', range_end: '+441170000105', carrier: 'New carrier' }, true);
    expect(row).toMatchObject({ range_start: '+441170000102', range_end: '+441170000105', carrier: 'New carrier' });
    expect(await rangeNumbers(c, range.id)).toEqual(['+441170000102', '+441170000103', '+441170000104', '+441170000105']);
    // a user waiting for a number the bigger range now covers gets it
    expect((await numberOf(c, site))['later@contoso.test']).toEqual(['+441170000105', null]);
  });

  it('refuses to drop a number that is in use, and changes nothing', async () => {
    const c = await seedCustomer(handle);
    const site = (await seedSite(c.s, { sitecode: 'CDF01' })).id;
    const { range } = await svc.addRange(c.t, pm, { sitecode: 'CDF01', range_start: '+442920000100', range_end: '+442920000103', kind: 'new' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site, upn: 'holder@contoso.test', requested_number: '+442920000100' } as never, true);
    expect((await numberOf(c, site))['holder@contoso.test'][0]).toBe('+442920000100');

    await expect(svc.updateRange(c.t, pm, range.id, { range_start: '+442920000101' }, true)).rejects.toThrow(/\+442920000100.*Release them first/);
    expect(await rangeNumbers(c, range.id)).toHaveLength(4);
    const after = await c.s.selectFrom('discovery_number_ranges').select('range_start').where('id', '=', range.id).executeTakeFirstOrThrow();
    expect(after.range_start).toBe('+442920000100');
  });

  it('still says what is wrong with bad bounds', async () => {
    const c = await seedCustomer(handle);
    await seedSite(c.s, { sitecode: 'NCL01' });
    const { range } = await svc.addRange(c.t, pm, { sitecode: 'NCL01', range_start: '+441910000100', range_end: '+441910000103', kind: 'new' } as never, true);
    await expect(svc.updateRange(c.t, pm, range.id, { range_end: '+441910000050' }, true)).rejects.toThrow(/before range start/);
  });
});

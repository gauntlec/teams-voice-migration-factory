// Bug reports "Unable to Edit Number Range" (a new start or end was dropped without a word) and "Users Entered before number ranges
// caused error" (a user added with a requested number before the range existed was never given it, and showed "already in use").
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { seedCustomer, seedSite, seedUser, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let svc: TelephonyService;
let pm: Awaited<ReturnType<typeof seedUser>>;

beforeAll(async () => {
  const audit = new AuditService(handle.db);
  svc = new TelephonyService(handle.db, audit, new DataCollectionService(handle.db, audit));
  pm = await seedUser(handle, 'PROJECT_MANAGER');
});

const numbersOf = (c: TestCustomer, rangeId: string) =>
  c.s.selectFrom('phone_numbers').select('e164').where('range_id', '=', rangeId).orderBy('e164').execute().then((r) => r.map((n) => n.e164));

describe('editing a number range', () => {
  it('grows and shrinks the range, and its numbers follow', async () => {
    const c = await seedCustomer(handle);
    await seedSite(c.s, { sitecode: 'HQ01' });
    const { range } = await svc.addRange(c.t, pm, { sitecode: 'HQ01', range_start: '+442070000100', range_end: '+442070000102', kind: 'new' } as never, true);

    const grown = await svc.updateRange(c.t, pm, range.id, { range_start: '+442070000100', range_end: '+442070000104', kind: 'new' } as never, true);
    expect(grown).toMatchObject({ range_start: '+442070000100', range_end: '+442070000104' });
    expect(await numbersOf(c, range.id)).toEqual(['+442070000100', '+442070000101', '+442070000102', '+442070000103', '+442070000104']);

    await svc.updateRange(c.t, pm, range.id, { range_start: '+442070000102', range_end: '+442070000103' } as never, true);
    expect(await numbersOf(c, range.id)).toEqual(['+442070000102', '+442070000103']);
  });

  it('refuses to drop a number someone holds, and changes nothing', async () => {
    const c = await seedCustomer(handle);
    const site = await seedSite(c.s, { sitecode: 'HQ02' });
    const { range } = await svc.addRange(c.t, pm, { sitecode: 'HQ02', range_start: '+442070000200', range_end: '+442070000203', kind: 'new' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site.id, upn: 'held@contoso.test', requested_number: '+442070000203' } as never, true);

    await expect(svc.updateRange(c.t, pm, range.id, { range_end: '+442070000202' } as never, true)).rejects.toThrow(/1 number outside the new range is assigned.*\+442070000203/);
    expect(await numbersOf(c, range.id)).toHaveLength(4);
    const r = await c.s.selectFrom('discovery_number_ranges').select('range_end').where('id', '=', range.id).executeTakeFirstOrThrow();
    expect(r.range_end).toBe('+442070000203');
  });

  it('still saves the other fields when the bounds are sent unchanged', async () => {
    const c = await seedCustomer(handle);
    await seedSite(c.s, { sitecode: 'HQ03' });
    const { range } = await svc.addRange(c.t, pm, { sitecode: 'HQ03', range_start: '+442070000300', range_end: '+442070000301', kind: 'new' } as never, true);
    const row = await svc.updateRange(c.t, pm, range.id, { range_start: '+44 20 7000 0300', range_end: '+442070000301', carrier: 'Carrier A' } as never, true);
    expect(row).toMatchObject({ range_start: '+442070000300', carrier: 'Carrier A' });
  });
});

describe('users added before the range that covers their number', () => {
  it('get the number they asked for when the range is added, the first one added when two asked for the same', async () => {
    const c = await seedCustomer(handle);
    const site = await seedSite(c.s, { sitecode: 'HQ04' });
    await svc.addUser(c.t, pm, { site_id: site.id, upn: 'first@contoso.test', requested_number: '020 7000 0401' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site.id, upn: 'second@contoso.test', requested_number: '+442070000401' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site.id, upn: 'outside@contoso.test', requested_number: '+442070009999' } as never, true);

    let list = await svc.listUsers(c.t, { siteId: site.id } as never);
    expect(list.items.every((u) => u.phone_number === null)).toBe(true);

    const res = await svc.addRange(c.t, pm, { sitecode: 'HQ04', range_start: '+442070000400', range_end: '+442070000402', kind: 'new' } as never, true);
    expect(res.requestedGiven).toBe(1);

    list = await svc.listUsers(c.t, { siteId: site.id } as never);
    const state = Object.fromEntries(list.items.map((u) => [u.upn, [u.phone_number, u.requested_number_state]]));
    expect(state).toEqual({
      'first@contoso.test': ['+442070000401', null],
      'second@contoso.test': [null, 'taken'],
      'outside@contoso.test': [null, 'outside_site_ranges'],
    });
  });

  it('get it when a range is widened to cover it', async () => {
    const c = await seedCustomer(handle);
    const site = await seedSite(c.s, { sitecode: 'HQ05' });
    const { range } = await svc.addRange(c.t, pm, { sitecode: 'HQ05', range_start: '+442070000500', range_end: '+442070000501', kind: 'new' } as never, true);
    await svc.addUser(c.t, pm, { site_id: site.id, upn: 'later@contoso.test', requested_number: '+442070000505' } as never, true);
    await svc.updateRange(c.t, pm, range.id, { range_end: '+442070000509' } as never, true);
    const list = await svc.listUsers(c.t, { siteId: site.id } as never);
    expect(list.items[0]).toMatchObject({ upn: 'later@contoso.test', phone_number: '+442070000505', requested_number_state: null });
  });

  it('says "free" for a requested number nobody holds while the user has another', async () => {
    const c = await seedCustomer(handle);
    const site = await seedSite(c.s, { sitecode: 'HQ06' });
    await svc.addRange(c.t, pm, { sitecode: 'HQ06', range_start: '+442070000600', range_end: '+442070000602', kind: 'new' } as never, true);
    const other = await c.s.selectFrom('phone_numbers').select('id').where('e164', '=', '+442070000600').executeTakeFirstOrThrow();
    await svc.addUser(c.t, pm, { site_id: site.id, upn: 'picked@contoso.test', requested_number: '+442070000602', phone_number_id: other.id } as never, true);
    const list = await svc.listUsers(c.t, { siteId: site.id } as never);
    expect(list.items[0]).toMatchObject({ phone_number: '+442070000600', requested_number_state: 'free' });
  });
});

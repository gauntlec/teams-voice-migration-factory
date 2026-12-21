// Bug report "Number not in site Ranges": a user imported with a number they couldn't be given now says why - the number isn't in any
// of the site's ranges, or it is but already assigned (or parked or reserved).
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { seedCustomer, seedNumbers, seedSite, seedUser, useDb } from '../helpers';

const handle = useDb();
let svc: TelephonyService;

beforeAll(() => {
  const audit = new AuditService(handle.db);
  svc = new TelephonyService(handle.db, audit, new DataCollectionService(handle.db, audit));
});

describe('a requested number the user was not given', () => {
  it('says whether it is outside the site’s ranges or already in use', async () => {
    const c = await seedCustomer(handle);
    const pm = await seedUser(handle, 'PROJECT_MANAGER');
    const lon = (await seedSite(c.s, { sitecode: 'LON01' })).id;
    await seedSite(c.s, { sitecode: 'MAN01' });
    await seedNumbers(c.s, 'LON01', ['+442070000101', '+442070000102']);
    await seedNumbers(c.s, 'MAN01', ['+441610000101']);

    const r = await svc.importUsers(c.t, pm, lon, [
      { upn: 'held@contoso.test', requested_number: '+442070000101' },
      // the same number again: inside London's ranges, but the first user has it
      { upn: 'taken@contoso.test', requested_number: '020 7000 0101' },
      // Manchester's number: not in London's ranges
      { upn: 'elsewhere@contoso.test', requested_number: '+441610000101' },
      { upn: 'nowhere@contoso.test', requested_number: '+15550000000' },
      { upn: 'none@contoso.test' },
    ] as never, true);
    // the free number is given; the other three are kept as the number asked for
    expect(r).toMatchObject({ created: 5, numbersGiven: 1, numbersRequested: 3, errors: [] });

    const list = await svc.listUsers(c.t, { siteId: lon } as never);
    const state = Object.fromEntries(list.items.map((u) => [u.upn, [u.phone_number, u.requested_number_state]]));
    expect(state).toEqual({
      'held@contoso.test': ['+442070000101', null],
      'taken@contoso.test': [null, 'taken'],
      'elsewhere@contoso.test': [null, 'outside_site_ranges'],
      'nowhere@contoso.test': [null, 'outside_site_ranges'],
      'none@contoso.test': [null, null],
    });
  });
});

// Bug report "one searchable phone number field": the Site Data form has no Requested number box. The Excel import is the one way a
// request comes in: a free number is given as the phone number with no request left behind; any other is kept as a request.
describe('the Excel import and the phone number', () => {
  it('gives a free number straight away and keeps only the numbers it could not give', async () => {
    const c = await seedCustomer(handle);
    const pm = await seedUser(handle, 'PROJECT_MANAGER');
    const lon = (await seedSite(c.s, { sitecode: 'LON01' })).id;
    await seedNumbers(c.s, 'LON01', ['+442070000201', '+442070000202', '+442070000203']);
    // cooling off: in the site's ranges and free, but can't be given yet
    await c.s.updateTable('phone_numbers').set({ cooling_until: new Date(Date.now() + 5 * 86400_000).toISOString() } as never).where('e164', '=', '+442070000203').execute();

    const r = await svc.importUsers(c.t, pm, lon, [
      { upn: 'given@contoso.test', requested_number: '020 7000 0202' },
      { upn: 'cooling@contoso.test', requested_number: '+442070000203' },
      { upn: 'outside@contoso.test', requested_number: '+15550000001' },
    ] as never, true);
    expect(r).toMatchObject({ created: 3, numbersGiven: 1, numbersRequested: 2, errors: [] });

    const rows = await c.s.selectFrom('discovery_users').select(['upn', 'requested_number']).orderBy('upn').execute();
    expect(rows).toEqual([
      { upn: 'cooling@contoso.test', requested_number: '+442070000203' },
      { upn: 'given@contoso.test', requested_number: null },
      { upn: 'outside@contoso.test', requested_number: '+15550000001' },
    ]);
    const list = await svc.listUsers(c.t, { siteId: lon } as never);
    expect(Object.fromEntries(list.items.map((u) => [u.upn, u.phone_number]))).toEqual({
      'given@contoso.test': '+442070000202',
      'cooling@contoso.test': null,
      'outside@contoso.test': null,
    });
  });

  it('picking a different phone number in the form answers the request; other edits leave it alone', async () => {
    const c = await seedCustomer(handle);
    const pm = await seedUser(handle, 'PROJECT_MANAGER');
    const lon = (await seedSite(c.s, { sitecode: 'LON01' })).id;
    const nums = await seedNumbers(c.s, 'LON01', ['+442070000301', '+442070000302']);
    await svc.importUsers(c.t, pm, lon, [{ upn: 'asked@contoso.test', requested_number: '+15550000002' }] as never, true);
    const user = await c.s.selectFrom('discovery_users').select('id').where('upn', '=', 'asked@contoso.test').executeTakeFirstOrThrow();
    const requestedOf = async () =>
      (await c.s.selectFrom('discovery_users').select('requested_number').where('id', '=', user.id).executeTakeFirstOrThrow()).requested_number;

    // the form sends every field: no number picked, so nothing is answered
    await svc.updateUser(c.t, pm, user.id, { comments: 'Desk 4', phone_number_id: null } as never, true);
    expect(await requestedOf()).toBe('+15550000002');

    // a number picked: the request is answered
    await svc.updateUser(c.t, pm, user.id, { comments: 'Desk 4', phone_number_id: nums[0]!.id } as never, true);
    expect(await requestedOf()).toBeNull();

    // a request kept for a user who already has a number is left alone when the same number is saved again
    await c.s.updateTable('discovery_users').set({ requested_number: '+15550000003' }).where('id', '=', user.id).execute();
    await svc.updateUser(c.t, pm, user.id, { comments: 'Desk 5', phone_number_id: nums[0]!.id } as never, true);
    expect(await requestedOf()).toBe('+15550000003');
  });
});

// Design & Build bulk edit, "Give each ticked user a spare number from the site's ranges" (BuildService.assignSpareNumbers): spare
// numbers go in number order to the ticked rows in UPN order; a row that already has a number refuses the lot; too few numbers asks
// first; numbers cooling off or promised to an open service request are skipped.
import { BadRequestException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { seedCustomer, seedNumbers, seedSite, seedUser, unused, useDb } from '../helpers';

const handle = useDb();
let build: BuildService;
let engineer: Awaited<ReturnType<typeof seedUser>>;

beforeAll(async () => {
  engineer = await seedUser(handle, 'ENGINEER');
  build = new BuildService(handle.db, new AuditService(handle.db), unused('validation'), unused('discovery'), unused('documentBuilder'), unused('files'));
});

/** A customer with one site, its numbers, and Design & Build users with no number (UPNs given out of order on purpose). */
async function setup(numbers: string[], upns: string[]) {
  const c = await seedCustomer(handle);
  const site = await seedSite(c.s, { sitecode: 'LON01' });
  const nums = numbers.length ? await seedNumbers(c.s, 'LON01', numbers) : [];
  const ids: Record<string, string> = {};
  for (const upn of upns) ids[upn] = (await build.createUser(c.t, engineer, { site_id: site.id, upn } as never)).id;
  const numberOf = async () =>
    Object.fromEntries(
      (await c.s.selectFrom('build_users').select(['upn', 'e164']).execute()).map((r) => [r.upn, r.e164]),
    );
  return { c, site, nums, ids, numberOf };
}

describe('give each ticked user a spare number', () => {
  it('gives the spare numbers in number order to the users in UPN order, and claims them', async () => {
    const { c, nums, ids, numberOf } = await setup(['+442070000003', '+442070000001', '+442070000002'], ['cara@contoso.test', 'alex@contoso.test', 'bo@contoso.test']);
    const r = await build.assignSpareNumbersToUsers(c.t, engineer, { ids: Object.values(ids) });
    expect(r).toMatchObject({ status: 'done', notGiven: [] });
    expect(await numberOf()).toEqual({
      'alex@contoso.test': '+442070000001',
      'bo@contoso.test': '+442070000002',
      'cara@contoso.test': '+442070000003',
    });
    const held = await c.s.selectFrom('phone_numbers').select(['e164', 'status', 'holder_id']).orderBy('e164').execute();
    expect(held).toEqual([
      { e164: '+442070000001', status: 'assigned', holder_id: ids['alex@contoso.test'] },
      { e164: '+442070000002', status: 'assigned', holder_id: ids['bo@contoso.test'] },
      { e164: '+442070000003', status: 'assigned', holder_id: ids['cara@contoso.test'] },
    ]);
    const row = await c.s.selectFrom('build_users').select(['phone_number_id']).where('id', '=', ids['alex@contoso.test']!).executeTakeFirstOrThrow();
    expect(row.phone_number_id).toBe(nums.find((n) => n.e164 === '+442070000001')!.id);
  });

  it('refuses, changing nothing, when a ticked user already has a number', async () => {
    const { c, nums, ids, numberOf } = await setup(['+442070000011', '+442070000012', '+442070000013'], ['alex@contoso.test', 'bo@contoso.test']);
    await build.updateUser(c.t, engineer, ids['bo@contoso.test']!, { phone_number_id: nums[2]!.id } as never);
    const err = await build.assignSpareNumbersToUsers(c.t, engineer, { ids: Object.values(ids) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe('1 of the ticked users already has a number: bo@contoso.test. Untick it and try again.');
    expect(await numberOf()).toEqual({ 'alex@contoso.test': null, 'bo@contoso.test': '+442070000013' });
  });

  it('too few spare numbers: asks first, changing nothing; confirmed, gives what there is', async () => {
    const { c, ids, numberOf } = await setup(['+442070000021', '+442070000022'], ['cara@contoso.test', 'alex@contoso.test', 'bo@contoso.test']);
    const asked = await build.assignSpareNumbersToUsers(c.t, engineer, { ids: Object.values(ids) });
    expect(asked).toEqual({ status: 'shortfall', total: 3, canGive: 2, without: 1 });
    expect(await numberOf()).toEqual({ 'alex@contoso.test': null, 'bo@contoso.test': null, 'cara@contoso.test': null });

    const done = await build.assignSpareNumbersToUsers(c.t, engineer, { ids: Object.values(ids), confirmShortfall: true });
    expect(done).toEqual({
      status: 'done',
      given: [
        { id: ids['alex@contoso.test'], upn: 'alex@contoso.test', e164: '+442070000021' },
        { id: ids['bo@contoso.test'], upn: 'bo@contoso.test', e164: '+442070000022' },
      ],
      notGiven: [{ id: ids['cara@contoso.test'], upn: 'cara@contoso.test' }],
    });
    expect(await numberOf()).toEqual({ 'alex@contoso.test': '+442070000021', 'bo@contoso.test': '+442070000022', 'cara@contoso.test': null });
  });

  it('skips numbers cooling off and numbers promised to an open service request', async () => {
    const { c, site, ids, numberOf } = await setup(['+442070000031', '+442070000032', '+442070000033'], ['alex@contoso.test']);
    await c.s
      .updateTable('phone_numbers')
      .set({ cooling_until: new Date(Date.now() + 5 * 86400_000).toISOString() } as never)
      .where('e164', '=', '+442070000031')
      .execute();
    const pm = await seedUser(handle, 'PROJECT_MANAGER');
    await c.s
      .insertInto('service_requests')
      .values({ type: 'new_user', title: 'Add Sam', site_id: site.id, requested_by: pm.id, details: JSON.stringify({ new_number: '+442070000032' }) } as never)
      .execute();
    const r = await build.assignSpareNumbersToUsers(c.t, engineer, { ids: Object.values(ids) });
    expect(r).toMatchObject({ status: 'done', notGiven: [] });
    expect(await numberOf()).toEqual({ 'alex@contoso.test': '+442070000033' });
  });

  it('common area phones work the same way', async () => {
    const c = await seedCustomer(handle);
    const site = await seedSite(c.s, { sitecode: 'LON01' });
    await seedNumbers(c.s, 'LON01', ['+442070000041']);
    const cap = await build.createCap(c.t, engineer, { site_id: site.id, upn: 'lobby@contoso.test', display_name: 'Lobby' } as never);
    const r = await build.assignSpareNumbersToCaps(c.t, engineer, { ids: [cap.id] });
    expect(r).toMatchObject({ status: 'done', given: [{ id: cap.id, e164: '+442070000041' }] });
    const held = await c.s.selectFrom('phone_numbers').select(['holder_type', 'holder_id']).executeTakeFirstOrThrow();
    expect(held).toEqual({ holder_type: 'cap', holder_id: cap.id });
  });
});

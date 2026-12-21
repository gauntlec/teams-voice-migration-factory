// Bug report: a live run assigned a number to one user while Teams still had it on another user of the same site. That other user's
// own move to a new number hadn't been deployed yet, so Teams refused ("already assigned to another target") and the first user's
// remaining commands were skipped. Planned changes now says who still holds the number, the holder runs first when it moves in the same
// deployment, and otherwise the row is held back (Not deployed, with why) instead of failing.
import { beforeAll, describe, expect, it } from 'vitest';
import { liveNumberHolders, numberHandoffsFor, planIdentityRows, previewSiteChanges } from '@tvmf/db';
import { numberMatchKey } from '@tvmf/shared';
import { seedCustomer, seedNumbers, seedSite, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
const sites: Record<string, string> = {};
const n = (i: number) => `+4420794602${String(i).padStart(2, '0')}`;

async function liveUser(upn: string, lineUri: string | null, accountType = 'User') {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: upn, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  await c.s
    .insertInto('tenant_users')
    .values({ object_id: obj.id, upn, display_name: upn.split('@')[0], account_type: accountType, entra_id: `eid-${upn}`, account_enabled: true, enterprise_voice_enabled: !!lineUri, voicemail_enabled: false, line_uri: lineUri } as never)
    .execute();
}
const design = (site: string, upn: string, e164: string | null, more: Record<string, unknown> = {}) =>
  c.s
    .insertInto('build_users')
    .values({ site_id: sites[site], upn, e164, number_type: e164 ? 'DirectRouting' : null, policies: {}, ...more } as never)
    .returning('id')
    .executeTakeFirstOrThrow()
    .then((r) => r.id);
const preview = (site: string, rowIds?: string[]) => previewSiteChanges(c.s, { siteId: sites[site], sheets: ['users'], ...(rowIds ? { rowIds } : {}) } as never);
const byUpn = async (site: string, rowIds?: string[]) => Object.fromEntries((await preview(site, rowIds)).map((r) => [r.upn, r]));

const ids: Record<string, string> = {};

beforeAll(async () => {
  c = await seedCustomer(handle);
  for (const code of ['LON01', 'LON02', 'LON03', 'LON04', 'LON05', 'LON06']) sites[code] = (await seedSite(c.s, { sitecode: code })).id;

  // LON01: Alex is to take N1, which Blair has in Teams; Blair's design moves Blair to M1.
  await liveUser('alex1@contoso.test', null);
  await liveUser('blair1@contoso.test', `tel:${n(1)}`);
  ids.alex1 = await design('LON01', 'alex1@contoso.test', n(1));
  ids.blair1 = await design('LON01', 'blair1@contoso.test', n(2));

  // LON02: Blair has N3 and nothing in the design moves Blair off it.
  await liveUser('alex2@contoso.test', null);
  await liveUser('blair2@contoso.test', `tel:${n(3)}`);
  ids.alex2 = await design('LON02', 'alex2@contoso.test', n(3));
  ids.blair2 = await design('LON02', 'blair2@contoso.test', null);

  // LON03: a swap. Alex has N5 and wants N4; Blair has N4 and wants N5.
  await liveUser('alex3@contoso.test', `tel:${n(5)}`);
  await liveUser('blair3@contoso.test', `tel:${n(4)}`);
  ids.alex3 = await design('LON03', 'alex3@contoso.test', n(4));
  ids.blair3 = await design('LON03', 'blair3@contoso.test', n(5));

  // LON04: N6 is on something Teams has that isn't a user Voxshift knows; N7 the inventory still has on Blair, but Blair has moved since.
  await liveUser('alex4@contoso.test', null);
  await liveUser('casey4@contoso.test', null);
  await liveUser('blair4@contoso.test', `tel:${n(8)}`);
  const [six, seven] = await seedNumbers(c.s, 'LON04', [n(6), n(7)]);
  await c.s.updateTable('phone_numbers').set({ status: 'assigned', live_only: true, live_status: 'ConferenceAssigned', live_holder_kind: 'other' }).where('id', '=', six!.id).execute();
  await c.s
    .updateTable('phone_numbers')
    .set({ status: 'assigned', live_only: true, live_status: 'UserAssigned', live_holder_kind: 'user', live_holder_upn: 'blair4@contoso.test', live_holder_name: 'Blair' })
    .where('id', '=', seven!.id)
    .execute();
  ids.alex4 = await design('LON04', 'alex4@contoso.test', n(6));
  ids.casey4 = await design('LON04', 'casey4@contoso.test', n(7));

  // LON05/LON06: Alex on LON05 wants N9, which a resource account on LON06 has; that account's design moves it to N10.
  await liveUser('alex5@contoso.test', null);
  await liveUser('ra-main@contoso.test', `tel:${n(9)}`, 'ResourceAccount');
  ids.alex5 = await design('LON05', 'alex5@contoso.test', n(9));
  await c.s
    .insertInto('build_resource_accounts')
    .values({ site_id: sites.LON06, upn: 'ra-main@contoso.test', display_name: 'Main line', kind: 'auto_attendant', application_id: 'ce933385-9390-45d1-9512-c8d228074e07', phone_number: n(10), number_type: 'DirectRouting' } as never)
    .execute();
});

describe('who Teams has a number on', () => {
  it("reads each user's own number first, then the inventory for anything else, and ignores a holder who has moved since", async () => {
    const holders = await liveNumberHolders(c.s, [n(1), n(6), n(7), n(9), n(99)]);
    expect(holders.get(numberMatchKey(n(1)))).toEqual({ upn: 'blair1@contoso.test', name: 'blair1', kind: 'user' });
    expect(holders.get(numberMatchKey(n(6)))).toEqual({ upn: null, name: null, kind: 'other' });
    expect(holders.has(numberMatchKey(n(7)))).toBe(false);
    expect(holders.get(numberMatchKey(n(9)))?.kind).toBe('resource_account');
    expect(holders.has(numberMatchKey(n(99)))).toBe(false);
  });
});

describe('Planned changes for a number still held by someone else', () => {
  it('lists the holder first and says why, when the holder moves to another number in the same deployment', async () => {
    const rows = await preview('LON01');
    expect(rows.map((r) => r.upn)).toEqual(['blair1@contoso.test', 'alex1@contoso.test']);
    const alex = rows[1]!;
    expect(alex.skipReasons ?? []).toEqual([]);
    expect(alex.warnings).toContain(`${n(1)} is still held in Teams by blair1 (blair1@contoso.test). It moves to ${n(2)} in this deployment, so that runs first.`);
  });

  it('holds the row back when the moving holder is not in the selected rows', async () => {
    const rows = await byUpn('LON01', [ids.alex1!]);
    expect(rows['alex1@contoso.test']!.skipReasons).toEqual([
      `${n(1)} is still held in Teams by blair1 (blair1@contoso.test). Deploy blair1 (blair1@contoso.test) first, or include it in this deployment.`,
    ]);
  });

  it('holds the row back when nothing in the design moves the holder off the number', async () => {
    const rows = await byUpn('LON02');
    expect(rows['alex2@contoso.test']!.skipReasons).toEqual([
      `${n(3)} is still held in Teams by blair2 (blair2@contoso.test). Nothing in the design moves it off this number. Change one of the two designs.`,
    ]);
  });

  it('holds back both rows of a swap', async () => {
    const rows = await byUpn('LON03');
    expect(rows['alex3@contoso.test']!.skipReasons?.[0]).toContain("Teams can't swap numbers in one step");
    expect(rows['blair3@contoso.test']!.skipReasons?.[0]).toContain("Teams can't swap numbers in one step");
  });

  it('holds the row back for a number on something outside the design, and not for a holder that has moved since', async () => {
    const rows = await byUpn('LON04');
    expect(rows['alex4@contoso.test']!.skipReasons).toEqual([
      `${n(6)} is still held in Teams by something else. Nothing in the design moves it off this number. Free the number in Teams, or give this row a different number.`,
    ]);
    expect(rows['casey4@contoso.test']!.skipReasons ?? []).toEqual([]);
  });

  it('names a resource account on another site that moves, and says to deploy it first', async () => {
    const rows = await byUpn('LON05');
    expect(rows['alex5@contoso.test']!.skipReasons?.[0]).toBe(`${n(9)} is still held in Teams by ra-main (ra-main@contoso.test). Deploy ra-main (ra-main@contoso.test) first: their change is on another site.`);
  });
});

describe('the order a deployment run uses', () => {
  it('puts the row freeing a number before the row taking it', async () => {
    const planned = await planIdentityRows(c.s, 'build_users', 'user', sites.LON01!, undefined, true);
    const plan = await numberHandoffsFor(c.s, sites.LON01!, planned.map((r) => ({ id: r.id, objectType: r.objectType, upn: r.upn, calls: r.calls, skipped: r.skipReasons.length > 0 })));
    expect(plan.order).toEqual([ids.blair1, ids.alex1]);
    expect(plan.waitsFor.get(ids.alex1!)?.rowId).toBe(ids.blair1);
    expect(plan.held.size).toBe(0);
  });
});

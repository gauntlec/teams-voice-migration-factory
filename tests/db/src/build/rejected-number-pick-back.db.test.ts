// Bug report: a user deployed with number A; Site Data moved to B and back to A; Design & Build still said B. The engineer rejected the
// number change. Expected: the row can be given A again (the number Site Data gives this person, or the one Teams has on them), and a
// rejected change on its own is not listed as a change to deploy.
import { beforeAll, describe, expect, it } from 'vitest';
import { previewSiteChanges } from '@tvmf/db';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { seedCustomer, seedNumbers, seedSite, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let siteId: string;
const engineer = { id: '00000000-0000-0000-0000-000000000001', email: 'eng@example.test', displayName: 'Eng' } as never;

const A = '+442079460101';
const B = '+442079460102';
const C = '+442079460103';
const D = '+442079460104';
let numA: string, numB: string, numC: string, numD: string;

async function liveUser(upn: string, lineUri: string | null) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: upn, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn, display_name: upn, entra_id: `eid-${upn}`, account_enabled: true, enterprise_voice_enabled: !!lineUri, voicemail_enabled: false, line_uri: lineUri } as never).execute();
}
const number = (id: string) => c.s.selectFrom('phone_numbers').select(['status', 'holder_type', 'holder_id', 'live_only']).where('id', '=', id).executeTakeFirstOrThrow();
const numberChange = async (upn: string) => (await build.siteIssues(c.t, siteId)).filter((r) => r.upn === upn && r.issue.code === 'number_change');
const previewFor = async (rowId: string) => (await previewSiteChanges(c.s, { siteId, sheets: ['users'] })).filter((r) => r.rowId === rowId);
// what the Design & Build list gives a row (the picker reads these)
const listed = async (upn: string) => (await build.listUsers(c.t, { siteId, page: 1, limit: 200 } as never)).items.find((r) => (r as { upn: string }).upn === upn) as Record<string, unknown>;

let dcId: string;
let rowId: string;

beforeAll(async () => {
  c = await seedCustomer(handle);
  siteId = (await seedSite(c.s, { sitecode: 'LON09' })).id;
  await c.s.updateTable('discovery_sites').set({ review_status: 'submitted' }).where('id', '=', siteId).execute();
  build = new BuildService(handle.db, new AuditService(handle.db), new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
  [numA, numB, numC, numD] = (await seedNumbers(c.s, 'LON09', [A, B, C, D])).map((n) => n.id) as [string, string, string, string];

  // Alex has A in Teams, and Site Data gives Alex A again (it holds the claim)
  await liveUser('alex@contoso.test', `tel:${A}`);
  dcId = (await c.s.insertInto('discovery_users').values({ site_id: siteId, upn: 'alex@contoso.test', display_name: 'Alex Example' } as never).returning('id').executeTakeFirstOrThrow()).id;
  await c.s
    .updateTable('phone_numbers')
    .set({ status: 'assigned', holder_type: 'user', holder_id: dcId, live_status: 'PhoneNumberAssigned', live_holder_kind: 'user', live_holder_upn: 'alex@contoso.test', live_holder_name: 'Alex Example' })
    .where('id', '=', numA)
    .execute();
  // Design & Build still has the copy of B it imported while Site Data had B (a reference: B itself is free again)
  rowId = (
    await c.s
      .insertInto('build_users')
      .values({ site_id: siteId, upn: 'alex@contoso.test', e164: B, phone_number_id: numB, number_type: 'DirectRouting', discovery_user_id: dcId } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
});

describe('a rejected number change', () => {
  it('is decided, and on its own is not listed as a change to deploy', async () => {
    expect((await numberChange('alex@contoso.test'))[0]!.issue).toMatchObject({ severity: 'warning', decision: 'pending' });
    expect(await previewFor(rowId)).toHaveLength(1); // undecided: B would be assigned

    await build.decideNumberChange(c.t, engineer, 'build_users', rowId, 'rejected');
    expect((await numberChange('alex@contoso.test'))[0]!.issue).toMatchObject({ severity: 'info', decision: 'rejected' });
    // nothing to send and nothing else to say: not listed (it used to be, with no commands)
    expect(await previewFor(rowId)).toEqual([]);
  });

  it('is still listed, with its note, when the row has something else to deploy', async () => {
    await c.s.updateTable('build_users').set({ policies: { voice_routing_policy: 'UK-National' } }).where('id', '=', rowId).execute();
    const [row] = await previewFor(rowId);
    expect(row!.calls.map((k) => k.cmdlet)).toContain('Grant-CsOnlineVoiceRoutingPolicy');
    expect(row!.calls.some((k) => k.cmdlet === 'Set-CsPhoneNumberAssignment' && k.parameters.PhoneNumber)).toBe(false);
    expect(row!.warnings.join(' ')).toContain(`The change to ${B} was rejected`);
    await c.s.updateTable('build_users').set({ policies: {} }).where('id', '=', rowId).execute();
  });
});

describe('the number picker offers the person their own number', () => {
  it("lists the number Site Data gives this person, though it isn't free", async () => {
    expect(await listed('alex@contoso.test')).toMatchObject({ site_data_number_id: numA, site_data_number: A, teams_number_id: null });
  });

  it('picking it puts the row on that number and leaves Site Data holding it; the number change goes away', async () => {
    const updated = await build.updateUser(c.t, engineer, rowId, { phone_number_id: numA } as never);
    expect(updated).toMatchObject({ phone_number_id: numA, e164: A });
    // Site Data keeps its claim: Design & Build only refers to the number, as Populate imports it
    expect(await number(numA)).toMatchObject({ status: 'assigned', holder_type: 'user', holder_id: dcId });
    expect(await number(numB)).toMatchObject({ status: 'available', holder_id: null });
    expect(await numberChange('alex@contoso.test')).toEqual([]);
    expect(await previewFor(rowId)).toEqual([]);
  });

  it('moving off it to a free number claims that one and leaves Site Data still holding its own', async () => {
    const updated = await build.updateUser(c.t, engineer, rowId, { phone_number_id: numD } as never);
    expect(updated).toMatchObject({ phone_number_id: numD, e164: D });
    expect(await number(numD)).toMatchObject({ status: 'assigned', holder_id: rowId });
    expect(await number(numA)).toMatchObject({ holder_id: dcId });
    // and back again: the row's own claim on D is let go
    await build.updateUser(c.t, engineer, rowId, { phone_number_id: numA } as never);
    expect(await number(numD)).toMatchObject({ status: 'available', holder_id: null });
    expect(await number(numA)).toMatchObject({ holder_id: dcId });
  });

  it("lists the number Teams has on the person when no one here holds it, and it can be picked", async () => {
    await liveUser('sam@contoso.test', `tel:${C}`);
    await c.s
      .updateTable('phone_numbers')
      .set({ status: 'assigned', live_only: true, live_status: 'PhoneNumberAssigned', live_holder_kind: 'user', live_holder_upn: 'sam@contoso.test', live_holder_name: 'Sam Example' })
      .where('id', '=', numC)
      .execute();
    const sam = await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'sam@contoso.test', number_type: 'DirectRouting' } as never).returning('id').executeTakeFirstOrThrow();
    expect(await listed('sam@contoso.test')).toMatchObject({ site_data_number_id: null, teams_number_id: numC, teams_number: C });

    const updated = await build.updateUser(c.t, engineer, sam.id, { phone_number_id: numC } as never);
    expect(updated).toMatchObject({ phone_number_id: numC, e164: C });
    expect(await number(numC)).toMatchObject({ status: 'assigned', holder_id: sam.id, live_only: false });
  });

  it("does not let a row take another person's Site Data number", async () => {
    const other = await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'robin@contoso.test' } as never).returning('id').executeTakeFirstOrThrow();
    await expect(build.updateUser(c.t, engineer, other.id, { phone_number_id: numA } as never)).rejects.toThrow(/already assigned|in use in Teams/);
    expect(await number(numA)).toMatchObject({ holder_id: dcId });
  });
});

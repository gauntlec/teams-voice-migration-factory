// E911 chunk C2 (docs/E911-LOCATIONS.md, sections 3, 3b and 5): the emergency calling policy per site and the emergency call
// routing policy per country, given to users as planned policies before they exist in Teams, and where each number is for
// emergency calls. Nothing changes in Teams.
import { ConflictException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { planIdentityRows, validateIdentityRows } from '@tvmf/db';
import { plannedPolicyId } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildE911PoliciesService } from '../../../../apps/api/src/modules/build/build-e911-policies.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { seedCustomer, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let dc: DataCollectionService;
let svc: BuildE911PoliciesService;
let build: BuildService;
let pm: Awaited<ReturnType<typeof seedUser>>;
let siteId: string;

const user = (upn: string, extra: Record<string, unknown> = {}) =>
  c.s.insertInto('build_users').values({ site_id: siteId, upn, ...extra } as never).returning('id').executeTakeFirstOrThrow();

beforeAll(async () => {
  c = await seedCustomer(handle);
  pm = await seedUser(handle, 'PROJECT_MANAGER');
  const audit = new AuditService(handle.db);
  dc = new DataCollectionService(handle.db, audit);
  svc = new BuildE911PoliciesService(handle.db, audit);
  build = new BuildService(handle.db, audit, new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
  const site = await dc.addSite(c.t, pm, { sitecode: 'US01', country: 'United States', address: '1 Main St, Springfield, IL 62701', additionalAddresses: [] }, true);
  siteId = site.id;
  await c.s.updateTable('discovery_sites').set({ overview: { licensingModel: 'DirectRouting' } } as never).where('id', '=', siteId).execute();
  await dc.setE911Notification(c.t, pm, siteId, { mode: 'conference_muted', notify: ['desk@contoso.test', 'guards@contoso.test'], dialOutNumber: '+12065550100', note: '' });
});

describe('the emergency calling policy', () => {
  it("is made from the site's notification requirements and given to the rows with none", async () => {
    const bare = await user('ann@contoso.test');
    const chosen = await user('bob@contoso.test', { policies: { emergency_calling_policy: 'Global' } });
    const row = await svc.createCalling(c.t, pm, { site_id: siteId });
    expect(row).toMatchObject({ name: 'E911-US01', notification_mode: 'ConferenceMuted', notification_group: ['desk@contoso.test', 'guards@contoso.test'], dial_out_number: '+12065550100', given: 1 });
    const rows = await c.s.selectFrom('build_users').select(['id', 'policies', 'policy_ids']).where('site_id', '=', siteId).execute();
    expect(rows.find((r) => r.id === bare.id)).toMatchObject({ policies: { emergency_calling_policy: 'E911-US01' }, policy_ids: { emergency_calling_policy: plannedPolicyId('emergency_calling', row.id) } });
    expect(rows.find((r) => r.id === chosen.id)!.policies).toEqual({ emergency_calling_policy: 'Global' });
    await expect(svc.createCalling(c.t, pm, { site_id: siteId })).rejects.toBeInstanceOf(ConflictException);
  });

  it('is a known policy to validation and deploys under its current name', async () => {
    const row = (await svc.listCalling(c.t, siteId)).items[0]!;
    expect(row).toMatchObject({ live: 'will_be_created' });
    await svc.patchCalling(c.t, pm, row.id, { name: 'E911-Springfield' });
    const users = await c.s.selectFrom('build_users').selectAll().where('site_id', '=', siteId).where('upn', '=', 'ann@contoso.test').execute();
    expect(users[0]!.policies).toMatchObject({ emergency_calling_policy: 'E911-Springfield' });
    const v = (await validateIdentityRows(c.s, users as never)).get(users[0]!.id)!;
    expect(v.unknownPolicies).toEqual([]);
    const planned = await planIdentityRows(c.s, 'build_users', 'user', siteId, [users[0]!.id]);
    expect(JSON.stringify(planned[0]!.calls)).toContain('E911-Springfield');
  });

  it('can be chosen on a row, and shows as in Teams (and leaves the pickers) once Teams has it', async () => {
    const choices = await svc.plannedChoices(c.t, siteId);
    const mine = choices.find((x) => x.key === 'emergency_calling_policy')!;
    expect(mine.label).toBe('E911-Springfield (planned)');
    const carl = await build.createUser(c.t, pm, { site_id: siteId, upn: 'carl@contoso.test', policy_ids: { emergency_calling_policy: mine.value } } as never);
    expect(carl.policies).toMatchObject({ emergency_calling_policy: 'E911-Springfield' });
    const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'policy', object_key: 'ecp-1', display_name: 'E911-Springfield', data: {} } as never).returning('id').executeTakeFirstOrThrow();
    await c.s
      .insertInto('tenant_policies')
      .values({ object_id: obj.id, policy_type: 'TeamsEmergencyCallingPolicy', identity: 'Tag:E911-Springfield', name: 'E911-Springfield', data: { NotificationMode: 'ConferenceMuted', NotificationGroup: 'desk@contoso.test;guards@contoso.test', NotificationDialOutNumber: '+12065550100', ExternalLocationLookupMode: 'Disabled' } } as never)
      .execute();
    expect((await svc.listCalling(c.t, siteId)).items[0]).toMatchObject({ live: 'in_teams', differences: [] });
    expect((await svc.plannedChoices(c.t, siteId)).some((x) => x.key === 'emergency_calling_policy')).toBe(false);
    await c.s.updateTable('tenant_policies').set({ data: { NotificationMode: 'NotificationOnly', NotificationGroup: 'desk@contoso.test' } } as never).where('name', '=', 'E911-Springfield').execute();
    expect((await svc.listCalling(c.t, siteId)).items[0]).toMatchObject({ live: 'differs', differences: ['notification mode', 'who is notified', 'dial-out number'] });
  });

  it('is taken off the rows when deleted, so nothing points at a policy that will not be created', async () => {
    const row = (await svc.listCalling(c.t, siteId)).items[0]!;
    await svc.deleteCalling(c.t, pm, row.id);
    const rows = await c.s.selectFrom('build_users').select(['upn', 'policies', 'policy_ids']).where('site_id', '=', siteId).execute();
    for (const r of rows.filter((x) => x.upn !== 'bob@contoso.test')) expect(r.policies).not.toHaveProperty('emergency_calling_policy');
    const issues = (await build.siteIssues(c.t, siteId)).map((i) => `${i.sheet}:${i.issue.label}`);
    expect(issues).toContain('emergency-calling:No emergency calling policy');
  });
});

describe('the emergency call routing policy', () => {
  it('is needed for each country with a Direct Routing site, and given to its Direct Routing rows', async () => {
    expect((await svc.listRouting(c.t)).needed).toEqual(['US']);
    const dr = await user('dee@contoso.test', { number_type: 'DirectRouting' });
    const cp = await user('cal@contoso.test', { number_type: 'CallingPlan' });
    const row = await svc.createRouting(c.t, pm, { country: 'us' });
    expect(row).toMatchObject({ name: 'ECRP-US', country: 'US', allow_enhanced_emergency_services: true, given: 1 });
    const list = await svc.listRouting(c.t);
    expect(list.needed).toEqual([]);
    expect(list.items[0]).toMatchObject({ emergency_numbers: ['911', '933'], pstn_usage: '', live: 'will_be_created' });
    const rows = await c.s.selectFrom('build_users').select(['id', 'policies']).where('id', 'in', [dr.id, cp.id]).execute();
    expect(rows.find((r) => r.id === dr.id)!.policies).toMatchObject({ emergency_call_routing_policy: 'ECRP-US' });
    expect(rows.find((r) => r.id === cp.id)!.policies ?? {}).not.toHaveProperty('emergency_call_routing_policy');
  });

  it('blocks until its PSTN usage is one Teams has', async () => {
    const id = (await svc.listRouting(c.t)).items[0]!.id;
    let lines = (await build.siteIssues(c.t, siteId)).filter((i) => i.issue.code === 'e911_policy').map((i) => `${i.issue.severity}:${i.issue.label}`);
    expect(lines).toContain('blocking:PSTN usage not in Teams');
    await c.s.insertInto('tenant_objects').values({ object_type: 'pstn_usage', object_key: 'Emergency', display_name: 'Emergency', data: { Usage: 'Emergency' } } as never).execute();
    await svc.patchRouting(c.t, pm, id, { pstn_usage: 'Emergency', emergency_numbers: ['911', '933', '112: 999'] });
    const list = await svc.listRouting(c.t);
    expect(list.items[0]).toMatchObject({ emergency_numbers: ['911', '933', '112: 999'], pstn_usage: 'Emergency', pstn_usage_in_teams: true });
    lines = (await build.siteIssues(c.t, siteId)).filter((i) => i.issue.code === 'e911_policy').map((i) => i.issue.label);
    expect(lines).not.toContain('PSTN usage not in Teams');
  });
});

describe("where each number is for emergency calls", () => {
  it('blocks a Calling Plan number with no location, warns for a phone, and keeps the site default otherwise', async () => {
    await c.s.deleteFrom('build_users').where('site_id', '=', siteId).execute();
    const n = (i: number) => `+1206555010${i}`;
    await user('cp-none@contoso.test', { number_type: 'CallingPlan', e164: n(1), emergency_place: 'none' });
    await user('cp-default@contoso.test', { number_type: 'CallingPlan', e164: n(2) });
    await user('cp-gone@contoso.test', { number_type: 'CallingPlan', e164: n(3), emergency_place: '6f1c3c6e-0000-4000-8000-000000000000' });
    await c.s.insertInto('build_caps').values({ site_id: siteId, upn: 'lobby@contoso.test', e164: n(4), number_type: 'DirectRouting', emergency_place: 'none' } as never).execute();
    const ra = await c.s.insertInto('build_resource_accounts').values({ site_id: siteId, upn: 'main@contoso.test', display_name: 'Main line', kind: 'auto_attendant', phone_number: n(5), number_type: 'DirectRouting', emergency_place: 'none' } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.insertInto('build_shared_calling_policies').values({ site_id: siteId, name: 'Shared', resource_account_id: ra.id, emergency_numbers: '[]' } as never).execute();
    await c.s.insertInto('build_resource_accounts').values({ site_id: siteId, upn: 'old@contoso.test', display_name: 'Old', kind: 'call_queue', location_id: 'not-a-location' } as never).execute();
    const lines = (await build.siteIssues(c.t, siteId)).filter((i) => i.issue.code === 'e911_location').map((i) => `${i.issue.severity}:${i.upn}:${i.issue.label}`);
    expect(lines.sort()).toEqual(
      [
        'blocking:cp-none@contoso.test:No emergency location',
        'warning:cp-gone@contoso.test:Emergency location not found',
        'warning:lobby@contoso.test:No emergency location',
        'blocking:main@contoso.test:No emergency location',
        'warning:old@contoso.test:Old emergency location ID',
      ].sort(),
    );
  });

  it('is saved from the Users form', async () => {
    const row = await build.createUser(c.t, pm, { site_id: siteId, upn: 'eve@contoso.test', emergency_place: 'main' } as never);
    expect(row.emergency_place).toBe('main');
    const updated = await build.updateUser(c.t, pm, row.id, { emergency_place: null } as never);
    expect(updated.emergency_place).toBeNull();
  });
});

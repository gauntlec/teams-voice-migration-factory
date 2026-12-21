// Populate from Site Data: policies Site Data leaves blank come from Teams (Site Data wins where both have one, and Validation issues
// says so), and everything one Populate adds goes into the next migration wave.
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let engineer: Awaited<ReturnType<typeof seedUser>>;

async function tenantPolicy(policyType: string, name: string) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'policy', object_key: `${policyType}:${name}`, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  return c.s.insertInto('tenant_policies').values({ object_id: obj.id, policy_type: policyType, identity: `Tag:${name}`, name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
}

async function tenantUser(upn: string, policies: Record<string, string>) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: upn, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn, display_name: upn, entra_id: `eid-${upn}`, account_enabled: true, enterprise_voice_enabled: true, voicemail_enabled: null, policies } as never).execute();
}

const siteDataUser = (siteId: string, upn: string, more: Record<string, unknown> = {}) =>
  c.s.insertInto('discovery_users').values({ site_id: siteId, upn, ...more } as never).returning('id').executeTakeFirstOrThrow();

const row = (upn: string) => c.s.selectFrom('build_users').selectAll().where('upn', '=', upn).executeTakeFirstOrThrow();

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  build = new BuildService(handle.db, new AuditService(handle.db), new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
});

describe('Populate from Site Data: policies', () => {
  let dialPlan: { id: string };
  let calling: { id: string };
  let templateCalling: { id: string };
  let vrpIntl: { id: string };
  let vrpNational: { id: string };
  let intl: { id: string };

  beforeAll(async () => {
    dialPlan = await tenantPolicy('TenantDialPlan', 'DP-Example');
    calling = await tenantPolicy('TeamsCallingPolicy', 'AllowCalling');
    templateCalling = await tenantPolicy('TeamsCallingPolicy', 'TemplateCalling');
    vrpIntl = await tenantPolicy('OnlineVoiceRoutingPolicy', 'VRP-International');
    vrpNational = await tenantPolicy('OnlineVoiceRoutingPolicy', 'VRP-National');
    intl = await c.s.insertInto('discovery_calling_policies').values({ name: 'Populate test international' } as never).returning('id').executeTakeFirstOrThrow();
  });

  it('fills every blank policy from Teams, also when a deleted row is added again', async () => {
    const siteId = (await seedSite(c.s, { sitecode: 'POL01' })).id;
    await tenantUser('ann@contoso.test', { TenantDialPlan: 'DP-Example', TeamsCallingPolicy: 'AllowCalling', OnlineVoiceRoutingPolicy: 'VRP-National' });
    await siteDataUser(siteId, 'ann@contoso.test');

    const first = await build.populateUsers(c.t, engineer, siteId);
    expect(first).toMatchObject({ created: 1, policiesFromTeams: 1, policyDiffers: 0 });
    let ann = await row('ann@contoso.test');
    expect(ann.policies).toMatchObject({ dial_plan: 'DP-Example', calling_policy: 'AllowCalling', voice_routing_policy: 'VRP-National' });
    expect(ann.policy_ids).toMatchObject({ dial_plan: dialPlan.id, calling_policy: calling.id, voice_routing_policy: vrpNational.id });

    // the reported case: deleted from Design & Build, then Populate again
    await build.deleteUser(c.t, engineer, ann.id);
    await build.populateUsers(c.t, engineer, siteId);
    ann = await row('ann@contoso.test');
    expect(ann.policies).toMatchObject({ dial_plan: 'DP-Example', calling_policy: 'AllowCalling' });
  });

  it("keeps the site's default template where it sets a policy, and fills only the rest from Teams", async () => {
    const siteId = (await seedSite(c.s, { sitecode: 'POL02' })).id;
    await c.s
      .insertInto('build_templates')
      .values({ site_id: siteId, kind: 'user', name: 'Default', is_default: true, policies: { calling_policy: 'TemplateCalling' }, policy_ids: { calling_policy: templateCalling.id } } as never)
      .execute();
    await tenantUser('bo@contoso.test', { TenantDialPlan: 'DP-Example', TeamsCallingPolicy: 'AllowCalling' });
    await siteDataUser(siteId, 'bo@contoso.test');
    await build.populateUsers(c.t, engineer, siteId);
    const bo = await row('bo@contoso.test');
    expect(bo.policies).toMatchObject({ calling_policy: 'TemplateCalling', dial_plan: 'DP-Example' });
  });

  it("uses Site Data's policy where Teams has another, and flags it in Validation issues", async () => {
    const siteId = (await seedSite(c.s, { sitecode: 'POL03' })).id;
    await c.s.insertInto('calling_policy_site_map').values({ site_id: siteId, discovery_calling_policy_id: intl.id, tenant_policy_id: vrpIntl.id } as never).execute();
    await tenantUser('cy@contoso.test', { OnlineVoiceRoutingPolicy: 'VRP-National', TenantDialPlan: 'DP-Example' });
    // Teams has nothing of its own (the Global default): not a disagreement
    await tenantUser('di@contoso.test', { TenantDialPlan: 'DP-Example' });
    await siteDataUser(siteId, 'cy@contoso.test', { calling_policy_id: intl.id });
    await siteDataUser(siteId, 'di@contoso.test', { calling_policy_id: intl.id });

    const res = await build.populateUsers(c.t, engineer, siteId);
    expect(res).toMatchObject({ created: 2, policyDiffers: 1 });
    const cy = await row('cy@contoso.test');
    expect(cy.policies).toMatchObject({ voice_routing_policy: 'VRP-International', dial_plan: 'DP-Example' });
    expect(cy.policy_ids).toMatchObject({ voice_routing_policy: vrpIntl.id });

    const issues = (await build.siteIssues(c.t, siteId)).filter((i) => i.issue.code === 'policy_differs_from_teams');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ upn: 'cy@contoso.test', issue: { severity: 'warning' } });
    expect(issues[0]!.issue.detail).toContain('Site Data asks for "VRP-International"; Teams has "VRP-National". Site Data\'s is used.');

    // the engineer keeps the one in Teams instead: nothing left to flag
    await c.s.updateTable('build_users').set({ policies: { ...(cy.policies as object), voice_routing_policy: 'VRP-National' }, policy_ids: { ...(cy.policy_ids as object), voice_routing_policy: vrpNational.id } } as never).where('id', '=', cy.id).execute();
    expect((await build.siteIssues(c.t, siteId)).filter((i) => i.issue.code === 'policy_differs_from_teams')).toEqual([]);
  });
});

describe('Populate from Site Data: migration waves', () => {
  const waves = async (siteId: string, table: 'build_users' | 'build_caps' = 'build_users') =>
    Object.fromEntries((await c.s.selectFrom(table).select(['upn', 'migration_wave']).where('site_id', '=', siteId).execute()).map((r) => [r.upn, r.migration_wave]));

  it('puts the first load in Wave1 and each later load in the next wave, counting from the highest in use', async () => {
    const siteId = (await seedSite(c.s, { sitecode: 'WAV01' })).id;
    await siteDataUser(siteId, 'w1a@contoso.test');
    await siteDataUser(siteId, 'w1b@contoso.test');
    expect(await build.populateUsers(c.t, engineer, siteId)).toMatchObject({ created: 2, migrationWave: 'Wave1' });
    expect(await waves(siteId)).toEqual({ 'w1a@contoso.test': 'Wave1', 'w1b@contoso.test': 'Wave1' });

    await siteDataUser(siteId, 'w2@contoso.test');
    expect(await build.populateUsers(c.t, engineer, siteId)).toMatchObject({ created: 1, migrationWave: 'Wave2' });
    expect((await waves(siteId))['w2@contoso.test']).toBe('Wave2');
    expect((await waves(siteId))['w1a@contoso.test']).toBe('Wave1');

    // nothing new: no wave used
    expect(await build.populateUsers(c.t, engineer, siteId)).toMatchObject({ created: 0, migrationWave: null });

    // the engineer moves Wave2 back into Wave1; the next load is Wave2 again
    await c.s.updateTable('build_users').set({ migration_wave: 'wave1' }).where('site_id', '=', siteId).where('migration_wave', '=', 'Wave2').execute();
    await siteDataUser(siteId, 'w3@contoso.test');
    expect(await build.populateUsers(c.t, engineer, siteId)).toMatchObject({ created: 1, migrationWave: 'Wave2' });
    expect(await waves(siteId)).toEqual({ 'w1a@contoso.test': 'Wave1', 'w1b@contoso.test': 'Wave1', 'w2@contoso.test': 'wave1', 'w3@contoso.test': 'Wave2' });
  });

  it('ignores waves that are not "Wave" and a number, and counts common area phones on their own', async () => {
    const siteId = (await seedSite(c.s, { sitecode: 'WAV02' })).id;
    await siteDataUser(siteId, 'x1@contoso.test');
    await build.populateUsers(c.t, engineer, siteId);
    await c.s.updateTable('build_users').set({ migration_wave: 'Pilot' }).where('site_id', '=', siteId).execute();
    await siteDataUser(siteId, 'x2@contoso.test');
    expect(await build.populateUsers(c.t, engineer, siteId)).toMatchObject({ migrationWave: 'Wave1' });
    await siteDataUser(siteId, 'x3@contoso.test');
    expect(await build.populateUsers(c.t, engineer, siteId)).toMatchObject({ migrationWave: 'Wave2' });

    // the site's first common area phones start at Wave1, whatever wave its users are on
    await c.s.insertInto('discovery_caps').values({ site_id: siteId, upn: 'lobby@contoso.test', display_name: 'Lobby' } as never).execute();
    expect(await build.populateCaps(c.t, engineer, siteId)).toMatchObject({ created: 1, migrationWave: 'Wave1' });
    expect(await waves(siteId, 'build_caps')).toEqual({ 'lobby@contoso.test': 'Wave1' });
  });
});

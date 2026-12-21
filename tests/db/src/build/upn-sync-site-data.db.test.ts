// Bug report: a site contact types a wrong UPN in Site Data, the engineer fixes it in Design & Build, and the two go out of step.
// With "When the UPN changes, change it in Site Data too" on (the default), the fixed UPN goes back to the Site Data entry the
// row came from, which is matched to the tenant again (the Tenant column); off, Site Data is left alone. A UPN another Site
// Data entry already has is refused, and nothing is changed on either side.
import { beforeAll, describe, expect, it } from 'vitest';
import { ConflictException } from '@nestjs/common';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let tel: TelephonyService;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let site: string;

async function teamsUser(upn: string, name: string) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  return (await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn, display_name: name, entra_id: `eid-${upn}`, account_enabled: true, enterprise_voice_enabled: false } as never).returning('id').executeTakeFirstOrThrow()).id;
}

/** A Site Data user and the Design & Build row populated from it, both with the same (wrong) UPN. */
async function linkedUser(upn: string) {
  const du = await tel.addUser(c.t, engineer, { site_id: site, upn } as never, true);
  const bu = await c.s.insertInto('build_users').values({ site_id: site, upn, discovery_user_id: du.id } as never).returning('id').executeTakeFirstOrThrow();
  return { siteDataId: du.id, buildId: bu.id };
}
const siteDataUser = (id: string) => c.s.selectFrom('discovery_users').select(['upn', 'tenant_user_id', 'display_name']).where('id', '=', id).executeTakeFirstOrThrow();
const buildUser = (id: string) => c.s.selectFrom('build_users').select('upn').where('id', '=', id).executeTakeFirstOrThrow();

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  site = (await seedSite(c.s, { sitecode: 'UPN01' })).id;
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  tel = new TelephonyService(handle.db, audit, dc);
  build = new BuildService(handle.db, audit, new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'), undefined, tel);
  await teamsUser('alex@contoso.test', 'Alex Example');
  await teamsUser('sam@contoso.test', 'Sam Sample');
  await teamsUser('reception@contoso.test', 'Reception Phone');
});

describe('a UPN fixed in Design & Build', () => {
  it('is changed in Site Data too, which links it to the tenant user', async () => {
    const { siteDataId, buildId } = await linkedUser('alx@contoso.test');
    expect(await siteDataUser(siteDataId)).toMatchObject({ upn: 'alx@contoso.test', tenant_user_id: null });

    await build.updateUser(c.t, engineer, buildId, { upn: 'alex@contoso.test', sync_site_data: true });

    expect((await buildUser(buildId)).upn).toBe('alex@contoso.test');
    // the Tenant column in Site Data: blank before, "Linked" now (and the name Teams has fills the blank name, as a Site Data edit does)
    expect(await siteDataUser(siteDataId)).toMatchObject({ upn: 'alex@contoso.test', tenant_user_id: expect.any(String), display_name: 'Alex Example' });
    const audit = await c.s.selectFrom('audit_log').select(['action', 'detail']).where('target_id', '=', siteDataId).where('action', '=', 'discovery.user_upn_changed').execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.detail).toMatchObject({ from: 'design_and_build', previousUpn: 'alx@contoso.test', upn: 'alex@contoso.test', linkedToTenant: true });
  });

  it('is recorded in "Changes since submitted" like an edit made in Site Data', async () => {
    await c.s.updateTable('discovery_sites').set({ review_status: 'submitted' }).where('id', '=', site).execute();
    const { siteDataId, buildId } = await linkedUser('smm@contoso.test');
    await build.updateUser(c.t, engineer, buildId, { upn: 'sam@contoso.test', sync_site_data: true });
    expect((await siteDataUser(siteDataId)).upn).toBe('sam@contoso.test');
    const changes = await c.s.selectFrom('discovery_site_changes').select(['entity', 'action', 'entity_label', 'detail']).where('site_id', '=', site).execute();
    expect(changes).toContainEqual(expect.objectContaining({ entity: 'User', action: 'changed', entity_label: 'sam@contoso.test', detail: 'upn' }));
    await c.s.updateTable('discovery_sites').set({ review_status: 'draft' }).where('id', '=', site).execute();
  });

  it('leaves Site Data alone when the switch is off', async () => {
    const { siteDataId, buildId } = await linkedUser('wrong1@contoso.test');
    await build.updateUser(c.t, engineer, buildId, { upn: 'right1@contoso.test', sync_site_data: false });
    expect((await buildUser(buildId)).upn).toBe('right1@contoso.test');
    expect((await siteDataUser(siteDataId)).upn).toBe('wrong1@contoso.test');
    // and when it isn't sent at all (other callers, such as a service request's design)
    await build.updateUser(c.t, engineer, buildId, { upn: 'right2@contoso.test' });
    expect((await siteDataUser(siteDataId)).upn).toBe('wrong1@contoso.test');
  });

  it('is refused when another Site Data user already has that UPN, and neither side changes', async () => {
    await tel.addUser(c.t, engineer, { site_id: site, upn: 'taken@contoso.test' } as never, true);
    const { siteDataId, buildId } = await linkedUser('wrong2@contoso.test');
    const err = await build.updateUser(c.t, engineer, buildId, { upn: 'Taken@contoso.test', sync_site_data: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as Error).message).toMatch(/Site Data already has another user with the UPN Taken@contoso.test/);
    expect((await buildUser(buildId)).upn).toBe('wrong2@contoso.test');
    expect((await siteDataUser(siteDataId)).upn).toBe('wrong2@contoso.test');
  });

  it('does nothing in Site Data for a row that was not populated from it', async () => {
    const bu = await c.s.insertInto('build_users').values({ site_id: site, upn: 'solo@contoso.test' } as never).returning('id').executeTakeFirstOrThrow();
    const before = await c.s.selectFrom('discovery_users').select(['id', 'upn']).orderBy('id').execute();
    await build.updateUser(c.t, engineer, bu.id, { upn: 'solo2@contoso.test', sync_site_data: true });
    expect((await buildUser(bu.id)).upn).toBe('solo2@contoso.test');
    expect(await c.s.selectFrom('discovery_users').select(['id', 'upn']).orderBy('id').execute()).toEqual(before);
  });

  it('is changed on a common area phone in Site Data too, and linked to the tenant', async () => {
    const cap = await c.s.insertInto('discovery_caps').values({ site_id: site, display_name: 'Reception', upn: 'recepton@contoso.test' } as never).returning('id').executeTakeFirstOrThrow();
    const bc = await c.s.insertInto('build_caps').values({ site_id: site, upn: 'recepton@contoso.test', discovery_cap_id: cap.id } as never).returning('id').executeTakeFirstOrThrow();
    await build.updateCap(c.t, engineer, bc.id, { upn: 'reception@contoso.test', sync_site_data: true });
    const row = await c.s.selectFrom('discovery_caps').select(['upn', 'tenant_user_id']).where('id', '=', cap.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ upn: 'reception@contoso.test', tenant_user_id: expect.any(String) });
  });
});

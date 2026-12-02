// Groups as call queue agents (migration 0109, build_call_queues.distribution_lists): kept through import from Teams, saved from
// the settings dialog, deployed as -DistributionLists, and checked against Discovery's group list.
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { buildCallQueuePatchSchema, PS_EMPTY_ARRAY } from '@tvmf/shared';
import { previewSiteChanges } from '@tvmf/db';
import { seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let siteId: string;

// Placeholder ids only.
const GROUP_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const GROUP_B = 'aaaaaaaa-0000-4000-8000-00000000000b';
const ANN = 'bbbbbbbb-0000-4000-8000-000000000001';
const MEMBER = 'bbbbbbbb-0000-4000-8000-000000000002';

async function person(upn: string, entraId: string) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: upn, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn, entra_id: entraId, account_enabled: true, enterprise_voice_enabled: true } as never).execute();
}

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  siteId = (await seedSite(c.s)).id;
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  const discovery = new TenantDiscoveryService(handle.db, unused('queue'), audit, unused('deployments'), dc, new TelephonyService(handle.db, audit, dc));
  build = new BuildService(handle.db, audit, new BuildValidationService(handle.db), discovery, unused('documentBuilder'), unused('files'));
  await person('ann@contoso.test', ANN);
  await person('member@contoso.test', MEMBER);
  await c.s.insertInto('tenant_groups').values({ object_id: GROUP_A, display_name: 'Support team', mail: 'support@contoso.test' } as never).execute();
});

describe('a call queue whose agents are groups', () => {
  it('the new column is there, unmanaged (null) by default', async () => {
    const row = await build.createCallQueue(c.t, engineer, { site_id: siteId, name: 'Plain Queue', language_id: 'en-GB' });
    expect(row.distribution_lists).toBeNull();
  });

  it('imports a live queue with its groups, and its direct people rather than every group member', async () => {
    const cq = await c.s
      .insertInto('tenant_objects')
      .values({
        object_type: 'call_queue',
        object_key: 'cq-groups',
        display_name: 'Group Queue',
        data: { Identity: 'cq-groups', Name: 'Group Queue', LanguageId: 'en-GB', RoutingMethod: 'Attendant', AgentAlertTime: 30, PresenceBasedRouting: true, DistributionLists: [GROUP_A], Users: [ANN], Agents: [{ ObjectId: ANN }, { ObjectId: MEMBER }], ApplicationInstances: [] },
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    await build.addFromDiscovery(c.t, engineer, { kind: 'call_queue', items: [{ id: cq.id, siteId }], alsoBuild: true });
    const row = await c.s.selectFrom('build_call_queues').select(['agents', 'distribution_lists']).where('name', '=', 'Group Queue').executeTakeFirstOrThrow();
    expect(row.agents).toEqual(['ann@contoso.test']);
    expect(row.distribution_lists).toEqual([GROUP_A]);
    // nothing to change in Teams straight after the import
    const planned = (await previewSiteChanges(c.s, { siteId, sheets: ['call_queues'] })).filter((r) => r.upn === 'Group Queue').flatMap((r) => r.calls);
    expect(planned).toEqual([]);
  });

  it('saves groups from the settings dialog, plans them, and clears live ones with an explicit empty list', async () => {
    const row = await c.s.selectFrom('build_call_queues').select('id').where('name', '=', 'Group Queue').executeTakeFirstOrThrow();
    await build.updateCallQueue(c.t, engineer, row.id, { distribution_lists: [GROUP_A, GROUP_B, GROUP_A.toUpperCase()] });
    expect((await build.getCallQueue(c.t, row.id)).distribution_lists).toEqual([GROUP_A, GROUP_B]);
    const [withB] = (await previewSiteChanges(c.s, { siteId, sheets: ['call_queues'] })).filter((r) => r.upn === 'Group Queue');
    expect(withB.calls[0]).toMatchObject({ cmdlet: 'Set-CsCallQueue', parameters: { DistributionLists: [GROUP_A, GROUP_B] } });
    expect(withB.calls[0].differences?.map((d) => d.setting)).toEqual(['Agent groups']);
    // GROUP_B isn't in the customer's group list
    expect(withB.warnings.some((w) => w.includes(GROUP_B) && w.includes('group list'))).toBe(true);
    expect((await build.siteIssues(c.t, siteId)).filter((r) => r.issue.code === 'call_queue_group_unknown').map((r) => r.displayName)).toEqual(['Group Queue']);

    await build.updateCallQueue(c.t, engineer, row.id, { distribution_lists: [] });
    const [none] = (await previewSiteChanges(c.s, { siteId, sheets: ['call_queues'] })).filter((r) => r.upn === 'Group Queue');
    expect(none.calls[0].parameters.DistributionLists).toEqual(PS_EMPTY_ARRAY);
    expect(none.renderedCommands[0]).toContain('-DistributionLists @()');

    // back to not managed: Teams keeps its own groups
    await build.updateCallQueue(c.t, engineer, row.id, { distribution_lists: null });
    expect((await previewSiteChanges(c.s, { siteId, sheets: ['call_queues'] })).filter((r) => r.upn === 'Group Queue').flatMap((r) => r.calls)).toEqual([]);
  });

  it('refuses a group that is not an object id', () => {
    expect(buildCallQueuePatchSchema.safeParse({ distribution_lists: ['Support team'] }).success).toBe(false);
    expect(buildCallQueuePatchSchema.safeParse({ distribution_lists: [GROUP_A] }).success).toBe(true);
  });
});

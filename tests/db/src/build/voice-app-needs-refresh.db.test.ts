// Site review: a queue, its auto attendants and the main number went out in three separate runs, and eleven "Refresh from Teams"
// clicks left no record of what changed. Now each voice app says what it needs (and deploys with it), and a refresh - of one voice
// app or all of a site's - says what it changed, before and after, and keeps that in the audit log.
import { beforeAll, describe, expect, it } from 'vitest';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { DeploymentDocumentService } from '../../../../apps/api/src/modules/deployment/deployment-document.service';
import { DeploymentService } from '../../../../apps/api/src/modules/deployment/deployment.service';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let deploy: DeploymentService;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let site: string;
let salesId: string;
let salesObject: string;
let supportId: string;
let raId: string;
let mainId: string;

const GROUP = '11111111-2222-4333-8444-555555555555';
const liveQueue = (over: Record<string, unknown> = {}) => ({
  Identity: 'b3c2f1a0-0000-4000-8000-000000000001',
  Name: 'Sales',
  LanguageId: 'en-GB',
  RoutingMethod: 'Attendant',
  AgentAlertTime: 30,
  PresenceBasedRouting: true,
  Agents: [],
  ApplicationInstances: [],
  OverflowAction: 'DisconnectWithBusy',
  OverflowThreshold: 50,
  TimeoutAction: 'Disconnect',
  TimeoutThreshold: 1200,
  NoAgentAction: 'Queue',
  ...over,
});

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  site = (await seedSite(c.s, { sitecode: 'NDS01' })).id;
  const audit = new AuditService(handle.db);
  const dc = new DataCollectionService(handle.db, audit);
  const discovery = new TenantDiscoveryService(handle.db, unused('queue'), audit, unused('deployments'), dc, new TelephonyService(handle.db, audit, dc));
  build = new BuildService(handle.db, audit, new BuildValidationService(handle.db), discovery, unused('documentBuilder'), unused('files'));
  deploy = new DeploymentService(handle.db, unused('queue'), audit, unused('files'), new DeploymentDocumentService());

  // A queue that is in Teams, brought into the site from Discovery.
  salesObject = (await c.s.insertInto('tenant_objects').values({ object_type: 'call_queue', object_key: 'cq-sales', display_name: 'Sales', data: liveQueue() } as never).returning('id').executeTakeFirstOrThrow()).id;
  await build.addFromDiscovery(c.t, engineer, { kind: 'call_queue', items: [{ id: salesObject, siteId: site }], alsoBuild: true });
  salesId = (await c.s.selectFrom('build_call_queues').select('id').where('name', '=', 'Sales').executeTakeFirstOrThrow()).id;
  await c.s.insertInto('tenant_groups').values({ object_id: GROUP, display_name: 'Support voicemail' } as never).execute();

  // A new queue with a new resource account, and a new main number attendant that sends key 1 to Sales and key 2 to Support.
  raId = (await c.s.insertInto('build_resource_accounts').values({ site_id: site, upn: 'support-ra@contoso.test', display_name: 'Support line', kind: 'call_queue' } as never).returning('id').executeTakeFirstOrThrow()).id;
  supportId = (
    await c.s
      .insertInto('build_call_queues')
      .values({
        site_id: site,
        name: 'Support',
        language_id: 'en-GB',
        resource_accounts: JSON.stringify([raId]),
        timeout: { action: 'SharedVoicemail', threshold: 120, target: GROUP },
        no_agent_action: { action: 'SharedVoicemail', groupName: 'Support out of hours' },
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
  mainId = (
    await c.s
      .insertInto('build_auto_attendants')
      .values({
        site_id: site,
        name: 'Main number',
        language_id: 'en-GB',
        time_zone_id: 'GMT Standard Time',
        default_call_flow: {
          greetings: [{ type: 'Text', text: 'Welcome' }],
          menu: {
            options: [
              { dtmf: 'Tone1', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: salesId } },
              { dtmf: 'Tone2', action: 'TransferCallToTarget', target: { kind: 'call_queue', buildId: supportId } },
            ],
          },
        },
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;
});

describe('what a voice app needs', () => {
  it('lists the queues, voicemail groups and resource accounts, each with whether it is ready', async () => {
    const needs = await build.voiceAppNeeds(c.t, site);
    const main = needs.find((n) => n.rowId === mainId)!;
    expect(main.live).toBe(false);
    expect(main.needs.map((n) => n.text)).toEqual(['Sales (call queue): in Teams', 'Support (call queue): not in Teams yet']);
    expect(main.deployRowIds).toEqual([mainId, supportId, raId]);

    const support = needs.find((n) => n.rowId === supportId)!;
    expect(support.needs.map((n) => [n.text, n.ready])).toEqual([
      ['Support voicemail (voicemail group): chosen', true],
      ['Support out of hours (voicemail group): still to be made in Microsoft 365', false],
      ['Support line (resource account): not in Teams yet', false],
    ]);
    expect(needs.find((n) => n.rowId === salesId)).toMatchObject({ live: true, needs: [], ready: true, deployRowIds: [salesId] });
  });

  it('deploys a selected auto attendant with the queue and resource account it needs that are not in Teams, but not the one that is', async () => {
    const rows = await deploy.previewChanges(c.t, { siteId: site, sheets: ['auto_attendants'], rowIds: [mainId] } as never);
    const byId = new Map(rows.map((r) => [r.rowId, r]));
    expect(byId.get(mainId)?.autoIncluded).toBe(false);
    expect(byId.get(supportId)?.autoIncluded).toBe(true);
    expect(byId.get(raId)?.autoIncluded).toBe(true);
    expect(byId.has(salesId)).toBe(false);
    expect(byId.get(supportId)?.calls.map((x) => x.cmdlet)).toContain('New-CsCallQueue');
  });
});

describe('refresh from Teams says what changed', () => {
  it('answers no changes when Teams has what is saved', async () => {
    const r = await build.refreshVoiceAppFromLive(c.t, engineer, 'call_queue', salesId);
    expect(r).toMatchObject({ rowId: salesId, name: 'Sales', refreshed: true, changes: [] });
  });

  it('answers each change, before and after, and keeps it in the audit log', async () => {
    await c.s.updateTable('tenant_objects').set({ data: liveQueue({ AgentAlertTime: 20, TimeoutAction: 'SharedVoicemail', TimeoutThreshold: 120, TimeoutActionTarget: { Id: GROUP, Type: 'Group' } }) as never }).where('id', '=', salesObject).execute();
    const r = await build.refreshVoiceAppFromLive(c.t, engineer, 'call_queue', salesId);
    expect(r.changes).toEqual([
      { field: 'Agent alert time', before: '30 seconds', after: '20 seconds' },
      { field: 'When someone waits too long', before: 'Disconnect after 1200 seconds', after: 'Shared voicemail (Support voicemail) after 120 seconds' },
    ]);
    const entry = await c.s.selectFrom('audit_log').select(['detail']).where('action', '=', 'build.voice_app_refreshed').where('target_id', '=', salesId).orderBy('at', 'desc').executeTakeFirstOrThrow();
    expect(entry.detail).toMatchObject({ name: 'Sales', changes: r.changes });
  });

  it('refreshes every voice app on the site at once, and says why one was not refreshed', async () => {
    await c.s.updateTable('tenant_objects').set({ data: liveQueue({ AgentAlertTime: 45 }) as never }).where('id', '=', salesObject).execute();
    const results = await build.refreshSiteVoiceApps(c.t, engineer, site);
    expect(results.map((r) => [r.name, r.refreshed])).toEqual([
      ['Sales', true],
      ['Main number', false],
      ['Support', false],
    ]);
    expect(results[0]!.changes).toContainEqual({ field: 'Agent alert time', before: '20 seconds', after: '45 seconds' });
    expect(results[1]!.reason).toMatch(/Not made from a voice app found in Teams/);

    // the hand-made rows were left as they were
    const support = await c.s.selectFrom('build_call_queues').select('timeout').where('id', '=', supportId).executeTakeFirstOrThrow();
    expect(support.timeout).toMatchObject({ action: 'SharedVoicemail', target: GROUP });
    const entry = await c.s.selectFrom('audit_log').select(['detail']).where('action', '=', 'build.voice_app_refreshed').where('target_id', '=', salesId).orderBy('at', 'desc').executeTakeFirstOrThrow();
    expect(entry.detail).toMatchObject({ allOnSite: true });
  });

  it('leaves a voice app the last Discovery sync no longer found as it is, and says so', async () => {
    await c.s.updateTable('tenant_objects').set({ removed_at: new Date().toISOString() } as never).where('id', '=', salesObject).execute();
    const r = await build.refreshVoiceAppFromLive(c.t, engineer, 'call_queue', salesId);
    expect(r).toMatchObject({ refreshed: false, changes: [] });
    expect(r.reason).toMatch(/did not find this voice app/);
  });
});

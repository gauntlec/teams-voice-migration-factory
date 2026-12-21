// A call queue or auto attendant a live deployment creates is linked to its design straight away (apps/worker/src/voice-app-link.ts):
// its Design & Build row remembers the Teams Identity, the object is stored as Discovery stores it, and the Site Data voice app and
// Call flow it came from point at it. Before, the link only came with Discovery's Add to site, and until then the next preview could
// plan New-CsCallQueue a second time. Teams is a fake PowerShell session here.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DeploymentVerification } from '@tvmf/shared';
import { linkSiteDataVoiceApp, linkVoiceAppRowToIdentity, previewSiteChanges } from '@tvmf/db';
import { verifyDeployment } from '../../../../apps/worker/src/deployment-verify';
import type { TeamsExecutor } from '../../../../apps/worker/src/teams/executor';
import { CREATED_VOICE_APP_VAR, linkCreatedVoiceApp, linkResourceAccountsAfterRun } from '../../../../apps/worker/src/voice-app-link';
import { seedConnection, seedCustomer, seedSite, seedUser, useDb, type TestCustomer } from '../helpers';

type Rec = Record<string, unknown>;
const handle = useDb();
let c: TestCustomer;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let connectionId: string;
let siteId: string;

/** A fake Teams session: `answer` gives each Get-Cs* its records; `created` is what the create kept in its variable (none: no readVar). */
function exec(answer: (command: string, params: Rec) => Rec[], created?: Rec): TeamsExecutor & { asked: [string, Rec][] } {
  const asked: [string, Rec][] = [];
  return {
    alive: true,
    graphAlive: false,
    lastUsedAt: Date.now(),
    asked,
    query: async (command: string, params: Rec = {}) => (asked.push([command, params]), answer(command, params)),
    ...(created
      ? {
          readVar: async (name: string, props: string[]) => {
            expect(name).toBe(CREATED_VOICE_APP_VAR);
            return Object.fromEntries(props.map((p) => [p, created[p] == null ? '' : String(created[p])]));
          },
        }
      : {}),
  } as never;
}

const liveQueue = (identity: string, name: string): Rec => ({ Identity: identity, Name: name, RoutingMethod: 'Attendant', AgentAlertTime: 30, PresenceBasedRouting: false, LanguageId: 'en-GB', Agents: [], ApplicationInstances: [] });

/** A Design & Build call queue made from a Site Data voice app and its Call flow, as Populate makes one for a designed voice app. */
async function designedQueue(name: string) {
  const app = await c.s.insertInto('discovery_voice_apps').values({ site_id: siteId, name, kind: 'call_queue' } as never).returning('id').executeTakeFirstOrThrow();
  const row = await c.s
    .insertInto('build_call_queues')
    .values({ site_id: siteId, discovery_voice_app_id: app.id, name, routing_method: 'Attendant', agent_alert_time: 30, agents: JSON.stringify([]), resource_accounts: JSON.stringify([]), language_id: 'en-GB', overflow: {}, timeout: {} } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  const flow = await c.s.insertInto('discovery_flows').values({ site_id: siteId, kind: 'call_queue', name, voice_app_id: app.id, build_call_queue_id: row.id } as never).returning('id').executeTakeFirstOrThrow();
  return { appId: app.id, rowId: row.id, flowId: flow.id };
}

const rowOf = (id: string) => c.s.selectFrom('build_call_queues').select(['teams_identity']).where('id', '=', id).executeTakeFirstOrThrow();
const appOf = (id: string) => c.s.selectFrom('discovery_voice_apps').select(['tenant_object_id']).where('id', '=', id).executeTakeFirstOrThrow();
const flowOf = (id: string) => c.s.selectFrom('discovery_flows').select(['tenant_object_id']).where('id', '=', id).executeTakeFirstOrThrow();
const stored = (type: string, key: string) => c.s.selectFrom('tenant_objects').select(['id', 'display_name', 'removed_at']).where('object_type', '=', type).where('object_key', '=', key).executeTakeFirst();
const planFor = async (rowId: string) => (await previewSiteChanges(c.s, { siteId, sheets: ['call_queues'], rowIds: [rowId] } as never)).find((r) => r.rowId === rowId);

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  connectionId = (await seedConnection(c.s, engineer)).id;
  siteId = (await seedSite(c.s, { sitecode: 'LNK01' })).id;
});
beforeEach(async () => {
  await c.s.updateTable('tenant_objects').set({ removed_at: new Date().toISOString() } as never).where('object_type', 'in', ['call_queue', 'auto_attendant', 'schedule']).execute();
});

describe('a call queue the run just created', () => {
  it('is linked from what the create returned, and the next preview plans no create', async () => {
    const q = await designedQueue('UK-LNK01-Sales');
    // before: nothing in Teams that Voxshift knows of, so a create is planned
    expect((await planFor(q.rowId))?.calls.map((x) => x.cmdlet)).toContain('New-CsCallQueue');

    const e = exec((cmd, p) => (cmd === 'Get-CsCallQueue' && p.Identity === 'cq-new-1' ? [liveQueue('cq-new-1', 'UK-LNK01-Sales')] : []), { Identity: 'cq-new-1', Name: 'UK-LNK01-Sales' });
    const link = await linkCreatedVoiceApp(c.s, e, { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Sales', fromVar: CREATED_VOICE_APP_VAR });
    expect(link).toMatchObject({ linked: true, identity: 'cq-new-1', siteDataLinked: true });
    // read back by its Identity, not its name
    expect(e.asked).toEqual([['Get-CsCallQueue', { Identity: 'cq-new-1' }]]);

    const obj = await stored('call_queue', 'cq-new-1');
    expect(obj).toMatchObject({ display_name: 'UK-LNK01-Sales', removed_at: null });
    expect(await rowOf(q.rowId)).toEqual({ teams_identity: 'cq-new-1' });
    expect(await appOf(q.appId)).toEqual({ tenant_object_id: obj!.id });
    expect(await flowOf(q.flowId)).toEqual({ tenant_object_id: obj!.id });
    // a version row, as a sync writes one, so it shows in the object's history
    expect(await c.s.selectFrom('tenant_object_versions').select('change_kind').where('object_id', '=', obj!.id).execute()).toEqual([{ change_kind: 'added' }]);

    const plan = await planFor(q.rowId);
    expect((plan?.calls ?? []).map((x) => x.cmdlet)).not.toContain('New-CsCallQueue');
    expect(plan?.skipReasons ?? []).toEqual([]);
  });

  it('is found by its exact name when the create kept nothing, and linking again changes nothing', async () => {
    const q = await designedQueue('UK-LNK01-Support');
    const e = exec((cmd) => (cmd === 'Get-CsCallQueue' ? [liveQueue('cq-sup', 'UK-LNK01-Support'), liveQueue('cq-sup-2', 'UK-LNK01-Support Overflow')] : []));
    expect(await linkCreatedVoiceApp(c.s, e, { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Support' })).toMatchObject({ linked: true, identity: 'cq-sup' });
    expect(e.asked).toEqual([['Get-CsCallQueue', { NameFilter: 'UK-LNK01-Support' }]]);
    // only the exact name was stored
    expect(await stored('call_queue', 'cq-sup-2')).toBeUndefined();

    // a re-run: the same answer, one stored object, one link
    expect(await linkCreatedVoiceApp(c.s, e, { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Support' })).toMatchObject({ linked: true, identity: 'cq-sup' });
    expect(await c.s.selectFrom('tenant_objects').select('id').where('object_type', '=', 'call_queue').where('object_key', '=', 'cq-sup').execute()).toHaveLength(1);
    expect(await linkVoiceAppRowToIdentity(c.s, 'call_queue', q.rowId, 'cq-sup')).toMatchObject({ identity: 'cq-sup' });
    expect(await rowOf(q.rowId)).toEqual({ teams_identity: 'cq-sup' });
  });

  it('when the read-back fails, keeps the Identity from the create so the next run does not create it again', async () => {
    const q = await designedQueue('UK-LNK01-Billing');
    const e = exec(() => {
      throw new Error('The remote server returned an error: (503) Server Unavailable.');
    }, { Identity: 'cq-bill', Name: 'UK-LNK01-Billing' });
    const link = await linkCreatedVoiceApp(c.s, e, { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Billing', fromVar: CREATED_VOICE_APP_VAR });
    expect(link).toMatchObject({ linked: false, identity: 'cq-bill' });
    expect(link.reason).toMatch(/could not be read back from Teams \(The remote server returned an error/);
    expect(link.reason).toMatch(/Its Teams id is kept, so it is not created again/);
    expect(await rowOf(q.rowId)).toEqual({ teams_identity: 'cq-bill' });
    // Site Data is not linked to something Voxshift has not stored
    expect(await appOf(q.appId)).toEqual({ tenant_object_id: null });

    // the next preview holds the row back instead of planning a second New-CsCallQueue
    const plan = await planFor(q.rowId);
    expect(plan?.calls).toEqual([]);
    expect(plan?.skipReasons?.join(' ')).toMatch(/was created in Teams by an earlier deployment, but Discovery has not read it yet/);

    // once Discovery has read it, the row deploys to it as normal
    await c.s.insertInto('tenant_objects').values({ object_type: 'call_queue', object_key: 'cq-bill', display_name: 'UK-LNK01-Billing', data: liveQueue('cq-bill', 'UK-LNK01-Billing') } as never).execute();
    const after = await planFor(q.rowId);
    expect(after?.skipReasons ?? []).toEqual([]);
    expect((after?.calls ?? []).map((x) => x.cmdlet)).not.toContain('New-CsCallQueue');
  });

  it('when nothing comes back and the create kept nothing, says to run Discovery', async () => {
    const q = await designedQueue('UK-LNK01-Quiet');
    const link = await linkCreatedVoiceApp(c.s, exec(() => []), { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Quiet' });
    expect(link).toMatchObject({ linked: false });
    expect(link.identity).toBeUndefined();
    expect(link.reason).toMatch(/Teams did not return it when it was read back, so it is not linked to its design yet. Run Discovery/);
    expect(await rowOf(q.rowId)).toEqual({ teams_identity: null });
  });

  it('with two in Teams of the same name, links neither and stores both, so the next preview creates no third', async () => {
    const q = await designedQueue('UK-LNK01-Twins');
    const e = exec((cmd) => (cmd === 'Get-CsCallQueue' ? [liveQueue('cq-twin-a', 'UK-LNK01-Twins'), liveQueue('cq-twin-b', 'uk-lnk01-twins')] : []));
    const link = await linkCreatedVoiceApp(c.s, e, { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Twins' });
    expect(link).toMatchObject({ linked: false });
    expect(link.reason).toMatch(/Teams has 2 call queues called "UK-LNK01-Twins", so it is not linked to one of them/);
    expect(await rowOf(q.rowId)).toEqual({ teams_identity: null });
    expect(await appOf(q.appId)).toEqual({ tenant_object_id: null });
    expect(await stored('call_queue', 'cq-twin-a')).toBeTruthy();
    expect(await stored('call_queue', 'cq-twin-b')).toBeTruthy();
    const plan = await planFor(q.rowId);
    expect(plan?.calls).toEqual([]);
    expect(plan?.skipReasons?.join(' ')).toMatch(/already exists in Teams/);
  });

  it('ignores a kept result that belongs to something else', async () => {
    const q = await designedQueue('UK-LNK01-Right');
    const e = exec((cmd, p) => (cmd === 'Get-CsCallQueue' && p.NameFilter ? [liveQueue('cq-right', 'UK-LNK01-Right')] : []), { Identity: 'cq-stale', Name: 'Some other queue' });
    expect(await linkCreatedVoiceApp(c.s, e, { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Right', fromVar: CREATED_VOICE_APP_VAR })).toMatchObject({ linked: true, identity: 'cq-right' });
  });
});

describe('an auto attendant the run just created', () => {
  it('is stored with its schedules and linked', async () => {
    const app = await c.s.insertInto('discovery_voice_apps').values({ site_id: siteId, name: 'AA-LNK01-Main', kind: 'auto_attendant' } as never).returning('id').executeTakeFirstOrThrow();
    const row = await c.s
      .insertInto('build_auto_attendants')
      .values({ site_id: siteId, discovery_voice_app_id: app.id, name: 'AA-LNK01-Main', language_id: 'en-GB', time_zone_id: 'GMT Standard Time', resource_accounts: JSON.stringify([]), config: {}, holiday_call_flows: JSON.stringify([]) } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    const aa: Rec = { Identity: 'aa-new-1', Name: 'AA-LNK01-Main', LanguageId: 'en-GB', TimeZoneId: 'GMT Standard Time', ApplicationInstances: [], CallHandlingAssociations: [{ Type: 0, ScheduleId: 'sch-lnk-1', CallFlowId: 'cf1' }], DefaultCallFlow: { Id: 'cf0', Greetings: [], Menu: { MenuOptions: [] } }, CallFlows: [] };
    const e = exec((cmd) => (cmd === 'Get-CsAutoAttendant' ? [aa] : cmd === 'Get-CsOnlineSchedule' ? [{ Id: 'sch-lnk-1', Name: 'After hours' }] : []), { Identity: 'aa-new-1', Name: 'AA-LNK01-Main' });
    expect(await linkCreatedVoiceApp(c.s, e, { kind: 'auto_attendant', rowId: row.id, name: 'AA-LNK01-Main', fromVar: CREATED_VOICE_APP_VAR })).toMatchObject({ linked: true, identity: 'aa-new-1', siteDataLinked: true });
    expect(e.asked).toEqual([['Get-CsAutoAttendant', { Identity: 'aa-new-1' }], ['Get-CsOnlineSchedule', { Id: 'sch-lnk-1' }]]);
    expect(await stored('schedule', 'sch-lnk-1')).toBeTruthy();
    expect(await c.s.selectFrom('build_auto_attendants').select('teams_identity').where('id', '=', row.id).executeTakeFirstOrThrow()).toEqual({ teams_identity: 'aa-new-1' });
    const plan = (await previewSiteChanges(c.s, { siteId, sheets: ['auto_attendants'], rowIds: [row.id] } as never)).find((r) => r.rowId === row.id);
    expect((plan?.calls ?? []).map((x) => x.cmdlet)).not.toContain('New-CsAutoAttendant');
  });
});

describe('the link rules', () => {
  it('never moves a Site Data voice app, or gives it an object another one already has', async () => {
    const a = await designedQueue('UK-LNK01-Owner');
    const b = await designedQueue('UK-LNK01-Other');
    const obj = (await c.s.insertInto('tenant_objects').values({ object_type: 'call_queue', object_key: 'cq-owned', display_name: 'UK-LNK01-Owner', data: liveQueue('cq-owned', 'UK-LNK01-Owner') } as never).returning('id').executeTakeFirstOrThrow()).id;
    expect(await linkSiteDataVoiceApp(c.s, a.appId, obj)).toBe(true);
    expect(await linkSiteDataVoiceApp(c.s, b.appId, obj)).toBe(false);
    expect(await appOf(b.appId)).toEqual({ tenant_object_id: null });
  });

  it('leaves a row alone that already deploys to a different Teams object', async () => {
    const q = await designedQueue('UK-LNK01-Moved');
    await c.s.updateTable('build_call_queues').set({ teams_identity: 'cq-original' }).where('id', '=', q.rowId).execute();
    await c.s.insertInto('tenant_objects').values({ object_type: 'call_queue', object_key: 'cq-original', display_name: 'UK-LNK01-Moved', data: liveQueue('cq-original', 'UK-LNK01-Moved') } as never).execute();
    const e = exec((cmd) => (cmd === 'Get-CsCallQueue' ? [liveQueue('cq-other', 'UK-LNK01-Moved')] : []), { Identity: 'cq-other', Name: 'UK-LNK01-Moved' });
    const link = await linkCreatedVoiceApp(c.s, e, { kind: 'call_queue', rowId: q.rowId, name: 'UK-LNK01-Moved', fromVar: CREATED_VOICE_APP_VAR });
    expect(link).toMatchObject({ linked: false, identity: 'cq-original' });
    expect(await rowOf(q.rowId)).toEqual({ teams_identity: 'cq-original' });
  });
});

describe("the run's re-check", () => {
  it('links a queue the run created but could not link at the time', async () => {
    const q = await designedQueue('UK-LNK01-Later');
    const dep = await c.s.insertInto('deployments').values({ connection_id: connectionId, mode: 'execute', status: 'completed', scope: JSON.stringify({ siteId }), summary: JSON.stringify({ applied: 1 }), created_by: engineer.id, finished_at: new Date().toISOString() } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.insertInto('deployment_changes').values({ deployment_id: dep.id, seq: 1, correlation_id: `${dep.id}:1`, operator_user_id: engineer.id, object_type: 'call_queue', object_id: q.rowId, cmdlet: 'New-CsCallQueue', parameters: JSON.stringify({}), before: JSON.stringify({}), after: JSON.stringify({}), result: 'applied' } as never).execute();
    const v = (await verifyDeployment(c.s, exec((cmd) => (cmd === 'Get-CsCallQueue' ? [liveQueue('cq-later', 'UK-LNK01-Later')] : [])), { deploymentId: dep.id, siteId, connectionId, operatorUserId: engineer.id })) as DeploymentVerification & Rec;
    expect(v.status).toBe('verified');
    const obj = await stored('call_queue', 'cq-later');
    expect(await rowOf(q.rowId)).toEqual({ teams_identity: 'cq-later' });
    expect(await appOf(q.appId)).toEqual({ tenant_object_id: obj!.id });
  });
});

describe('resource accounts the run dealt with', () => {
  async function account(upn: string) {
    const dc = await c.s.insertInto('discovery_resource_accounts').values({ site_id: siteId, name: upn, kind: 'call_queue', upn } as never).returning('id').executeTakeFirstOrThrow();
    const row = await c.s.insertInto('build_resource_accounts').values({ site_id: siteId, discovery_resource_account_id: dc.id, upn, display_name: upn, kind: 'call_queue', status: {} } as never).returning('id').executeTakeFirstOrThrow();
    return { dcId: dc.id, rowId: row.id };
  }
  const ra = (oid: string, upn: string): Rec => ({ ObjectId: oid, UserPrincipalName: upn, DisplayName: upn, ApplicationId: '11cd3e2e-fccb-42ad-ad00-878b93575e07' });
  const recordOf = (id: string) => c.s.selectFrom('discovery_resource_accounts').select('tenant_object_id').where('id', '=', id).executeTakeFirstOrThrow();

  it('links one Discovery already has, reads back one the run changed, and leaves a shared UPN alone', async () => {
    const known = await account('ra-known@contoso.test');
    const knownObj = (await c.s.insertInto('tenant_objects').values({ object_type: 'resource_account', object_key: 'ra-oid-1', display_name: 'known', data: ra('ra-oid-1', 'ra-known@contoso.test') } as never).returning('id').executeTakeFirstOrThrow()).id;
    const fresh = await account('ra-fresh@contoso.test');
    const twice = await account('ra-twice@contoso.test');
    for (const k of ['ra-oid-3', 'ra-oid-4']) await c.s.insertInto('tenant_objects').values({ object_type: 'resource_account', object_key: k, display_name: 'twice', data: ra(k, 'ra-twice@contoso.test') } as never).execute();
    const e = exec((cmd, p) => (cmd === 'Get-CsOnlineApplicationInstance' && p.Identity === 'ra-fresh@contoso.test' ? [ra('ra-oid-2', 'ra-fresh@contoso.test')] : []));

    const res = await linkResourceAccountsAfterRun(c.s, e, [
      { id: known.rowId, upn: 'ra-known@contoso.test', changed: false },
      { id: fresh.rowId, upn: 'ra-fresh@contoso.test', changed: true },
      { id: twice.rowId, upn: 'ra-twice@contoso.test', changed: true },
    ]);
    expect(Object.fromEntries([...res].map(([id, v]) => [id === known.rowId ? 'known' : id === fresh.rowId ? 'fresh' : 'twice', v]))).toEqual({ known: 'linked', fresh: 'linked', twice: 'several' });
    expect(e.asked).toEqual([['Get-CsOnlineApplicationInstance', { Identity: 'ra-fresh@contoso.test' }]]);
    expect(await recordOf(known.dcId)).toEqual({ tenant_object_id: knownObj });
    expect((await recordOf(fresh.dcId)).tenant_object_id).toBe((await stored('resource_account', 'ra-oid-2'))!.id);
    expect(await recordOf(twice.dcId)).toEqual({ tenant_object_id: null });

    // again: nothing more to do
    const again = await linkResourceAccountsAfterRun(c.s, e, [{ id: known.rowId, upn: 'ra-known@contoso.test', changed: true }]);
    expect(again.get(known.rowId)).toBe('already_linked');
  });
});

import { describe, expect, it } from 'vitest';
import { buildAutoAttendantFlowGraphFromLive, buildCallQueueFlowGraphFromLive, type DesignAutoAttendantInput } from './call-flow-graph';
import { buildLiveCallFlowGraph, designLiveVoiceAppIds, DISCOVERY_LOOKUP_MAX_IDS, liveObjectIdsIn, tenantDiscoveryLookupSchema, type LiveCallFlowSources } from './discovery-lookup';

const AA = '11111111-1111-4111-8111-111111111111';
const AA2 = '22222222-2222-4222-8222-222222222222';
const CQ = '33333333-3333-4333-8333-333333333333';
const RA = '44444444-4444-4444-8444-444444444444';
const USER = '55555555-5555-4555-8555-555555555555';
const MISSING = '66666666-6666-4666-8666-666666666666';
const SCHEDULE = '77777777-7777-4777-8777-777777777777';

describe('liveObjectIdsIn', () => {
  it('collects every object id in the settings, lower case and once each, and nothing else', () => {
    const data = {
      Identity: AA.toUpperCase(),
      ApplicationInstances: [RA],
      Name: 'Main line',
      DefaultCallFlow: { Id: 'cf-1', Menu: { MenuOptions: [{ CallTarget: { Id: USER, Type: 0 } }, { CallTarget: { Id: 'tel:+442079460001', Type: 4 } }, { CallTarget: { Id: ` ${USER} `, Type: 0 } }] } },
      CallHandlingAssociations: [{ ScheduleId: SCHEDULE }],
      Count: 3,
      Empty: null,
    };
    expect(liveObjectIdsIn(data).sort()).toEqual([AA, RA, USER, SCHEDULE].sort());
    expect(liveObjectIdsIn(null)).toEqual([]);
    expect(liveObjectIdsIn('not an id')).toEqual([]);
  });
});

describe('tenantDiscoveryLookupSchema', () => {
  it('takes up to 500 ids, or a voice app to start from', () => {
    expect(tenantDiscoveryLookupSchema.parse({ ids: [USER] })).toEqual({ ids: [USER], follow: false });
    expect(tenantDiscoveryLookupSchema.parse({ from: AA, follow: true })).toEqual({ ids: [], from: AA, follow: true });
    expect(tenantDiscoveryLookupSchema.safeParse({ ids: Array.from({ length: DISCOVERY_LOOKUP_MAX_IDS }, () => USER) }).success).toBe(true);
    expect(tenantDiscoveryLookupSchema.safeParse({ ids: Array.from({ length: DISCOVERY_LOOKUP_MAX_IDS + 1 }, () => USER) }).success).toBe(false);
    expect(tenantDiscoveryLookupSchema.safeParse({}).success).toBe(false);
    expect(tenantDiscoveryLookupSchema.safeParse({ ids: [''] }).success).toBe(false);
    expect(tenantDiscoveryLookupSchema.safeParse({ ids: [USER], more: true }).success).toBe(false);
  });
});

/** The Call flow dialog's own code before the lookup (apps/web/src/pages/discovery/tables.tsx), fed every list as it was. */
function dialogGraphBefore(type: 'auto_attendant' | 'call_queue', row: { object_key: string; display_name: string | null; data: Record<string, unknown> }, all: LiveCallFlowSources, groupNames: Record<string, string>) {
  const usersByEntraId = new Map([...all.users.filter((u) => u.entra_id).map((u) => [u.entra_id!.toLowerCase(), u.upn] as [string, string]), ...Object.entries(groupNames)]);
  const resourceAccountsByObjectId = new Map(
    all.resourceAccounts.map((o) => [
      o.object_key.toLowerCase(),
      {
        name: o.display_name ?? null,
        upn: typeof o.data.UserPrincipalName === 'string' ? o.data.UserPrincipalName : null,
        number: typeof o.data.PhoneNumber === 'string' && o.data.PhoneNumber ? o.data.PhoneNumber : null,
      },
    ]),
  );
  if (type === 'call_queue') {
    const siblings = {
      autoAttendants: all.autoAttendants.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
      callQueues: all.callQueues.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
    };
    return buildCallQueueFlowGraphFromLive({ name: row.display_name ?? row.object_key, data: row.data }, usersByEntraId, siblings);
  }
  return buildAutoAttendantFlowGraphFromLive(
    { name: row.display_name ?? row.object_key, data: row.data },
    all.autoAttendants.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
    all.callQueues.map((o) => ({ name: o.display_name ?? o.object_key, data: o.data })),
    all.schedules.map((o) => ({ key: o.object_key, data: o.data })),
    usersByEntraId,
    resourceAccountsByObjectId,
  );
}

describe('buildLiveCallFlowGraph', () => {
  const target = (Id: string, Type: number) => ({ Id, Type });
  const option = (DtmfResponse: number, CallTarget: unknown) => ({ DtmfResponse, Action: 2, CallTarget });
  const aa = {
    object_key: AA,
    display_name: 'Main line',
    data: {
      Identity: AA,
      ApplicationInstances: [RA],
      DefaultCallFlow: { Id: 'cf', Greetings: [], Menu: { MenuOptions: [option(1, target(AA2, 1)), option(2, target(CQ, 2)), option(3, target(USER, 0)), option(4, target(MISSING, 0))] } },
      CallFlows: [{ Id: 'cf-after', Greetings: [], Menu: { MenuOptions: [] } }],
      CallHandlingAssociations: [{ Type: 0, ScheduleId: SCHEDULE, CallFlowId: 'cf-after' }],
    },
  };
  const aa2 = { object_key: AA2, display_name: 'Sales', data: { Identity: AA2, DefaultCallFlow: { Id: 'cf2', Greetings: [], Menu: { MenuOptions: [option(100, target(USER, 0))] } } } };
  const cq = { object_key: CQ, display_name: null, data: { Identity: CQ, Agents: [{ ObjectId: USER }, { ObjectId: MISSING }], DistributionLists: ['88888888-8888-4888-8888-888888888888'], OverflowAction: 1, OverflowActionTarget: target(RA, 2) } };
  const other = { object_key: '99999999-9999-4999-8999-999999999999', display_name: 'Unrelated', data: { Identity: '99999999-9999-4999-8999-999999999999' } };
  const all: LiveCallFlowSources = {
    autoAttendants: [aa, aa2, other],
    callQueues: [cq],
    schedules: [{ object_key: SCHEDULE, data: { WeeklyRecurrentSchedule: { ComplementEnabled: true, MondayHours: [{ Start: { Hours: 9, Minutes: 0 }, End: { Hours: 17, Minutes: 0 } }] } } }],
    resourceAccounts: [{ object_key: RA, display_name: 'Main RA', data: { PhoneNumber: 'tel:+442079460000' } }],
    users: [
      { entra_id: USER, upn: 'alex@contoso.test' },
      { entra_id: null, upn: 'no-id@contoso.test' },
    ],
  };
  const groupNames = { '88888888-8888-4888-8888-888888888888': 'Support team' };

  it('draws what the dialog drew before, from every list', () => {
    expect(buildLiveCallFlowGraph('auto_attendant', aa, all)).toEqual(dialogGraphBefore('auto_attendant', aa, all, {}));
    expect(buildLiveCallFlowGraph('call_queue', cq, all, groupNames)).toEqual(dialogGraphBefore('call_queue', cq, all, groupNames));
  });

  it('draws the same from just the objects the flow names', () => {
    const named = { ...all, autoAttendants: [aa, aa2] };
    expect(buildLiveCallFlowGraph('auto_attendant', aa, named)).toEqual(dialogGraphBefore('auto_attendant', aa, all, {}));
    expect(buildLiveCallFlowGraph('call_queue', cq, named, groupNames)).toEqual(dialogGraphBefore('call_queue', cq, all, groupNames));
  });

  it('names what it has and shows the rest by a short id, as before', () => {
    const g = buildLiveCallFlowGraph('call_queue', cq, all, groupNames);
    const queue = g.nodes.find((n) => n.id === `cq:${CQ}`)!;
    expect(queue.label).toBe(CQ); // no name: its key, as before
    expect(queue.agents).toEqual(['alex@contoso.test', 'User (66666666…)']);
    expect(queue.agentGroups).toEqual([{ name: 'Support team' }]);
    expect(g.nodes.find((n) => n.id === `aa:${AA}`)?.label).toBe('Main line'); // the overflow goes to the main line through its resource account
  });
});

describe('designLiveVoiceAppIds', () => {
  type Target = NonNullable<DesignAutoAttendantInput['operator']>;
  const flowTo = (...targets: Target[]) => ({ greetings: [], menu: { options: targets.map((target, i) => ({ dtmf: `Tone${i}` as 'Tone1', action: 'TransferCallToTarget' as const, target })) } });
  const aa = (buildId: string, over: Partial<DesignAutoAttendantInput> = {}): DesignAutoAttendantInput => ({
    buildId,
    name: buildId,
    operator: null,
    voiceResponseEnabled: false,
    defaultCallFlow: null,
    afterHoursCallFlow: null,
    holidayCallFlows: [],
    ...over,
  });

  it('finds them in every menu and the operator, and in the site attendants it leads to, going round a loop once', () => {
    const main = aa('main', {
      operator: { kind: 'call_queue', liveId: CQ },
      defaultCallFlow: flowTo({ kind: 'auto_attendant', buildId: 'next' }, { kind: 'user', upn: 'alex@contoso.test' }, { kind: 'call_queue', buildId: 'site-queue' }),
      holidayCallFlows: [{ name: 'Closed', callFlow: flowTo({ kind: 'auto_attendant', liveId: AA.toUpperCase() }) } as DesignAutoAttendantInput['holidayCallFlows'][number]],
    });
    const next = aa('next', { afterHoursCallFlow: flowTo({ kind: 'auto_attendant', liveId: AA2 }, { kind: 'auto_attendant', buildId: 'main' }, { kind: 'auto_attendant', liveId: AA }) });
    const elsewhere = aa('elsewhere', { defaultCallFlow: flowTo({ kind: 'call_queue', liveId: MISSING }) }); // on the site, but not reached
    expect(designLiveVoiceAppIds(main, [main, next, elsewhere]).sort()).toEqual([AA, AA2, CQ].sort());
  });

  it('finds none when everything is on the site, and a site voice app wins over a Teams id', () => {
    const main = aa('main', { defaultCallFlow: flowTo({ kind: 'call_queue', buildId: 'site-queue', liveId: CQ }, { kind: 'auto_attendant', buildId: 'gone' }) });
    expect(designLiveVoiceAppIds(main, [main])).toEqual([]);
  });

  it('never asks for more than one lookup takes', () => {
    const many = Array.from({ length: DISCOVERY_LOOKUP_MAX_IDS + 5 }, (_, i): Target => ({ kind: 'call_queue', liveId: `88888888-8888-4888-8888-${String(i).padStart(12, '0')}` }));
    expect(designLiveVoiceAppIds(aa('main', { defaultCallFlow: flowTo(...many) }), [])).toHaveLength(DISCOVERY_LOOKUP_MAX_IDS);
  });
});

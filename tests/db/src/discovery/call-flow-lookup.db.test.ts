// Names for a call flow: Discovery's Call flow dialog reads only what the diagram names (POST .../tenant-discovery/lookup), not every
// page of every list, and draws exactly the same diagram as before.
import 'reflect-metadata';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildAutoAttendantFlowGraphFromDesign,
  buildLiveCallFlowGraph,
  designLiveVoiceAppIds,
  liveVoiceAppsFrom,
  tenantDiscoveryLookupSchema,
  type DesignAutoAttendantInput,
  type LiveCallFlowSources,
  type TenantDiscoveryLookupInput,
} from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { ZodBody } from '../../../../apps/api/src/common/zod.pipe';
import { REQUIRE_PERMISSION } from '../../../../apps/api/src/rbac/require-permission.decorator';
import { TenantDiscoveryController } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.controller';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { seedCustomer, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let other: TestCustomer;
let svc: TenantDiscoveryService;

/** Placeholder object ids: a letter for what it is, a number for which one. */
const id = (kind: string, n: number) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const AA_MAIN = id('a', 1);
const AA_SALES = id('a', 2);
const AA_OVERFLOW = id('a', 3);
const AA_GONE = id('a', 9); // a target that is not in Discovery
const CQ_SUPPORT = id('c', 1);
const CQ_SALES = id('c', 2);
const RA_MAIN = id('b', 1);
const RA_SUPPORT = id('b', 2);
const RA_OVERFLOW = id('b', 3);
const SCH_HOURS = id('d', 1);
const SCH_HOLIDAY = id('d', 2);
const U_ALEX = id('e', 1);
const U_SAM = id('e', 2); // disabled, still named
const U_KIM = id('e', 3);
const U_GONE = id('e', 9); // a person who is not in Discovery
const GROUP = id('f', 1);

const target = (Id: string, Type: number) => ({ Id, Type });
const option = (DtmfResponse: number, CallTarget: unknown, Action = 2) => ({ DtmfResponse, Action, CallTarget });
const flow = (Id: string, options: unknown[]) => ({ Id, Name: Id, Greetings: [], Menu: { MenuOptions: options } });
const hours = { Hours: 9, Minutes: 0 };

const objects: { object_type: string; object_key: string; display_name: string | null; data: Record<string, unknown>; removed?: boolean }[] = [
  {
    object_type: 'auto_attendant',
    object_key: AA_MAIN,
    display_name: 'Main line',
    data: {
      Identity: AA_MAIN,
      TimeZoneId: 'GMT Standard Time',
      ApplicationInstances: [RA_MAIN],
      Operator: target(U_SAM, 0),
      VoiceResponseEnabled: true,
      DefaultCallFlow: flow('cf-default', [
        option(1, target(AA_SALES, 1)),
        option(2, target(RA_SUPPORT, 3)), // through the queue's resource account
        option(3, target(U_ALEX, 0)),
        option(4, target(U_GONE, 0)),
        option(5, target('tel:+442079460001', 4)),
        option(6, target(GROUP, 5)),
        option(7, target(AA_GONE, 1)),
        option(0, null, 0),
      ]),
      CallFlows: [flow('cf-after', [option(100, null, 1)]), flow('cf-holiday', [option(100, target(U_KIM, 0))])],
      CallHandlingAssociations: [
        { Type: 1, ScheduleId: SCH_HOLIDAY, CallFlowId: 'cf-holiday' },
        { Type: 0, ScheduleId: SCH_HOURS, CallFlowId: 'cf-after' },
      ],
    },
  },
  {
    object_type: 'auto_attendant',
    object_key: AA_SALES,
    display_name: 'Sales',
    data: { Identity: AA_SALES, ApplicationInstances: [], DefaultCallFlow: flow('cf-sales', [option(100, target(CQ_SALES, 2))]) },
  },
  {
    object_type: 'auto_attendant',
    object_key: AA_OVERFLOW,
    display_name: 'Overflow line',
    data: { Identity: AA_OVERFLOW, ApplicationInstances: [RA_OVERFLOW], DefaultCallFlow: flow('cf-overflow', [option(100, null, 1)]) },
  },
  {
    object_type: 'call_queue',
    object_key: CQ_SUPPORT,
    display_name: 'Support',
    data: {
      Identity: CQ_SUPPORT,
      ApplicationInstances: [RA_SUPPORT],
      RoutingMethod: 'Attendant',
      Agents: [{ ObjectId: U_ALEX }, { ObjectId: U_GONE }],
      OverflowAction: 1, // Forward
      OverflowActionTarget: target(RA_OVERFLOW, 2), // a voice app, by its resource account
      TimeoutAction: 2, // Voicemail
      TimeoutActionTarget: target(U_KIM, 1),
    },
  },
  {
    object_type: 'call_queue',
    object_key: CQ_SALES,
    display_name: 'Sales queue',
    data: { Identity: CQ_SALES, Agents: [{ ObjectId: U_KIM }], DistributionLists: [GROUP], NoAgentAction: 2, NoAgentActionTarget: target(AA_MAIN, 2) },
  },
  { object_type: 'resource_account', object_key: RA_MAIN, display_name: 'Main line RA', data: { UserPrincipalName: 'ra-main@contoso.test', PhoneNumber: 'tel:+442079460000' } },
  { object_type: 'resource_account', object_key: RA_SUPPORT, display_name: 'Support RA', data: { UserPrincipalName: 'ra-support@contoso.test' } },
  { object_type: 'resource_account', object_key: RA_OVERFLOW, display_name: 'Overflow RA', data: { UserPrincipalName: 'ra-overflow@contoso.test' } },
  {
    object_type: 'schedule',
    object_key: SCH_HOURS,
    display_name: 'Office hours',
    data: { Name: 'Office hours', WeeklyRecurrentSchedule: { ComplementEnabled: true, MondayHours: [{ Start: hours, End: { Hours: 17, Minutes: 0 } }] } },
  },
  { object_type: 'schedule', object_key: SCH_HOLIDAY, display_name: 'Bank holidays', data: { Name: 'Bank holidays', FixedSchedule: { DateTimeRanges: [] } } },
  // Things no call flow here names: they must not come back.
  ...Array.from({ length: 5 }, (_, i) => ({
    object_type: 'auto_attendant',
    object_key: id('a', 100 + i),
    display_name: `Other attendant ${i}`,
    data: { Identity: id('a', 100 + i), ApplicationInstances: [id('b', 100 + i)], DefaultCallFlow: flow(`cf-o${i}`, [option(100, target(id('e', 100 + i), 0))]) },
  })),
  { object_type: 'call_queue', object_key: id('c', 100), display_name: 'Other queue', data: { Identity: id('c', 100), Agents: [{ ObjectId: id('e', 100) }] } },
  { object_type: 'schedule', object_key: id('d', 100), display_name: 'Other hours', data: { Name: 'Other hours' } },
  { object_type: 'resource_account', object_key: id('b', 100), display_name: 'Other RA', data: { UserPrincipalName: 'ra-other@contoso.test' } },
  // A removed copy of an attendant the flow names is left out, as the lists leave it out.
  { object_type: 'auto_attendant', object_key: id('a', 200), display_name: 'Old sales', data: { Identity: id('a', 200), ApplicationInstances: [RA_SUPPORT] }, removed: true },
];

const people: { entra: string; upn: string; enabled: boolean }[] = [
  { entra: U_ALEX, upn: 'alex@contoso.test', enabled: true },
  { entra: U_SAM, upn: 'sam@contoso.test', enabled: false },
  { entra: U_KIM.toUpperCase(), upn: 'kim@contoso.test', enabled: true }, // stored in upper case: matched all the same
  ...Array.from({ length: 30 }, (_, i) => ({ entra: id('e', 100 + i), upn: `person${i}@contoso.test`, enabled: true })),
];

async function seed(cust: TestCustomer) {
  for (const o of objects) {
    await cust.s
      .insertInto('tenant_objects')
      .values({ object_type: o.object_type, object_key: o.object_key, display_name: o.display_name, data: JSON.stringify(o.data), removed_at: o.removed ? new Date() : null } as never)
      .execute();
  }
  for (const p of people) {
    const obj = await cust.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: p.entra, display_name: p.upn, data: '{}' } as never).returning('id').executeTakeFirstOrThrow();
    await cust.s.insertInto('tenant_users').values({ object_id: obj.id, upn: p.upn, entra_id: p.entra, display_name: p.upn, account_enabled: p.enabled } as never).execute();
  }
}

async function rowOf(cust: TestCustomer, key: string) {
  return cust.s.selectFrom('tenant_objects').select(['id', 'object_key', 'display_name', 'data']).where('object_key', '=', key).executeTakeFirstOrThrow() as Promise<{
    id: string;
    object_key: string;
    display_name: string | null;
    data: Record<string, unknown>;
  }>;
}

/** What the dialog read before: every live object of each type and every live user, as the lists' every page gave them. */
async function everything(cust: TestCustomer): Promise<LiveCallFlowSources> {
  const ofType = (type: string) =>
    cust.s.selectFrom('tenant_objects').select(['object_key', 'display_name', 'data']).where('object_type', '=', type).where('removed_at', 'is', null).execute() as Promise<
      { object_key: string; display_name: string | null; data: Record<string, unknown> }[]
    >;
  return {
    autoAttendants: await ofType('auto_attendant'),
    callQueues: await ofType('call_queue'),
    schedules: await ofType('schedule'),
    resourceAccounts: await ofType('resource_account'),
    users: await cust.s.selectFrom('tenant_users').select(['entra_id', 'upn']).where('removed_at', 'is', null).execute(),
  };
}

const parse = (body: TenantDiscoveryLookupInput) => new ZodBody(tenantDiscoveryLookupSchema).transform(body);
const keys = (rows: { object_key: string }[]) => rows.map((r) => r.object_key).sort();

beforeAll(async () => {
  c = await seedCustomer(handle);
  other = await seedCustomer(handle, { name: 'Fabrikam' });
  svc = new TenantDiscoveryService(handle.db, unused('queue'), new AuditService(handle.db), unused('deployments'), unused('dataCollection'), unused('telephony'));
  await seed(c);
  // The other customer has its own copy of the same people: only one customer's are ever returned.
  const obj = await other.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: id('e', 500), display_name: 'x', data: '{}' } as never).returning('id').executeTakeFirstOrThrow();
  await other.s.insertInto('tenant_users').values({ object_id: obj.id, upn: 'someone@fabrikam.test', entra_id: id('e', 500), account_enabled: true } as never).execute();
});

describe('POST /tenant-discovery/lookup', () => {
  it('finds each id as whatever it is, and leaves out what it cannot find', async () => {
    const res = await svc.lookup(c.t, parse({ ids: [U_ALEX, U_SAM, U_KIM, U_GONE, AA_SALES, CQ_SUPPORT, SCH_HOURS, RA_MAIN, 'not-an-id'] }));
    expect(res.users.map((u) => u.upn).sort()).toEqual(['alex@contoso.test', 'kim@contoso.test', 'sam@contoso.test']);
    expect(res.users.find((u) => u.upn === 'sam@contoso.test')!.account_enabled).toBe(false);
    // The main line comes back too: the resource account asked for is one of its own.
    expect(keys(res.autoAttendants)).toEqual([AA_MAIN, AA_SALES].sort());
    expect(keys(res.callQueues)).toEqual([CQ_SUPPORT]);
    expect(keys(res.schedules)).toEqual([SCH_HOURS]);
    expect(keys(res.resourceAccounts)).toEqual([RA_MAIN]);
    expect(res.truncated).toBe(false);
  });

  it('finds a voice app through one of its resource accounts, and not a removed one', async () => {
    const res = await svc.lookup(c.t, parse({ ids: [RA_SUPPORT.toUpperCase()] }));
    expect(keys(res.callQueues)).toEqual([CQ_SUPPORT]);
    expect(res.autoAttendants).toEqual([]); // 'Old sales' also lists it, but it was removed
    expect(keys(res.resourceAccounts)).toEqual([RA_SUPPORT]);
  });

  it('answers nothing for ids it does not know', async () => {
    const res = await svc.lookup(c.t, parse({ ids: [U_GONE, AA_GONE] }));
    expect(res).toEqual({ autoAttendants: [], callQueues: [], schedules: [], resourceAccounts: [], users: [], truncated: false });
  });

  it("never returns another customer's objects", async () => {
    expect((await svc.lookup(c.t, parse({ ids: [id('e', 500)] }))).users).toEqual([]);
    expect((await svc.lookup(other.t, parse({ ids: [U_ALEX, AA_MAIN] }))).users).toEqual([]);
    expect((await svc.lookup(other.t, parse({ ids: [U_ALEX, AA_MAIN] }))).autoAttendants).toEqual([]);
    const main = await rowOf(c, AA_MAIN);
    await expect(svc.lookup(other.t, parse({ from: main.id }))).rejects.toThrow('not in Discovery');
  });

  it('from a queue: the people and voice apps in its own settings, no further', async () => {
    const support = await rowOf(c, CQ_SUPPORT);
    const res = await svc.lookup(c.t, parse({ from: support.id }));
    expect(keys(res.callQueues)).toEqual([CQ_SUPPORT]);
    expect(keys(res.autoAttendants)).toEqual([AA_OVERFLOW]);
    expect(res.users.map((u) => u.upn).sort()).toEqual(['alex@contoso.test', 'kim@contoso.test']);
  });

  it('from an attendant, following: every voice app its menus lead to and everything they name, and nothing else', async () => {
    const main = await rowOf(c, AA_MAIN);
    const res = await svc.lookup(c.t, parse({ from: main.id, follow: true }));
    expect(keys(res.autoAttendants)).toEqual([AA_MAIN, AA_SALES, AA_OVERFLOW].sort());
    expect(keys(res.callQueues)).toEqual([CQ_SUPPORT, CQ_SALES].sort());
    expect(keys(res.schedules)).toEqual([SCH_HOURS, SCH_HOLIDAY].sort());
    expect(keys(res.resourceAccounts)).toEqual([RA_MAIN, RA_SUPPORT, RA_OVERFLOW].sort());
    expect(res.users.map((u) => u.upn).sort()).toEqual(['alex@contoso.test', 'kim@contoso.test', 'sam@contoso.test']);
    expect(res.truncated).toBe(false);
  });

  it('draws the same diagram from the lookup as from every list', async () => {
    const all = await everything(c);
    for (const [key, type, follow] of [
      [AA_MAIN, 'auto_attendant', true],
      [AA_SALES, 'auto_attendant', true],
      [CQ_SUPPORT, 'call_queue', false],
      [CQ_SALES, 'call_queue', false],
    ] as const) {
      const row = await rowOf(c, key);
      const found = await svc.lookup(c.t, parse({ from: row.id, follow }));
      expect(buildLiveCallFlowGraph(type, row, found), key).toEqual(buildLiveCallFlowGraph(type, row, all));
    }
  });

  it("draws the same Design & Build diagram from the lookup as from every list, for voice apps outside the site", async () => {
    const flowTo = (...targets: NonNullable<DesignAutoAttendantInput['operator']>[]) => ({
      greetings: [],
      menu: { options: targets.map((t, i) => ({ dtmf: `Tone${i + 1}` as 'Tone1', action: 'TransferCallToTarget' as const, target: t })) },
    });
    const design = (buildId: string, over: Partial<DesignAutoAttendantInput>): DesignAutoAttendantInput => ({
      buildId, name: buildId, operator: null, voiceResponseEnabled: false, defaultCallFlow: null, afterHoursCallFlow: null, holidayCallFlows: [], ...over,
    });
    const second = design('second', { defaultCallFlow: flowTo({ kind: 'auto_attendant', liveId: AA_MAIN.toUpperCase() }) });
    const front = design('front', {
      operator: { kind: 'call_queue', liveId: CQ_SALES },
      defaultCallFlow: flowTo({ kind: 'auto_attendant', buildId: 'second' }, { kind: 'call_queue', liveId: CQ_SUPPORT }, { kind: 'auto_attendant', liveId: AA_GONE }),
    });
    const site = [front, second];
    const ids = designLiveVoiceAppIds(front, site);
    expect([...ids].sort()).toEqual([AA_MAIN, AA_GONE, CQ_SALES, CQ_SUPPORT].sort());
    const found = await svc.lookup(c.t, parse({ ids, follow: true }));
    const g = buildAutoAttendantFlowGraphFromDesign(front, site, [], liveVoiceAppsFrom(found));
    expect(g).toEqual(buildAutoAttendantFlowGraphFromDesign(front, site, [], liveVoiceAppsFrom(await everything(c))));
    const label = (nodeId: string) => g.nodes.find((n) => n.id === nodeId)?.label;
    expect(label(`aa:${AA_MAIN}`)).toBe('Main line');
    expect(label(`cq:${CQ_SUPPORT}`)).toBe('Support');
    expect(label(`user:${U_ALEX}`)).toBe('alex@contoso.test');
    expect(label(`aa:${AA_GONE}`)).toBe('Voice app in Teams (a0000000…)');
    expect(found.autoAttendants.some((o) => o.display_name?.startsWith('Other'))).toBe(false);
  });

  it('names what it found, and shows the rest the way it always has', async () => {
    const row = await rowOf(c, AA_MAIN);
    const g = buildLiveCallFlowGraph('auto_attendant', row, await svc.lookup(c.t, parse({ from: row.id, follow: true })));
    const label = (nodeId: string) => g.nodes.find((n) => n.id === nodeId)?.label;
    expect(label(`aa:${AA_SALES}`)).toBe('Sales');
    expect(label(`cq:${CQ_SUPPORT}`)).toBe('Support');
    expect(label(`cq:${CQ_SALES}`)).toBe('Sales queue');
    expect(label(`aa:${AA_OVERFLOW}`)).toBe('Overflow line');
    expect(label(`user:${U_ALEX}`)).toBe('alex@contoso.test');
    expect(label(`user:${U_SAM}`)).toBe('sam@contoso.test'); // the operator, a disabled account
    expect(label(`user:${U_KIM}`)).toBe('kim@contoso.test');
    expect(label(`user:${U_GONE}`)).toBe('User (e0000000…)');
    expect(label('ext:tel:+442079460001')).toBe('+442079460001');
    expect(g.nodes.find((n) => n.id === `group:${GROUP}`)?.sublabel).toBe(GROUP);
    expect(g.nodes.some((n) => n.id.includes(AA_GONE))).toBe(false); // an unknown voice app draws nothing, as before
    expect(g.nodes.find((n) => n.id === `aa:${AA_MAIN}`)!.details).toEqual(['Resource account: Main line RA', 'Number: +442079460000']);
    expect(g.nodes.find((n) => n.id === `cq:${CQ_SUPPORT}`)!.agents).toEqual(['alex@contoso.test', 'User (e0000000…)']);
  });

  it('refuses more than 500 ids, an empty request and unknown fields (400)', () => {
    const many = Array.from({ length: 501 }, (_, i) => id('e', 1000 + i));
    expect(() => parse({ ids: many })).toThrow('Validation failed');
    expect(() => parse({ ids: many.slice(0, 500) })).not.toThrow();
    expect(() => parse({})).toThrow('Validation failed');
    expect(() => parse({ ids: [U_ALEX], extra: 1 } as never)).toThrow('Validation failed');
    expect(() => parse({ from: 'not-a-guid' })).toThrow('Validation failed');
  });

  it('needs tenantdiscovery:read, like the other Discovery routes', () => {
    expect(Reflect.getMetadata(REQUIRE_PERMISSION, TenantDiscoveryController.prototype.lookup)).toEqual(['tenantdiscovery:read']);
  });
});

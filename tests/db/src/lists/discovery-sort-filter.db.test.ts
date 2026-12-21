// Server-side sorting and column filters on the Discovery lists (apps/api/src/modules/tenant-discovery/discovery-lists.ts through
// common/list-query.ts): the order holds across pages, filters and the count agree, the list's own toggles still work with them,
// anything the list doesn't offer is refused, and the column values feed the filters' tick lists.
import { BadRequestException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { tenantColumnValuesQuerySchema, tenantGroupsQuerySchema, tenantObjectsQuerySchema, tenantPolicyColumnKey } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { TenantDiscoveryService } from '../../../../apps/api/src/modules/tenant-discovery/tenant-discovery.service';
import { seedCustomer, seedNumbers, seedSite, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let svc: TenantDiscoveryService;
let runId: string;

type Row = Record<string, unknown> & { id: string };

/** Every page of a list, read `limit` at a time, as the web would page through it. */
async function allPages(read: (page: number) => Promise<{ items: unknown[]; total: number }>) {
  const out: Row[] = [];
  let total = 0;
  for (let page = 1; page < 100; page++) {
    const r = await read(page);
    total = r.total;
    out.push(...(r.items as Row[]));
    if (r.items.length === 0 || out.length >= r.total) break;
  }
  return { rows: out, total };
}
const oq = (raw: Record<string, unknown>) => tenantObjectsQuerySchema.parse(raw);
const vq = (raw: Record<string, unknown>) => tenantColumnValuesQuerySchema.parse(raw);
const users = (raw: Record<string, unknown>) => allPages((page) => svc.listUsers(c.t, oq({ includeDisabled: 'true', ...raw, page: String(page), limit: '2' })));
const upns = (r: { rows: Row[] }) => r.rows.map((x) => x.upn);
const CALLING = tenantPolicyColumnKey('TeamsCallingPolicy');

// [upn, name, account type, enabled, EV, number, features, calling policy, department, usage location]
type Seed = [string, string | null, string, boolean | null, boolean, string | null, string[], string | null, string | null, string | null];
const USERS: Seed[] = [
  ['ada@contoso.test', 'Ada Example', 'User', true, true, 'tel:+442079460001', ['PhoneSystem', 'Teams'], 'AllowCalling', 'Finance', 'GB'],
  ['ben@contoso.test', 'Ben Example', 'User', true, true, 'tel:+442079460002;ext=2', ['PhoneSystem'], null, 'Sales', 'GB'],
  ['cat@contoso.test', 'Cat Example', 'User', false, true, 'tel:+441619460001', ['PhoneSystem', 'CallingPlan'], 'AllowCalling', 'finance', 'GB'],
  ['dan@contoso.test', null, 'User', true, false, null, ['Teams'], 'NoCalling', null, 'US'],
  ['eve@contoso.test', 'eve example', 'User', null, true, 'tel:+12025550100', [], 'AllowCalling', 'Sales', 'US'],
  ['ra-main@contoso.test', 'Main line', 'ResourceAccount', true, false, null, ['VoiceApp'], null, null, 'GB'],
  ['guest@fabrikam.test', 'Guest Person', 'Guest', true, false, null, [], null, 'Finance', null],
];

beforeAll(async () => {
  c = await seedCustomer(handle);
  svc = new TenantDiscoveryService(handle.db, unused('queue'), new AuditService(handle.db), unused('deployments'), unused('dataCollection'), unused('telephony'));
  const lon = await seedSite(c.s, { sitecode: 'LON01' });
  await seedSite(c.s, { sitecode: 'MAN01' });
  await seedNumbers(c.s, 'LON01', ['+442079460001', '+442079460002', '+442079460003']);
  await seedNumbers(c.s, 'MAN01', ['+441619460001']);
  runId = (await c.s.insertInto('tenant_discovery_runs').values({ started_by: c.t.id, status: 'completed' } as never).returning('id').executeTakeFirstOrThrow()).id;

  for (const [upn, name, type, enabled, ev, line, features, calling, dept, loc] of USERS) {
    const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
    await c.s
      .insertInto('tenant_users')
      .values({
        object_id: obj.id,
        upn,
        display_name: name,
        account_type: type,
        account_enabled: enabled,
        enterprise_voice_enabled: ev,
        line_uri: line,
        feature_types: features,
        policies: calling ? { TeamsCallingPolicy: calling } : {},
        department: dept,
        usage_location: loc,
      } as never)
      .execute();
  }
  // Ada is in Site Data on London already.
  const ada = await c.s.selectFrom('tenant_users').select('id').where('upn', '=', 'ada@contoso.test').executeTakeFirstOrThrow();
  await c.s.insertInto('discovery_users').values({ site_id: lon.id, upn: 'ada@contoso.test', display_name: 'Ada', tenant_user_id: ada.id } as never).execute();

  // The numbers Teams has, with their types, and a few other objects.
  const numbers: [string, string, string][] = [
    ['+442079460001', 'DirectRouting', 'GB'],
    ['+442079460002', 'CallingPlan', 'GB'],
    ['+441619460001', 'DirectRouting', 'GB'],
    ['+12025550100', 'OperatorConnect', 'US'],
    ['+12025550101', 'CallingPlan', 'US'],
  ];
  await c.s
    .insertInto('tenant_objects')
    .values(numbers.map(([n, type, cc]) => ({ object_type: 'phone_number', object_key: n, display_name: n, data: { TelephoneNumber: n, NumberType: type, IsoCountryCode: cc } })) as never)
    .execute();
  await c.s
    .insertInto('tenant_objects')
    .values([
      { object_type: 'auto_attendant', object_key: 'aa-1', display_name: 'Reception', data: { LanguageId: 'en-GB' } },
      { object_type: 'auto_attendant', object_key: 'aa-2', display_name: 'Out of hours', data: { LanguageId: 'en-US' } },
      { object_type: 'auto_attendant', object_key: 'aa-3', display_name: 'Accounts', data: { LanguageId: 'en-GB' } },
    ] as never)
    .execute();
  const reception = await c.s.selectFrom('tenant_objects').select('id').where('object_key', '=', 'aa-1').executeTakeFirstOrThrow();
  await c.s.insertInto('discovery_voice_apps').values({ site_id: lon.id, kind: 'auto_attendant', name: 'Reception', tenant_object_id: reception.id } as never).execute();

  // Policies, and what the run changed.
  for (const [type, name, global] of [
    ['TeamsCallingPolicy', 'Global', true],
    ['TeamsCallingPolicy', 'AllowCalling', false],
    ['TenantDialPlan', 'Global', true],
    ['TenantDialPlan', 'DP-London', false],
  ] as const) {
    const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'policy', object_key: `${type}:${name}`, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.insertInto('tenant_policies').values({ object_id: obj.id, policy_type: type, identity: name, name, is_global: global, data: {} } as never).execute();
  }
  const anyObject = reception.id;
  await c.s
    .insertInto('tenant_object_versions')
    .values([
      { object_id: anyObject, run_id: runId, object_type: 'user', object_key: 'ada@contoso.test', display_name: 'Ada', change_kind: 'updated', changed_fields: ['LineUri', 'Department'] },
      { object_id: anyObject, run_id: runId, object_type: 'user', object_key: 'ben@contoso.test', display_name: 'Ben', change_kind: 'added', changed_fields: [] },
      { object_id: anyObject, run_id: runId, object_type: 'auto_attendant', object_key: 'aa-1', display_name: 'Reception', change_kind: 'updated', changed_fields: ['Department'] },
      { object_id: anyObject, run_id: runId, object_type: 'call_queue', object_key: 'cq-1', display_name: 'Sales queue', change_kind: 'removed', changed_fields: [] },
    ] as never)
    .execute();
  await c.s
    .insertInto('tenant_groups')
    .values([
      { object_id: '00000000-0000-0000-0000-000000000001', display_name: 'Sales team', mail: 'sales@contoso.test' },
      { object_id: '00000000-0000-0000-0000-000000000002', display_name: 'Finance team', mail: null },
      { object_id: '00000000-0000-0000-0000-000000000003', display_name: 'All staff', mail: 'all@contoso.test' },
    ] as never)
    .execute();
});

describe('Discovery users list', () => {
  it('keeps its own order when nothing is chosen: voice-enabled users first, other accounts last', async () => {
    const r = await users({});
    expect(r.total).toBe(USERS.length);
    expect(upns(r)).toEqual(['ada@contoso.test', 'ben@contoso.test', 'cat@contoso.test', 'eve@contoso.test', 'dan@contoso.test', 'guest@fabrikam.test', 'ra-main@contoso.test']);
  });

  it('sorts the whole list across pages, ignoring case, blanks last either way', async () => {
    const asc = await users({ sort: 'display_name', dir: 'asc' });
    expect(asc.rows.map((x) => x.display_name)).toEqual(['Ada Example', 'Ben Example', 'Cat Example', 'eve example', 'Guest Person', 'Main line', null]);
    const desc = await users({ sort: 'display_name', dir: 'desc' });
    expect(desc.rows.map((x) => x.display_name)).toEqual(['Main line', 'Guest Person', 'eve example', 'Cat Example', 'Ben Example', 'Ada Example', null]);
    // the number's type comes from the numbers Teams has; blanks (no number, or a number Teams doesn't list) last
    const byType = upns(await users({ sort: 'number_type', dir: 'asc' }));
    expect(byType[0]).toBe('ben@contoso.test'); // CallingPlan
    expect(byType.slice(1, 3).sort()).toEqual(['ada@contoso.test', 'cat@contoso.test']); // DirectRouting
    expect(byType[3]).toBe('eve@contoso.test'); // OperatorConnect
    // a yes/no column: disabled accounts first when ascending
    expect(upns(await users({ sort: 'account_enabled', dir: 'asc' }))[0]).toBe('cat@contoso.test');
  });

  it('filters by each kind of column, and the count agrees with the rows', async () => {
    const check = async (raw: Record<string, unknown>, expected: string[]) => {
      const r = await users(raw);
      expect([...upns(r)].sort()).toEqual([...expected].sort());
      expect(r.total).toBe(expected.length);
    };
    await check({ 'f.account_type': ['ResourceAccount', 'Guest'] }, ['ra-main@contoso.test', 'guest@fabrikam.test']);
    await check({ 'f.account_enabled': 'false' }, ['cat@contoso.test']);
    // no word from Teams counts as enabled
    await check({ 'f.account_enabled': 'true', 'f.enterprise_voice_enabled': 'true' }, ['ada@contoso.test', 'ben@contoso.test', 'eve@contoso.test']);
    await check({ 'f.line_uri': '+44207' }, ['ada@contoso.test', 'ben@contoso.test']);
    await check({ 'f.line_uri': '__blank' }, ['dan@contoso.test', 'ra-main@contoso.test', 'guest@fabrikam.test']);
    await check({ 'f.number_type': 'DirectRouting' }, ['ada@contoso.test', 'cat@contoso.test']);
    await check({ 'f.number_type': ['OperatorConnect', 'CallingPlan'] }, ['ben@contoso.test', 'eve@contoso.test']);
    // a list of values: any ticked one, and "empty" is an empty list
    await check({ 'f.feature_types': 'CallingPlan' }, ['cat@contoso.test']);
    await check({ 'f.feature_types': ['VoiceApp', 'CallingPlan'] }, ['cat@contoso.test', 'ra-main@contoso.test']);
    await check({ 'f.feature_types': '__blank' }, ['eve@contoso.test', 'guest@fabrikam.test']);
    await check({ [`f.${CALLING}`]: 'AllowCalling' }, ['ada@contoso.test', 'cat@contoso.test', 'eve@contoso.test']);
    await check({ [`f.${CALLING}`]: '__blank', 'f.account_type': 'User' }, ['ben@contoso.test']);
    await check({ 'f.department': 'finance' }, ['ada@contoso.test', 'cat@contoso.test', 'guest@fabrikam.test']);
    await check({ 'f.usage_location': 'US' }, ['dan@contoso.test', 'eve@contoso.test']);
    await check({ 'f.site_data': 'true' }, ['ada@contoso.test']);
    await check({ 'f.site_data': 'false', 'f.usage_location': 'GB', 'f.account_type': 'User' }, ['ben@contoso.test', 'cat@contoso.test']);
  });

  it('filters by the site the number points at, worked out from the number ranges', async () => {
    const check = async (raw: Record<string, unknown>, expected: string[]) => expect([...upns(await users(raw))].sort()).toEqual([...expected].sort());
    // Ada is already on London, so nothing is suggested for her; Ben's number is in London's range; Cat is disabled (never suggested)
    await check({ 'f.site_from_number': 'LON01' }, ['ben@contoso.test']);
    await check({ 'f.site_from_number': '__notblank' }, ['ben@contoso.test']);
    await check({ 'f.site_from_number': ['__blank'], 'f.account_type': 'User' }, ['ada@contoso.test', 'cat@contoso.test', 'dan@contoso.test', 'eve@contoso.test']);
    await check({ 'f.site_from_number': ['LON01', '__blank'], 'f.department': 'sales' }, ['ben@contoso.test', 'eve@contoso.test']);
    await check({ 'f.site_from_number': 'MAN01' }, []);
  });

  it('works together with the search, the disabled accounts toggle and the voice and type options', async () => {
    const page = (raw: Record<string, unknown>) => allPages((p) => svc.listUsers(c.t, oq({ ...raw, page: String(p), limit: '2' })));
    // pickers leave disabled accounts out
    expect(upns(await page({ 'f.department': 'finance' })).sort()).toEqual(['ada@contoso.test', 'guest@fabrikam.test']);
    expect(upns(await page({ q: 'example', 'f.usage_location': 'GB', sort: 'upn', dir: 'desc' }))).toEqual(['ben@contoso.test', 'ada@contoso.test']);
    expect(upns(await page({ ev: 'true', accountType: 'User', 'f.usage_location': 'US' }))).toEqual(['eve@contoso.test']);
  });

  it('refuses a column it does not offer, a value a column does not have, and a sort on a worked-out or many-valued column', async () => {
    const one = (raw: Record<string, unknown>) => svc.listUsers(c.t, oq(raw));
    await expect(one({ sort: 'password' })).rejects.toThrow(BadRequestException);
    await expect(one({ 'f.assigned_plans': 'x' })).rejects.toThrow(BadRequestException);
    await expect(one({ 'f.account_enabled': 'maybe' })).rejects.toThrow(BadRequestException);
    await expect(one({ sort: 'site_from_number' })).rejects.toThrow(BadRequestException);
    await expect(one({ sort: 'feature_types' })).rejects.toThrow(BadRequestException);
    await expect(one({ 'f.upn': ['a', 'b'] })).rejects.toThrow(BadRequestException);
    // the query string itself: a column name is lower case words
    expect(() => oq({ sort: 'u.upn; drop table x' })).toThrow();
  });

  it('lists the values in use for a choice filter, given the other filters', async () => {
    const values = (raw: Record<string, unknown>) => svc.columnValues(c.t, 'users', vq({ includeDisabled: 'true', ...raw }));
    expect(await values({ column: 'account_type' })).toEqual({ values: ['Guest', 'ResourceAccount', 'User'], more: false });
    expect(await values({ column: 'account_type', 'f.account_type': 'Guest', 'f.usage_location': 'GB' })).toEqual({ values: ['ResourceAccount', 'User'], more: false });
    expect(await values({ column: 'feature_types' })).toEqual({ values: ['CallingPlan', 'PhoneSystem', 'Teams', 'VoiceApp'], more: false });
    expect(await values({ column: 'feature_types', 'f.usage_location': 'US' })).toEqual({ values: ['Teams'], more: false });
    expect(await values({ column: 'number_type' })).toEqual({ values: ['CallingPlan', 'DirectRouting', 'OperatorConnect'], more: false });
    expect(await values({ column: CALLING })).toEqual({ values: ['AllowCalling', 'NoCalling'], more: false });
    expect(await values({ column: 'account_enabled' })).toEqual({ values: ['true', 'false'], more: false });
    expect(await values({ column: 'site_from_number' })).toEqual({ values: ['LON01'], more: false });
    // the list's own options count too: without includeDisabled, a disabled account's values are left out
    expect(await svc.columnValues(c.t, 'users', vq({ column: 'usage_location', 'f.account_type': 'User' }))).toEqual({ values: ['GB', 'US'], more: false });
    await expect(values({ column: 'department' })).rejects.toThrow(BadRequestException); // a text filter has no list
    await expect(values({ column: 'nope' })).rejects.toThrow(BadRequestException);
    await expect(svc.columnValues(c.t, 'secrets', vq({ column: 'x' }))).rejects.toThrow(BadRequestException);
  });
});

describe('Discovery object lists', () => {
  const objects = (type: string, raw: Record<string, unknown>) => allPages((page) => svc.listObjects(c.t, oq({ type, ...raw, page: String(page), limit: '2' })));
  const keys = (r: { rows: Row[] }) => r.rows.map((x) => x.object_key);

  it('sorts and filters phone numbers by their Teams data across pages', async () => {
    expect(keys(await objects('phone_number', {}))).toEqual(['+12025550100', '+12025550101', '+441619460001', '+442079460001', '+442079460002']);
    const byType = await objects('phone_number', { sort: 'data.number_type', dir: 'desc' });
    expect(byType.rows.map((x) => (x.data as { NumberType: string }).NumberType)).toEqual(['OperatorConnect', 'DirectRouting', 'DirectRouting', 'CallingPlan', 'CallingPlan']);
    expect(new Set(keys(byType)).size).toBe(5);
    const dr = await objects('phone_number', { 'f.data.number_type': 'DirectRouting', sort: 'object_key', dir: 'desc' });
    expect(keys(dr)).toEqual(['+442079460001', '+441619460001']);
    expect(dr.total).toBe(2);
    expect(keys(await objects('phone_number', { 'f.object_key': '+4420', 'f.data.iso_country_code': 'GB' }))).toEqual(['+442079460001', '+442079460002']);
    // last seen sorts (all the same here, so the row order holds) and pages never overlap
    const seen = await objects('phone_number', { sort: 'last_seen', dir: 'desc' });
    expect(new Set(keys(seen)).size).toBe(5);
  });

  it('filters voice apps by the Site Data site they are on, and by their data', async () => {
    expect(keys(await objects('auto_attendant', { 'f.site': 'LON01' }))).toEqual(['aa-1']);
    expect(keys(await objects('auto_attendant', { 'f.site': '__blank' }))).toEqual(['aa-3', 'aa-2']);
    expect(keys(await objects('auto_attendant', { sort: 'site', dir: 'asc' }))[0]).toBe('aa-1');
    expect(keys(await objects('auto_attendant', { 'f.data.language_id': 'en-GB', sort: 'display_name', dir: 'desc' }))).toEqual(['aa-1', 'aa-3']);
    expect(await svc.columnValues(c.t, 'objects', vq({ type: 'auto_attendant', column: 'data.language_id' }))).toEqual({ values: ['en-GB', 'en-US'], more: false });
    expect(await svc.columnValues(c.t, 'objects', vq({ type: 'phone_number', column: 'data.number_type', 'f.data.iso_country_code': 'US' }))).toEqual({
      values: ['CallingPlan', 'OperatorConnect'],
      more: false,
    });
    await expect(svc.listObjects(c.t, oq({ type: 'phone_number', sort: 'data.password' }))).rejects.toThrow(BadRequestException);
  });
});

describe('Discovery policies, changes and groups', () => {
  it('sorts and filters the policies', async () => {
    const r = await allPages((page) => svc.listPolicies(c.t, oq({ 'f.is_global': 'false', sort: 'name', dir: 'desc', page: String(page), limit: '1' })));
    expect(r.rows.map((x) => x.name)).toEqual(['DP-London', 'AllowCalling']);
    expect((await svc.listPolicies(c.t, oq({ 'f.policy_type': 'TenantDialPlan' }))).total).toBe(2);
    await expect(svc.listPolicies(c.t, oq({ 'f.policy_type': 'NotAPolicy' }))).rejects.toThrow(BadRequestException);
  });

  it('sorts and filters what a run changed, including by a field that changed', async () => {
    const read = (raw: Record<string, unknown>) => allPages((page) => svc.listRunChanges(c.t, runId, oq({ ...raw, page: String(page), limit: '1' })));
    expect((await read({ 'f.change_kind': 'updated' })).rows.map((x) => x.object_key)).toEqual(['aa-1', 'ada@contoso.test']);
    expect((await read({ 'f.changed_fields': 'Department', sort: 'display_name' })).rows.map((x) => x.object_key)).toEqual(['ada@contoso.test', 'aa-1']);
    expect((await read({ 'f.changed_fields': '__blank' })).total).toBe(2);
    expect(await svc.columnValues(c.t, 'changes', vq({ runId, column: 'changed_fields' }))).toEqual({ values: ['Department', 'LineUri'], more: false });
    await expect(svc.columnValues(c.t, 'changes', vq({ column: 'changed_fields' }))).rejects.toThrow(BadRequestException);
  });

  it('sorts and filters the M365 groups', async () => {
    const r = await svc.listGroups(c.t, tenantGroupsQuerySchema.parse({ sort: 'mail', dir: 'asc' }));
    expect(r.items.map((g) => g.display_name)).toEqual(['All staff', 'Sales team', 'Finance team']);
    expect((await svc.listGroups(c.t, tenantGroupsQuerySchema.parse({ 'f.mail': '__blank' }))).items.map((g) => g.display_name)).toEqual(['Finance team']);
    // the exact Object ID lookup still works
    expect((await svc.listGroups(c.t, tenantGroupsQuerySchema.parse({ q: '00000000-0000-0000-0000-000000000003' }))).total).toBe(1);
  });
});

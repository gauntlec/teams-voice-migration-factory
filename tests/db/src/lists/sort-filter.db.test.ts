// Server-side sorting and column filters on the Site Data and Design & Build lists (apps/api/src/common/list-query.ts): the order holds
// across pages, filters and the count agree, and anything the list doesn't offer is refused.
import { BadRequestException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildListQuerySchema, discoveryListQuerySchema } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DataCollectionService } from '../../../../apps/api/src/modules/data-collection/data-collection.service';
import { TelephonyService } from '../../../../apps/api/src/modules/data-collection/data-collection.telephony.service';
import { seedCustomer, seedNumbers, seedSite, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let tel: TelephonyService;
let siteId: string;

type Item = { id: string; upn: string; display_name?: string | null; e164?: string };

/** Every page of a list, read `limit` at a time, as the web would page through it. */
async function allPages(read: (page: number) => Promise<{ items: unknown[]; total: number }>) {
  const out: Item[] = [];
  let total = 0;
  for (let page = 1; page < 50; page++) {
    const r = await read(page);
    total = r.total;
    out.push(...(r.items as Item[]));
    if (r.items.length === 0 || out.length >= r.total) break;
  }
  return { rows: out, total };
}
const bq = (raw: Record<string, unknown>) => buildListQuerySchema.parse({ siteId, ...raw });
const dq = (raw: Record<string, unknown>) => discoveryListQuerySchema.parse({ siteId, ...raw });

async function tenantUser(upn: string, name: string, enabled = true) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  return c.s
    .insertInto('tenant_users')
    .values({ object_id: obj.id, upn, display_name: name, entra_id: `eid-${upn}`, account_enabled: enabled, enterprise_voice_enabled: true, voicemail_enabled: false } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
}

// Design & Build users: (upn, wave, dial plan, number type, in the tenant?)
const DB_USERS: [string, string | null, string | null, string, boolean][] = [
  ['ada@contoso.test', 'Wave2', 'DP-London', 'DirectRouting', true],
  ['ben@contoso.test', 'Wave1', 'DP-London', 'CallingPlan', false],
  ['cat@contoso.test', 'Wave2', null, 'DirectRouting', true],
  ['dan@contoso.test', null, 'DP-Leeds', 'DirectRouting', false],
  ['eve@contoso.test', 'Wave1', 'DP-London', 'DirectRouting', true],
  ['fay@contoso.test', 'Wave2', 'DP-Leeds', 'CallingPlan', true],
  ['gus@contoso.test', 'wave3', 'DP-London', 'DirectRouting', false],
];

beforeAll(async () => {
  c = await seedCustomer(handle);
  siteId = (await seedSite(c.s, { sitecode: 'LST01' })).id;
  const audit = new AuditService(handle.db);
  build = new BuildService(handle.db, audit, new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
  tel = new TelephonyService(handle.db, audit, new DataCollectionService(handle.db, audit));

  for (const [upn, wave, dialPlan, numberType, inTenant] of DB_USERS) {
    if (inTenant) await tenantUser(upn, `Name of ${upn.split('@')[0]}`);
    await c.s
      .insertInto('build_users')
      .values({ site_id: siteId, upn, migration_wave: wave, number_type: numberType, policies: dialPlan ? { dial_plan: dialPlan } : {} } as never)
      .execute();
  }
  // Design & Build common area phones, named in three different places: their own name, the tenant, Site Data
  const linked = await c.s.insertInto('discovery_caps').values({ site_id: siteId, display_name: 'Annex lobby', upn: 'cap-annex@contoso.test', device_model: 'Model B' } as never).returning('id').executeTakeFirstOrThrow();
  await tenantUser('cap-yard@contoso.test', 'Yard gate');
  await c.s
    .insertInto('build_caps')
    .values([
      { site_id: siteId, upn: 'cap-zulu@contoso.test', display_name: 'Zulu room', phone_model: 'Model A' },
      { site_id: siteId, upn: 'cap-annex@contoso.test', discovery_cap_id: linked.id, phone_model: 'Model B' },
      { site_id: siteId, upn: 'cap-yard@contoso.test', phone_model: 'Model A' },
      { site_id: siteId, upn: 'cap-bare@contoso.test', display_name: 'Boardroom', phone_model: null },
    ] as never)
    .execute();

  // Site Data: users with numbers, a calling policy, linked or not
  const policy = await c.s.insertInto('discovery_calling_policies').values({ name: 'Listed policy' } as never).returning('id').executeTakeFirstOrThrow();
  const nums = await seedNumbers(c.s, 'LST01', ['+442079460001', '+442079460002', '+442079460003']);
  const linkedUser = await tenantUser('sd-ann@contoso.test', 'Ann Example');
  const sd = [
    { upn: 'sd-ann@contoso.test', display_name: 'Ann Example', tenant_user_id: linkedUser.id, calling_policy_id: policy.id, num: nums[2] },
    { upn: 'sd-bob@contoso.test', display_name: 'Bob Example', num: nums[0] },
    { upn: 'sd-cy@contoso.test', display_name: 'Cy Example', calling_policy_id: policy.id, num: nums[1] },
    { upn: 'sd-di@contoso.test', display_name: 'Di Example' },
  ];
  for (const { num, ...u } of sd) {
    const row = await c.s.insertInto('discovery_users').values({ site_id: siteId, ...u } as never).returning('id').executeTakeFirstOrThrow();
    if (num) await c.s.updateTable('phone_numbers').set({ status: 'assigned', holder_type: 'user', holder_id: row.id }).where('id', '=', num.id).execute();
  }
  await c.s
    .insertInto('discovery_caps')
    .values([
      { site_id: siteId, display_name: 'Canteen', device_model: 'Model A' },
      { site_id: siteId, display_name: 'Reception', device_model: 'Model C' },
    ] as never)
    .execute();
});

describe('Design & Build users', () => {
  const readUsers = (raw: Record<string, unknown>) => allPages((page) => build.listUsers(c.t, bq({ ...raw, page: String(page), limit: '2' })));

  it('keeps the UPN order when nothing is chosen', async () => {
    const { rows, total } = await readUsers({});
    expect(total).toBe(7);
    expect(rows.map((r) => r.upn)).toEqual(DB_USERS.map((u) => u[0]));
  });

  it('sorts by wave across every page: case ignored, blanks last, equal waves in one fixed order', async () => {
    const asc = await readUsers({ sort: 'migration_wave' });
    const waves = (rows: Item[]) => rows.map((r) => DB_USERS.find((u) => u[0] === r.upn)![1]);
    expect(waves(asc.rows)).toEqual(['Wave1', 'Wave1', 'Wave2', 'Wave2', 'Wave2', 'wave3', null]);
    expect(new Set(asc.rows.map((r) => r.id)).size).toBe(7);
    const desc = await readUsers({ sort: 'migration_wave', dir: 'desc' });
    expect(waves(desc.rows)).toEqual(['wave3', 'Wave2', 'Wave2', 'Wave2', 'Wave1', 'Wave1', null]);
    // the same order every time it is read
    expect((await readUsers({ sort: 'migration_wave', dir: 'desc' })).rows.map((r) => r.id)).toEqual(desc.rows.map((r) => r.id));
  });

  it('sorts by a policy and by the name looked up from the tenant', async () => {
    const byPlan = await readUsers({ sort: 'policies.dial_plan' });
    expect(byPlan.rows.map((r) => r.upn).slice(0, 2).sort()).toEqual(['dan@contoso.test', 'fay@contoso.test']);
    expect(byPlan.rows.at(-1)!.upn).toBe('cat@contoso.test');
    const byName = await readUsers({ sort: 'display_name', dir: 'desc' });
    expect(byName.rows.slice(0, 4).map((r) => r.display_name)).toEqual(['Name of fay', 'Name of eve', 'Name of cat', 'Name of ada']);
  });

  it('filters by a policy, a choice of number types, text and blanks, and counts only what matches', async () => {
    const london = await readUsers({ 'f.policies.dial_plan': 'DP-London', sort: 'upn', dir: 'desc' });
    expect(london.total).toBe(4);
    expect(london.rows.map((r) => r.upn)).toEqual(['gus@contoso.test', 'eve@contoso.test', 'ben@contoso.test', 'ada@contoso.test']);
    const both = await readUsers({ 'f.policies.dial_plan': 'DP-London', 'f.number_type': 'CallingPlan' });
    expect(both.rows.map((r) => r.upn)).toEqual(['ben@contoso.test']);
    expect((await readUsers({ 'f.number_type': ['CallingPlan', 'DirectRouting'] })).total).toBe(7);
    expect((await readUsers({ 'f.migration_wave': '__blank' })).rows.map((r) => r.upn)).toEqual(['dan@contoso.test']);
    expect((await readUsers({ 'f.upn': 'A' })).rows.map((r) => r.upn)).toEqual(['ada@contoso.test', 'cat@contoso.test', 'dan@contoso.test', 'fay@contoso.test']);
    // the search and the filters together
    expect((await readUsers({ q: 'fay', 'f.policies.dial_plan': 'DP-London' })).total).toBe(0);
  });

  it('filters by Validation, which is worked out in code, across pages', async () => {
    const missing = await readUsers({ 'f.validation': 'not_in_tenant' });
    expect(missing.total).toBe(3);
    expect(missing.rows.map((r) => r.upn)).toEqual(['ben@contoso.test', 'dan@contoso.test', 'gus@contoso.test']);
    expect((missing.rows as unknown as { validation: { existsInTenant: boolean } }[]).every((r) => r.validation.existsInTenant === false)).toBe(true);
    const missingLondon = await readUsers({ 'f.validation': 'not_in_tenant', 'f.policies.dial_plan': 'DP-London', sort: 'upn', dir: 'desc' });
    expect(missingLondon.rows.map((r) => r.upn)).toEqual(['gus@contoso.test', 'ben@contoso.test']);
    await expect(build.listUsers(c.t, bq({ sort: 'validation' }))).rejects.toThrow(BadRequestException);
  });

  it('lists the values in use for a choice filter, given the other filters', async () => {
    expect(await build.columnValues(c.t, 'users', { ...bq({}), column: 'policies.dial_plan' })).toEqual({ values: ['DP-Leeds', 'DP-London'], more: false });
    expect(await build.columnValues(c.t, 'users', { ...bq({ 'f.migration_wave': 'Wave1' }), column: 'policies.dial_plan' })).toEqual({ values: ['DP-London'], more: false });
    expect((await build.columnValues(c.t, 'users', { ...bq({}), column: 'validation' })).values).toContain('not_in_tenant');
    await expect(build.columnValues(c.t, 'users', { ...bq({}), column: 'upn' })).rejects.toThrow(BadRequestException);
  });

  it('refuses a column the list does not offer', async () => {
    await expect(build.listUsers(c.t, bq({ sort: 'policy_ids' }))).rejects.toThrow(BadRequestException);
    await expect(build.listUsers(c.t, bq({ 'f.errors': 'x' }))).rejects.toThrow(BadRequestException);
    await expect(build.listUsers(c.t, bq({ 'f.validation': 'whatever' }))).rejects.toThrow(BadRequestException);
  });
});

describe('Design & Build common area phones', () => {
  const readCaps = (raw: Record<string, unknown>) => allPages((page) => build.listCaps(c.t, bq({ ...raw, page: String(page), limit: '3' })));

  it('sorts by the name wherever it comes from (its own, the tenant, Site Data)', async () => {
    const { rows } = await readCaps({ sort: 'display_name' });
    expect(rows.map((r) => r.display_name)).toEqual(['Annex lobby', 'Boardroom', 'Yard gate', 'Zulu room']);
  });

  it('filters by model, and by no model', async () => {
    expect((await readCaps({ 'f.phone_model': 'Model A', sort: 'upn', dir: 'desc' })).rows.map((r) => r.upn)).toEqual(['cap-zulu@contoso.test', 'cap-yard@contoso.test']);
    expect((await readCaps({ 'f.phone_model': '__blank' })).rows.map((r) => r.upn)).toEqual(['cap-bare@contoso.test']);
    expect((await readCaps({ 'f.display_name': 'room' })).rows.map((r) => r.upn)).toEqual(['cap-bare@contoso.test', 'cap-zulu@contoso.test']);
  });
});

describe('Site Data users and common area phones', () => {
  const readUsers = (raw: Record<string, unknown>) => allPages((page) => tel.listUsers(c.t, dq({ ...raw, page: String(page), limit: '1' })));

  it('sorts by the number each user holds, blanks last, across pages', async () => {
    const asc = await readUsers({ sort: 'phone_number' });
    expect(asc.rows.map((r) => r.upn)).toEqual(['sd-bob@contoso.test', 'sd-cy@contoso.test', 'sd-ann@contoso.test', 'sd-di@contoso.test']);
    const desc = await readUsers({ sort: 'phone_number', dir: 'desc' });
    expect(desc.rows.map((r) => r.upn)).toEqual(['sd-ann@contoso.test', 'sd-cy@contoso.test', 'sd-bob@contoso.test', 'sd-di@contoso.test']);
  });

  it('filters by calling policy (by its name), tenant link and number', async () => {
    expect((await readUsers({ 'f.calling_policy_id': 'Listed policy' })).rows.map((r) => r.upn)).toEqual(['sd-ann@contoso.test', 'sd-cy@contoso.test']);
    expect((await readUsers({ 'f.tenant_user_id': 'not_linked' })).total).toBe(3);
    expect((await readUsers({ 'f.tenant_user_id': 'linked' })).rows.map((r) => r.upn)).toEqual(['sd-ann@contoso.test']);
    expect((await readUsers({ 'f.phone_number': '9460002' })).rows.map((r) => r.upn)).toEqual(['sd-cy@contoso.test']);
    expect((await readUsers({ 'f.phone_number': '__blank' })).rows.map((r) => r.upn)).toEqual(['sd-di@contoso.test']);
    expect(await tel.columnValues(c.t, 'users', { ...dq({}), column: 'calling_policy_id' })).toEqual({ values: ['Listed policy'], more: false });
    await expect(tel.listUsers(c.t, dq({ 'f.tenant_user_id': 'maybe' }))).rejects.toThrow(BadRequestException);
    await expect(tel.listUsers(c.t, dq({ sort: 'comments' }))).rejects.toThrow(BadRequestException);
  });

  it('sorts and filters common area phones', async () => {
    const caps = await allPages((page) => tel.listCaps(c.t, dq({ sort: 'display_name', dir: 'desc', page: String(page), limit: '1' })));
    expect(caps.rows.map((r) => r.display_name)).toEqual(['Reception', 'Canteen', 'Annex lobby']);
    const modelA = await tel.listCaps(c.t, dq({ 'f.device_model': ['Model A', 'Model C'] }));
    expect((modelA.items as Item[]).map((r) => r.display_name)).toEqual(['Canteen', 'Reception']);
    expect(await tel.columnValues(c.t, 'caps', { ...dq({}), column: 'device_model' })).toEqual({ values: ['Model A', 'Model B', 'Model C'], more: false });
  });

  it('sorts the Numbers list by holder name and filters it by holder, across pages', async () => {
    const byHolder = await allPages((page) => tel.listNumbers(c.t, dq({ sort: 'holder', page: String(page), limit: '1' })));
    expect(byHolder.rows.map((r) => r.e164)).toEqual(['+442079460003', '+442079460001', '+442079460002']);
    const bob = await tel.listNumbers(c.t, dq({ 'f.holder': 'bob' }));
    expect(bob.items.map((r) => r.e164)).toEqual(['+442079460001']);
    await expect(tel.listNumbers(c.t, dq({ 'f.status': 'assigned' }))).rejects.toThrow(BadRequestException);
  });
});

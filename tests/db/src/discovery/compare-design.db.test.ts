// "Compare with Teams" (Design & Build) and "Compare with..." (an incident): the design next to Teams agrees with Planned changes, a person
// not in Teams and a switched-off account are said plainly, the picker never offers a switched-off account, and the routes need the
// right permissions.
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { beforeAll, describe, expect, it } from 'vitest';
import { platformDb } from '@tvmf/db';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { DeploymentDocumentService } from '../../../../apps/api/src/modules/deployment/deployment-document.service';
import { DeploymentService } from '../../../../apps/api/src/modules/deployment/deployment.service';
import { REQUIRE_PERMISSION } from '../../../../apps/api/src/rbac/require-permission.decorator';
import { VoiceCompareController } from '../../../../apps/api/src/modules/tenant-discovery/voice-compare.controller';
import { VoiceCompareService } from '../../../../apps/api/src/modules/tenant-discovery/voice-compare.service';
import { seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let svc: VoiceCompareService;
let deployments: DeploymentService;
let siteId: string;
const people: Record<string, string> = {};

async function policy(type: string, name: string, data: Record<string, unknown>) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'policy', object_key: `${type}:${name}`, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  await c.s
    .insertInto('tenant_policies')
    .values({ object_id: obj.id, policy_type: type, identity: name === 'Global' ? 'Global' : `Tag:${name}`, name, is_global: name === 'Global', data: JSON.stringify({ Identity: name, ...data }) } as never)
    .execute();
}

async function person(upn: string, over: Record<string, unknown> = {}) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: upn, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  const row = await c.s
    .insertInto('tenant_users')
    .values({
      object_id: obj.id,
      upn,
      display_name: upn.split('@')[0],
      account_enabled: true,
      enterprise_voice_enabled: true,
      line_uri: null,
      policies: JSON.stringify({}),
      voicemail_enabled: true,
      voicemail_prompt_language: 'en-GB',
      calling_settings: JSON.stringify({ callForwarding: { unanswered: { enabled: true, delaySeconds: 20, targetType: 'Voicemail' } }, pickupGroup: null, delegates: [] }),
      ...over,
    } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  people[upn] = row.id;
}

async function designRow(table: 'build_users' | 'build_caps', upn: string, over: Record<string, unknown> = {}) {
  const row = await c.s
    .insertInto(table)
    .values({
      site_id: siteId,
      upn,
      e164: '+442079460001',
      number_type: 'DirectRouting',
      policies: JSON.stringify({ voice_routing_policy: 'UK-International' }),
      voicemail: JSON.stringify({ enabled: true, language: 'en-GB' }),
      call_forwarding: JSON.stringify({ unanswered: { enabled: true, delaySeconds: 20, targetType: 'Voicemail' } }),
      ...over,
    } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

beforeAll(async () => {
  c = await seedCustomer(handle, { managedServices: true });
  svc = new VoiceCompareService(handle.db);
  deployments = new DeploymentService(handle.db, unused('queue'), new AuditService(handle.db), unused('files'), new DeploymentDocumentService(), unused('branding') as never);
  siteId = (await seedSite(c.s, { sitecode: 'LON01' })).id;
  await policy('OnlineVoiceRoutingPolicy', 'UK-International', { OnlinePstnUsages: ['UK', 'International'] });
  await policy('OnlineVoiceRoutingPolicy', 'UK-National', { OnlinePstnUsages: ['UK'] });
  await policy('OnlineVoiceRoutingPolicy', 'Global', { OnlinePstnUsages: ['UK'] });
});

describe('Compare with Teams', () => {
  it('lists what differs in plain words, and agrees with Planned changes', async () => {
    await person('alex@contoso.test', { line_uri: 'tel:+442079460099', policies: JSON.stringify({ OnlineVoiceRoutingPolicy: 'UK-National' }), voicemail_enabled: false });
    const rowId = await designRow('build_users', 'alex@contoso.test');
    const res = await svc.design(c.t, { sheet: 'users', rowId });
    expect(res.against).toBe('teams');
    expect(res.other?.upn).toBe('alex@contoso.test');
    expect(res.differences).toContain('Phone number - Design: +442079460001 - Teams: +442079460099');
    expect(res.differences).toContain('Voice Routing Policy - Design: UK-International - Teams: UK-National');
    expect(res.differences).toContain('Voicemail - Design: On - Teams: Off');
    expect(res.rows.find((r) => r.label === 'Voice Routing Policy')!.detail).toEqual([{ label: 'OnlinePstnUsages', a: 'UK, International', b: 'UK' }]);
    expect(res.source).toContain('Planned changes');

    // the same commands as the Planned changes view for the row
    const preview = await deployments.previewChanges(c.t, { siteId, sheets: ['users'], rowIds: [rowId] } as never);
    const planned = preview.find((r) => r.rowId === rowId)!;
    expect(res.plannedCommands).toEqual(planned.renderedCommands);
    expect(res.plannedCommands.length).toBeGreaterThan(0);
  });

  it('a row already in Teams: nothing differs and nothing is planned', async () => {
    await person('sam@contoso.test', { line_uri: 'tel:+442079460002', policies: JSON.stringify({ OnlineVoiceRoutingPolicy: 'UK-International' }) });
    const rowId = await designRow('build_users', 'sam@contoso.test', { e164: '+442079460002' });
    const res = await svc.design(c.t, { sheet: 'users', rowId });
    expect(res.differences).toEqual([]);
    expect(res.plannedCommands).toEqual([]);
    expect(res.rows.every((r) => !r.differs)).toBe(true);
  });

  it('a person not in Teams: says so, and every designed setting is planned', async () => {
    const rowId = await designRow('build_users', 'new.starter@contoso.test', { e164: '+442079460003' });
    const res = await svc.design(c.t, { sheet: 'users', rowId });
    expect(res.other).toBeNull();
    expect(res.notes[0]).toContain('not in Teams');
    expect(res.rows.find((r) => r.label === 'Phone number')).toMatchObject({ b: 'Not in Teams', differs: true, planned: true });
    expect(res.rows.find((r) => r.label === 'Account')).toMatchObject({ differs: true, planned: false });
  });

  it('a switched-off account: shown as a difference a deployment does not fix', async () => {
    await person('leaver@contoso.test', { account_enabled: false, line_uri: 'tel:+442079460004', policies: JSON.stringify({ OnlineVoiceRoutingPolicy: 'UK-International' }) });
    const rowId = await designRow('build_users', 'leaver@contoso.test', { e164: '+442079460004' });
    const res = await svc.design(c.t, { sheet: 'users', rowId });
    expect(res.notes).toContain('This account is switched off in Teams.');
    expect(res.differences).toEqual(['Account - Design: Switched on - Teams: Switched off']);
    expect(res.rows.find((r) => r.label === 'Account')!.planned).toBe(false);
  });

  it('works for a common area phone, and refuses a hidden row', async () => {
    await person('lobby@contoso.test', { line_uri: 'tel:+442079460005', policies: JSON.stringify({ OnlineVoiceRoutingPolicy: 'Global' }) });
    const capId = await designRow('build_caps', 'lobby@contoso.test', { e164: '+442079460005', voicemail: JSON.stringify({}), call_forwarding: JSON.stringify({}) });
    const res = await svc.design(c.t, { sheet: 'caps', rowId: capId });
    expect(res.differences).toEqual(['Voice Routing Policy - Design: UK-International - Teams: Global']);
    await c.s.updateTable('build_caps').set({ hidden: true } as never).where('id', '=', capId).execute();
    await expect(svc.design(c.t, { sheet: 'caps', rowId: capId })).rejects.toBeInstanceOf(NotFoundException);
  });

  it("works for a row on a locked service request (its Design tab is read-only, the rows are ordinary Design & Build rows)", async () => {
    await person('requested@contoso.test', { line_uri: 'tel:+442079460006', policies: JSON.stringify({ OnlineVoiceRoutingPolicy: 'UK-National' }) });
    const rowId = await designRow('build_users', 'requested@contoso.test', { e164: '+442079460006' });
    const sr = await c.s
      .insertInto('service_requests')
      .values({ type: 'new_user', title: 'New starter', site_id: siteId, status: 'deployed', requested_by: randomUUID() } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    await c.s.insertInto('service_request_items').values({ request_id: sr.id, kind: 'user', row_id: rowId } as never).execute();
    const res = await svc.design(c.t, { sheet: 'users', rowId });
    expect(res.design.rowId).toBe(rowId);
    expect(res.differences).toEqual(['Voice Routing Policy - Design: UK-International - Teams: UK-National']);
  });
});

describe('rows made by Design & Build itself', () => {
  const user = { id: randomUUID(), email: 'engineer@contoso.test', role: 'SUPER_ADMIN' } as never;
  const build = () => new BuildService(handle.db, new AuditService(handle.db), new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
  const delegate = { delegateUpn: 'sam@contoso.test', makeCalls: true, receiveCalls: true, manageSettings: false, pickUpHeldCalls: false, joinActiveCalls: false };
  const stored = async (upn: string) => c.s.selectFrom('build_users').select(['id', 'delegates']).where('upn', '=', upn).executeTakeFirstOrThrow();

  it('Populate, Quick add and Add store no delegates as an empty list, and each row can be compared', async () => {
    const site = (await seedSite(c.s, { sitecode: 'LON02' })).id;
    for (const upn of ['populated@contoso.test', 'quick@contoso.test', 'added@contoso.test']) await person(upn);
    await c.s.insertInto('discovery_users').values({ site_id: site, upn: 'populated@contoso.test' } as never).execute();
    await build().populateUsers(c.t, user, site);
    await build().quickAddIdentity(c.t, user, 'build_users', 'user', site, ['quick@contoso.test']);
    await build().createUser(c.t, user, { site_id: site, upn: 'added@contoso.test' } as never);
    for (const upn of ['populated@contoso.test', 'quick@contoso.test', 'added@contoso.test']) {
      const row = await stored(upn);
      expect(row.delegates, upn).toEqual([]);
      expect((await svc.design(c.t, { sheet: 'users', rowId: row.id })).design.upn).toBe(upn);
    }
  });

  it('Add keeps the delegates it is given', async () => {
    await build().createUser(c.t, user, { site_id: siteId, upn: 'manager@contoso.test', delegates: [delegate] } as never);
    expect((await stored('manager@contoso.test')).delegates).toEqual([delegate]);
  });

  it('an older row holding {} instead of a list can still be compared', async () => {
    await person('older@contoso.test', { policies: JSON.stringify({ OnlineVoiceRoutingPolicy: 'UK-International' }) });
    const rowId = await designRow('build_users', 'older@contoso.test', { e164: null, number_type: null, delegates: {} });
    const res = await svc.design(c.t, { sheet: 'users', rowId });
    expect(res.differences).toEqual([]);
  });
});

describe('Compare a design row with another person', () => {
  it('compares with a colleague as written, and never with a switched-off account', async () => {
    await person('colleague@contoso.test', { line_uri: 'tel:+442079460010', policies: JSON.stringify({ OnlineVoiceRoutingPolicy: 'UK-International', TeamsCallingPolicy: 'AllowCallGroups' }) });
    const rowId = await designRow('build_users', 'joiner@contoso.test', { e164: '+442079460011' });
    const res = await svc.design(c.t, { sheet: 'users', rowId, with: people['colleague@contoso.test'] });
    expect(res.against).toBe('person');
    expect(res.plannedCommands).toEqual([]);
    expect(res.differences).toEqual(['Teams Calling Policy - Design: Not designed - colleague: AllowCallGroups']);
    await expect(svc.design(c.t, { sheet: 'users', rowId, with: people['leaver@contoso.test'] })).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('the Compare with... picker', () => {
  it('offers switched-on people only, and leaves out the one already chosen', async () => {
    const all = await svc.people(c.t, { q: 'contoso' });
    expect(all.map((p) => p.upn)).not.toContain('leaver@contoso.test');
    expect(all.map((p) => p.upn)).toContain('sam@contoso.test');
    const without = await svc.people(c.t, { q: 'sam', exclude: people['sam@contoso.test'] });
    expect(without).toEqual([]);
  });
});

describe('Compare with... from an incident', () => {
  async function incident(t: TestCustomer, reporterId: string, site: string | null) {
    const inc = await t.s
      .insertInto('incidents')
      .values({ title: 'No dial tone', description: 'Phone shows no dial tone', category: 'call_quality', site_id: site, impact: 'individual', urgency: 'degraded', priority: 'p3', details: JSON.stringify({}), reporter_id: reporterId } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return inc.id;
  }

  it('names the affected people and the reporter when they are a person in the tenant', async () => {
    // platform emails are unique across every test file: a reporter address of this file's own
    const reporterUpn = `reporter-${randomUUID().slice(0, 8)}@contoso.test`;
    await person(reporterUpn);
    const reporter = await seedUser(handle, 'CUSTOMER');
    await platformDb(handle.db).updateTable('users').set({ email: reporterUpn.toUpperCase() }).where('id', '=', reporter.id).execute();
    const id = await incident(c, reporter.id, siteId);
    await c.s
      .insertInto('incident_items')
      .values([
        { incident_id: id, kind: 'user', ref: 'Alex@contoso.test', label: 'Alex' },
        { incident_id: id, kind: 'user', ref: 'unknown@contoso.test', label: null },
        { incident_id: id, kind: 'number', ref: '+442079460001', label: null },
      ] as never)
      .execute();
    const res = await svc.incidentPeople(c.t, id);
    expect(res.map((p) => [p.upn, p.source, !!p.id])).toEqual([
      ['alex@contoso.test', 'affected', true],
      ['unknown@contoso.test', 'affected', false],
      [reporterUpn, 'reporter', true],
    ]);
  });

  it('a reporter who is not a person in the tenant is not offered', async () => {
    const staff = await seedUser(handle, 'ENGINEER');
    const id = await incident(c, staff.id, null);
    expect(await svc.incidentPeople(c.t, id)).toEqual([]);
  });

  it('follows the incident rules: Managed Services on, and a site contact sees only their sites', async () => {
    const reporter = await seedUser(handle, 'CUSTOMER');
    const id = await incident(c, reporter.id, siteId);
    const other = (await seedSite(c.s, { sitecode: 'MAN01' })).id;
    await expect(svc.incidentPeople({ ...c.t, siteScope: [other] }, id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.incidentPeople({ ...c.t, managedServices: false }, id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.incidentPeople(c.t, '00000000-0000-4000-8000-000000000000')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('permissions', () => {
  const needs = (method: keyof VoiceCompareController) => Reflect.getMetadata(REQUIRE_PERMISSION, VoiceCompareController.prototype[method]) as string[];

  it('every route needs Discovery read, plus the area it is opened from', () => {
    expect(needs('people')).toEqual(['tenantdiscovery:read']);
    expect(needs('incidentPeople')).toEqual(['tenantdiscovery:read', 'inc:read']);
    expect(needs('design')).toEqual(['tenantdiscovery:read', 'build:read']);
  });
});

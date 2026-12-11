// The Validation issues tab: every issue on a site in one list, with how serious each is.
import { beforeAll, describe, expect, it } from 'vitest';
import { computeSiteDrift, planIdentityRows } from '@tvmf/db';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { BuildService } from '../../../../apps/api/src/modules/build/build.service';
import { BuildValidationService } from '../../../../apps/api/src/modules/build/build-validation.service';
import { seedCustomer, seedNumbers, seedSite, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let build: BuildService;
let siteId: string;

async function tenantUser(upn: string, name: string, enabled: boolean) {
  const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: name, data: {} } as never).returning('id').executeTakeFirstOrThrow();
  await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn, display_name: name, entra_id: `eid-${upn}`, account_enabled: enabled, enterprise_voice_enabled: true, voicemail_enabled: false } as never).execute();
}

beforeAll(async () => {
  c = await seedCustomer(handle);
  siteId = (await seedSite(c.s, { sitecode: 'NYC01' })).id;
  build = new BuildService(handle.db, new AuditService(handle.db), new BuildValidationService(handle.db), unused('discovery'), unused('documentBuilder'), unused('files'));
});

describe('siteIssues', () => {
  it('lists blocking issues first, flags a number asked for but not assigned, and leaves clean rows out', async () => {
    const [n1] = (await seedNumbers(c.s, 'NYC01', ['+12125550101'])).map((n) => n.id);
    // asked for ...0999, holds ...0101
    const dc = await c.s.insertInto('discovery_users').values({ site_id: siteId, upn: 'asked@contoso.test', display_name: 'Ada Asked', requested_number: '+12125550999' } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.updateTable('phone_numbers').set({ status: 'assigned', holder_type: 'user', holder_id: dc.id }).where('id', '=', n1).execute();
    await tenantUser('asked@contoso.test', 'Ada Asked', true);
    await tenantUser('off@contoso.test', 'Olly Off', false);
    await tenantUser('fine@contoso.test', 'Fay Fine', true);
    await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'asked@contoso.test', discovery_user_id: dc.id } as never).execute();
    await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'off@contoso.test' } as never).execute();
    await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'fine@contoso.test' } as never).execute();
    await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'ghost@contoso.test' } as never).execute();

    const rows = await build.siteIssues(c.t, siteId);
    const summary = rows.map((r) => `${r.issue.severity}:${r.upn}:${r.issue.code}`);
    expect(summary).toEqual([
      'blocking:asked@contoso.test:requested_number_mismatch',
      'blocking:ghost@contoso.test:not_in_tenant',
      'warning:off@contoso.test:account_disabled',
    ]);
    expect(rows.find((r) => r.upn === 'asked@contoso.test')?.displayName).toBe('Ada Asked');
    expect(rows.find((r) => r.upn === 'asked@contoso.test')?.issue.detail).toContain('+12125550999');
  });

  it('refuses a site id that is not an id', async () => {
    await expect(build.siteIssues(c.t, "x'; drop table")).rejects.toThrow(/site id/);
  });
});

describe('number changes', () => {
  async function liveUser(upn: string, lineUri: string | null) {
    const obj = await c.s.insertInto('tenant_objects').values({ object_type: 'user', object_key: upn, display_name: upn, data: {} } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.insertInto('tenant_users').values({ object_id: obj.id, upn, display_name: upn, entra_id: `eid-${upn}`, account_enabled: true, enterprise_voice_enabled: !!lineUri, voicemail_enabled: false, line_uri: lineUri } as never).execute();
  }
  const engineer = { id: '00000000-0000-0000-0000-000000000001', email: 'eng@example.test', displayName: 'Eng' } as never;
  const numberChange = async (upn: string) => (await build.siteIssues(c.t, siteId)).filter((r) => r.upn === upn && r.issue.code === 'number_change');

  it('flags a user who already has a different number live, and asks again if a number changes after the decision', async () => {
    await liveUser('moved@contoso.test', 'tel:+12125550200');
    await liveUser('same@contoso.test', 'tel:+12125550201');
    const moved = await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'moved@contoso.test', e164: '+12125550299', number_type: 'CallingPlan' } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'same@contoso.test', e164: '+1 (212) 555-0201', number_type: 'CallingPlan' } as never).execute();

    const [pending] = await numberChange('moved@contoso.test');
    expect(pending.issue).toMatchObject({ severity: 'warning', decision: 'pending' });
    expect(pending.issue.detail).toContain('+12125550200');
    expect(await numberChange('same@contoso.test')).toEqual([]);

    await build.decideNumberChange(c.t, engineer, 'build_users', moved.id, 'accepted');
    expect((await numberChange('moved@contoso.test'))[0].issue).toMatchObject({ severity: 'info', decision: 'accepted' });

    // the engineer picks yet another number: the old answer no longer applies
    await c.s.updateTable('build_users').set({ e164: '+12125550298' }).where('id', '=', moved.id).execute();
    expect((await numberChange('moved@contoso.test'))[0].issue.decision).toBe('pending');

    await build.decideNumberChange(c.t, engineer, 'build_users', moved.id, 'rejected');
    expect((await numberChange('moved@contoso.test'))[0].issue.decision).toBe('rejected');
    await build.decideNumberChange(c.t, engineer, 'build_users', moved.id, 'reset');
    expect((await numberChange('moved@contoso.test'))[0].issue.decision).toBe('pending');
  });

  it('Accept deploys the designed number; Reject leaves the number the user has in Teams; the text says which', async () => {
    const [{ id }] = await c.s.selectFrom('build_users').select('id').where('upn', '=', 'moved@contoso.test').execute();
    const assigns = async () => {
      const rows = await planIdentityRows(c.s, 'build_users', 'user', siteId, [id]);
      return rows[0]!.calls.filter((k) => k.cmdlet === 'Set-CsPhoneNumberAssignment' && k.parameters.PhoneNumber).length;
    };
    const detail = async () => (await numberChange('moved@contoso.test'))[0]!.issue.detail;

    expect(await assigns()).toBe(1); // undecided: the design goes ahead
    expect(await detail()).toMatch(/Accept: deployment changes the user's number to \+12125550298\. Reject: deployment leaves the user's number as it is in Teams \(\+12125550200\)/);

    await build.decideNumberChange(c.t, engineer, 'build_users', id, 'rejected');
    expect(await assigns()).toBe(0);
    expect(await detail()).toContain('Rejected: deployment leaves the user\'s number as it is in Teams (+12125550200)');

    await build.decideNumberChange(c.t, engineer, 'build_users', id, 'accepted');
    expect(await assigns()).toBe(1);
    expect(await detail()).toContain('Accepted: deployment will change the user\'s number to +12125550298');

    // a rejection stops applying once a number changes
    await build.decideNumberChange(c.t, engineer, 'build_users', id, 'rejected');
    await c.s.updateTable('build_users').set({ e164: '+12125550297' }).where('id', '=', id).execute();
    expect(await assigns()).toBe(1);
    await build.decideNumberChange(c.t, engineer, 'build_users', id, 'reset');
  });

  it('a rejected number change is listed on the drift report as kept, not counted as drift; undoing it takes it off', async () => {
    const [{ id }] = await c.s.selectFrom('build_users').select('id').where('upn', '=', 'moved@contoso.test').execute();
    const kept = async () => (await computeSiteDrift(c.s, siteId)).rows.filter((r) => r.state === 'kept');

    expect(await kept()).toEqual([]); // undecided
    await build.decideNumberChange(c.t, engineer, 'build_users', id, 'accepted');
    expect(await kept()).toEqual([]); // accepted: the design will win, nothing differs on purpose

    await build.decideNumberChange(c.t, engineer, 'build_users', id, 'rejected');
    const summary = await computeSiteDrift(c.s, siteId);
    expect(summary).toMatchObject({ drifted: 0, kept: 1 });
    expect(summary.rows.find((r) => r.state === 'kept')).toMatchObject({ rowId: id, objectType: 'user', name: 'moved@contoso.test', cmdlets: [] });
    expect(summary.rows.find((r) => r.state === 'kept')!.note).toMatch(/design has \+12125550297; Teams has \+12125550200.*rejected/);

    await build.decideNumberChange(c.t, engineer, 'build_users', id, 'reset');
    expect(await kept()).toEqual([]);
  });

  it('flags a number that differs from Site Data only once the site has been submitted', async () => {
    const [n] = await seedNumbers(c.s, 'NYC01', ['+12125550301']);
    const dc = await c.s.insertInto('discovery_users').values({ site_id: siteId, upn: 'dc@contoso.test', display_name: 'Dee Cee' } as never).returning('id').executeTakeFirstOrThrow();
    await c.s.updateTable('phone_numbers').set({ status: 'assigned', holder_type: 'user', holder_id: dc.id }).where('id', '=', n.id).execute();
    await liveUser('dc@contoso.test', null);
    await c.s.insertInto('build_users').values({ site_id: siteId, upn: 'dc@contoso.test', e164: '+12125550399', number_type: 'CallingPlan', discovery_user_id: dc.id } as never).execute();

    expect(await numberChange('dc@contoso.test')).toEqual([]); // still a draft
    await c.s.updateTable('discovery_sites').set({ review_status: 'submitted' }).where('id', '=', siteId).execute();
    const [change] = await numberChange('dc@contoso.test');
    expect(change.issue.detail).toContain('+12125550301');
    expect(change.issue.detail).not.toContain('already has');
  });

  it('will not record a decision where there is no number change', async () => {
    const [{ id }] = await c.s.selectFrom('build_users').select('id').where('upn', '=', 'same@contoso.test').execute();
    await expect(build.decideNumberChange(c.t, engineer, 'build_users', id, 'accepted')).rejects.toThrow(/no number change/);
  });
});

describe('a requested number the design answers', () => {
  // Bug report "Number not in Range": giving the user a valid number in Design & Build did not clear the issue.
  it('clears once Design & Build gives the requested number, and only records a different number chosen there', async () => {
    const site = (await seedSite(c.s, { sitecode: 'NYC09' })).id;
    await seedNumbers(c.s, 'NYC09', ['+12125559101', '+12125559102']);
    await tenantUser('req.out@contoso.test', 'Rae Out', true);
    await tenantUser('req.in@contoso.test', 'Ray In', true);
    // both asked for a number outside the site's ranges, so Site Data could give them none
    const out = await c.s.insertInto('discovery_users').values({ site_id: site, upn: 'req.out@contoso.test', requested_number: '+15550000000' } as never).returning('id').executeTakeFirstOrThrow();
    const inn = await c.s.insertInto('discovery_users').values({ site_id: site, upn: 'req.in@contoso.test', requested_number: '+12125559102' } as never).returning('id').executeTakeFirstOrThrow();
    const rOut = await c.s.insertInto('build_users').values({ site_id: site, upn: 'req.out@contoso.test', discovery_user_id: out.id } as never).returning('id').executeTakeFirstOrThrow();
    const rIn = await c.s.insertInto('build_users').values({ site_id: site, upn: 'req.in@contoso.test', discovery_user_id: inn.id } as never).returning('id').executeTakeFirstOrThrow();
    const summary = async () => (await build.siteIssues(c.t, site)).map((r) => `${r.issue.severity}:${r.upn}:${r.issue.code}`).sort();
    expect(await summary()).toEqual(['blocking:req.in@contoso.test:requested_number_mismatch', 'blocking:req.out@contoso.test:requested_number_mismatch']);

    // the engineer gives each a valid number in Design & Build
    await c.s.updateTable('build_users').set({ e164: '+12125559101', number_type: 'DirectRouting' }).where('id', '=', rOut.id).execute();
    await c.s.updateTable('build_users').set({ e164: '+12125559102', number_type: 'DirectRouting' }).where('id', '=', rIn.id).execute();
    const rows = await build.siteIssues(c.t, site);
    expect(rows.map((r) => `${r.issue.severity}:${r.upn}:${r.issue.code}`)).toEqual(['info:req.out@contoso.test:requested_number_mismatch']);
    expect(rows[0].issue.detail).toBe('The customer asked for +15550000000; the design gives +12125559101 instead.');
  });
});

// Feature request "Track Microsoft 365 voicemail groups that still need to be made".
describe('shared voicemail with no group chosen', () => {
  const GROUP = '11111111-2222-4333-8444-555555555555';
  const straightTo = (target: unknown) => ({ greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target }] } });

  it('lists each one under the auto attendant or call queue, counts it on the site, and clears once a group is chosen', async () => {
    const vmSite = (await seedSite(c.s, { sitecode: 'VMG01' })).id;
    const aa = await c.s
      .insertInto('build_auto_attendants')
      .values({ site_id: vmSite, name: 'Main number', default_call_flow: straightTo({ kind: 'user', upn: 'fine@contoso.test' }), after_hours_call_flow: straightTo({ kind: 'shared_voicemail', groupName: 'Reception voicemail' }) } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    const cq = await c.s
      .insertInto('build_call_queues')
      .values({ site_id: vmSite, name: 'Sales', language_id: 'en-GB', agents: JSON.stringify(['fine@contoso.test']), overflow: { action: 'SharedVoicemail' }, timeout: { action: 'SharedVoicemail', target: GROUP } } as never)
      .returning('id')
      .executeTakeFirstOrThrow();

    const rows = await build.siteIssues(c.t, vmSite);
    expect(rows.map((r) => [r.sheet, r.rowId, r.displayName, r.upn, r.issue.code, r.issue.severity])).toEqual([
      ['auto-attendants', aa.id, 'Main number', '', 'voicemail_group_missing', 'warning'],
      ['call-queues', cq.id, 'Sales', '', 'voicemail_group_missing', 'warning'],
    ]);
    expect(rows[0].issue.detail).toContain('After hours sends calls to shared voicemail');
    expect(rows[0].issue.detail).toContain('"Reception voicemail"');
    expect(rows[1].issue.detail).toContain('When too many calls are waiting');
    expect((await build.siteRollup(c.t)).find((r) => r.id === vmSite)?.validationIssues).toBe(2);

    // the engineer chooses the groups: the issues and the count clear
    await c.s.updateTable('build_auto_attendants').set({ after_hours_call_flow: straightTo({ kind: 'shared_voicemail', groupId: GROUP }) } as never).where('id', '=', aa.id).execute();
    await c.s.updateTable('build_call_queues').set({ overflow: { action: 'SharedVoicemail', target: GROUP } } as never).where('id', '=', cq.id).execute();
    expect(await build.siteIssues(c.t, vmSite)).toEqual([]);
    expect((await build.siteRollup(c.t)).find((r) => r.id === vmSite)?.validationIssues).toBe(0);
  });
});

// 2 Dec 2026: a call queue was made in Teams with no language.
describe('a call queue with no language', () => {
  it('is listed as a warning, counted on the site, and clears once a language is chosen', async () => {
    const langSite = (await seedSite(c.s, { sitecode: 'CQL01' })).id;
    const cq = await c.s.insertInto('build_call_queues').values({ site_id: langSite, name: 'Support', agents: JSON.stringify(['fine@contoso.test']) } as never).returning('id').executeTakeFirstOrThrow();
    const rows = await build.siteIssues(c.t, langSite);
    expect(rows.map((r) => [r.sheet, r.rowId, r.displayName, r.issue.code, r.issue.severity])).toEqual([['call-queues', cq.id, 'Support', 'call_queue_language_missing', 'warning']]);
    expect((await build.siteRollup(c.t)).find((r) => r.id === langSite)?.validationIssues).toBe(1);
    // the site's voice apps are counted, so the site page's "next step" strip knows Design & Build is populated
    expect((await build.siteRollup(c.t)).find((r) => r.id === langSite)?.counts.voiceApps).toBe(1);

    await c.s.updateTable('build_call_queues').set({ language_id: 'en-GB' }).where('id', '=', cq.id).execute();
    expect(await build.siteIssues(c.t, langSite)).toEqual([]);
    expect((await build.siteRollup(c.t)).find((r) => r.id === langSite)?.validationIssues).toBe(0);
  });
});

// Site review recommendation R1: voice app problems the deployment preview knew about are listed here, so they are seen before deploying.
describe('voice app problems from the design', () => {
  const straightTo = (target: unknown) => ({ greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'TransferCallToTarget', target }] } });
  const hangUp = { greetings: [], menu: { options: [{ dtmf: 'Automatic', action: 'DisconnectCall' }] } };
  const NINE_TO_FIVE = { type: 'weekly', weekly: { monday: [{ start: '09:00', end: '17:00' }], tuesday: [], wednesday: [], thursday: [], friday: [], saturday: [], sunday: [], complement: true } };

  it('lists each one, counts each voice app once on the site, and clears once the design is fixed', async () => {
    const site = (await seedSite(c.s, { sitecode: 'VAP01' })).id;
    const reception = await c.s
      .insertInto('build_auto_attendants')
      .values({ site_id: site, name: 'Reception', default_call_flow: hangUp, schedule: NINE_TO_FIVE, operator: { kind: 'external', number: '15555550100' } } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    const empty = await c.s.insertInto('build_call_queues').values({ site_id: site, name: 'Empty queue', language_id: 'en-GB', distribution_lists: JSON.stringify([]) } as never).returning('id').executeTakeFirstOrThrow();
    const cutOff = await c.s
      .insertInto('build_call_queues')
      .values({ site_id: site, name: 'Cut-off queue', language_id: 'en-GB', distribution_lists: JSON.stringify([]), no_agent_action: { action: 'Disconnect' } } as never)
      .returning('id')
      .executeTakeFirstOrThrow();

    // groups never read from Teams or chosen here (null) are unknown, so this queue is not flagged
    await c.s.insertInto('build_call_queues').values({ site_id: site, name: 'Unmanaged groups', language_id: 'en-GB', no_agent_action: { action: 'Disconnect' } } as never).execute();

    const rows = await build.siteIssues(c.t, site);
    expect(rows.map((r) => [r.sheet, r.rowId, r.displayName, r.issue.code, r.issue.severity])).toEqual([
      ['call-queues', cutOff.id, 'Cut-off queue', 'call_queue_hangs_up', 'warning'],
      ['call-queues', empty.id, 'Empty queue', 'call_queue_no_agents', 'warning'],
      ['auto-attendants', reception.id, 'Reception', 'auto_attendant_hangs_up', 'warning'],
      ['auto-attendants', reception.id, 'Reception', 'auto_attendant_after_hours_missing', 'warning'],
      ['auto-attendants', reception.id, 'Reception', 'outside_number_format', 'warning'],
    ]);
    expect(rows.find((r) => r.issue.code === 'outside_number_format')?.issue.detail).toContain('It is probably +15555550100.');
    // one per voice app, like a user row with two issues counts once
    expect((await build.siteRollup(c.t)).find((r) => r.id === site)?.validationIssues).toBe(3);

    await c.s
      .updateTable('build_auto_attendants')
      .set({ default_call_flow: straightTo({ kind: 'user', upn: 'fine@contoso.test' }), after_hours_call_flow: straightTo({ kind: 'call_queue', buildId: empty.id }), operator: { kind: 'external', number: '+15555550100' } } as never)
      .where('id', '=', reception.id)
      .execute();
    await c.s.updateTable('build_call_queues').set({ agents: JSON.stringify(['fine@contoso.test']) } as never).where('id', '=', empty.id).execute();
    await c.s.updateTable('build_call_queues').set({ no_agent_action: { action: 'Forward', target: '+15555550101' } } as never).where('id', '=', cutOff.id).execute();
    expect((await build.siteIssues(c.t, site)).map((r) => `${r.displayName}:${r.issue.code}`)).toEqual(['Cut-off queue:call_queue_no_agents']);
    expect((await build.siteRollup(c.t)).find((r) => r.id === site)?.validationIssues).toBe(1);
  });
});

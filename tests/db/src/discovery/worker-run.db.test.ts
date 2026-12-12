// The discovery worker (apps/worker/src/discovery/run.ts) against a real
// tenant schema, with a fake PowerShell session. Covers the ways a run used to
// lose change history or get stuck in flight.
import type { Job } from 'bullmq';
import { beforeAll, describe, expect, it } from 'vitest';
import { handleTenantDiscoveryRun, syncTenantGroups } from '../../../../apps/worker/src/discovery/run';
import type { EnqueueMailInput } from '../../../../apps/worker/src/mail/enqueue';
import type { TeamsExecutor } from '../../../../apps/worker/src/teams/executor';
import { seedConnection, seedCustomer, seedSite, seedUser, useDb, type TestCustomer } from '../helpers';

type Rec = Record<string, unknown>;

const handle = useDb();
let c: TestCustomer;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let connectionId: string;

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER');
  connectionId = (await seedConnection(c.s, engineer)).id;
});

/**
 * A signed-in Teams session that answers `query` from `answer` (return the
 * records for that cmdlet call). Everything else on TeamsExecutor is unused by
 * a discovery run.
 */
function fakeExecutor(answer: (command: string, params: Rec) => Rec[], extra: Partial<TeamsExecutor> = {}): TeamsExecutor {
  const exec = {
    alive: true,
    signedIn: true,
    graphAlive: false,
    lastUsedAt: Date.now(),
    query: async (command: string, params: Rec = {}) => answer(command, params),
  };
  // copies getters as getters (a spread would call them here)
  return Object.defineProperties(exec, Object.getOwnPropertyDescriptors(extra)) as unknown as TeamsExecutor;
}

/** Insert the run row the API would have, then run it through the worker like BullMQ would. */
async function run(
  exec: TeamsExecutor,
  data: { kind?: 'sync' | 'targeted'; scopeTypes?: string[]; targetedUpns?: string[]; filterUsers?: boolean } = {},
) {
  const { kind = 'sync', ...jobData } = data;
  const row = await c.s
    .insertInto('tenant_discovery_runs')
    .values({ connection_id: connectionId, status: 'queued', started_by: engineer.id, kind, scope_types: data.scopeTypes ?? null } as never)
    .returning('id')
    .executeTakeFirstOrThrow();
  const emails: EnqueueMailInput[] = [];
  const job = {
    data: { kind: 'tenant_discovery.run', tenantId: c.t.id, schema: c.t.schema, runId: row.id, connectionId, operatorUserId: engineer.id, ...jobData },
  } as unknown as Job;
  await handleTenantDiscoveryRun(job, handle.db, () => exec, async (m) => void emails.push(m));
  const after = await c.s.selectFrom('tenant_discovery_runs').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow();
  return { run: after, emails };
}

const versionsFor = (objectKey: string) =>
  c.s
    .selectFrom('tenant_object_versions')
    .select(['change_kind', 'changed_fields', 'run_id'])
    .where('object_key', '=', objectKey)
    .orderBy('changed_at')
    .execute();

const user = (identity: string, upn: string, more: Rec = {}): Rec => ({
  Identity: identity,
  UserPrincipalName: upn,
  DisplayName: upn.split('@')[0],
  AccountType: 'User',
  AccountEnabled: true,
  ...more,
});

describe('discovery worker', () => {
  it('a Validate check that sees a changed user records it in the history', async () => {
    let department = 'Sales';
    const exec = fakeExecutor((cmd, params) => {
      if (cmd === 'Get-CsOnlineUser' && params.Identity === 'jo@contoso.test') {
        return [user('id-jo', 'jo@contoso.test', { Department: department })];
      }
      return []; // Get-CsOnlineVoicemailUserSettings: no mailbox
    });

    const first = await run(exec, { kind: 'targeted', scopeTypes: ['user'], targetedUpns: ['jo@contoso.test'] });
    expect(first.run.status).toBe('completed');
    department = 'Finance';
    const second = await run(exec, { kind: 'targeted', scopeTypes: ['user'], targetedUpns: ['jo@contoso.test'] });
    expect(second.run.status).toBe('completed');

    expect(await versionsFor('id-jo')).toEqual([
      { change_kind: 'added', changed_fields: [], run_id: first.run.id },
      { change_kind: 'updated', changed_fields: ['Department'], run_id: second.run.id },
    ]);
    const stored = await c.s.selectFrom('tenant_users').select('department').where('upn', '=', 'jo@contoso.test').executeTakeFirstOrThrow();
    expect(stored.department).toBe('Finance');
    // a Validate check never emails
    expect([...first.emails, ...second.emails]).toEqual([]);
  });

  it('a step that fails part-way still records history for what it stored', async () => {
    // Two accounts with the same UPN but different Identity: the second
    // breaks tenant_users' unique UPN index, failing the users step after the
    // first was already written to tenant_objects.
    const exec = fakeExecutor((cmd, params) =>
      cmd === 'Get-CsOnlineUser' && String(params.Filter).includes("-like 'a*'")
        ? [user('id-alex-1', 'alex@contoso.test'), user('id-alex-2', 'alex@contoso.test')]
        : [],
    );
    const { run: r } = await run(exec, { scopeTypes: ['user'], filterUsers: false });

    expect(r.status).toBe('completed'); // a failed step is recorded, the run carries on
    expect((r.progress as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
    const obj = await c.s.selectFrom('tenant_objects').select('id').where('object_key', '=', 'id-alex-1').executeTakeFirst();
    expect(obj).toBeDefined();
    expect(await versionsFor('id-alex-1')).toEqual([{ change_kind: 'added', changed_fields: [], run_id: r.id }]);
  });

  /** Answers Get-CsOnlineUser for each UPN bucket with the users in `who` whose UPN starts with that letter. */
  const usersBy = (who: () => Rec[]) =>
    fakeExecutor((cmd, params) => {
      if (cmd !== 'Get-CsOnlineUser') return [];
      const letter = /UserPrincipalName -like '(.)\*'/.exec(String(params.Filter))?.[1];
      return letter ? who().filter((u) => String(u.UserPrincipalName).startsWith(letter)) : [];
    });
  const liveUser = (upn: string) =>
    c.s.selectFrom('tenant_users').select(['id', 'upn', 'entra_id']).where('upn', '=', upn).where('removed_at', 'is', null).execute();
  const usersErrors = (r: { progress: unknown }) =>
    ((r.progress as { errors?: { step?: string; message?: string }[] }).errors ?? []).filter((e) => /tenant_users|users/i.test(`${e.step} ${e.message}`));

  it('stores an account deleted and created again with the same UPN, and moves Site Data to it', async () => {
    let who = [user('id-sam-old', 'sam@contoso.test')];
    const exec = usersBy(() => who);
    const first = await run(exec, { scopeTypes: ['user'], filterUsers: false });
    expect(usersErrors(first.run)).toEqual([]);
    const [old] = await liveUser('sam@contoso.test');
    const site = await seedSite(c.s);
    const du = await c.s
      .insertInto('discovery_users')
      .values({ site_id: site.id, upn: 'sam@contoso.test', display_name: 'Sam', tenant_user_id: old.id } as never)
      .returning('id')
      .executeTakeFirstOrThrow();

    who = [user('id-sam-new', 'sam@contoso.test')];
    const second = await run(exec, { scopeTypes: ['user'], filterUsers: false });
    expect(usersErrors(second.run)).toEqual([]);
    const live = await liveUser('sam@contoso.test');
    expect(live).toHaveLength(1);
    expect(live[0].entra_id).toBe('id-sam-new');
    const oldNow = await c.s.selectFrom('tenant_users').select('removed_at').where('id', '=', old.id).executeTakeFirstOrThrow();
    expect(oldNow.removed_at).not.toBeNull();
    const linked = await c.s.selectFrom('discovery_users').select('tenant_user_id').where('id', '=', du.id).executeTakeFirstOrThrow();
    expect(linked.tenant_user_id).toBe(live[0].id);

    // and a third run (the old row long removed) still stores it without an error
    const third = await run(exec, { scopeTypes: ['user'], filterUsers: false });
    expect(usersErrors(third.run)).toEqual([]);
  });

  it('stores two accounts that swapped UPNs', async () => {
    let who = [user('id-kim', 'kim@contoso.test'), user('id-lee', 'lee@contoso.test')];
    const exec = usersBy(() => who);
    await run(exec, { scopeTypes: ['user'], filterUsers: false });
    who = [user('id-kim', 'lee@contoso.test'), user('id-lee', 'kim@contoso.test')];
    const { run: r } = await run(exec, { scopeTypes: ['user'], filterUsers: false });
    expect(usersErrors(r)).toEqual([]);
    expect((await liveUser('kim@contoso.test')).map((u) => u.entra_id)).toEqual(['id-lee']);
    expect((await liveUser('lee@contoso.test')).map((u) => u.entra_id)).toEqual(['id-kim']);
  });

  it('an unexpected error marks the run failed and sends exactly one completion email', async () => {
    const exec = fakeExecutor(
      (cmd) => (cmd === 'Get-CsTenant' ? [{ TenantId: 'tid', DisplayName: 'Contoso' }] : []),
      {
        // Read after the step loop, outside any per-step handling.
        get graphAlive(): boolean {
          throw new Error('boom');
        },
      },
    );
    const { run: r, emails } = await run(exec, { scopeTypes: ['tenant'] });

    expect(r.status).toBe('failed');
    expect(r.finished_at).not.toBeNull();
    expect(r.error).toMatch(/stopped unexpectedly: boom/);
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({
      template: 'discovery_completed',
      to: { email: engineer.email },
      related: { type: 'tenant_discovery_run', id: r.id },
      context: { outcome: 'failed' },
    });
    // nothing left in flight - the next run can start
    const inFlight = await c.s.selectFrom('tenant_discovery_runs').select('id').where('status', 'in', ['queued', 'running']).execute();
    expect(inFlight).toEqual([]);
  });

  it('refuses a second in-flight run (unique index, migration 0045)', async () => {
    const insert = (status: 'queued' | 'running') =>
      c.s
        .insertInto('tenant_discovery_runs')
        .values({ connection_id: connectionId, status, started_by: engineer.id } as never)
        .returning('id')
        .executeTakeFirstOrThrow();

    const first = await insert('queued');
    await expect(insert('running')).rejects.toMatchObject({ code: '23505' });
    await expect(insert('queued')).rejects.toMatchObject({ code: '23505' });

    await c.s.updateTable('tenant_discovery_runs').set({ status: 'completed', finished_at: new Date().toISOString() }).where('id', '=', first.id).execute();
    await expect(insert('queued')).resolves.toBeDefined();
  });

  it('reads the members of the groups the voice apps use, and only those', async () => {
    const c7 = await seedCustomer(handle);
    const site = (await seedSite(c7.s, { sitecode: 'MEM01' })).id;
    const TEAM = 'dddddddd-0000-4000-8000-000000000001';
    const VM = 'dddddddd-0000-4000-8000-000000000002';
    const OTHER = 'dddddddd-0000-4000-8000-000000000003';
    await c7.s
      .insertInto('build_call_queues')
      .values({ site_id: site, name: 'Support', agents: '[]', distribution_lists: JSON.stringify([TEAM]), resource_accounts: '[]', overflow: JSON.stringify({ action: 'SharedVoicemail', target: VM }), timeout: {}, routing_method: 'Attendant' } as never)
      .execute();
    const asked: string[] = [];
    const exec = fakeExecutor(() => [], {
      graphList: async (path: string) => {
        asked.push(path);
        if (path.startsWith('/groups?')) return [TEAM, VM, OTHER].map((id, i) => ({ id, displayName: `Group ${i + 1}`, mail: null }));
        if (path.startsWith(`/groups/${TEAM}/members`)) {
          return [
            { '@odata.type': '#microsoft.graph.user', displayName: 'Sam Example', userPrincipalName: 'sam@contoso.test' },
            { '@odata.type': '#microsoft.graph.group', displayName: 'Nested group' },
            { '@odata.type': '#microsoft.graph.user', displayName: 'Alex Example', userPrincipalName: 'alex@contoso.test' },
          ];
        }
        if (path.startsWith(`/groups/${VM}/members`)) throw new Error('Request_ResourceNotFound');
        return [];
      },
    } as Partial<TeamsExecutor>);
    await syncTenantGroups(c7.s, exec);
    const members = Object.fromEntries((await c7.s.selectFrom('tenant_groups').select(['object_id', 'members']).execute()).map((g) => [g.object_id, g.members]));
    // people only, by name; a group that can't be read is left unread; a group no voice app uses isn't asked about
    expect(members[TEAM]).toEqual([{ name: 'Alex Example', upn: 'alex@contoso.test' }, { name: 'Sam Example', upn: 'sam@contoso.test' }]);
    expect(members[VM]).toBeNull();
    expect(members[OTHER]).toBeNull();
    expect(asked.some((p) => p.includes(OTHER))).toBe(false);
  });
});

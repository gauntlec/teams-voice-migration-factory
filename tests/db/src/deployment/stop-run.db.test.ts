// Watching a run live and stopping it: POST :id/stop, GET :id/changes?afterSeq, and the worker's check before each command
// (apps/worker/src/deployment-stop.ts).
import { beforeAll, describe, expect, it } from 'vitest';
import { can } from '@tvmf/shared';
import { AuditService } from '../../../../apps/api/src/common/audit.service';
import { DeploymentDocumentService } from '../../../../apps/api/src/modules/deployment/deployment-document.service';
import { DeploymentService } from '../../../../apps/api/src/modules/deployment/deployment.service';
import { RunStopped, stopGuard } from '../../../../apps/worker/src/deployment-stop';
import { seedConnection, seedCustomer, seedSite, seedUser, unused, useDb, type TestCustomer } from '../helpers';

const handle = useDb();
let c: TestCustomer;
let svc: DeploymentService;
let engineer: Awaited<ReturnType<typeof seedUser>>;
let other: Awaited<ReturnType<typeof seedUser>>;
let admin: Awaited<ReturnType<typeof seedUser>>;
let siteId: string;
let connectionId: string;

const newRun = async (status: 'queued' | 'running' | 'completed', mode: 'dry_run' | 'execute' = 'execute') =>
  (
    await c.s
      .insertInto('deployments')
      .values({ connection_id: connectionId, mode, scope: { siteId, sheets: ['users'] }, status, created_by: engineer.id, summary: {}, started_at: status === 'queued' ? null : new Date().toISOString() } as never)
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id;

beforeAll(async () => {
  c = await seedCustomer(handle);
  engineer = await seedUser(handle, 'ENGINEER', { displayName: 'Alex Example' });
  other = await seedUser(handle, 'ENGINEER');
  admin = await seedUser(handle, 'SUPER_ADMIN', { displayName: 'Sam Example' });
  siteId = (await seedSite(c.s, { sitecode: 'LTN01' })).id;
  connectionId = (await seedConnection(c.s, engineer)).id;
  svc = new DeploymentService(handle.db, unused('queue'), new AuditService(handle.db), unused('files'), new DeploymentDocumentService());
});

describe('Stop', () => {
  it('needs the permission to run live deployments', () => {
    expect(can('ENGINEER', 'deployment:execute')).toBe(true);
    expect(can('SUPER_ADMIN', 'deployment:execute')).toBe(true);
    expect(can('PROJECT_MANAGER', 'deployment:execute')).toBe(false);
    expect(can('CUSTOMER', 'deployment:execute')).toBe(false);
  });

  it('is only for the engineer who started the run, or a Super Admin', async () => {
    const id = await newRun('running');
    await expect(svc.requestStop(c.t, other, id)).rejects.toThrow(/Only the engineer who started this run/);
    await svc.requestStop(c.t, admin, id);
    const row = await c.s.selectFrom('deployments').select(['stop_requested_at', 'stop_requested_by', 'status']).where('id', '=', id).executeTakeFirstOrThrow();
    expect(row.stop_requested_at).not.toBeNull();
    expect(row.stop_requested_by).toBe(admin.id);
    // Stop only asks: the run is still running until the worker reaches its next command
    expect(row.status).toBe('running');
    expect((await svc.getDeployment(c.t, id)).stopped_by_name).toBe('Sam Example');
  });

  it('is only for a running run, and pressing it twice is the same as once', async () => {
    await expect(svc.requestStop(c.t, engineer, await newRun('queued'))).rejects.toThrow(/has not started yet/);
    await expect(svc.requestStop(c.t, engineer, await newRun('completed'))).rejects.toThrow(/already finished/);
    const id = await newRun('running', 'dry_run');
    const first = await svc.requestStop(c.t, engineer, id);
    const second = await svc.requestStop(c.t, engineer, id);
    expect(second.stopRequestedAt).toEqual(first.stopRequestedAt);
    const audit = await c.s.selectFrom('audit_log').select('action').where('action', '=', 'deployment.stop_requested').where('target_id', '=', id).execute();
    expect(audit).toHaveLength(1);
    const listed = (await svc.listDeployments(c.t, siteId)).find((r) => r.id === id)!;
    expect(listed).toMatchObject({ stopped_by_name: 'Alex Example', changes_done: 0 });
  });
});

describe('the worker before each command', () => {
  it('shows the command as the current step, masked, and clears it after', async () => {
    const id = await newRun('running');
    const live = stopGuard(c.s, id);
    await live.beforeCommand({ cmdlet: 'Set-Thing', parameters: { Identity: 'a@contoso.test', Password: 'not-shown' }, objectType: 'user' });
    const step = (await c.s.selectFrom('deployments').select('current_step').where('id', '=', id).executeTakeFirstOrThrow()).current_step;
    expect(step).toMatchObject({ command: "Set-Thing -Identity 'a@contoso.test' -Password '***'", objectType: 'user' });
    expect(JSON.stringify(step)).not.toContain('not-shown');
    await live.clearStep();
    expect((await c.s.selectFrom('deployments').select('current_step').where('id', '=', id).executeTakeFirstOrThrow()).current_step).toBeNull();
  });

  it('stops instead of sending the next command once Stop was pressed', async () => {
    const id = await newRun('running');
    const live = stopGuard(c.s, id);
    await live.beforeCommand({ cmdlet: 'Set-One', parameters: {}, objectType: 'user' });
    await live.clearStep();
    await svc.requestStop(c.t, engineer, id);
    const err = await live.beforeCommand({ cmdlet: 'Set-Two', parameters: {}, objectType: 'user' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RunStopped);
    expect((err as RunStopped).stoppedBy).toBe(engineer.id);
    expect((await c.s.selectFrom('deployments').select('current_step').where('id', '=', id).executeTakeFirstOrThrow()).current_step).toBeNull();
  });
});

describe('the Live window', () => {
  it('reads only the changes after the last one it has', async () => {
    const id = await newRun('running');
    for (const seq of [1, 2, 3]) {
      await c.s
        .insertInto('deployment_changes')
        .values({ deployment_id: id, seq, correlation_id: `${id}:${seq}`, object_type: 'user', cmdlet: `Set-${seq}`, parameters: {}, before: {}, after: {}, result: 'applied' } as never)
        .execute();
    }
    expect((await svc.changes(c.t, id)).map((r) => r.seq)).toEqual([1, 2, 3]);
    expect((await svc.changes(c.t, id, 1)).map((r) => r.seq)).toEqual([2, 3]);
    expect(await svc.changes(c.t, id, 3)).toEqual([]);
  });
});

describe('a run stopped part way', () => {
  it('still offers the rollback script for what it applied', async () => {
    const id = await newRun('running');
    await c.s
      .insertInto('deployment_changes')
      .values({ deployment_id: id, seq: 1, correlation_id: `${id}:1`, object_type: 'user', cmdlet: 'Grant-CsTeamsCallingPolicy', parameters: { Identity: 'a@contoso.test', PolicyName: 'AllowCalling' }, before: { TeamsCallingPolicy: 'Old' }, after: {}, result: 'applied' } as never)
      .execute();
    await svc.requestStop(c.t, engineer, id);
    await c.s.updateTable('deployments').set({ status: 'cancelled', finished_at: new Date().toISOString(), summary: { applied: 1, failed: 0, skipped: 0, whatif: 0, total: 1 } }).where('id', '=', id).execute();
    const { content } = await svc.rollbackScript(c.t, engineer, id);
    expect(content).toContain('Grant-CsTeamsCallingPolicy');
  });
});

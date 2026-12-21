import { BadRequestException, ConflictException, ForbiddenException, Injectable, Optional, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import {
  annotateDrift,
  annotateRowActivity,
  rowsStillSettling,
  siteRowActivity,
  computeSiteDrift,
  expandScopeWithDependencies,
  platformDb,
  previewSiteChanges,
  tenantDb,
} from '@tvmf/db';
import {
  DEPLOYMENT_SHEETS,
  renderRollbackScript,
  scheduledRunProblem,
  type CreateDeploymentInput,
  type DeploymentPreviewQuery,
  type DeploymentPreviewRow,
  type DeploymentSiteRollup,
  type SiteDriftSummary,
  type FileRow,
  type GenerateDeploymentDocumentInput,
} from '@tvmf/shared';
import { assertNoMaintenanceFreeze, loadMaintenanceNotice } from '../../platform-ops/maintenance';
import { AuditService } from '../../common/audit.service';
import type { AuthedUser, TenantContext } from '../../common/request';
import { DocumentBrandingService } from '../branding/document-branding.service';
import { InjectDb, type Db } from '../../db/db.module';
import { InjectDeployQueue, type Queue } from '../../queue/queue.module';
import { assertSiteInScope } from '../data-collection/site-scope';
import { FilesService } from '../files/files.service';
import { DeploymentDocumentService } from './deployment-document.service';

type SheetName = 'emergency' | 'users' | 'caps' | 'resource_accounts' | 'shared_calling_policies' | 'call_queues' | 'auto_attendants';

@Injectable()
export class DeploymentService {
  constructor(
    @InjectDb() private readonly db: Db,
    @InjectDeployQueue() private readonly queue: Queue,
    private readonly audit: AuditService,
    private readonly files: FilesService,
    private readonly documentBuilder: DeploymentDocumentService,
    /** whose branding change recordings carry (docs/BRANDING.md); optional so tests can leave it out (Voxshift's) */
    @Optional() private readonly branding?: DocumentBrandingService,
  ) {}

  /* ============================ site rollup ============================ */

  async siteRollup(t: TenantContext): Promise<DeploymentSiteRollup[]> {
    const s = tenantDb(this.db, t.schema);
    const sites = await s.selectFrom('discovery_sites').select(['id', 'sitecode', 'name', 'mode', 'review_status', 'accepted_at']).orderBy('sitecode').execute();
    if (sites.length === 0) return [];
    const siteIds = sites.map((si) => si.id);

    const [users, caps, ras, deployments, drift] = await Promise.all([
      s.selectFrom('build_users').select(['id', 'site_id']).where('site_id', 'in', siteIds).execute(),
      s.selectFrom('build_caps').select(['id', 'site_id']).where('site_id', 'in', siteIds).execute(),
      s.selectFrom('build_resource_accounts').select(['id', 'site_id']).where('site_id', 'in', siteIds).execute(),
      // One row per site (its own latest), not the tenant's latest 500 rows
      // overall - a flat `.limit(500)` silently dropped a quieter site's
      // whole history once other sites' activity pushed it out of that
      // tenant-wide window (confirmed live on a busy tenant this session).
      s
        .selectFrom('deployments')
        .select(['id', 'mode', 'status', 'created_at', 'summary', sql<string>`scope->>'siteId'`.as('site_id')])
        .distinctOn(sql`scope->>'siteId'`)
        .orderBy(sql`scope->>'siteId'`)
        .orderBy('created_at', 'desc')
        .execute(),
      s.selectFrom('deployment_drift').select(['site_id', 'drifted', 'awaiting_sync', 'computed_at']).execute(),
    ]);
    const driftBySite = new Map(drift.map((d) => [d.site_id, d]));

    const lastDeploymentBySite = new Map<string, (typeof deployments)[number]>();
    for (const d of deployments) {
      if (d.site_id && !lastDeploymentBySite.has(d.site_id)) lastDeploymentBySite.set(d.site_id, d);
    }
    const countOf = (rows: { site_id: string }[], siteId: string) => rows.filter((r) => r.site_id === siteId).length;

    return sites.map((site) => {
      const last = lastDeploymentBySite.get(site.id);
      return {
        id: site.id,
        sitecode: site.sitecode,
        name: site.name,
        counts: {
          users: countOf(users, site.id),
          caps: countOf(caps, site.id),
          resourceAccounts: countOf(ras, site.id),
        },
        lastDeployment: last
          ? {
              id: last.id,
              mode: last.mode as 'dry_run' | 'execute',
              status: last.status,
              createdAt: String(last.created_at),
              failed: Number((last.summary as Record<string, number> | null)?.failed ?? 0),
            }
          : null,
        drift: (() => {
          const d = driftBySite.get(site.id);
          return d ? { drifted: d.drifted, awaitingSync: d.awaiting_sync, computedAt: new Date(d.computed_at).toISOString() } : null;
        })(),
        siteMode: site.mode,
        siteDataReview: { status: site.review_status, acceptedAt: site.accepted_at ? new Date(site.accepted_at).toISOString() : null },
      };
    });
  }

  /* ============================== preview =============================== */

  /**
   * Read-only "what would this deploy right now" preview - see previewSiteChanges in @tvmf/db, shared with the worker's drift check.
   */
  async previewChanges(t: TenantContext, query: DeploymentPreviewQuery): Promise<DeploymentPreviewRow[]> {
    assertSiteInScope(t, query.siteId);
    const s = tenantDb(this.db, t.schema);
    const rows = await previewSiteChanges(s, query);
    await annotateDrift(s, rows);
    annotateRowActivity(rows, await siteRowActivity(s, query.siteId));
    return rows;
  }

  /** A site's drift, worked out fresh from the stored live state (and saved, so the site card's count follows). */
  async siteDrift(t: TenantContext, siteId: string): Promise<SiteDriftSummary> {
    assertSiteInScope(t, siteId);
    return computeSiteDrift(tenantDb(this.db, t.schema), siteId);
  }

  /**
   * Generates the branded "change recording" .docx for a site's planned
   * changes (per the user's own framing: "describes what the changes are
   * going to do and include the actual powershell commands") and stores it
   * via FilesService - not tied to any specific `deployments` row, since it
   * describes the live preview, generated before any run happens. rowIds
   * omitted = whole site.
   */
  async generateChangeDocument(
    t: TenantContext,
    user: AuthedUser,
    siteId: string,
    input: GenerateDeploymentDocumentInput,
  ): Promise<FileRow> {
    assertSiteInScope(t, siteId);
    const site = await tenantDb(this.db, t.schema)
      .selectFrom('discovery_sites')
      .select(['id', 'sitecode', 'name'])
      .where('id', '=', siteId)
      .executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');

    const rows = await this.previewChanges(t, {
      siteId,
      sheets: [...DEPLOYMENT_SHEETS],
      rowIds: input.rowIds,
    });

    const generatedAt = new Date();
    const data = await this.documentBuilder.build({
      brand: await this.branding?.forDocuments(t.id),
      tenantName: t.name,
      siteName: site.name ?? site.sitecode,
      sitecode: site.sitecode,
      mode: 'dry_run',
      generatedBy: user.displayName,
      generatedAt,
      rows,
    });

    const file = await this.files.store(t, {
      category: 'deployment_change_document',
      sourceType: 'deployment_site',
      sourceId: siteId,
      siteId,
      filename: `${site.sitecode}-change-recording-${generatedAt.toISOString().slice(0, 10)}.docx`,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data,
      uploadedBy: user.id,
      metadata: { rowCount: rows.length, rowIds: input.rowIds ?? null },
    });

    await this.audit.tenant(t.schema, 'deployment.document_generated', {
      actor: { id: user.id, email: user.email },
      targetType: 'file',
      targetId: file.id,
      detail: { siteId, rowCount: rows.length },
    });

    return file;
  }

  /* ============================ connections ============================ */

  async startConnection(t: TenantContext, user: AuthedUser, tenantDomain?: string) {
    // A sign-in made now would die with the worker restart minutes later.
    await assertNoMaintenanceFreeze(this.db, 'customer-tenant sign-in');
    const conn = await tenantDb(this.db, t.schema)
      .insertInto('connections')
      .values({
        started_by: user.id,
        method: 'device_code',
        status: 'pending',
        tenant_domain: tenantDomain ?? null,
        // No Graph sign-in happens here (device-code auth goes straight into
        // the MicrosoftTeams PowerShell module - see docs/SECURITY.md), so
        // there's no meaningful scope list to record.
        scopes: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await this.queue.add('connection.start', {
      kind: 'connection.start',
      tenantId: t.id,
      schema: t.schema,
      connectionId: conn.id,
      operatorUserId: user.id,
      tenantDomain: tenantDomain ?? null,
    });

    await this.audit.tenant(t.schema, 'deployment.connection_started', {
      actor: { id: user.id, email: user.email },
      targetType: 'connection',
      targetId: conn.id,
      detail: { tenantDomain },
    });
    await this.audit.platform('deployment.connection_started', {
      actor: { id: user.id, email: user.email },
      tenantId: t.id,
      targetType: 'connection',
      targetId: conn.id,
    });
    return conn;
  }

  listConnections(t: TenantContext) {
    return tenantDb(this.db, t.schema)
      .selectFrom('connections')
      .selectAll()
      .orderBy('started_at', 'desc')
      .limit(50)
      .execute();
  }

  async getConnection(t: TenantContext, id: string) {
    const row = await tenantDb(this.db, t.schema)
      .selectFrom('connections')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('connection not found');
    return row;
  }

  async createDeployment(
    t: TenantContext,
    user: AuthedUser,
    input: CreateDeploymentInput,
    can: (p: 'deployment:execute') => boolean,
    /** Set by a service request's Deploy tab: a clean live run moves that request to Deployed (see the worker). */
    link?: { serviceRequestId: string; agentId?: string; proposalId?: string },
  ) {
    if (input.mode === 'execute' && !can('deployment:execute')) {
      throw new ForbiddenException('Missing permission: deployment:execute');
    }
    // Scheduled cutover: only a live run waits for its window (a What-If is safe to run now), within the sign-in's reach.
    if (input.runAt) {
      if (input.mode !== 'execute') throw new BadRequestException('Only a live deployment can be scheduled - run the What-If now.');
      const notice = await loadMaintenanceNotice(this.db);
      const problem = scheduledRunProblem(input.runAt, new Date(), notice?.startsAt ?? null);
      if (problem) throw new BadRequestException(problem);
    }
    // A run started now would be failed by the worker restart of a scheduled update.
    await assertNoMaintenanceFreeze(this.db, input.mode === 'execute' ? 'live deployment' : 'What-If run');
    // A tenant property, not a role property - even a Super Admin with
    // deployment:execute must be blocked here. Re-checked independently in
    // the worker right before the cmdlet actually goes out - see docs/SECURITY.md.
    if (input.mode === 'execute' && t.teamsReadOnly) {
      throw new ForbiddenException(
        'This customer tenant is set to read-only - live changes are disabled. Run a dry run, or ask a Super Admin to turn off read-only mode first.',
      );
    }
    // Same hard stop generateChangeDocument already applies - a requested
    // number that doesn't match what's actually assigned must be resolved
    // before ANY deploy path runs, not just before the change document.
    const conn = await this.getConnection(t, input.connectionId);
    if (conn.started_by !== user.id && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'This customer-tenant session belongs to another engineer. Start your own connection, or ask a Super Admin.',
      );
    }
    if (conn.status !== 'active') {
      throw new ForbiddenException('Connection is not active - sign in to the customer tenant first');
    }
    // A second live run on this connection would interleave with the first in
    // the shared pwsh session (the worker also serialises them, this just gives
    // an immediate answer, e.g. to a double-clicked Deploy).
    if (input.mode === 'execute') {
      const inFlight = await tenantDb(this.db, t.schema)
        .selectFrom('deployments')
        .select('id')
        .where('connection_id', '=', conn.id)
        .where('mode', '=', 'execute')
        .where('status', 'in', ['queued', 'running'])
        .executeTakeFirst();
      if (inFlight) {
        throw new ConflictException('A live deployment is already queued or running on this connection. Wait for it to finish, then deploy again.');
      }
    }

    const s = tenantDb(this.db, t.schema);
    const { sheets, rowIds, autoIncludedRowIds } = await expandScopeWithDependencies(
      s,
      input.scope.siteId,
      input.scope.sheets,
      input.scope.rowIds,
    );
    // The plan can't see a live run's changes until they have been read back from Teams, so sending the same rows again now would
    // repeat every change, and only the first run could be re-checked. A What-If sends nothing, so it isn't held up.
    if (input.mode === 'execute') {
      const settling = rowsStillSettling(await siteRowActivity(s, input.scope.siteId), rowIds);
      if (settling > 0) {
        throw new ConflictException(
          rowIds?.length
            ? `${settling} of the selected row${rowIds.length === 1 ? ' was' : 's were'} deployed moments ago and ${settling === 1 ? 'is' : 'are'} still being checked in Teams. Wait for the check to finish (about a minute), or untick ${settling === 1 ? 'it' : 'them'}.`
            : 'Rows on this site were deployed moments ago and are still being checked in Teams. Wait for the check to finish (about a minute), then deploy again.',
        );
      }
    }

    // autoIncludedRowIds isn't part of createDeploymentSchema (the client
    // never sends it) - stashed onto the stored/queued scope purely so Run
    // History can show "+N rows included automatically" for this run. The
    // `deployments.scope` column is untyped jsonb, and this object is never
    // re-validated against the request schema, so the extra key is safe.
    // serviceRequestId likewise never comes from the client's own scope - only
    // ServiceRequestsService.deploy passes `link`, after its own checks.
    const scope = { ...input.scope, sheets, rowIds, autoIncludedRowIds, ...(link ? { serviceRequestId: link.serviceRequestId, ...(link.agentId ? { agentId: link.agentId, proposalId: link.proposalId } : {}) } : {}) };

    const dep = await s
      .insertInto('deployments')
      .values({
        connection_id: conn.id,
        mode: input.mode,
        scope,
        status: 'queued',
        created_by: user.id,
        summary: {},
        run_at: input.runAt ? new Date(input.runAt).toISOString() : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    // jobId = the deployment, so a scheduled run can be taken off the queue again (cancelScheduled).
    const delay = input.runAt ? Math.max(0, Date.parse(input.runAt) - Date.now()) : 0;
    await this.queue.add('deployment.run', {
      kind: 'deployment.run',
      tenantId: t.id,
      schema: t.schema,
      connectionId: conn.id,
      deploymentId: dep.id,
      mode: input.mode,
      scope,
      operatorUserId: user.id,
    }, { jobId: dep.id, ...(delay ? { delay } : {}) });

    await this.audit.tenant(t.schema, 'deployment.queued', {
      actor: { id: user.id, email: user.email },
      targetType: 'deployment',
      targetId: dep.id,
      detail: { mode: input.mode, scope, ...(input.runAt ? { runAt: dep.run_at } : {}) },
    });
    await this.audit.platform('deployment.queued', {
      actor: { id: user.id, email: user.email },
      tenantId: t.id,
      targetType: 'deployment',
      targetId: dep.id,
      detail: { mode: input.mode },
    });
    return dep;
  }

  /** Cancels a scheduled live run that has not started: off the queue, and recorded as cancelled. */
  async cancelScheduled(t: TenantContext, user: AuthedUser, id: string) {
    const s = tenantDb(this.db, t.schema);
    const dep = await s.selectFrom('deployments').select(['id', 'status', 'run_at', 'created_by', 'scope']).where('id', '=', id).executeTakeFirst();
    if (!dep) throw new NotFoundException('deployment not found');
    assertSiteInScope(t, (dep.scope as { siteId: string }).siteId);
    if (dep.created_by !== user.id && user.role !== 'SUPER_ADMIN') throw new ForbiddenException('Only the engineer who scheduled this run, or a Super Admin, can cancel it.');
    if (dep.status !== 'queued' || !dep.run_at) throw new ConflictException('Only a scheduled run that has not started can be cancelled.');
    const res = await s.updateTable('deployments').set({ status: 'cancelled', finished_at: new Date().toISOString() }).where('id', '=', id).where('status', '=', 'queued').executeTakeFirst();
    if (!Number(res.numUpdatedRows)) throw new ConflictException('The run has just started - it can no longer be cancelled.');
    await (await this.queue.getJob(id))?.remove().catch(() => undefined);
    await this.audit.tenant(t.schema, 'deployment.cancelled', { actor: { id: user.id, email: user.email }, targetType: 'deployment', targetId: id, detail: { runAt: dep.run_at } });
    return { ok: true };
  }

  /**
   * Stop on the Deployment page (docs/DEPLOYMENT.md "Stopping a run"): marks a running run to stop. The worker checks before each
   * command and stops there (apps/worker/src/deployment-stop.ts); the command in progress always finishes. Only the engineer who
   * started the run, or a Super Admin. Pressing it twice is the same as once.
   */
  async requestStop(t: TenantContext, user: AuthedUser, id: string) {
    const s = tenantDb(this.db, t.schema);
    const dep = await s.selectFrom('deployments').select(['id', 'status', 'mode', 'created_by', 'scope', 'stop_requested_at']).where('id', '=', id).executeTakeFirst();
    if (!dep) throw new NotFoundException('deployment not found');
    assertSiteInScope(t, (dep.scope as { siteId?: string } | null)?.siteId ?? '');
    if (dep.created_by !== user.id && user.role !== 'SUPER_ADMIN') throw new ForbiddenException('Only the engineer who started this run, or a Super Admin, can stop it.');
    if (dep.status === 'queued') throw new ConflictException(`This run has not started yet.${dep.mode === 'execute' ? ' A scheduled run can be cancelled on Run history.' : ''}`);
    if (dep.status !== 'running') throw new ConflictException('This run has already finished.');
    if (dep.stop_requested_at) return { ok: true, stopRequestedAt: dep.stop_requested_at };
    const res = await s
      .updateTable('deployments')
      .set({ stop_requested_at: new Date().toISOString(), stop_requested_by: user.id })
      .where('id', '=', id)
      .where('status', '=', 'running')
      .where('stop_requested_at', 'is', null)
      .returning('stop_requested_at')
      .executeTakeFirst();
    if (!res) {
      const now = await s.selectFrom('deployments').select(['status', 'stop_requested_at']).where('id', '=', id).executeTakeFirstOrThrow();
      if (now.status === 'running' && now.stop_requested_at) return { ok: true, stopRequestedAt: now.stop_requested_at };
      throw new ConflictException('This run has just finished.');
    }
    await this.audit.tenant(t.schema, 'deployment.stop_requested', { actor: { id: user.id, email: user.email }, targetType: 'deployment', targetId: id, detail: { mode: dep.mode } });
    await this.audit.platform('deployment.stop_requested', { actor: { id: user.id, email: user.email }, tenantId: t.id, targetType: 'deployment', targetId: id, detail: { mode: dep.mode } });
    return { ok: true, stopRequestedAt: res.stop_requested_at };
  }

  /** Who pressed Stop, by name, for the screen's "Stopped by ..." (users live in the platform schema). */
  private async withStopNames<R extends { stop_requested_by: string | null }>(rows: R[]): Promise<(R & { stopped_by_name: string | null })[]> {
    const ids = [...new Set(rows.map((r) => r.stop_requested_by).filter((v): v is string => !!v))];
    const users = ids.length ? await platformDb(this.db).selectFrom('users').select(['id', 'display_name', 'email']).where('id', 'in', ids).execute() : [];
    const names = new Map(users.map((u) => [u.id, u.display_name || u.email]));
    return rows.map((r) => ({ ...r, stopped_by_name: r.stop_requested_by ? (names.get(r.stop_requested_by) ?? null) : null }));
  }

  async listDeployments(t: TenantContext, siteId?: string) {
    const s = tenantDb(this.db, t.schema);
    let q = s.selectFrom('deployments').selectAll();
    if (siteId) q = q.where(sql<boolean>`scope->>'siteId' = ${siteId}`);
    const rows = await this.withStopNames(await q.orderBy('created_at', 'desc').limit(50).execute());
    // how far a running run has got, for the screen: its summary is only written at the end
    const running = rows.filter((r) => r.status === 'running').map((r) => r.id);
    if (running.length === 0) return rows;
    const done = await s.selectFrom('deployment_changes').select(['deployment_id', (eb) => eb.fn.countAll<string>().as('n')]).where('deployment_id', 'in', running).groupBy('deployment_id').execute();
    const counts = new Map(done.map((d) => [d.deployment_id, Number(d.n)]));
    return rows.map((r) => (r.status === 'running' ? { ...r, changes_done: counts.get(r.id) ?? 0 } : r));
  }

  async getDeployment(t: TenantContext, id: string) {
    const row = await tenantDb(this.db, t.schema)
      .selectFrom('deployments')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('deployment not found');
    const [named] = await this.withStopNames([row]);
    return named!;
  }

  /** afterSeq: only the changes after that one - the Live window asks for what is new every 2 seconds. */
  changes(t: TenantContext, id: string, afterSeq?: number) {
    let q = tenantDb(this.db, t.schema).selectFrom('deployment_changes').selectAll().where('deployment_id', '=', id);
    if (afterSeq !== undefined) q = q.where('seq', '>', afterSeq);
    return q.orderBy('seq').execute();
  }

  /**
   * The reverse PowerShell script for a live run, built from its
   * deployment_changes (renderRollbackScript). Only generated and handed over -
   * Voxshift never runs it. Offered for any live run that applied something,
   * including one that stopped part-way (failed, or stopped with Stop).
   */
  async rollbackScript(t: TenantContext, user: AuthedUser, id: string) {
    const s = tenantDb(this.db, t.schema);
    const dep = await this.getDeployment(t, id);
    assertSiteInScope(t, (dep.scope as { siteId?: string } | null)?.siteId ?? '');
    if (dep.mode !== 'execute') throw new BadRequestException('Only a live run changes the tenant, so only a live run has a rollback script.');
    // A run stopped part way (Stop) is finished too, and may well need putting back.
    const stopped = dep.status === 'cancelled' && !!dep.stop_requested_at;
    if (dep.status !== 'completed' && dep.status !== 'failed' && !stopped) throw new ConflictException('This run has not finished yet.');
    const changes = await s
      .selectFrom('deployment_changes')
      .select(['seq', 'object_type', 'cmdlet', 'parameters', 'before', 'after', 'result'])
      .where('deployment_id', '=', id)
      .orderBy('seq')
      .execute();
    if (!changes.some((c) => c.result === 'applied')) throw new BadRequestException('Nothing in this run was applied, so there is nothing to roll back.');
    const content = renderRollbackScript(
      changes.map((c) => ({
        seq: c.seq,
        object_type: c.object_type,
        cmdlet: c.cmdlet,
        parameters: c.parameters as Record<string, unknown> | null,
        before: c.before as Record<string, unknown> | null,
        after: c.after as Record<string, unknown> | null,
        result: c.result,
      })),
      { deploymentId: id, finishedAt: dep.finished_at ? new Date(dep.finished_at).toISOString() : null },
    );
    await this.audit.tenant(t.schema, 'deployment.rollback_script_downloaded', {
      actor: { id: user.id, email: user.email },
      targetType: 'deployment',
      targetId: id,
      detail: { applied: changes.filter((c) => c.result === 'applied').length },
    });
    return { filename: `rollback-${id}.ps1`, content };
  }

  scripts(t: TenantContext, id: string) {
    return tenantDb(this.db, t.schema)
      .selectFrom('deployment_scripts')
      .selectAll()
      .where('deployment_id', '=', id)
      .execute();
  }
}

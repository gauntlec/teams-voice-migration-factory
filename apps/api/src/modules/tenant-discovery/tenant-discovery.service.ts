import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { sql, type Kysely, type SqlBool } from 'kysely';
import { customerMicrosoftTenant, forgetMicrosoftTenant, forgetTeamsNumbers, lastDiscoverySyncAt, loadVoiceProfiles, platformDb, siteSuggestions, tenantDb, type DB } from '@tvmf/db';
import {
  matchSitecodeFromName,
  RESOURCE_ACCOUNT_APPLICATION_IDS,
  TENANT_OBJECT_TYPES,
  type Paginated,
  type TenantConnectionInfo,
  type TenantDiscoverySummary,
  type TenantEndpoint,
  type TenantColumnValuesQuery,
  type TenantGroupsQuery,
  type TenantGroupSummary,
  type TenantObjectType,
  type TenantObjectVersion,
  type TenantObjectsQuery,
  type TenantResourceAccountsImportInput,
  type TenantUsersImportInput,
  type AddFromDiscoveryItemResult,
  autoAttendantFields,
  autoAttendantToWizard,
  callQueueFields,
  callQueueToWizard,
  isCommonAreaPhone,
  liveAutoAttendantToStructured,
  parseLiveCallTarget,
  type AutoAttendantCallableEntity,
  type LiveCallableEntityRef,
  type VoiceAppFields,
  buildLicenceReport,
  compareVoiceProfiles,
  type LicenceFinding,
  TENANT_POLICY_TYPES,
  type LiveCallingSettings,
  type VoiceCompareRow,
  type VoiceProfile,
  LIST_FILTER_BLANK,
  LIST_FILTER_NOT_BLANK,
  DISCOVERY_LOOKUP_MAX_ROUNDS,
  DISCOVERY_LOOKUP_MAX_TOTAL_IDS,
  liveObjectIdsIn,
  type TenantDiscoveryLookup,
  type TenantDiscoveryLookupQuery,
} from '@tvmf/shared';
import { AuditService } from '../../common/audit.service';
import { assertListQuery, listColumnValues, listOrder, orderByList, whereListFilters } from '../../common/list-query';
import { assertNoMaintenanceFreeze, currentMaintenance } from '../../platform-ops/maintenance';
import type { AuthedUser, TenantContext } from '../../common/request';
import { InjectDb, type Db } from '../../db/db.module';
import { InjectDeployQueue, type Queue } from '../../queue/queue.module';
import { DataCollectionService } from '../data-collection/data-collection.service';
import { assertSiteInScope } from '../data-collection/site-scope';
import { TelephonyService } from '../data-collection/data-collection.telephony.service';
import { DeploymentService } from '../deployment/deployment.service';
import {
  CHANGE_LIST_COLUMNS,
  CHANGE_LIST_ORDER,
  CHANGE_LIST_TIE,
  GROUP_LIST_COLUMNS,
  GROUP_LIST_ORDER,
  GROUP_LIST_TIE,
  OBJECT_LIST_ORDER,
  OBJECT_LIST_TIE,
  objectListColumns,
  POLICY_LIST_COLUMNS,
  POLICY_LIST_ORDER,
  POLICY_LIST_TIE,
  SITE_FROM_NUMBER,
  USER_LIST_ORDER,
  USER_LIST_TIE,
  userListColumns,
} from './discovery-lists';

type Scoped = ReturnType<typeof tenantDb>;
const actorOf = (u: AuthedUser) => ({ id: u.id, email: u.email });

function settingsOf(
  row: { filter_users: boolean; notify_on_complete: boolean; auto_add_by_number_range: boolean; auto_add_last_at: string | null; auto_add_last_summary: Record<string, unknown> | null } | undefined,
): TenantDiscoverySummary['settings'] {
  const last = row?.auto_add_last_at ? row.auto_add_last_summary : null;
  return {
    filterUsers: row?.filter_users ?? true,
    notifyOnComplete: row?.notify_on_complete ?? true,
    autoAddByNumberRange: row?.auto_add_by_number_range ?? false,
    autoAddLast: row?.auto_add_last_at
      ? { at: new Date(row.auto_add_last_at).toISOString(), added: Number(last?.added ?? 0), skipped: Number(last?.skipped ?? 0), bySite: (last?.bySite ?? {}) as Record<string, number> }
      : null,
  };
}
const stripTel = (v: string | null | undefined): string | null => {
  const raw = String(v ?? '').replace(/^tel:/i, '').trim();
  return raw || null;
};

/** Columns the UI needs from `tenant_users` (never the raw object). */
const USER_COLS = [
  'u.id',
  'u.object_id',
  'u.upn',
  'u.entra_id',
  'u.display_name',
  'u.account_type',
  'u.account_enabled',
  'u.enterprise_voice_enabled',
  'u.line_uri',
  'u.telephone_numbers',
  'u.feature_types',
  'u.assigned_plans',
  'u.usage_location',
  'u.department',
  'u.job_title',
  'u.interpreted_user_type',
  'u.policies',
  'u.effective_policy_assignments',
  'u.when_changed',
  'u.last_seen_run_id',
  'u.removed_at',
] as const;

/** A whole Entra Object ID; Graph returns them lower-case, which is how `tenant_groups.object_id` is stored. */
const GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Discovery: a point-in-time inventory of the customer's live Teams tenant.
 * The API only orchestrates (connection -> run -> queue) and serves the stored
 * snapshot; the worker does the actual sign-in and PowerShell queries.
 * See docs/DISCOVERY.md.
 */
@Injectable()
export class TenantDiscoveryService {
  constructor(
    @InjectDb() private readonly db: Db,
    @InjectDeployQueue() private readonly queue: Queue,
    private readonly audit: AuditService,
    private readonly deployments: DeploymentService,
    /** Site Data, also used by Design & Build's "Copy to Site Data" (BuildService.copyToSiteData). */
    readonly dataCollection: DataCollectionService,
    private readonly telephony: TelephonyService,
  ) {}

  private s(t: TenantContext): Scoped {
    return tenantDb(this.db as Kysely<DB>, t.schema);
  }

  /* ============================ connections ============================ */

  /** Same live device-code connection Deployment uses (tenant `connections` table). */
  async startConnection(t: TenantContext, user: AuthedUser, tenantDomain?: string) {
    const conn = await this.deployments.startConnection(t, user, tenantDomain);
    await this.audit.tenant(t.schema, 'tenant_discovery.connection_started', {
      actor: actorOf(user),
      targetType: 'connection',
      targetId: conn.id,
    });
    return conn;
  }

  /** A group-lookup sign-in that outlived its code is over: mark it failed so the screen shows why and the session is free again. */
  private async expireStaleGraph(t: TenantContext) {
    await this.s(t)
      .updateTable('connections')
      .set({
        graph_status: 'failed',
        graph_user_code: null,
        graph_error: 'The sign-in code expired before the sign-in was completed. Add group lookup again.',
      })
      .where('graph_status', '=', 'pending')
      .where('graph_expires_at', '<', new Date().toISOString())
      .execute();
  }

  /** A connection may only be read by the engineer who established it or a SUPER_ADMIN. */
  async getConnection(t: TenantContext, id: string, user: AuthedUser) {
    await this.expireStaleGraph(t);
    const row = await this.deployments.getConnection(t, id);
    if (row.started_by !== user.id && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('This customer-tenant session belongs to another engineer.');
    }
    return row;
  }

  /**
   * Optional second sign-in on an already-active connection, to Microsoft
   * Graph (`Group.Read.All`, read-only) - lets Design & Build search M365
   * groups by name for the Shared Voicemail `groupId` field instead of an
   * engineer typing a raw Object ID. Same ownership rule as `getConnection`;
   * the primary Teams sign-in must already be `active`.
   */
  async connectGraph(t: TenantContext, id: string, user: AuthedUser) {
    const conn = await this.getConnection(t, id, user);
    if (conn.status !== 'active') {
      throw new ForbiddenException('Connection is not active - sign in to the customer tenant first');
    }
    if (conn.graph_status === 'pending') {
      throw new BadRequestException('A group lookup sign-in is already waiting for its code. Finish it, or wait for it to expire.');
    }
    // The sign-in and a sync share one PowerShell session that runs one command at a time: started now it would sit behind the
    // sync (or hold the sync up) with no code shown.
    const running = await this.s(t)
      .selectFrom('tenant_discovery_runs')
      .select('id')
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (running) {
      throw new BadRequestException('A sync is running on this session. Add group lookup when it has finished.');
    }
    await this.s(t)
      .updateTable('connections')
      .set({
        graph_status: 'pending',
        graph_user_code: null,
        graph_verification_uri: null,
        graph_upn: null,
        // Replaced by the code's own expiry once it is shown; until then this stops a lost request leaving the sign-in pending forever.
        graph_expires_at: new Date(Date.now() + 17 * 60_000).toISOString(),
        graph_error: null,
      })
      .where('id', '=', id)
      .execute();
    await this.queue.add('graph.connect', {
      kind: 'graph.connect',
      tenantId: t.id,
      schema: t.schema,
      connectionId: id,
      operatorUserId: user.id,
    });
    await this.audit.tenant(t.schema, 'tenant_discovery.graph_connect_started', {
      actor: actorOf(user),
      targetType: 'connection',
      targetId: id,
    });
    return this.getConnection(t, id, user);
  }

  /**
   * SUPER_ADMIN: every recent session for this customer, with its owner.
   * Everyone else: only their own.
   */
  async listConnections(t: TenantContext, user: AuthedUser): Promise<TenantConnectionInfo[]> {
    let q = this.s(t)
      .selectFrom('connections')
      .select(['id', 'status', 'upn', 'tenant_domain', 'started_by', 'started_at', 'expires_at'])
      .orderBy('started_at', 'desc')
      .limit(50);
    if (user.role !== 'SUPER_ADMIN') q = q.where('started_by', '=', user.id);
    return this.attachOwners(await q.execute(), user.id);
  }

  /** Resolve `started_by` ids to the Voxshift user (name/email) from the platform schema. */
  private async attachOwners(
    rows: {
      id: string;
      status: TenantConnectionInfo['status'];
      upn: string | null;
      tenant_domain: string | null;
      started_by: string;
      started_at: string;
      expires_at: string | null;
    }[],
    meId: string,
  ): Promise<TenantConnectionInfo[]> {
    const ids = [...new Set(rows.map((r) => r.started_by))];
    const users = ids.length
      ? await platformDb(this.db as Kysely<DB>)
          .selectFrom('users')
          .select(['id', 'display_name', 'email'])
          .where('id', 'in', ids)
          .execute()
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => {
      const u = byId.get(r.started_by);
      return {
        id: r.id,
        status: r.status,
        upn: r.upn,
        tenant_domain: r.tenant_domain,
        started_at: r.started_at,
        expires_at: r.expires_at,
        owner: u ? { id: u.id, name: u.display_name, email: u.email } : null,
        isMine: r.started_by === meId,
      };
    });
  }

  /**
   * Shared phone endpoints derived from the current snapshot: Common Area Phone
   * accounts (`tenant_users` with a CAP service plan) and phone-enabled resource
   * accounts. Microsoft retired the Graph device-inventory API, so this is
   * "which phone endpoints exist" rather than hardware model / serial / firmware.
   */
  async listEndpoints(t: TenantContext): Promise<{ items: TenantEndpoint[] }> {
    const s = this.s(t);
    const num = (v: unknown): string | null => {
      const raw = String(v ?? '').replace(/^tel:/i, '').trim();
      return raw || null;
    };

    const users = await s
      .selectFrom('tenant_users')
      .select(['id', 'upn', 'display_name', 'line_uri', 'account_enabled', 'policies', 'assigned_plans', 'telephone_numbers'])
      .where('removed_at', 'is', null)
      .execute();
    const caps = users
      .filter((u) => isCommonAreaPhone(u.assigned_plans))
      .map((u) => {
        const nums = Array.isArray(u.telephone_numbers)
          ? (u.telephone_numbers as { number?: string }[])
          : [];
        const pol = (u.policies ?? {}) as Record<string, string | null>;
        return {
          id: u.id,
          kind: 'common_area_phone' as const,
          name: u.display_name,
          upn: u.upn,
          number: num(u.line_uri) ?? num(nums[0]?.number),
          callingPolicy: pol.TeamsCallingPolicy ?? null,
          ipPhonePolicy: pol.TeamsIPPhonePolicy ?? null,
          enabled: u.account_enabled,
        };
      });

    const ras = await s
      .selectFrom('tenant_objects')
      .select(['id', 'display_name', 'data'])
      .where('object_type', '=', 'resource_account')
      .where('removed_at', 'is', null)
      .execute();
    const raEndpoints = ras
      .map((r) => {
        const d = (r.data ?? {}) as Record<string, unknown>;
        const n = num(d.PhoneNumber);
        return n
          ? {
              id: r.id,
              kind: 'resource_account' as const,
              name: r.display_name,
              upn: (d.UserPrincipalName as string) ?? null,
              number: n,
              callingPolicy: null,
              ipPhonePolicy: null,
              enabled: null,
            }
          : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    return { items: [...caps, ...raEndpoints] };
  }

  /* ============================== settings ============================== */

  /** Per-customer Discovery settings (row seeded by tenant migration 0012). */
  async getSettings(t: TenantContext): Promise<TenantDiscoverySummary['settings']> {
    const row = await this.s(t)
      .selectFrom('tenant_discovery_config')
      .select(['filter_users', 'notify_on_complete', 'auto_add_by_number_range', 'auto_add_last_at', 'auto_add_last_summary'])
      .executeTakeFirst();
    return settingsOf(row);
  }

  async updateSettings(
    t: TenantContext,
    user: AuthedUser,
    patch: { filterUsers?: boolean; notifyOnComplete?: boolean; autoAddByNumberRange?: boolean },
  ): Promise<TenantDiscoverySummary['settings']> {
    const set: Record<string, unknown> = { updated_by: user.id, updated_at: new Date().toISOString() };
    if (patch.filterUsers !== undefined) set.filter_users = patch.filterUsers;
    if (patch.notifyOnComplete !== undefined) set.notify_on_complete = patch.notifyOnComplete;
    if (patch.autoAddByNumberRange !== undefined) set.auto_add_by_number_range = patch.autoAddByNumberRange;
    await this.s(t).updateTable('tenant_discovery_config').set(set).execute();
    await this.audit.tenant(t.schema, 'tenant_discovery.settings_updated', {
      actor: actorOf(user),
      targetType: 'tenant_discovery_config',
      detail: patch,
    });
    return this.getSettings(t);
  }

  /**
   * Discovered objects whose number is in a site's range (see site-suggestions.ts): ones on no site (state suggest), ones on a
   * different site (other_site, never moved) and ones whose numbers span two sites (mixed). `siteId` narrows to one site.
   */
  async getSiteSuggestions(t: TenantContext, siteId?: string) {
    const all = await siteSuggestions(this.s(t));
    const inScope = (id: string) => !t.siteScope || t.siteScope.includes(id);
    const code = siteId ? (await this.siteLookup(t)).byId.get(siteId) : undefined;
    return {
      items: all.items.filter((i) => inScope(i.siteId) && (!siteId || i.siteId === siteId)),
      mixed: t.siteScope ? [] : all.mixed.filter((m) => !code || m.sitecodes.includes(code)),
    };
  }

  /* ================================ runs ================================ */

  /**
   * Queue a discovery run. `scopeTypes` limits it to part of the tenant (omit
   * for a full run). The worker filters its cmdlets to the requested types and
   * only tombstones within them.
   */
  async startRun(
    t: TenantContext,
    user: AuthedUser,
    connectionId: string,
    scopeTypes?: TenantObjectType[],
    filters: { includeUnlicensed?: boolean } = {},
  ) {
    const conn = await this.deployments.getConnection(t, connectionId);
    const foreign = conn.started_by !== user.id;
    if (foreign && user.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'This customer-tenant session belongs to another engineer. Start your own connection, or ask a Super Admin to run the sync.',
      );
    }
    if (conn.status !== 'active') {
      throw new ForbiddenException('Connection is not active - sign in to the customer tenant first');
    }
    // A run started now would be failed by the worker restart of a scheduled update.
    await assertNoMaintenanceFreeze(this.db, 'discovery run');
    // Counts both kinds: a Validate check holds the same pwsh session.
    const running = await this.s(t)
      .selectFrom('tenant_discovery_runs')
      .select(['id', 'kind'])
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (running) {
      throw new BadRequestException(
        running.kind === 'targeted'
          ? 'A Design & Build validate check is running against this tenant - try again in a minute'
          : 'A discovery is already running for this customer',
      );
    }

    // The other way round: a pending group-lookup sign-in holds the session until its code is used or expires.
    await this.expireStaleGraph(t);
    const graph = await this.s(t).selectFrom('connections').select(['graph_status', 'graph_expires_at']).where('id', '=', conn.id).executeTakeFirst();
    if (graph?.graph_status === 'pending') {
      const mins = graph.graph_expires_at ? Math.max(1, Math.ceil((new Date(graph.graph_expires_at).getTime() - Date.now()) / 60_000)) : null;
      throw new BadRequestException(
        `The group lookup sign-in is waiting for its code. Finish it${mins ? `, or wait for it to expire (about ${mins} min)` : ''}, before running a sync.`,
      );
    }

    // de-dup + stable order; null = full run
    const scope = scopeTypes?.length
      ? TENANT_OBJECT_TYPES.filter((x) => scopeTypes.includes(x))
      : null;

    // Customer default (Discovery settings) unless this run widens it explicitly.
    const { filterUsers: customerFilterUsers } = await this.getSettings(t);
    const filterUsers = customerFilterUsers && !filters.includeUnlicensed;

    const run = await this.s(t)
      .insertInto('tenant_discovery_runs')
      .values({ connection_id: conn.id, status: 'queued', started_by: user.id, scope_types: scope })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((err) => {
        // idx_tenant_discovery_runs_one_in_flight: another start got in first
        if (isUniqueViolation(err)) throw new BadRequestException('A discovery is already running for this customer');
        throw err;
      });

    await this.enqueueRun(t, run.id, {
      kind: 'tenant_discovery.run',
      tenantId: t.id,
      schema: t.schema,
      runId: run.id,
      connectionId: conn.id,
      operatorUserId: user.id,
      scopeTypes: scope ?? undefined,
      includeUnlicensed: filters.includeUnlicensed || undefined,
      filterUsers,
    });

    const scopeLabel =
      (scope ? scope.join(', ') : 'full') +
      (filters.includeUnlicensed ? ' +unlicensed' : '') +
      (filterUsers ? '' : ' +allusers');
    const sessionOwner = foreign ? { ranAs: conn.upn, sessionOwnerId: conn.started_by } : {};
    await this.audit.tenant(t.schema, 'tenant_discovery.run_started', {
      actor: actorOf(user),
      targetType: 'tenant_discovery_run',
      targetId: run.id,
      detail: { connectionId: conn.id, upn: conn.upn, scope: scopeLabel, ...sessionOwner },
    });
    await this.audit.platform('tenant_discovery.run_started', {
      actor: actorOf(user),
      tenantId: t.id,
      targetType: 'tenant_discovery_run',
      targetId: run.id,
      detail: { scope: scopeLabel, ...sessionOwner },
    });
    return run;
  }

  /**
   * A narrow, users-only sync for exactly the given UPNs - not a full
   * environment sweep. Used by Design & Build's "Validate against tenant"
   * for rows that have no stored tenant_users match (either nothing has
   * synced yet, or a real sync ran but missed that specific person).
   * Fails silently (returns null, never throws): this is a bonus check on
   * top of an already-useful DB-only validation result, not something the
   * caller should have to handle as an error.
   */
  async startTargetedUserRun(t: TenantContext, user: AuthedUser, upns: string[]) {
    const conns = await this.deployments.listConnections(t);
    const conn = conns.find((c) => c.status === 'active' && (c.started_by === user.id || user.role === 'SUPER_ADMIN'));
    if (!conn) return null; // no eligible live session - caller falls back to the DB-only result
    // A pending group-lookup sign-in holds the session: fall back to the DB-only result rather than queue behind it.
    await this.expireStaleGraph(t);
    const graph = await this.s(t).selectFrom('connections').select('graph_status').where('id', '=', conn.id).executeTakeFirst();
    if (graph?.graph_status === 'pending') return null;
    // An update is minutes away: fall back to the DB-only result rather than start a run it would kill.
    if ((await currentMaintenance(this.db))?.phase === 'freeze') return null;

    const running = await this.s(t)
      .selectFrom('tenant_discovery_runs')
      .select('id')
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (running) return null; // a real sync (or another targeted check) is already in flight

    // Bounds worst-case job runtime - one pwsh session, so identities are
    // checked serially (~1-3s each).
    const capped = upns.slice(0, 50);
    const run = await this.s(t)
      .insertInto('tenant_discovery_runs')
      .values({ connection_id: conn.id, status: 'queued', kind: 'targeted', started_by: user.id, scope_types: ['user'] })
      .returningAll()
      .executeTakeFirst()
      .catch((err) => {
        if (isUniqueViolation(err)) return undefined; // a run got in first - fall back to the DB-only result
        throw err;
      });
    if (!run) return null;

    await this.enqueueRun(t, run.id, {
      kind: 'tenant_discovery.run',
      tenantId: t.id,
      schema: t.schema,
      runId: run.id,
      connectionId: conn.id,
      operatorUserId: user.id,
      scopeTypes: ['user'],
      targetedUpns: capped,
    });

    await this.audit.tenant(t.schema, 'tenant_discovery.targeted_user_check_started', {
      actor: actorOf(user),
      targetType: 'tenant_discovery_run',
      targetId: run.id,
      detail: { upns: capped, count: capped.length },
    });
    return run;
  }

  /**
   * Hand a just-inserted run to the worker. If the queue is unreachable the
   * row would sit at 'queued' and block every later run, Validate check and
   * purge for this customer until the worker restarted - so mark it failed.
   */
  private async enqueueRun(t: TenantContext, runId: string, data: Record<string, unknown>) {
    try {
      await this.queue.add('tenant_discovery.run', data);
    } catch (err) {
      await this.s(t)
        .updateTable('tenant_discovery_runs')
        .set({ status: 'failed', finished_at: new Date().toISOString(), error: 'Could not hand the run to the worker - try again.' })
        .where('id', '=', runId)
        .execute();
      throw err;
    }
  }

  listRuns(t: TenantContext) {
    return this.s(t)
      .selectFrom('tenant_discovery_runs')
      .selectAll()
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute();
  }

  async getRun(t: TenantContext, id: string) {
    const row = await this.s(t)
      .selectFrom('tenant_discovery_runs')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('discovery run not found');
    return row;
  }

  /* ============================ version history ============================ */

  /** Change timeline for one discovered object, newest first. */
  async listObjectVersions(t: TenantContext, objectId: string): Promise<TenantObjectVersion[]> {
    const obj = await this.s(t)
      .selectFrom('tenant_objects')
      .select('id')
      .where('id', '=', objectId)
      .executeTakeFirst();
    if (!obj) throw new NotFoundException('object not found');
    return this.s(t)
      .selectFrom('tenant_object_versions')
      .selectAll()
      .where('object_id', '=', objectId)
      .orderBy('changed_at', 'desc')
      .limit(200)
      .execute() as unknown as Promise<TenantObjectVersion[]>;
  }

  /** Everything a given run added / changed / removed (the "what changed in this sync" log). */
  async listRunChanges(
    t: TenantContext,
    runId: string,
    q: TenantObjectsQuery,
  ): Promise<Paginated<TenantObjectVersion>> {
    const run = await this.s(t)
      .selectFrom('tenant_discovery_runs')
      .select('id')
      .where('id', '=', runId)
      .executeTakeFirst();
    if (!run) throw new NotFoundException('discovery run not found');

    assertListQuery(CHANGE_LIST_COLUMNS, q);
    const base = whereListFilters(this.runChangesBase(t, runId, q), CHANGE_LIST_COLUMNS, q.filters);
    const [{ n }] = await base.select((eb) => eb.fn.countAll<number>().as('n')).execute();
    const items = (await orderByList(base.selectAll(), listOrder(CHANGE_LIST_COLUMNS, q, CHANGE_LIST_ORDER, CHANGE_LIST_TIE))
      .limit(q.limit)
      .offset((q.page - 1) * q.limit)
      .execute()) as unknown as TenantObjectVersion[];
    return { items, total: Number(n), page: q.page, limit: q.limit };
  }

  /** A run's changes before the column filters: the run, the type and the search. */
  private runChangesBase(t: TenantContext, runId: string, q: TenantObjectsQuery) {
    let base = this.s(t).selectFrom('tenant_object_versions').where('run_id', '=', runId);
    if (q.type) base = base.where('object_type', '=', q.type);
    if (q.q) {
      const like = `%${q.q}%`;
      base = base.where((eb) =>
        eb.or([eb('object_key', 'ilike', like), eb('display_name', 'ilike', like)]),
      );
    }
    return base;
  }

  /* =============================== purge =============================== */

  /**
   * Delete every discovered object, the Users/Policies projections, the M365
   * group cache and the run history for this customer. `tenant_users` / `tenant_policies` cascade from
   * `tenant_objects.object_id`; Site Data users are kept but their
   * `tenant_user_id` link is cleared (FK is ON DELETE SET NULL). The number inventory loses what the syncs added (forgetTeamsNumbers)
   * and the stored drift goes. Blocked while a discovery is queued or running. Not reversible - re-run discovery to rebuild.
   */
  async purge(t: TenantContext, user: AuthedUser) {
    const s = this.s(t);

    const running = await s
      .selectFrom('tenant_discovery_runs')
      .select('id')
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (running) {
      throw new BadRequestException(
        'A discovery is running - wait for it to finish before deleting the data.',
      );
    }

    const count = async (
      table:
        | 'tenant_objects'
        | 'tenant_object_versions'
        | 'tenant_users'
        | 'tenant_policies'
        | 'tenant_discovery_runs'
        | 'tenant_groups',
    ) => {
      const [{ n }] = await s
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .execute();
      return Number(n);
    };
    const [objects, versions, users, policies, runs, groups, linkedRow] = await Promise.all([
      count('tenant_objects'),
      count('tenant_object_versions'),
      count('tenant_users'),
      count('tenant_policies'),
      count('tenant_discovery_runs'),
      count('tenant_groups'),
      s
        .selectFrom('discovery_users')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('tenant_user_id', 'is not', null)
        .executeTakeFirst(),
    ]);
    const dataCollectionLinksCleared = Number(linkedRow?.n ?? 0);

    // A calling-policy mapping (Design & Build) points at a discovered policy with ON DELETE RESTRICT, which would stop the delete below
    // ("violates foreign key constraint calling_policy_site_map_tenant_policy_id_fkey"). It cannot outlive the policy it names, so it goes
    // first; the site and the calling policy it joined are the customer's own design data and stay.
    const mappingRows = await s.selectFrom('calling_policy_site_map').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirst();
    const callingPolicyMappingsRemoved = Number(mappingRows?.n ?? 0);
    await s.deleteFrom('calling_policy_site_map').execute();

    // tenant_objects first: cascades to tenant_users + tenant_policies +
    // tenant_object_versions, and clears discovery_users.tenant_user_id (SET
    // NULL). Then the now-unreferenced runs.
    await s.deleteFrom('tenant_objects').execute();
    await s.deleteFrom('tenant_object_versions').execute();
    await s.deleteFrom('tenant_users').execute();
    await s.deleteFrom('tenant_policies').execute();
    await s.deleteFrom('tenant_object_sweeps').execute();
    await s.deleteFrom('tenant_discovery_runs').execute();
    // The M365 group cache is discovered data too (Graph sign-in / each run).
    await s.deleteFrom('tenant_groups').execute();
    // So is what the syncs wrote into the number inventory: the "Found in Teams" ranges and who Teams had each number on (bug report
    // "Delete All Data Button": another tenant's numbers stayed in the Number management report). Site Data's own numbers stay.
    const numbers = await forgetTeamsNumbers(s);
    // and the drift each site was last checked for, which compared the design with the data just deleted
    await s.deleteFrom('deployment_drift').execute();
    // Starting over: the customer's recorded Microsoft tenant is forgotten (a wrong one is cleared this way), and the sign-ins made
    // against it end, so the next sign-in records the tenant again.
    const forgotten = await customerMicrosoftTenant(this.db as Kysely<DB>, t.schema);
    await forgetMicrosoftTenant(this.db as Kysely<DB>, t.id);
    const ended = await s
      .updateTable('connections')
      .set({ status: 'closed', closed_at: new Date().toISOString() })
      .where('status', 'in', ['pending', 'active'])
      .returning('id')
      .execute();

    const result = {
      objects,
      versions,
      users,
      policies,
      runs,
      groups,
      dataCollectionLinksCleared,
      callingPolicyMappingsRemoved,
      ...numbers,
      microsoftTenantForgotten: forgotten?.source === 'recorded' ? forgotten.id : null,
      signInsEnded: ended.length,
    };
    await this.audit.tenant(t.schema, 'tenant_discovery.purged', {
      actor: actorOf(user),
      targetType: 'tenant',
      targetId: t.id,
      detail: result,
    });
    await this.audit.platform('tenant_discovery.purged', {
      actor: actorOf(user),
      tenantId: t.id,
      targetType: 'tenant',
      targetId: t.id,
      detail: result,
    });
    return result;
  }

  /* =============================== summary =============================== */

  async summary(t: TenantContext, user: AuthedUser): Promise<TenantDiscoverySummary> {
    const s = this.s(t);
    const isAdmin = user.role === 'SUPER_ADMIN';
    // Sequential on purpose: the Discovery page polls this while a run may be
    // hammering the same Postgres, so it must never hold more than one pooled
    // connection at a time (a Promise.all here starved the pool on big tenants).
    const tenantObj = await s
      .selectFrom('tenant_objects')
      .select(['object_key', 'display_name', 'data'])
      .where('object_type', '=', 'tenant')
      .where('removed_at', 'is', null)
      .orderBy('discovered_at', 'desc')
      .executeTakeFirst();
    const lastRun = await s
      .selectFrom('tenant_discovery_runs')
      .selectAll()
      .where('status', 'in', ['completed', 'failed', 'running', 'queued'])
      // a Validate check is not "the latest discovery run"
      .where('kind', '=', 'sync')
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    // Live sessions. A SUPER_ADMIN sees every engineer's; anyone else only their
    // own — an engineer must never adopt or run on a colleague's session.
    let activeQ = s
      .selectFrom('connections')
      .select(['id', 'status', 'upn', 'tenant_domain', 'started_by', 'started_at', 'expires_at'])
      .where('status', 'in', ['active', 'pending'])
      // a session past its expiry is dead even if the row was never flipped
      .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', new Date().toISOString())]))
      .orderBy('started_at', 'desc');
    if (!isAdmin) activeQ = activeQ.where('started_by', '=', user.id);
    const activeConnections = await this.attachOwners(await activeQ.execute(), user.id);
    const myConn = activeConnections.find((c) => c.isMine) ?? null;
    const countRows = await s
      .selectFrom('tenant_objects')
      .select(['object_type', (eb) => eb.fn.countAll<number>().as('n')])
      .where('removed_at', 'is', null)
      .groupBy('object_type')
      .execute();
    const linked = await s
      .selectFrom('discovery_users')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('tenant_user_id', 'is not', null)
      .executeTakeFirst();
    // Disabled accounts Discovery kept (licensed for Teams, or named in Site Data / Design & Build): shown apart from the users count.
    const disabled = await s
      .selectFrom('tenant_users')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('removed_at', 'is', null)
      .where('account_enabled', '=', false)
      .executeTakeFirst();
    const groupsCount = await s
      .selectFrom('tenant_groups')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirst();
    const cfg = await s
      .selectFrom('tenant_discovery_config')
      .select(['filter_users', 'notify_on_complete', 'auto_add_by_number_range', 'auto_add_last_at', 'auto_add_last_summary'])
      .executeTakeFirst();

    const counts: Partial<Record<TenantObjectType, number>> = {};
    for (const r of countRows) {
      if ((TENANT_OBJECT_TYPES as readonly string[]).includes(r.object_type)) {
        counts[r.object_type as TenantObjectType] = Number(r.n);
      }
    }
    const disabledUsers = Number(disabled?.n ?? 0);
    if (counts.user != null) counts.user = Math.max(0, counts.user - disabledUsers);
    const td = (tenantObj?.data ?? {}) as Record<string, unknown>;
    const ms = await customerMicrosoftTenant(this.db as Kysely<DB>, t.schema);
    return {
      microsoftTenant: ms,
      tenant: tenantObj
        ? {
            id: tenantObj.object_key,
            displayName: tenantObj.display_name,
            domains: Array.isArray(td.domains) ? (td.domains as string[]) : [],
          }
        : null,
      lastRun: lastRun ?? null,
      activeConnection: myConn,
      activeConnections,
      canManageConnections: isAdmin,
      counts,
      linkedDiscoveryUsers: Number(linked?.n ?? 0),
      disabledUsers,
      groupsCount: Number(groupsCount?.n ?? 0),
      settings: settingsOf(cfg),
    };
  }

  /* =============================== objects =============================== */

  async listObjects(t: TenantContext, q: TenantObjectsQuery): Promise<Paginated<unknown>> {
    const columns = objectListColumns(t.schema);
    assertListQuery(columns, q);
    const base = whereListFilters(this.objectsBase(t, q), columns, q.filters);
    const [{ n }] = await base.select((eb) => eb.fn.countAll<number>().as('n')).execute();
    const items = await orderByList(
      base
        .select([
          'o.id',
          'o.object_type',
          'o.object_key',
          'o.display_name',
          'o.data',
          'o.first_seen_run_id',
          'o.last_seen_run_id',
          'o.discovered_at',
          'o.removed_at',
          'ds.id as site_id',
          'ds.sitecode as site_code',
          'ds.name as site_name',
        ])
        .select(sql<boolean>`(va.id is not null or ra.id is not null)`.as('in_site_data')),
      listOrder(columns, q, OBJECT_LIST_ORDER, OBJECT_LIST_TIE),
    )
      .limit(q.limit)
      .offset((q.page - 1) * q.limit)
      .execute();
    return { items: await this.withLastSeen(t, items), total: Number(n), page: q.page, limit: q.limit };
  }

  /** An object list before its column filters: the type, removed or not, and the search. */
  private objectsBase(t: TenantContext, q: TenantObjectsQuery) {
    let base = this.s(t)
      .selectFrom('tenant_objects as o')
      // Which Site Data site (if any) each voice app / resource account is already on, so Discovery shows the site instead of "Add to site".
      // Both link columns have a unique index on tenant_object_id, so these joins never repeat a row.
      .leftJoin('discovery_voice_apps as va', 'va.tenant_object_id', 'o.id')
      .leftJoin('discovery_resource_accounts as ra', 'ra.tenant_object_id', 'o.id')
      .leftJoin('discovery_sites as ds', (j) => j.on(sql<boolean>`ds.id = coalesce(va.site_id, ra.site_id)`));
    if (!q.includeRemoved) base = base.where('o.removed_at', 'is', null);
    if (q.type) base = base.where('o.object_type', '=', q.type);
    if (q.q) {
      const like = `%${q.q}%`;
      const term = q.q;
      base = base.where((eb) =>
        eb.or([
          eb('o.display_name', 'ilike', like),
          eb('o.object_key', 'ilike', like),
          sql<boolean>`o.search @@ plainto_tsquery('simple', ${term})`,
        ]),
      );
    }
    return base;
  }

  async getObject(t: TenantContext, id: string) {
    const row = await this.s(t)
      .selectFrom('tenant_objects')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('object not found');
    return (await this.withLastSeen(t, [row]))[0]!;
  }

  /**
   * A sync no longer writes an object that has not changed, so its own discovered_at / last_seen_run_id say when it last changed or came
   * back. A live object was seen by the latest full read of its type (tenant_object_sweeps), so that is its "Last seen" when later.
   */
  private async withLastSeen<R extends { object_type: string; discovered_at: string | Date; last_seen_run_id: string | null; removed_at: string | Date | null }>(
    t: TenantContext,
    rows: R[],
  ): Promise<R[]> {
    if (!rows.length) return rows;
    const sweeps = new Map(
      (await this.s(t).selectFrom('tenant_object_sweeps').select(['object_type', 'run_id', 'swept_at']).execute()).map((w) => [w.object_type, w]),
    );
    return rows.map((r) => {
      const w = sweeps.get(r.object_type);
      if (r.removed_at || !w || new Date(w.swept_at) <= new Date(r.discovered_at)) return r;
      return { ...r, discovered_at: w.swept_at, last_seen_run_id: w.run_id } as R;
    });
  }

  /* ================================ lookup ================================ */

  /**
   * The names a call flow diagram needs, read by id instead of every page of every list (docs/DISCOVERY.md "Names for a call flow").
   * Each id is tried as a person's Entra object id, an auto attendant's or call queue's Identity (or one of its resource accounts, through
   * its ApplicationInstances), a schedule id and a resource account's object id. `from` adds every id in that voice app's settings;
   * `follow` keeps going through the voice apps found, round by round, until nothing new turns up. Removed objects are left out, as the
   * lists leave them out, and each list comes back in the order Discovery's own list gives it.
   */
  async lookup(t: TenantContext, q: TenantDiscoveryLookupQuery): Promise<TenantDiscoveryLookup> {
    const s = this.s(t);
    const asked = new Set(q.ids.map((i) => i.toLowerCase()));
    if (q.from) {
      const root = await s
        .selectFrom('tenant_objects')
        .select(['data'])
        .where('id', '=', q.from)
        .where('object_type', 'in', ['auto_attendant', 'call_queue'])
        .executeTakeFirst();
      if (!root) throw new NotFoundException('That voice app is not in Discovery.');
      for (const id of liveObjectIdsIn(root.data)) asked.add(id);
    }
    const voiceApps = ['auto_attendant', 'call_queue'];
    // A voice app answers to its own Identity and to each of its resource accounts' object ids.
    const voiceAppMatches = (ids: string[]) =>
      sql<SqlBool>`(lower(o.object_key) = any(${sql.val(ids)}::text[]) or lower(o.data->>'Identity') = any(${sql.val(ids)}::text[]) or exists (
        select 1 from jsonb_array_elements_text(case when jsonb_typeof(o.data->'ApplicationInstances') = 'array' then o.data->'ApplicationInstances' else '[]'::jsonb end) ai
        where lower(ai) = any(${sql.val(ids)}::text[])))`;
    let truncated = false;
    if (q.follow) {
      const seenApps = new Set<string>();
      let next = [...asked];
      for (let round = 0; next.length; round++) {
        if (round >= DISCOVERY_LOOKUP_MAX_ROUNDS) {
          truncated = true;
          break;
        }
        const apps = await s
          .selectFrom('tenant_objects as o')
          .select(['o.id', 'o.data'])
          .where('o.object_type', 'in', voiceApps)
          .where('o.removed_at', 'is', null)
          .where(voiceAppMatches(next))
          .execute();
        next = [];
        for (const app of apps) {
          if (seenApps.has(app.id)) continue;
          seenApps.add(app.id);
          for (const id of liveObjectIdsIn(app.data)) {
            if (asked.has(id)) continue;
            if (asked.size >= DISCOVERY_LOOKUP_MAX_TOTAL_IDS) {
              truncated = true;
              break;
            }
            asked.add(id);
            next.push(id);
          }
        }
      }
    }
    const ids = [...asked];
    const [objects, users] = await Promise.all([
      s
        .selectFrom('tenant_objects as o')
        .select(['o.id', 'o.object_type', 'o.object_key', 'o.display_name', 'o.data'])
        .where('o.object_type', 'in', [...voiceApps, 'schedule', 'resource_account'])
        .where('o.removed_at', 'is', null)
        .where((eb) => eb.or([sql<SqlBool>`lower(o.object_key) = any(${sql.val(ids)}::text[])`, eb.and([eb('o.object_type', 'in', voiceApps), voiceAppMatches(ids)])]))
        .$call((qb) => orderByList(qb, [...OBJECT_LIST_ORDER, ...OBJECT_LIST_TIE]))
        .execute(),
      s
        .selectFrom('tenant_users as u')
        .select(['u.id', 'u.entra_id', 'u.upn', 'u.display_name', 'u.account_enabled'])
        // Disabled accounts too: a call flow can still name one, and it should show its UPN rather than an id.
        .where('u.removed_at', 'is', null)
        .where(sql<SqlBool>`lower(u.entra_id) = any(${sql.val(ids)}::text[])`)
        .$call((qb) => orderByList(qb, [...USER_LIST_ORDER, ...USER_LIST_TIE]))
        .execute(),
    ]);
    const ofType = (type: string) => objects.filter((o) => o.object_type === type).map((o) => ({ ...o, data: (o.data ?? {}) as Record<string, unknown> }));
    return {
      autoAttendants: ofType('auto_attendant'),
      callQueues: ofType('call_queue'),
      schedules: ofType('schedule'),
      resourceAccounts: ofType('resource_account'),
      users,
      truncated,
    };
  }

  /* ================================ users ================================ */

  async listUsers(t: TenantContext, q: TenantObjectsQuery): Promise<Paginated<unknown>> {
    const columns = userListColumns(t.schema);
    assertListQuery(columns, q);
    const base = await this.usersFiltered(t, q);
    const [{ n }] = await base.select((eb) => eb.fn.count<number>('u.id').as('n')).execute();
    const items = await orderByList(
      base.select([...USER_COLS, 'd.id as discovery_user_id']).select(sql<string | null>`${columns.number_type!.sql}`.as('number_type')),
      listOrder(columns, q, USER_LIST_ORDER, USER_LIST_TIE),
    )
      .limit(q.limit)
      .offset((q.page - 1) * q.limit)
      .execute();
    return { items, total: Number(n), page: q.page, limit: q.limit };
  }

  /** The Users list with every filter applied: its own (usersBase), the column filters and the site its number points at. `except` leaves one column out. */
  private async usersFiltered(t: TenantContext, q: TenantObjectsQuery, except?: string) {
    let base = whereListFilters(this.usersBase(t, q), userListColumns(t.schema), q.filters, except);
    const wanted = except === SITE_FROM_NUMBER ? undefined : q.filters?.[SITE_FROM_NUMBER];
    if (wanted?.length) base = base.where(await this.siteFromNumberCondition(t, wanted));
    return base;
  }

  /**
   * Which accounts' numbers point at the wanted sites (the "Site (from number)" column). That is worked out in code from the number
   * ranges (site-suggestions.ts), only for accounts that have a number, so it is a short list of ids however big the tenant is.
   */
  private async siteFromNumberCondition(t: TenantContext, wanted: string[]) {
    const sites = await this.accountSiteCodes(t);
    const plain = wanted.filter((v) => v !== LIST_FILTER_BLANK && v !== LIST_FILTER_NOT_BLANK);
    const hits = [...sites].filter(([, codes]) => wanted.includes(LIST_FILTER_NOT_BLANK) || codes.some((c) => plain.includes(c))).map(([id]) => id);
    const parts = [sql<SqlBool>`u.id = any(${sql.val(hits)}::uuid[])`];
    if (wanted.includes(LIST_FILTER_BLANK)) parts.push(sql<SqlBool>`not (u.id = any(${sql.val([...sites.keys()])}::uuid[]))`);
    return parts.length === 1 ? parts[0]! : sql<SqlBool>`(${sql.join(parts, sql` or `)})`;
  }

  /** The site(s) each account's number points at, as the Users list's "Site (from number)" column shows them (getSiteSuggestions). */
  private async accountSiteCodes(t: TenantContext): Promise<Map<string, string[]>> {
    const { items, mixed } = await this.getSiteSuggestions(t);
    const out = new Map<string, string[]>();
    for (const i of items) if (i.kind === 'account') out.set(i.id, [i.sitecode]);
    for (const m of mixed) if (m.kind === 'account' && !out.has(m.id)) out.set(m.id, m.sitecodes);
    return out;
  }

  /** The values in use in one column of a Discovery list (its filter's choice list), given the list's search and other filters. */
  async columnValues(t: TenantContext, list: string, q: TenantColumnValuesQuery) {
    switch (list) {
      case 'users': {
        const columns = userListColumns(t.schema);
        if (q.column === SITE_FROM_NUMBER) {
          const codes = new Set([...(await this.accountSiteCodes(t)).values()].flat());
          return { values: [...codes].sort(), more: false };
        }
        return listColumnValues(await this.usersFiltered(t, q, q.column), columns, q.column);
      }
      case 'objects': {
        const columns = objectListColumns(t.schema);
        return listColumnValues(whereListFilters(this.objectsBase(t, q), columns, q.filters, q.column), columns, q.column);
      }
      case 'policies':
        return listColumnValues(whereListFilters(this.policiesBase(t, q), POLICY_LIST_COLUMNS, q.filters, q.column), POLICY_LIST_COLUMNS, q.column);
      case 'changes':
        if (!q.runId) throw new BadRequestException('Say which run (runId).');
        return listColumnValues(whereListFilters(this.runChangesBase(t, q.runId, q), CHANGE_LIST_COLUMNS, q.filters, q.column), CHANGE_LIST_COLUMNS, q.column);
      case 'groups':
        return listColumnValues(whereListFilters(this.groupsBase(t, q), GROUP_LIST_COLUMNS, q.filters, q.column), GROUP_LIST_COLUMNS, q.column);
    }
    throw new BadRequestException('This list has no column values.');
  }

  /** The Users list before its column filters: removed and disabled accounts, Enterprise Voice, account type and the search. */
  private usersBase(t: TenantContext, q: TenantObjectsQuery) {
    let base = this.s(t)
      .selectFrom('tenant_users as u')
      .leftJoin('discovery_users as d', 'd.tenant_user_id', 'u.id');
    if (!q.includeRemoved) base = base.where('u.removed_at', 'is', null);
    // Disabled accounts are left out of every picker by default; Discovery's own Users tab asks for them.
    if (!q.includeDisabled) base = base.where((eb) => eb.or([eb('u.account_enabled', 'is', null), eb('u.account_enabled', '=', true)]));
    if (q.ev) base = base.where('u.enterprise_voice_enabled', '=', true);
    if (q.accountType) base = base.where('u.account_type', '=', q.accountType);
    if (q.q) {
      const like = `%${q.q}%`;
      base = base.where((eb) =>
        eb.or([
          eb('u.upn', 'ilike', like),
          eb('u.display_name', 'ilike', like),
          eb('u.line_uri', 'ilike', like),
          eb('u.department', 'ilike', like),
        ]),
      );
    }
    return base;
  }

  /* ================================ groups ================================ */

  /**
   * Search/browse this tenant's cached M365 groups (`tenant_groups`,
   * populated on Graph sign-in - see `connectGraph`/the worker's
   * `handleGraphConnect` - and kept fresh by every subsequent discovery run
   * on that connection while the Graph sub-session stays alive, see the
   * worker's `syncTenantGroups`/`handleTenantDiscoveryRun`). A normal fast
   * DB read, not a live round trip - drives both `GroupAutocomplete`'s
   * typeahead and Discovery's paginated "M365 groups" tab.
   */
  async listGroups(t: TenantContext, q: TenantGroupsQuery): Promise<Paginated<TenantGroupSummary>> {
    assertListQuery(GROUP_LIST_COLUMNS, q);
    const base = whereListFilters(this.groupsBase(t, q), GROUP_LIST_COLUMNS, q.filters);
    const [{ n }] = await base.select((eb) => eb.fn.countAll<number>().as('n')).execute();
    const items = await orderByList(base.selectAll(), listOrder(GROUP_LIST_COLUMNS, q, GROUP_LIST_ORDER, GROUP_LIST_TIE))
      .limit(q.limit)
      .offset((q.page - 1) * q.limit)
      .execute();
    return { items, total: Number(n), page: q.page, limit: q.limit };
  }

  /** The groups list before its column filters: the search. */
  private groupsBase(t: TenantContext, q: Pick<TenantGroupsQuery, 'q'>) {
    let base = this.s(t).selectFrom('tenant_groups');
    const term = q.q?.trim();
    if (term && GROUP_ID.test(term)) {
      // A whole Object ID (how Shared Voicemail targets are stored, see the web's useGroupNames): an exact index lookup, not a substring
      // scan of every cached group (186k on a big tenant, ~0.5 s each).
      base = base.where('object_id', '=', term.toLowerCase());
    } else if (q.q) {
      const like = `%${q.q}%`;
      base = base.where((eb) =>
        eb.or([eb('display_name', 'ilike', like), eb('mail', 'ilike', like), eb('object_id', 'ilike', like)]),
      );
    }
    return base;
  }

  /**
   * Two discovered users' Teams voice setup side by side (shared/voice-compare.ts), each policy with the settings Discovery stored
   * for it, so a different policy shows which of its settings explain the difference. Discovery data only - shows its age.
   */
  async compareUsers(t: TenantContext, aId: string, bId: string): Promise<{ a: VoiceProfile; b: VoiceProfile; rows: VoiceCompareRow[]; dataAsOf: string | null }> {
    const s = this.s(t);
    // packages/db/src/voice-profiles.ts - shared with Design & Build's "Compare with Teams" and the incident page's "Compare with..."
    const profiles = await loadVoiceProfiles(s, { ids: [aId, bId] });
    const a = profiles.get(aId);
    const b = profiles.get(bId);
    if (!a || !b) throw new NotFoundException('User not found in Discovery');
    return { a, b, rows: compareVoiceProfiles(a, b), dataAsOf: await lastDiscoverySyncAt(s) };
  }

  /**
   * Licence and cost hygiene from the last Discovery (shared/licence-report.ts): Teams Phone licences, resource accounts and numbers
   * paid for but not used, and resource accounts that cannot work. Items are counted per Site Data site where captured.
   */
  async licenceReport(t: TenantContext): Promise<{ findings: LicenceFinding[]; dataAsOf: string | null }> {
    const s = this.s(t);
    const [accounts, numbers, voiceApps, siteUsers, siteCaps, siteRas, run] = await Promise.all([
      s
        .selectFrom('tenant_users')
        .select(['id', 'entra_id', 'upn', 'display_name', 'account_type', 'account_enabled', 'enterprise_voice_enabled', 'line_uri', 'assigned_plans'])
        .where('removed_at', 'is', null)
        .execute(),
      s.selectFrom('tenant_objects').select(['object_key', 'data']).where('object_type', '=', 'phone_number').where('removed_at', 'is', null).execute(),
      s.selectFrom('tenant_objects').select('data').where('object_type', 'in', ['auto_attendant', 'call_queue']).where('removed_at', 'is', null).execute(),
      s.selectFrom('discovery_users as u').innerJoin('discovery_sites as st', 'st.id', 'u.site_id').select(['u.upn', 'st.sitecode']).execute(),
      s.selectFrom('discovery_caps as u').innerJoin('discovery_sites as st', 'st.id', 'u.site_id').select(['u.upn', 'st.sitecode']).execute(),
      s.selectFrom('discovery_resource_accounts as u').innerJoin('discovery_sites as st', 'st.id', 'u.site_id').select(['u.upn', 'st.sitecode']).execute(),
      s
        .selectFrom('tenant_discovery_runs')
        .select(sql<string | null>`max(finished_at)`.as('at'))
        .where('kind', '=', 'sync')
        .where('status', '=', 'completed')
        .executeTakeFirst(),
    ]);
    const attached = new Set<string>();
    for (const v of voiceApps) {
      const ids = (v.data as Record<string, unknown>).ApplicationInstances;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') attached.add(id);
    }
    const siteOf = new Map<string, string>();
    for (const r of [...siteUsers, ...siteCaps, ...siteRas]) if (r.upn) siteOf.set(r.upn.toLowerCase(), r.sitecode);
    const findings = buildLicenceReport({
      accounts: accounts.map((a) => ({
        id: a.id,
        entraId: a.entra_id,
        upn: a.upn,
        displayName: a.display_name,
        accountType: a.account_type,
        accountEnabled: a.account_enabled,
        enterpriseVoice: a.enterprise_voice_enabled,
        lineUri: a.line_uri,
        assignedPlans: (a.assigned_plans as unknown[] | null) ?? [],
      })),
      numbers: numbers.map((n) => {
        const d = n.data as Record<string, unknown>;
        return {
          number: n.object_key,
          numberType: typeof d.NumberType === 'string' ? d.NumberType : null,
          assignmentStatus: typeof d.PstnAssignmentStatus === 'string' ? d.PstnAssignmentStatus : null,
        };
      }),
      attachedResourceAccountIds: attached,
      siteOf,
    });
    return { findings, dataAsOf: run?.at ? new Date(run.at).toISOString() : null };
  }

  /** Exact (case-insensitive) UPN match against the latest snapshot - drives autofill. */
  async lookupUser(t: TenantContext, upn: string) {
    const row = await this.s(t)
      .selectFrom('tenant_users as u')
      .leftJoin('discovery_users as d', 'd.tenant_user_id', 'u.id')
      .select([...USER_COLS, 'd.id as discovery_user_id'])
      .where(sql`lower(u.upn)`, '=', upn.trim().toLowerCase())
      .where('u.removed_at', 'is', null)
      .executeTakeFirst();
    return row ?? null;
  }

  /* =============================== policies =============================== */

  async listPolicies(t: TenantContext, q: TenantObjectsQuery): Promise<Paginated<unknown>> {
    assertListQuery(POLICY_LIST_COLUMNS, q);
    const base = whereListFilters(this.policiesBase(t, q), POLICY_LIST_COLUMNS, q.filters);
    const [{ n }] = await base.select((eb) => eb.fn.countAll<number>().as('n')).execute();
    const items = await orderByList(base.selectAll(), listOrder(POLICY_LIST_COLUMNS, q, POLICY_LIST_ORDER, POLICY_LIST_TIE))
      .limit(q.limit)
      .offset((q.page - 1) * q.limit)
      .execute();
    return { items, total: Number(n), page: q.page, limit: q.limit };
  }

  /** The Policies list before its column filters: removed or not, the type and the search. */
  private policiesBase(t: TenantContext, q: TenantObjectsQuery) {
    let base = this.s(t).selectFrom('tenant_policies');
    if (!q.includeRemoved) base = base.where('removed_at', 'is', null);
    if (q.policyType) base = base.where('policy_type', '=', q.policyType);
    if (q.q) {
      const like = `%${q.q}%`;
      base = base.where((eb) => eb.or([eb('name', 'ilike', like), eb('identity', 'ilike', like)]));
    }
    return base;
  }

  /* ============================ import to DC ============================ */

  /** Site id/sitecode list for this tenant, for suggestion matching and site-id validation. */
  private async siteLookup(t: TenantContext) {
    const sites = await this.s(t).selectFrom('discovery_sites').select(['id', 'sitecode']).execute();
    return { byId: new Map(sites.map((s) => [s.id, s.sitecode])), bySitecode: new Map(sites.map((s) => [s.sitecode, s.id])) };
  }

  /** Best-effort site suggestion for one candidate: phone-number match first, naming-convention second. */
  private suggestSiteId(
    name: string | null,
    phone: string | null,
    phoneSitecodes: Map<string, string>,
    sites: { bySitecode: Map<string, string> },
  ): string | null {
    const viaPhone = phone ? phoneSitecodes.get(phone) : undefined;
    const viaName = name ? matchSitecodeFromName(name, [...sites.bySitecode.keys()]) : null;
    const sitecode = viaPhone ?? viaName ?? null;
    return sitecode ? sites.bySitecode.get(sitecode) ?? null : null;
  }

  /** Validates every distinct siteId an import call references (fallback + per-row) belongs to this tenant and is in the caller's scope. */
  private async assertSitesUsable(t: TenantContext, siteIds: Set<string>) {
    if (!siteIds.size) return;
    const known = await this.s(t).selectFrom('discovery_sites').select('id').where('id', 'in', [...siteIds]).execute();
    if (known.length !== siteIds.size) throw new BadRequestException('Unknown site for this customer.');
    for (const id of siteIds) assertSiteInScope(t, id);
  }

  /**
   * Create Site Data users for discovered tenant users that aren't captured
   * yet (matched on lower(upn)), and link any existing unlinked matches.
   * `input.assignments` gives each included candidate its own site; a
   * candidate not named there falls back to `input.siteId` (the "set all
   * to..." convenience), and is skipped if neither is given.
   */
  async importUsers(t: TenantContext, user: AuthedUser, input: TenantUsersImportInput, canReview: boolean) {
    const s = this.s(t);
    const assignmentMap = new Map(input.assignments.map((a) => [a.id, a.siteId]));
    await this.assertSitesUsable(t, new Set([...assignmentMap.values(), ...(input.siteId ? [input.siteId] : [])]));

    // 1. Link existing Site Data users that match a tenant user but aren't linked yet.
    const relinked = await s
      .updateTable('discovery_users')
      .set({
        tenant_user_id: sql`(SELECT tu.id FROM ${sql.table(`${t.schema}.tenant_users`)} tu
                              WHERE lower(tu.upn) = lower(${sql.ref('discovery_users.upn')})
                                AND tu.removed_at IS NULL LIMIT 1)`,
      })
      .where('tenant_user_id', 'is', null)
      .where(
        sql<boolean>`EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.tenant_users`)} tu
                     WHERE lower(tu.upn) = lower(${sql.ref('discovery_users.upn')})
                       AND tu.removed_at IS NULL)`,
      )
      .executeTakeFirst();

    // 2. Candidates: live tenant users of type User (optionally EV-enabled) not yet captured.
    let cand = s
      .selectFrom('tenant_users as u')
      .select(['u.id', 'u.upn', 'u.display_name'])
      .where('u.removed_at', 'is', null)
      .where((eb) => eb.or([eb('u.account_type', '=', 'User'), eb('u.account_type', 'is', null)]))
      // a disabled account is never imported (Discovery keeps it only so Site Data and Design & Build can say "Disabled")
      .where((eb) => eb.or([eb('u.account_enabled', 'is', null), eb('u.account_enabled', '=', true)]))
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.discovery_users`)} d
                         WHERE lower(d.upn) = lower(u.upn))`,
      );
    if (input.onlyEnterpriseVoice) cand = cand.where('u.enterprise_voice_enabled', '=', true);
    const rows = await cand.orderBy('u.display_name').execute();

    let created = 0;
    let skipped = 0;
    const perSite = new Map<string, number>();
    for (const r of rows) {
      const siteId = assignmentMap.get(r.id) ?? input.siteId;
      if (!siteId) {
        skipped += 1;
        continue;
      }
      await s
        .insertInto('discovery_users')
        .values({
          site_id: siteId,
          upn: r.upn,
          display_name: r.display_name,
          calling_policy_id: input.calling_policy_id ?? null,
          tenant_user_id: r.id,
        })
        .execute();
      created += 1;
      perSite.set(siteId, (perSite.get(siteId) ?? 0) + 1);
    }

    const result = { created, skipped, linked: Number(relinked?.numUpdatedRows ?? 0) };
    await this.audit.tenant(t.schema, 'discovery.users_imported', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: input.siteId,
      detail: { created, skipped, linked: result.linked, onlyEnterpriseVoice: input.onlyEnterpriseVoice },
    });
    for (const [siteId, n] of perSite) await this.dataCollection.trackChange(t, user, { siteId, entity: 'User', action: 'added', label: `${n} user${n === 1 ? '' : 's'} imported from the tenant` });
    return result;
  }

  /** Candidate tenant users an import would create, each with a best-effort suggested site (for the dialog). */
  async importPreview(t: TenantContext, onlyEnterpriseVoice: boolean) {
    const s = this.s(t);
    const [sites, phoneMap] = await Promise.all([this.siteLookup(t), this.telephony.listNumberSiteMap(t)]);
    const phoneSitecodes = new Map(phoneMap.filter((p) => p.sitecode).map((p) => [p.e164, p.sitecode as string]));

    let cand = s
      .selectFrom('tenant_users as u')
      .select(['u.id', 'u.upn', 'u.display_name', 'u.line_uri', 'u.telephone_numbers'])
      .where('u.removed_at', 'is', null)
      .where((eb) => eb.or([eb('u.account_type', '=', 'User'), eb('u.account_type', 'is', null)]))
      // a disabled account is never imported (Discovery keeps it only so Site Data and Design & Build can say "Disabled")
      .where((eb) => eb.or([eb('u.account_enabled', 'is', null), eb('u.account_enabled', '=', true)]))
      .where(
        sql<boolean>`NOT EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.discovery_users`)} d
                         WHERE lower(d.upn) = lower(u.upn))`,
      );
    if (onlyEnterpriseVoice) cand = cand.where('u.enterprise_voice_enabled', '=', true);
    const rows = await cand.orderBy('u.display_name').execute();

    const candidates = rows.map((r) => {
      const nums = Array.isArray(r.telephone_numbers) ? (r.telephone_numbers as { number?: string }[]) : [];
      const phone = stripTel(r.line_uri) ?? stripTel(nums[0]?.number ?? null);
      return {
        id: r.id,
        name: r.display_name,
        upn: r.upn,
        phone,
        suggestedSiteId: this.suggestSiteId(r.display_name, phone, phoneSitecodes, sites),
      };
    });
    return { candidates };
  }

  /**
   * Same idea as `importPreview`/`importUsers` but for discovered resource
   * accounts (`tenant_objects`, `object_type = 'resource_account'`) -
   * Site Data's own import never covered these until now. Matched
   * on lower(name), same convention `BuildService.populateResourceAccounts`
   * already uses to correlate a Site Data row to its live match.
   *
   * `siteId` is Design & Build's "Link discovered resource account" on that site. Deleting a Design & Build resource account
   * leaves its Site Data row (by design), so leaving out everything in Site Data hid an account deleted in Design & Build from
   * being linked again. With `siteId`, an account in Site Data on this site is still offered while no Design & Build row is made
   * from it; one in Site Data on another site (or on none, which linking treats the same way) is still left out. Without
   * `siteId` (Site Data's own import), every account already in Site Data is left out, as before.
   */
  async importResourceAccountsPreview(t: TenantContext, siteId?: string) {
    const s = this.s(t);
    const [sites, phoneMap] = await Promise.all([this.siteLookup(t), this.telephony.listNumberSiteMap(t)]);
    const phoneSitecodes = new Map(phoneMap.filter((p) => p.sitecode).map((p) => [p.e164, p.sitecode as string]));
    const kindByAppId = new Map(Object.entries(RESOURCE_ACCOUNT_APPLICATION_IDS).map(([kind, id]) => [id, kind]));

    const rows = await s
      .selectFrom('tenant_objects as o')
      .select(['o.id', 'o.display_name', 'o.data'])
      // with siteId, whether it is already in Site Data (on this site, as the filter below leaves no other); never without
      .select(
        (siteId
          ? sql<boolean>`EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.discovery_resource_accounts`)} d WHERE d.tenant_object_id = o.id)`
          : sql<boolean>`false`
        ).as('in_site_data'),
      )
      .where('o.object_type', '=', 'resource_account')
      .where('o.removed_at', 'is', null)
      .where(
        siteId
          ? // on another site, or on this one and already in Design & Build: by the exact object, as below
            sql<boolean>`NOT EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.discovery_resource_accounts`)} d WHERE d.tenant_object_id = o.id AND (d.site_id IS DISTINCT FROM ${siteId}::uuid OR EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.build_resource_accounts`)} b WHERE b.discovery_resource_account_id = d.id)))`
          : // already on a site: by the exact object (names can repeat, so a name never counts)
            sql<boolean>`NOT EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.discovery_resource_accounts`)} d WHERE d.tenant_object_id = o.id)`,
      )
      .orderBy('o.display_name')
      .execute();

    const candidates = rows.map((r) => {
      const d = (r.data ?? {}) as Record<string, unknown>;
      const phone = stripTel(typeof d.PhoneNumber === 'string' ? d.PhoneNumber : null);
      const kind = typeof d.ApplicationId === 'string' ? kindByAppId.get(d.ApplicationId) ?? null : null;
      return {
        id: r.id,
        name: r.display_name,
        kind,
        phone,
        suggestedSiteId: this.suggestSiteId(r.display_name, phone, phoneSitecodes, sites),
        ...(siteId ? { inSiteData: !!r.in_site_data } : {}),
      };
    });
    return { candidates };
  }

  /* ====== adding discovered voice apps and resource accounts to a site ====== */

  /**
   * What the live data says about voice apps and resource accounts, loaded once for a batch. Everything here is looked up by the
   * object's own key (GUID or UPN): a voice app lists its resource accounts' GUIDs in ApplicationInstances, which is how the two are
   * tied together. Names are only ever shown, never matched on.
   */
  async liveVoiceContext(t: TenantContext) {
    const s = this.s(t);
    const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '');
    const instancesOf = (d: unknown): string[] => {
      const v = (d as Record<string, unknown> | null)?.ApplicationInstances;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(lower) : [];
    };
    const [ras, apps, schedules, users, flows] = await Promise.all([
      s.selectFrom('tenant_objects').select(['id', 'object_key', 'display_name', 'data']).where('object_type', '=', 'resource_account').where('removed_at', 'is', null).execute(),
      s.selectFrom('tenant_objects').select(['id', 'object_type', 'object_key', 'display_name', 'data']).where('object_type', 'in', ['auto_attendant', 'call_queue']).where('removed_at', 'is', null).execute(),
      s.selectFrom('tenant_objects').select(['object_key', 'data']).where('object_type', '=', 'schedule').where('removed_at', 'is', null).execute(),
      s.selectFrom('tenant_users').select(['entra_id', 'upn']).where('entra_id', 'is not', null).execute(),
      s.selectFrom('discovery_flows').select(['id', 'tenant_object_id']).where('tenant_object_id', 'is not', null).execute(),
    ]);
    const raByKey = new Map(ras.map((r) => [lower(r.object_key), r]));
    const ownerOfRa = new Map<string, (typeof apps)[number]>();
    for (const a of apps) for (const k of instancesOf(a.data)) ownerOfRa.set(k, a);
    const appByIdentity = new Map(apps.map((a) => [lower((a.data as Record<string, unknown>)?.Identity ?? a.object_key), a]));
    return {
      lower,
      instancesOf,
      raByKey,
      ownerOfRa,
      appByIdentity,
      scheduleByKey: new Map(schedules.map((r) => [r.object_key, (r.data ?? {}) as Record<string, unknown>])),
      upnByEntra: new Map(users.map((u) => [u.entra_id!.toLowerCase(), u.upn])),
      flowIdByApp: new Map(flows.map((f) => [f.tenant_object_id!, f.id])),
    };
  }

  /** The resource accounts a discovered voice app lists. */
  private raObjectsOf(ctx: Awaited<ReturnType<TenantDiscoveryService['liveVoiceContext']>>, app: { data: unknown }) {
    return ctx.instancesOf(app.data).map((k) => ctx.raByKey.get(k)).filter((r): r is NonNullable<typeof r> => !!r);
  }

  /**
   * The other voice apps a discovered voice app sends calls to: any call target in its settings (menu options, operator, a queue's
   * overflow, timeout or no-agent target) that is an auto attendant or call queue, named directly or through one of its resource
   * accounts. Matched on the Teams GUID only.
   */
  private routedVoiceApps(ctx: Awaited<ReturnType<TenantDiscoveryService['liveVoiceContext']>>, app: { id: string; data: unknown }) {
    const out = new Map<string, NonNullable<ReturnType<typeof ctx.appByIdentity.get>>>();
    const walk = (v: unknown, depth: number) => {
      if (depth > 16 || v == null || typeof v !== 'object') return;
      if (Array.isArray(v)) {
        for (const x of v) walk(x, depth + 1);
        return;
      }
      const ref = parseLiveCallTarget(v);
      if (ref?.liveId && (ref.kind === 'voice_app' || ref.kind === 'resource_account')) {
        const key = ref.liveId.toLowerCase();
        const hit = ref.kind === 'voice_app' ? (ctx.appByIdentity.get(key) ?? ctx.ownerOfRa.get(key)) : ctx.ownerOfRa.get(key);
        if (hit && hit.id !== app.id) out.set(hit.id, hit);
      }
      for (const x of Object.values(v)) walk(x, depth + 1);
    };
    walk(app.data, 0);
    return [...out.values()];
  }

  /** What Teams holds about a discovered voice app, as the Voice apps record's text fields and the Call flow's wizard answers. */
  private voiceAppDetails(ctx: Awaited<ReturnType<TenantDiscoveryService['liveVoiceContext']>>, app: { id: string; object_type: string; object_key: string; display_name: string | null; data: unknown }) {
    const appData = (app.data ?? {}) as Record<string, unknown>;
    const nameOf = (id: string) => {
      const key = id.toLowerCase();
      return ctx.upnByEntra.get(key) ?? ctx.appByIdentity.get(key)?.display_name ?? ctx.ownerOfRa.get(key)?.display_name ?? undefined;
    };
    const wizardCtx = {
      personOf: (id: string) => ctx.upnByEntra.get(id.toLowerCase()),
      appOf: (id: string) => {
        const key = id.toLowerCase();
        const hit = ctx.appByIdentity.get(key) ?? ctx.ownerOfRa.get(key);
        if (!hit) return undefined;
        const flowId = ctx.flowIdByApp.get(hit.id);
        return { name: hit.display_name ?? hit.object_key, ...(flowId ? { flowId } : {}) };
      },
    };
    if (app.object_type === 'call_queue') {
      const w = callQueueToWizard(appData, wizardCtx);
      return { fields: callQueueFields(appData, nameOf), flow: { answers: w.answers, notes: w.notes } };
    }
    const resolveTarget = (ref: LiveCallableEntityRef | undefined): AutoAttendantCallableEntity | undefined => {
      if (!ref) return undefined;
      if (ref.kind === 'external' && ref.number) return { kind: 'external', number: ref.number };
      if (ref.kind === 'user' && ref.liveId) return { kind: 'user', upn: ctx.upnByEntra.get(ref.liveId.toLowerCase()) ?? ref.liveId };
      if (ref.kind === 'shared_voicemail' && ref.liveId) return { kind: 'shared_voicemail', groupId: ref.liveId };
      const target = ref.kind === 'voice_app' ? ctx.appByIdentity.get(ref.liveId?.toLowerCase() ?? '') : ref.kind === 'resource_account' && ref.liveId ? ctx.ownerOfRa.get(ref.liveId.toLowerCase()) : undefined;
      const identity = target ? ctx.lower((target.data as Record<string, unknown>)?.Identity ?? target.object_key) : undefined;
      return target && identity ? { kind: target.object_type as 'auto_attendant' | 'call_queue', buildId: identity } : undefined;
    };
    const structured = liveAutoAttendantToStructured(appData, ctx.scheduleByKey, resolveTarget);
    const w = autoAttendantToWizard(structured, wizardCtx);
    return { fields: autoAttendantFields(structured, nameOf), flow: { answers: w.answers, notes: w.notes } };
  }

  /**
   * Moves a number out of a "Found in Teams" range (one a Discovery sync made, with no site, for numbers live in Teams but in none of
   * our ranges) into a single-number range on this site. What is left of the old range is split into runs of consecutive numbers, so
   * each range's start and end still match the numbers in it (an emptied range is deleted).
   */
  private async adoptFoundInTeamsNumber(t: TenantContext, user: AuthedUser, phoneId: string, e164: string, sitecode: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const s = tenantDb(trx as unknown as Kysely<DB>, t.schema);
      const n = await s.selectFrom('phone_numbers').select(['range_id']).where('id', '=', phoneId).executeTakeFirstOrThrow();
      const oldRangeId = n.range_id;
      const mine = await s
        .insertInto('discovery_number_ranges')
        .values({ sitecode, range_start: e164, range_end: e164, kind: 'retain', comments: 'Added from Discovery: the number is live in Teams on a resource account at this site.' } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      await s.updateTable('phone_numbers').set({ range_id: mine.id }).where('id', '=', phoneId).execute();
      const rest = (await s.selectFrom('phone_numbers').select(['id', 'e164']).where('range_id', '=', oldRangeId).execute()).sort((a, b) => (BigInt(a.e164.slice(1)) < BigInt(b.e164.slice(1)) ? -1 : 1));
      if (!rest.length) {
        await s.deleteFrom('discovery_number_ranges').where('id', '=', oldRangeId).execute();
        return;
      }
      const runs: (typeof rest)[] = [];
      for (const r of rest) {
        const last = runs[runs.length - 1];
        if (last && BigInt(r.e164.slice(1)) === BigInt(last[last.length - 1]!.e164.slice(1)) + 1n) last.push(r);
        else runs.push([r]);
      }
      const old = await s.selectFrom('discovery_number_ranges').select(['kind', 'comments']).where('id', '=', oldRangeId).executeTakeFirstOrThrow();
      await s.updateTable('discovery_number_ranges').set({ range_start: runs[0]![0]!.e164, range_end: runs[0]![runs[0]!.length - 1]!.e164 }).where('id', '=', oldRangeId).execute();
      for (const run of runs.slice(1)) {
        const split = await s
          .insertInto('discovery_number_ranges')
          .values({ sitecode: null, range_start: run[0]!.e164, range_end: run[run.length - 1]!.e164, kind: old.kind, comments: old.comments } as never)
          .returning('id')
          .executeTakeFirstOrThrow();
        await s.updateTable('phone_numbers').set({ range_id: split.id }).where('id', 'in', run.map((r) => r.id)).execute();
      }
    });
    await this.audit.tenant(t.schema, 'discovery.number_moved_to_site', { actor: actorOf(user), targetType: 'phone_number', targetId: phoneId, detail: { e164, sitecode, from: 'found_in_teams' } });
  }

  /**
   * Attaches the discovered numbers to a Site Data resource account. A number in none of the ranges is first added to this
   * site's ranges (as a single-number "re-point" range, since it already exists live), and so is one a Discovery sync put in a
   * "Found in Teams" range with no site; one in another site's range, or already assigned, is left alone. Returns what could not
   * be attached, in words, for the result screen.
   */
  private async attachDiscoveredNumbers(t: TenantContext, user: AuthedUser, raId: string, siteId: string, numbers: string[]): Promise<string[]> {
    const s = this.s(t);
    const problems: string[] = [];
    const sitecode = (await this.siteLookup(t)).byId.get(siteId) ?? null;
    const find = (e164: string) =>
      s
        .selectFrom('phone_numbers as n')
        .innerJoin('discovery_number_ranges as r', 'r.id', 'n.range_id')
        .select(['n.id', 'n.status', 'n.holder_id', 'r.sitecode'])
        .where('n.e164', '=', e164)
        .executeTakeFirst();
    for (const raw of [...new Set(numbers)]) {
      const e164 = `+${raw.replace(/\D/g, '')}`;
      let row = await find(e164);
      if (!row && sitecode) {
        await this.telephony.addRange(t, user, { sitecode, range_start: e164, range_end: e164, kind: 'retain', comments: 'Added from Discovery: the number is already live in the tenant.' } as never, false);
        row = await find(e164);
      }
      // A Discovery sync keeps a number that is live in Teams but in none of our ranges in a range with no site: it belongs to this site now.
      if (row && !row.sitecode && sitecode) {
        await this.adoptFoundInTeamsNumber(t, user, row.id, e164, sitecode);
        row = await find(e164);
      }
      if (!row) problems.push(`${e164} could not be added to a number range, so it was not attached.`);
      else if (row.sitecode !== sitecode) problems.push(row.sitecode ? `${e164} is in the number range of site ${row.sitecode}, so it was not attached.` : `${e164} is in a number range that has no site, so it was not attached.`);
      else if (row.holder_id === raId) continue;
      else if (row.holder_id) problems.push(`${e164} is already assigned in Site Data, so it was not attached.`);
      else {
        // One number that cannot be attached is reported for the result screen; it does not stop the account (or the rest) being added.
        try {
          await this.telephony.attachRaNumber(t, user, raId, row.id, false);
        } catch (e) {
          problems.push(`${e164} was not attached: ${(e as Error).message}`);
        }
      }
    }
    return problems;
  }

  /**
   * Every number Teams has on a discovered resource account: its own PhoneNumber, and each phone number whose assignment points at it
   * (Get-CsPhoneNumberAssignment's AssignedPstnTargetId is the account's object id). An unassigned number is left out.
   */
  private async resourceAccountNumbers(t: TenantContext, ra: { object_key: string; data: unknown }): Promise<string[]> {
    const d = (ra.data ?? {}) as Record<string, unknown>;
    const out = new Map<string, string>();
    const add = (raw: unknown) => {
      if (typeof raw !== 'string') return;
      const n = raw.replace(/^tel:/i, '').split(';')[0]!.trim();
      const digits = n.replace(/\D/g, '');
      if (digits) out.set(digits, n);
    };
    add(d.PhoneNumber);
    const objectId = (typeof d.ObjectId === 'string' && d.ObjectId ? d.ObjectId : ra.object_key).toLowerCase();
    const assigned = await this.s(t)
      .selectFrom('tenant_objects')
      .select('data')
      .where('object_type', '=', 'phone_number')
      .where('removed_at', 'is', null)
      .where(sql<string>`lower(data->>'AssignedPstnTargetId')`, '=', objectId)
      .execute();
    for (const r of assigned) {
      const n = (r.data ?? {}) as Record<string, unknown>;
      if (typeof n.PstnAssignmentStatus === 'string' && /^unassigned$/i.test(n.PstnAssignmentStatus)) continue;
      add(n.TelephoneNumber);
    }
    return [...out.values()];
  }

  /**
   * One resource account on a site, from a discovered resource account. Found by the exact object; else a design row on this site
   * with the same UPN is linked to it (the design and the live account are the same thing); else a new row is made, with its number.
   * `voiceApp` is the Site Data voice app it answers for, when that is on this site.
   */
  private async ensureResourceAccount(
    t: TenantContext,
    user: AuthedUser,
    ctx: Awaited<ReturnType<TenantDiscoveryService['liveVoiceContext']>>,
    siteId: string,
    ra: { id: string; object_key: string; display_name: string | null; data: unknown },
    voiceApp: { id: string; kind: 'auto_attendant' | 'call_queue' } | null,
  ): Promise<{ status: 'created' | 'existing' | 'matched' | 'other_site'; id: string; joined: boolean; problems: string[]; siteId?: string | null }> {
    const s = this.s(t);
    const d = (ra.data ?? {}) as Record<string, unknown>;
    const upn = typeof d.UserPrincipalName === 'string' ? d.UserPrincipalName.toLowerCase() : null;
    // Its numbers go into this site's number ranges and are attached to it, whether the account is new here or already on the site.
    const numbers = await this.resourceAccountNumbers(t, ra);
    const kindByAppId = new Map(Object.entries(RESOURCE_ACCOUNT_APPLICATION_IDS).map(([k, v]) => [v, k]));
    const kind = ((typeof d.ApplicationId === 'string' ? kindByAppId.get(d.ApplicationId) : undefined) ?? voiceApp?.kind ?? (ctx.ownerOfRa.get(ctx.lower(ra.object_key))?.object_type as 'auto_attendant' | 'call_queue' | undefined) ?? 'auto_attendant') as 'auto_attendant' | 'call_queue';

    const existing = await s.selectFrom('discovery_resource_accounts').select(['id', 'site_id', 'voice_app_id']).where('tenant_object_id', '=', ra.id).executeTakeFirst();
    if (existing) {
      if (existing.site_id !== siteId) return { status: 'other_site', id: existing.id, joined: false, problems: [], siteId: existing.site_id };
      const joined = !!voiceApp && !existing.voice_app_id;
      if (joined) await s.updateTable('discovery_resource_accounts').set({ voice_app_id: voiceApp!.id, updated_at: new Date().toISOString() }).where('id', '=', existing.id).execute();
      const problems = await this.attachDiscoveredNumbers(t, user, existing.id, siteId, numbers);
      return { status: 'existing', id: existing.id, joined, problems };
    }
    if (upn) {
      const design = await s.selectFrom('discovery_resource_accounts').select(['id', 'voice_app_id']).where('site_id', '=', siteId).where('tenant_object_id', 'is', null).where(sql`lower(upn)`, '=', upn).executeTakeFirst();
      if (design) {
        await s.updateTable('discovery_resource_accounts').set({ tenant_object_id: ra.id, voice_app_id: design.voice_app_id ?? voiceApp?.id ?? null, updated_at: new Date().toISOString() }).where('id', '=', design.id).execute();
        const problems = await this.attachDiscoveredNumbers(t, user, design.id, siteId, numbers);
        return { status: 'matched', id: design.id, joined: false, problems };
      }
      // The UPN may have been changed in Design & Build only (bug report "Design and Build - Resource Account"): Site Data still
      // has the old one. A Design & Build row on this site with this UPN, made from a Site Data row not yet linked to anything
      // live, is the same account: link that Site Data row (taking the live UPN) instead of adding a second one.
      const designed = await s
        .selectFrom('build_resource_accounts as b')
        .innerJoin('discovery_resource_accounts as d', 'd.id', 'b.discovery_resource_account_id')
        .select(['d.id as id', 'd.voice_app_id as voice_app_id'])
        .where('b.site_id', '=', siteId)
        .where('d.site_id', '=', siteId)
        .where('d.tenant_object_id', 'is', null)
        .where(sql`lower(b.upn)`, '=', upn)
        .executeTakeFirst();
      if (designed) {
        await s
          .updateTable('discovery_resource_accounts')
          .set({ tenant_object_id: ra.id, upn: (d.UserPrincipalName as string) ?? upn, voice_app_id: designed.voice_app_id ?? voiceApp?.id ?? null, updated_at: new Date().toISOString() })
          .where('id', '=', designed.id)
          .execute();
        const problems = await this.attachDiscoveredNumbers(t, user, designed.id, siteId, numbers);
        return { status: 'matched', id: designed.id, joined: false, problems };
      }
    }
    const row = await s
      .insertInto('discovery_resource_accounts')
      .values({ site_id: siteId, voice_app_id: voiceApp?.id ?? null, name: ra.display_name ?? upn ?? ra.object_key, kind, upn, tenant_object_id: ra.id, comments: 'Added from Discovery.' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const problems = await this.attachDiscoveredNumbers(t, user, row.id, siteId, numbers);
    return { status: 'created', id: row.id, joined: false, problems };
  }

  /**
   * One voice app on a site, from a discovered auto attendant or call queue: its record (named with its own name, with what Teams
   * holds), its Call flow, and a resource account row for each resource account it lists (none if it lists none - a nested voice app
   * needs no resource account). Found by the exact object; else a design voice app of the same kind and name on this site, if there
   * is exactly one, is linked to it. Several designs with that name are not guessed between.
   */
  private async ensureVoiceApp(
    t: TenantContext,
    user: AuthedUser,
    ctx: Awaited<ReturnType<TenantDiscoveryService['liveVoiceContext']>>,
    siteId: string,
    app: { id: string; object_type: string; object_key: string; display_name: string | null; data: unknown },
  ): Promise<{ status: 'created' | 'existing' | 'matched' | 'other_site' | 'ambiguous'; id?: string; raIds: string[]; newRas: number; problems: string[]; siteId?: string | null }> {
    const s = this.s(t);
    const kind = app.object_type as 'auto_attendant' | 'call_queue';
    const name = app.display_name ?? app.object_key;
    const details = this.voiceAppDetails(ctx, app);
    const problems: string[] = [];

    let id: string;
    let status: 'created' | 'existing' | 'matched' = 'existing';
    const existing = await s.selectFrom('discovery_voice_apps').select(['id', 'site_id']).where('tenant_object_id', '=', app.id).executeTakeFirst();
    if (existing) {
      if (existing.site_id !== siteId) return { status: 'other_site', id: existing.id, raIds: [], newRas: 0, problems, siteId: existing.site_id };
      id = existing.id;
    } else {
      const designs = await s.selectFrom('discovery_voice_apps').select('id').where('site_id', '=', siteId).where('kind', '=', kind).where('tenant_object_id', 'is', null).where(sql`lower(name)`, '=', name.toLowerCase()).execute();
      if (designs.length > 1) return { status: 'ambiguous', raIds: [], newRas: 0, problems };
      if (designs.length === 1) {
        id = designs[0]!.id;
        status = 'matched';
        await s.updateTable('discovery_voice_apps').set({ tenant_object_id: app.id, updated_at: new Date().toISOString() }).where('id', '=', id).execute();
        await s.updateTable('discovery_flows').set({ tenant_object_id: app.id }).where('voice_app_id', '=', id).where('tenant_object_id', 'is', null).execute();
      } else {
        status = 'created';
        id = (await s.insertInto('discovery_voice_apps').values({ site_id: siteId, name, kind, tenant_object_id: app.id, ...details.fields }).returning('id').executeTakeFirstOrThrow()).id;
      }
    }

    // its Call flow: the wizard's answers, read back from the live settings
    const hasFlow = await s.selectFrom('discovery_flows').select('id').where('voice_app_id', '=', id).executeTakeFirst();
    if (!hasFlow && status !== 'existing') {
      await s
        .insertInto('discovery_flows')
        .values({
          site_id: siteId,
          kind,
          name,
          description: ['Added from Discovery.', ...details.flow.notes].join(' '),
          wizard_answers: (details.flow.answers ?? null) as never,
          wizard_version: details.flow.answers ? 1 : null,
          voice_app_id: id,
          tenant_object_id: app.id,
        })
        .onConflict((oc) => oc.column('tenant_object_id').where('tenant_object_id', 'is not', null).doNothing())
        .execute();
      await this.dataCollection.trackChange(t, user, { siteId, entity: 'Call flow', action: 'added', label: name });
    }

    // its resource accounts
    const raIds: string[] = [];
    let newRas = 0;
    for (const ra of this.raObjectsOf(ctx, app)) {
      const r = await this.ensureResourceAccount(t, user, ctx, siteId, ra, { id, kind });
      if (r.status === 'other_site') {
        problems.push(`Resource account ${ra.display_name ?? ra.object_key} is on site ${(await this.siteLookup(t)).byId.get(r.siteId ?? '') ?? 'another site'}, so it was not added here.`);
        continue;
      }
      raIds.push(r.id);
      if (r.status === 'created' || r.status === 'matched' || r.joined) newRas += 1;
      problems.push(...r.problems);
    }
    // the Call flow names the first resource account that answers it
    if (raIds.length) await s.updateTable('discovery_flows').set({ resource_account_id: raIds[0] }).where('voice_app_id', '=', id).where('resource_account_id', 'is', null).execute();
    return { status, id, raIds, newRas, problems };
  }

  /**
   * The Site Data half of "add to site" for objects picked on a Discovery tab. Every object is matched on its own key and
   * never on a display name, which can repeat: an account on its UPN, a resource account, auto attendant or call queue on its tenant
   * object id (the exact discovered object, which carries the Teams GUID). A voice app brings its own resource accounts, and the voice
   * apps it sends calls to (an auto attendant's call queues), each with its own result row; a resource account brings only itself and
   * joins the voice app that lists it when that voice app is already on the site. An object already on the chosen site is left alone
   * (what it routes to is still brought); one on another site is reported and not moved.
   * Returns each item's result, the Site Data row it ended up on, the resource account rows Design & Build should follow, and the site
   * of every result (a routed voice app was not in the request).
   */
  async captureSelected(
    t: TenantContext,
    user: AuthedUser,
    kind: 'account' | 'resource_account' | 'call_queue' | 'auto_attendant',
    items: { id: string; siteId: string; as?: 'user' | 'cap' }[],
  ): Promise<{ results: AddFromDiscoveryItemResult[]; dcIds: Map<string, string>; raIds: Map<string, string[]>; siteOf: Map<string, string> }> {
    const s = this.s(t);
    await this.assertSitesUsable(t, new Set(items.map((i) => i.siteId)));
    const sites = await this.siteLookup(t);
    const siteCode = (id: string | null | undefined) => (id ? (sites.byId.get(id) ?? null) : null);
    const siteOf = new Map(items.map((i) => [i.id, i.siteId]));
    const ids = [...siteOf.keys()];
    const results: AddFromDiscoveryItemResult[] = [];
    const dcIds = new Map<string, string>();
    const raIds = new Map<string, string[]>();
    const added = new Map<string, number>(); // `${kind}:${siteId}` -> count, for the change log
    const off = 'off' as const;
    const missing = (id: string): AddFromDiscoveryItemResult => ({ id, label: id, key: id, dataCollection: 'not_found', designAndBuild: off, note: 'Not in the discovered data any more.' });

    if (kind === 'account') {
      // A common area phone is an account like any other in the tenant data, so each one is routed: to Users, or to Common area
      // phones. The engineer's choice (`as`) wins; otherwise it is detected from the licence plan.
      const found = await s.selectFrom('tenant_users').select(['id', 'upn', 'display_name', 'assigned_plans', 'account_enabled']).where('removed_at', 'is', null).where('id', 'in', ids).execute();
      const upns = found.map((f) => f.upn.toLowerCase());
      const [dcUsers, dcCaps] = upns.length
        ? await Promise.all([
            s.selectFrom('discovery_users').select(['id', 'upn', 'site_id']).where(sql`lower(upn)`, 'in', upns).execute(),
            s.selectFrom('discovery_caps').select(['id', 'upn', 'site_id']).where(sql`lower(upn)`, 'in', upns).execute(),
          ])
        : [[], []];
      const userByUpn = new Map(dcUsers.map((e) => [e.upn.toLowerCase(), e]));
      const capByUpn = new Map(dcCaps.map((e) => [(e.upn ?? '').toLowerCase(), e]));
      const asOf = new Map(items.map((i) => [i.id, i.as]));
      for (const id of ids) {
        const row = found.find((f) => f.id === id);
        if (!row) {
          results.push(missing(id));
          continue;
        }
        const label = row.display_name ?? row.upn;
        const siteId = siteOf.get(id)!;
        const as: 'user' | 'cap' = asOf.get(id) ?? (isCommonAreaPhone(row.assigned_plans) ? 'cap' : 'user');
        // A disabled account is never something to deploy to: Discovery keeps it only so pages can say "Disabled".
        if (row.account_enabled === false) {
          results.push({ id, label, key: row.upn, as, dataCollection: 'disabled', designAndBuild: off, note: 'The account is disabled in Microsoft 365, so it was not added.' });
          continue;
        }
        const key = row.upn.toLowerCase();
        const have = as === 'user' ? userByUpn.get(key) : capByUpn.get(key);
        const other = as === 'user' ? capByUpn.get(key) : userByUpn.get(key);
        if (have) {
          dcIds.set(id, have.id);
          const same = have.site_id === siteId;
          results.push({ id, label, key: row.upn, as, dataCollection: same ? 'already_on_site' : 'on_other_site', designAndBuild: off, otherSite: same ? null : siteCode(have.site_id) });
          continue;
        }
        if (other) {
          const same = other.site_id === siteId;
          results.push({
            id, label, key: row.upn, as,
            dataCollection: same ? 'already_on_site' : 'on_other_site',
            designAndBuild: off,
            otherSite: same ? null : siteCode(other.site_id),
            note: `Already in Site Data as ${as === 'user' ? 'a common area phone' : 'a user'}. Remove it there first to add it as ${as === 'user' ? 'a user' : 'a common area phone'}.`,
          });
          continue;
        }
        const created =
          as === 'user'
            ? await s.insertInto('discovery_users').values({ site_id: siteId, upn: row.upn, display_name: row.display_name, tenant_user_id: row.id }).returning('id').executeTakeFirstOrThrow()
            : await s.insertInto('discovery_caps').values({ site_id: siteId, display_name: row.display_name ?? row.upn, upn: row.upn, tenant_user_id: row.id }).returning('id').executeTakeFirstOrThrow();
        dcIds.set(id, created.id);
        added.set(`${as}:${siteId}`, (added.get(`${as}:${siteId}`) ?? 0) + 1);
        results.push({ id, label, key: row.upn, as, dataCollection: 'added', designAndBuild: off });
      }
    } else {
      const ctx = await this.liveVoiceContext(t);
      const objectType = kind;
      const found = await s.selectFrom('tenant_objects').select(['id', 'object_type', 'object_key', 'display_name', 'data']).where('removed_at', 'is', null).where('object_type', '=', objectType).where('id', 'in', ids).execute();
      const done = new Set<string>(); // voice apps already given a result row, picked or routed to
      for (const id of ids) {
        if (done.has(id)) continue;
        const f = found.find((x) => x.id === id);
        if (!f) {
          results.push(missing(id));
          continue;
        }
        const label = f.display_name ?? f.object_key;
        const siteId = siteOf.get(id)!;
        if (kind === 'resource_account') {
          // the voice app that lists it, if that voice app is already on this site
          const owner = ctx.ownerOfRa.get(ctx.lower(f.object_key));
          const ownerRow = owner ? await s.selectFrom('discovery_voice_apps').select(['id', 'site_id', 'kind']).where('tenant_object_id', '=', owner.id).executeTakeFirst() : undefined;
          const voiceApp = ownerRow && ownerRow.site_id === siteId ? { id: ownerRow.id, kind: ownerRow.kind } : null;
          const r = await this.ensureResourceAccount(t, user, ctx, siteId, f, voiceApp);
          dcIds.set(id, r.id);
          raIds.set(id, [r.id]);
          if (r.status === 'other_site') {
            results.push({ id, label, key: f.object_key, dataCollection: 'on_other_site', designAndBuild: off, otherSite: siteCode(r.siteId) });
            continue;
          }
          const notes = [
            r.status === 'matched' ? 'Matched to your design with the same UPN and linked to the live account.' : null,
            r.joined ? `Now answers for ${owner?.display_name ?? 'its voice app'}.` : null,
            owner && !voiceApp ? `It answers for ${owner.display_name ?? owner.object_key}, which is not on this site yet: add that voice app to bring its call flow and settings.` : null,
            ...r.problems,
          ].filter(Boolean).join(' ');
          const isNew = r.status === 'created' || r.status === 'matched' || r.joined;
          if (isNew) added.set(`ra:${siteId}`, (added.get(`ra:${siteId}`) ?? 0) + 1);
          results.push({ id, label, key: f.object_key, dataCollection: isNew ? 'added' : 'already_on_site', designAndBuild: off, ...(notes ? { note: notes } : {}) });
          continue;
        }
        // the picked voice app, then every voice app it sends calls to (and those they send calls to), all on the same site
        const queue: { app: typeof f; from: string | null }[] = [{ app: f, from: null }];
        done.add(f.id);
        while (queue.length) {
          const { app, from } = queue.shift()!;
          const appLabel = app.display_name ?? app.object_key;
          const reached = from ? `Reached from ${from}.` : null;
          const what = app.object_type === 'call_queue' ? 'Call queue' : 'Auto attendant';
          siteOf.set(app.id, siteId);
          const v = await this.ensureVoiceApp(t, user, ctx, siteId, app);
          if (v.status === 'other_site') {
            if (v.id) dcIds.set(app.id, v.id);
            results.push({ id: app.id, label: appLabel, key: app.object_key, dataCollection: 'on_other_site', designAndBuild: off, otherSite: siteCode(v.siteId), ...(from ? { note: `${what}. ${reached}` } : {}) });
            continue;
          }
          if (v.status === 'ambiguous') {
            results.push({ id: app.id, label: appLabel, key: app.object_key, dataCollection: 'ambiguous', designAndBuild: off, note: [from ? `${what}. ${reached}` : null, `More than one voice app on this site is designed with the name "${appLabel}". Rename or remove the extras, then add it again, so it links to the right one.`].filter(Boolean).join(' ') });
            continue;
          }
          dcIds.set(app.id, v.id!);
          raIds.set(app.id, v.raIds);
          const isNew = v.status === 'created' || v.status === 'matched' || v.newRas > 0;
          if (isNew) added.set(`voice:${siteId}`, (added.get(`voice:${siteId}`) ?? 0) + 1);
          const notes = [
            from ? `${what}. ${reached}` : null,
            v.status === 'matched' ? `Matched to your design "${appLabel}" and linked to the live voice app.` : null,
            v.status === 'existing' && v.newRas > 0 ? 'Added its resource accounts.' : null,
            ...v.problems,
          ].filter(Boolean).join(' ');
          results.push({ id: app.id, label: appLabel, key: app.object_key, dataCollection: isNew ? 'added' : 'already_on_site', designAndBuild: off, ...(notes ? { note: notes } : {}) });
          for (const next of this.routedVoiceApps(ctx, app)) {
            if (done.has(next.id)) continue;
            done.add(next.id);
            queue.push({ app: next, from: appLabel });
          }
        }
      }
    }

    await this.audit.tenant(t.schema, 'discovery.added_to_site', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      detail: { kind, requested: ids.length, added: results.filter((r) => r.dataCollection === 'added').length },
    });
    const entityOf = (k: string) => (k === 'user' ? 'User' : k === 'cap' ? 'Common area phone' : k === 'ra' ? 'Resource account' : 'Voice app');
    for (const [key, n] of added) {
      const [k, siteId] = key.split(':') as [string, string];
      await this.dataCollection.trackChange(t, user, { siteId, entity: entityOf(k), action: 'added', label: `${n} added from Discovery` });
    }
    return { results, dcIds, raIds, siteOf };
  }

  /**
   * Bulk "Import into Site Data" for discovered resource accounts: each candidate becomes a resource account on the site chosen
   * for it, tied to the voice app that lists it when that voice app is already there. A voice app itself is brought in with Add to site.
   */
  async importResourceAccounts(t: TenantContext, user: AuthedUser, input: TenantResourceAccountsImportInput, canReview: boolean) {
    const s = this.s(t);
    const assignmentMap = new Map(input.assignments.map((a) => [a.id, a.siteId]));
    await this.assertSitesUsable(t, new Set([...assignmentMap.values(), ...(input.siteId ? [input.siteId] : [])]));
    const ctx = await this.liveVoiceContext(t);
    const rows = await s
      .selectFrom('tenant_objects as o')
      .select(['o.id', 'o.object_key', 'o.display_name', 'o.data'])
      .where('o.object_type', '=', 'resource_account')
      .where('o.removed_at', 'is', null)
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ${sql.table(`${t.schema}.discovery_resource_accounts`)} d WHERE d.tenant_object_id = o.id)`)
      .execute();

    let created = 0;
    let skipped = 0;
    const perSite = new Map<string, number>();
    for (const r of rows) {
      const siteId = assignmentMap.get(r.id) ?? input.siteId;
      if (!siteId) {
        skipped += 1;
        continue;
      }
      const owner = ctx.ownerOfRa.get(ctx.lower(r.object_key));
      const ownerRow = owner ? await s.selectFrom('discovery_voice_apps').select(['id', 'site_id', 'kind']).where('tenant_object_id', '=', owner.id).executeTakeFirst() : undefined;
      const res = await this.ensureResourceAccount(t, user, ctx, siteId, r, ownerRow && ownerRow.site_id === siteId ? { id: ownerRow.id, kind: ownerRow.kind } : null);
      if (res.status === 'created' || res.status === 'matched') {
        created += 1;
        perSite.set(siteId, (perSite.get(siteId) ?? 0) + 1);
      } else skipped += 1;
    }

    await this.audit.tenant(t.schema, 'discovery.resource_accounts_imported', {
      actor: actorOf(user),
      targetType: 'discovery_site',
      targetId: input.siteId,
      detail: { created, skipped },
    });
    for (const [siteId, n] of perSite) await this.dataCollection.trackChange(t, user, { siteId, entity: 'Resource account', action: 'added', label: `${n} imported from the tenant` });
    return { created, skipped };
  }
}

/** Postgres unique_violation (23505). */
function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === '23505';
}

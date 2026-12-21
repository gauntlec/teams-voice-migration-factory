import {
  autoAttendantDifferences,
  formatDifference,
  autoAttendantRowWarnings,
  callQueueRowWarnings,
  collectAutoAttendantUserUpns,
  collectCallQueueTargetUpns,
  collectDependencyUserRowIds,
  identityRowWarnings,
  planAutoAttendantRow,
  planCallQueueRow,
  planIdentityRow,
  planResourceAccountRow,
  planSharedCallingPolicyRow,
  renderCommand,
  resourceAccountRowWarnings,
  sharedCallingPolicyRowWarnings,
  autoAttendantHangsUpOnEveryCall,
  autoAttendantPlainSummary,
  callQueuePlainSummary,
  voiceAppPlainGroupIds,
  type AutoAttendantCallableEntity,
  type AutoAttendantCallFlow,
  type AutoAttendantHolidayCallFlow,
  type AutoAttendantLiveState,
  type AutoAttendantSchedule,
  type BuildAutoAttendantRow,
  type CallDelegate,
  type CallForwardingSettings,
  type CallQueueActionSettings,
  type CallQueueLiveState,
  type DeploymentPreviewQuery,
  type DeploymentPreviewRow,
  type PickupGroupSettings,
  type CmdletInvocation,
} from '@tvmf/shared';
import {
  buildAutoAttendantCrossRef,
  buildAutoAttendantTargetNames,
  resolveAutoAttendantDeepContext,
  resolveLiveAutoAttendantState,
  resolveLiveCallQueueState,
  liveVoiceAppNamesInUse,
  nameTakenInTeamsReason,
  resolveLiveIdentityState,
  resolveLivePolicyNames,
  resolveLiveSharedCallingPolicyState,
  type Scoped,
} from './live-state';
import { identitySkipReasons, rejectedNumberChanges } from './validate-rows';
import { audioImportMap } from './voice-audio';
import { e911RowLocations, planE911SiteCalls } from './e911-deploy';
import { siteVoiceAppNeeds } from './voice-app-needs';
import { awaitingDiscoveryReason, voiceAppsAwaitingDiscovery } from './voice-app-link';
import { numberHandoffsFor } from './number-handoff';

export type DeploymentSheetName = 'emergency' | 'users' | 'caps' | 'resource_accounts' | 'shared_calling_policies' | 'call_queues' | 'auto_attendants';
type SheetName = DeploymentSheetName;

/**
 * Silently pulls in what a selected Call Queue or Auto Attendant needs, so it deploys in this same run, in the right order, without
 * the operator having to notice the dependency and select it separately:
 * - the call queues and auto attendants it sends calls to, and its resource accounts, when they are not in Teams yet - and, through
 *   those, what they need in turn (siteVoiceAppNeeds' deployRowIds). The worker already deploys resource accounts, then call queues,
 *   then auto attendants (ordered by orderAutoAttendantRowsByDependency), so a target goes out before the voice app that uses it.
 * - any build_users row a queue's agents or an attendant's -Operator/menu-option targets reference (collectDependencyUserRowIds),
 *   so that user's own Enterprise Voice/number/policy config deploys first.
 * Only applies when `rowIds` is a specific subset: a whole-site run (no rowIds filter) already deploys every row of each included
 * sheet, so there's nothing to add. Used by both previewChanges (so "Planned changes" shows exactly what a real run would do) and
 * createDeployment (so it actually does). Each added row is listed in autoIncludedRowIds ("included automatically").
 */
export async function expandScopeWithDependencies(
  s: Scoped,
  siteId: string,
  sheets: SheetName[],
  rowIds: string[] | undefined,
): Promise<{ sheets: SheetName[]; rowIds: string[] | undefined; autoIncludedRowIds: string[] }> {
  if (!rowIds?.length) return { sheets, rowIds, autoIncludedRowIds: [] };
  if (!sheets.includes('call_queues') && !sheets.includes('auto_attendants')) return { sheets, rowIds, autoIncludedRowIds: [] };

  const outSheets = [...sheets];
  const addSheet = (sheet: SheetName) => {
    if (!outSheets.includes(sheet)) outSheets.push(sheet);
  };
  const chosen = new Set(rowIds);
  const added: string[] = [];
  const add = (id: string) => {
    if (chosen.has(id)) return;
    chosen.add(id);
    added.push(id);
  };

  // Voice apps and resource accounts not in Teams yet, that a selected voice app needs.
  const needs = await siteVoiceAppNeeds(s, siteId);
  const kindOf = new Map<string, 'auto_attendant' | 'call_queue' | 'resource_account'>();
  for (const n of needs) {
    kindOf.set(n.rowId, n.kind);
    for (const d of n.needs) if (d.rowId && d.kind !== 'voicemail_group') kindOf.set(d.rowId, d.kind);
  }
  for (const n of needs) {
    const selected = rowIds.includes(n.rowId) && sheets.includes(n.kind === 'auto_attendant' ? 'auto_attendants' : 'call_queues');
    if (!selected) continue;
    for (const id of n.deployRowIds) {
      if (id === n.rowId || chosen.has(id)) continue;
      const kind = kindOf.get(id);
      if (!kind) continue;
      add(id);
      addSheet(kind === 'auto_attendant' ? 'auto_attendants' : kind === 'call_queue' ? 'call_queues' : 'resource_accounts');
    }
  }

  // The people those voice apps (selected or just added) send calls to or have as agents.
  const voiceAppIds = [...chosen];
  const [cqRows, aaRows, siteUsers] = await Promise.all([
    outSheets.includes('call_queues')
      ? s.selectFrom('build_call_queues').select('agents').where('site_id', '=', siteId).where('id', 'in', voiceAppIds).execute()
      : Promise.resolve([]),
    outSheets.includes('auto_attendants')
      ? s
          .selectFrom('build_auto_attendants')
          .select(['operator', 'default_call_flow', 'after_hours_call_flow', 'holiday_call_flows'])
          .where('site_id', '=', siteId)
          .where('id', 'in', voiceAppIds)
          .execute()
      : Promise.resolve([]),
    s.selectFrom('build_users').select(['id', 'upn']).where('site_id', '=', siteId).where('hidden', '=', false).execute(),
  ]);

  const depIds = collectDependencyUserRowIds(
    cqRows.map((r) => ({ agents: (r.agents as string[] | null) ?? [] })),
    aaRows.map((r) => ({
      operator: (r.operator as AutoAttendantCallableEntity) ?? null,
      default_call_flow: (r.default_call_flow as AutoAttendantCallFlow) ?? null,
      after_hours_call_flow: (r.after_hours_call_flow as AutoAttendantCallFlow) ?? null,
      holiday_call_flows: (r.holiday_call_flows as AutoAttendantHolidayCallFlow[]) ?? [],
    })),
    siteUsers,
  );
  for (const id of depIds) {
    if (chosen.has(id)) continue;
    add(id);
    addSheet('users');
  }
  if (added.length === 0) return { sheets, rowIds, autoIncludedRowIds: [] };
  return { sheets: outSheets, rowIds: [...rowIds, ...added], autoIncludedRowIds: added };
}

/**
 * Which of a queue's agent groups the customer's Discovery group list (tenant_groups, filled once Microsoft Graph is connected) knows.
 * Undefined when there is no group list at all, so groups are not questioned on a customer that never connected Graph.
 */
export async function knownCallQueueGroupIds(s: Scoped, ids: string[]): Promise<Set<string> | undefined> {
  const wanted = [...new Set(ids.filter((i) => typeof i === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(i.trim())).map((i) => i.trim().toLowerCase()))];
  if (!wanted.length) return undefined;
  const any = await s.selectFrom('tenant_groups').select('id').limit(1).executeTakeFirst();
  if (!any) return undefined;
  const found = await s.selectFrom('tenant_groups').select('object_id').where('object_id', 'in', wanted).execute();
  return new Set(found.map((g) => g.object_id.toLowerCase()));
}

/** Microsoft 365 group object id (lower case) -> display name, from Discovery's group list, for the preview's plain lines. */
async function groupDisplayNames(s: Scoped, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await s.selectFrom('tenant_groups').select(['object_id', 'display_name']).where('object_id', 'in', ids).execute();
  return new Map(rows.map((g) => [g.object_id.toLowerCase(), g.display_name]));
}

/**
 * Read-only "what would this deploy right now" preview: reuses
 * planIdentityRow/planResourceAccountRow directly against the DB, with no
 * connection and no worker/queue involvement - see apps/worker/src/main.ts's
 * handleDeploymentRun for the live-execution counterpart this mirrors.
 * Shared by the API (Deployment's planned changes) and the worker (the drift
 * check after a Discovery sync), so both see exactly the same plan.
 */
export async function previewSiteChanges(s: Scoped, query: DeploymentPreviewQuery): Promise<DeploymentPreviewRow[]> {
  const { sheets, rowIds, autoIncludedRowIds } = await expandScopeWithDependencies(
    s,
    query.siteId,
    query.sheets,
    query.rowIds,
  );
  const autoIncluded = new Set(autoIncludedRowIds);
  const out: DeploymentPreviewRow[] = [];

  // E911 (docs/E911-LOCATIONS.md, C3): the emergency policies, addresses and places, before anything that uses them.
  if (sheets.includes('emergency')) {
    const { calls, notDeployed } = await planE911SiteCalls(s, query.siteId);
    for (const call of calls) {
      out.push({
        rowId: call.objectId ?? query.siteId,
        objectType: call.objectType as DeploymentPreviewRow['objectType'],
        upn: e911CallName(call),
        calls: [call],
        renderedCommands: [renderCommand(call)],
        warnings: [],
        skipReasons: [],
        wave: null,
        autoIncluded: false,
      });
    }
    for (const n of notDeployed) {
      out.push({ rowId: n.id, objectType: n.objectType as DeploymentPreviewRow['objectType'], upn: n.name, calls: [], renderedCommands: [], warnings: [], skipReasons: [n.reason], wave: null, autoIncluded: false });
    }
  }

  // Users, common area phones and resource accounts are listed together, in the order a run deploys them: a row giving up a number
  // another row takes goes first, and a row whose number is still held by someone else is held back (number-handoff.ts).
  const identityOut: DeploymentPreviewRow[] = [];
  const handoffRows: { id: string; objectType: 'user' | 'cap' | 'resource_account'; upn: string; calls: CmdletInvocation[]; skipped: boolean }[] = [];

  if (sheets.includes('users') || sheets.includes('caps')) {
    for (const [sheet, table, objectType] of [
      ['users', 'build_users', 'user'],
      ['caps', 'build_caps', 'cap'],
    ] as const) {
      if (!sheets.includes(sheet)) continue;
      let q = s.selectFrom(table).selectAll().where('site_id', '=', query.siteId).where('hidden', '=', false);
      if (rowIds?.length) q = q.where('id', 'in', rowIds);
      const rows = await q.execute();
      // Errors are triaged in Design & Build: a row with a blocking problem is shown as not deployed, not refused.
      const skipReasons = await identitySkipReasons(s, rows);
      const keepNumber = await rejectedNumberChanges(s, rows);
      const [liveNames, liveState, locations] = await Promise.all([
        resolveLivePolicyNames(
          s,
          rows.flatMap((row) => Object.values((row.policy_ids as Record<string, string | null>) ?? {})),
        ),
        resolveLiveIdentityState(s, rows.map((row) => row.upn)),
        e911RowLocations(s, query.siteId, rows.map((row) => ({ id: row.id, emergency_place: row.emergency_place, number: keepNumber.has(row.id) ? null : row.e164 }))),
      ]);
      for (const row of rows) {
        const policyIds = (row.policy_ids as Record<string, string | null>) ?? {};
        const storedPolicies = (row.policies as Record<string, string | null>) ?? {};
        const policies: Record<string, string | null> = {};
        for (const key of Object.keys(storedPolicies)) {
          const linkedId = policyIds[key];
          policies[key] = (linkedId && liveNames.get(linkedId)) || storedPolicies[key] || null;
        }
        const calls = planIdentityRow(
          {
            id: row.id,
            upn: row.upn,
            e164: keepNumber.has(row.id) ? null : row.e164,
            number_type: row.number_type,
            revoke_ev: row.revoke_ev,
            policies,
            voicemail: (row.voicemail as { enabled?: boolean | null; language?: string | null }) ?? null,
            call_forwarding: (row.call_forwarding as CallForwardingSettings) ?? null,
            pickup_group: (row.pickup_group as PickupGroupSettings) ?? null,
            delegates: (row.delegates as CallDelegate[]) ?? null,
            ...locations.get(row.id),
          },
          objectType,
          liveState.get(row.upn.toLowerCase()),
        );
        const kept = keepNumber.get(row.id);
        // the number a deployment would assign: none, when the engineer rejected the change
        const warnings = identityRowWarnings({ e164: kept ? null : row.e164, number_type: row.number_type, policies });
        const skipped = skipReasons.get(row.id) ?? [];
        handoffRows.push({ id: row.id, objectType, upn: row.upn, calls, skipped: skipped.length > 0 });
        // Nothing to send and nothing else to say: a rejected number change on its own is "no change", so the row is not listed
        // (it used to be, with an empty Commands cell). The Drift view still lists it as a difference kept on purpose.
        if (calls.length === 0 && warnings.length === 0 && skipped.length === 0) continue;
        if (kept) warnings.push(kept.live ? `The change to ${kept.designed} was rejected: the number stays as it is in Teams (${kept.live}).` : `The change to ${kept.designed} was rejected: no number is assigned.`);
        identityOut.push({
          rowId: row.id,
          objectType,
          upn: row.upn,
          calls,
          renderedCommands: calls.map(renderCommand),
          warnings,
          skipReasons: skipped,
          wave: row.migration_wave?.trim() || null,
          autoIncluded: autoIncluded.has(row.id),
        });
      }
    }
  }

  if (sheets.includes('resource_accounts')) {
    let q = s.selectFrom('build_resource_accounts').selectAll().where('site_id', '=', query.siteId);
    if (rowIds?.length) q = q.where('id', 'in', rowIds);
    const rows = await q.execute();
    const [liveNames, liveState, locations] = await Promise.all([
      resolveLivePolicyNames(s, rows.map((r) => r.voice_routing_policy_id)),
      resolveLiveIdentityState(s, rows.map((row) => row.upn)),
      e911RowLocations(s, query.siteId, rows.map((row) => ({ id: row.id, emergency_place: row.emergency_place, number: row.phone_number }))),
    ]);
    for (const row of rows) {
      const linkedId = row.voice_routing_policy_id;
      const calls = planResourceAccountRow(
        {
          id: row.id,
          upn: row.upn,
          display_name: row.display_name,
          kind: row.kind,
          location_id: row.location_id,
          phone_number: row.phone_number,
          number_type: row.number_type,
          voice_routing_policy: (linkedId && liveNames.get(linkedId)) || row.voice_routing_policy,
          application_id: row.application_id,
          ...locations.get(row.id),
        },
        liveState.get(row.upn.toLowerCase()),
      );
      const warnings = resourceAccountRowWarnings({ phone_number: row.phone_number, number_type: row.number_type });
      handoffRows.push({ id: row.id, objectType: 'resource_account', upn: row.upn, calls, skipped: false });
      if (calls.length === 0 && warnings.length === 0) continue;
      identityOut.push({
        rowId: row.id,
        objectType: 'resource_account',
        upn: row.upn,
        calls,
        renderedCommands: calls.map(renderCommand),
        warnings,
        autoIncluded: autoIncluded.has(row.id),
      });
    }
  }

  if (handoffRows.length) {
    const handoffs = await numberHandoffsFor(s, query.siteId, handoffRows);
    const position = new Map(handoffs.order.map((id, i) => [id, i]));
    identityOut.sort((a, b) => (position.get(a.rowId) ?? 0) - (position.get(b.rowId) ?? 0));
    for (const row of identityOut) {
      const held = handoffs.held.get(row.rowId);
      if (held) row.skipReasons = [...(row.skipReasons ?? []), held];
      const note = handoffs.notes.get(row.rowId);
      if (note) row.warnings.push(note);
    }
  }
  out.push(...identityOut);

  if (sheets.includes('shared_calling_policies')) {
    let q = s.selectFrom('build_shared_calling_policies').selectAll().where('site_id', '=', query.siteId);
    if (rowIds?.length) q = q.where('id', 'in', rowIds);
    const rows = await q.execute();

    const raIds = [...new Set(rows.map((r) => r.resource_account_id).filter((id): id is string => !!id))];
    const ras = raIds.length
      ? await s.selectFrom('build_resource_accounts').select(['id', 'upn']).where('id', 'in', raIds).execute()
      : [];
    const raIdentity = await resolveLiveIdentityState(s, ras.map((r) => r.upn));
    const raObjectIds = new Map<string, string>();
    for (const ra of ras) {
      const oid = raIdentity.get(ra.upn.toLowerCase())?.objectId;
      if (oid) raObjectIds.set(ra.id, oid);
    }
    const live = await resolveLiveSharedCallingPolicyState(s, rows.map((r) => r.name));
    for (const row of rows) {
      const planRow = {
        id: row.id,
        name: row.name,
        resource_account_id: row.resource_account_id,
        emergency_numbers: (row.emergency_numbers as string[] | null) ?? [],
        description: row.description,
      };
      const calls = planSharedCallingPolicyRow(planRow, raObjectIds, live.get(row.name.toLowerCase()));
      const warnings = sharedCallingPolicyRowWarnings(planRow, raObjectIds);
      if (calls.length === 0 && warnings.length === 0) continue;
      out.push({
        rowId: row.id,
        objectType: 'shared_calling_policy',
        upn: row.name,
        calls,
        renderedCommands: calls.map(renderCommand),
        warnings,
      });
    }
  }

  if (sheets.includes('call_queues')) {
    let q = s.selectFrom('build_call_queues').selectAll().where('site_id', '=', query.siteId);
    if (rowIds?.length) q = q.where('id', 'in', rowIds);
    const rows = await q.execute();

    // A queue's agents and its linked resource accounts are both stored
    // as UPNs (agents) or an internal build_resource_accounts.id
    // (resource_accounts) - Set-CsCallQueue/the association cmdlet both
    // need live Entra object GUIDs, resolved via tenant_users.object_id
    // the same way resolveLiveIdentityState already resolves for
    // users/caps/resource-account diffing above.
    const raIds = [...new Set(rows.flatMap((r) => (r.resource_accounts as string[] | null) ?? []))];
    const ras = raIds.length
      ? await s.selectFrom('build_resource_accounts').select(['id', 'upn']).where('id', 'in', raIds).execute()
      : [];
    const cqTargetUpns = collectCallQueueTargetUpns(
      rows.map((r) => ({
        overflow: (r.overflow as CallQueueActionSettings | null) ?? null,
        timeout: (r.timeout as CallQueueActionSettings | null) ?? null,
        no_agent_action: (r.no_agent_action as CallQueueActionSettings | null) ?? null,
        authorized_users: (r.authorized_users as string[] | null) ?? null,
        hide_authorized_users: (r.hide_authorized_users as string[] | null) ?? null,
      })),
    );
    const allUpns = [...rows.flatMap((r) => (r.agents as string[] | null) ?? []), ...ras.map((r) => r.upn), ...cqTargetUpns];
    const [liveIdentity, liveQueues, audio, namesInUse] = await Promise.all([
      resolveLiveIdentityState(s, allUpns),
      resolveLiveCallQueueState(s, rows),
      audioImportMap(s, rows),
      liveVoiceAppNamesInUse(s, 'call_queue', rows.map((r) => r.name)),
    ]);
    const awaitingDiscovery = await voiceAppsAwaitingDiscovery(s, 'call_queue', rows.filter((r) => !liveQueues.has(r.id)));
    const agentObjectIds = new Map<string, string>();
    for (const [upn, v] of liveIdentity) if (v.objectId) agentObjectIds.set(upn, v.objectId);
    const raObjectIds = new Map<string, string>();
    for (const ra of ras) {
      const oid = liveIdentity.get(ra.upn.toLowerCase())?.objectId;
      if (oid) raObjectIds.set(ra.id, oid);
    }
    const knownGroupIds = await knownCallQueueGroupIds(s, rows.flatMap((r) => (r.distribution_lists as string[] | null) ?? []));
    const cqGroups = await groupDisplayNames(
      s,
      voiceAppPlainGroupIds(
        [],
        rows.map((r) => ({ overflow: r.overflow as CallQueueActionSettings | null, timeout: r.timeout as CallQueueActionSettings | null, no_agent_action: r.no_agent_action as CallQueueActionSettings | null })),
      ),
    );

    for (const row of rows) {
      const agents = (row.agents as string[] | null) ?? [];
      const resourceAccounts = (row.resource_accounts as string[] | null) ?? [];
      const planRow = {
        id: row.id,
        name: row.name,
        routing_method: row.routing_method,
        agent_alert_time: row.agent_alert_time,
        presence_based_routing: row.presence_based_routing,
        agents,
        distribution_lists: (row.distribution_lists as string[] | null) ?? null,
        overflow: (row.overflow as CallQueueActionSettings) ?? null,
        timeout: (row.timeout as CallQueueActionSettings) ?? null,
        no_agent_action: (row.no_agent_action as CallQueueActionSettings) ?? null,
        no_agent_apply_to: row.no_agent_apply_to,
        language_id: row.language_id,
        resource_accounts: resourceAccounts,
        authorized_users: (row.authorized_users as string[] | null) ?? null,
        hide_authorized_users: (row.hide_authorized_users as string[] | null) ?? null,
        voicemail_triage_template_id: row.voicemail_triage_template_id,
      };
      const live: CallQueueLiveState | undefined = liveQueues.get(row.id);
      if (!live && namesInUse.has(row.name.trim().toLowerCase())) {
        out.push({ rowId: row.id, objectType: 'call_queue', upn: row.name, calls: [], renderedCommands: [], warnings: [], skipReasons: [nameTakenInTeamsReason('call_queue', row.name)], autoIncluded: autoIncluded.has(row.id) });
        continue;
      }
      if (!live && awaitingDiscovery.has(row.id)) {
        out.push({ rowId: row.id, objectType: 'call_queue', upn: row.name, calls: [], renderedCommands: [], warnings: [], skipReasons: [awaitingDiscoveryReason('call_queue', row.name)], autoIncluded: autoIncluded.has(row.id) });
        continue;
      }
      const calls = planCallQueueRow(planRow, agentObjectIds, raObjectIds, live, audio);
      const warnings = callQueueRowWarnings(planRow, agentObjectIds, raObjectIds, knownGroupIds);
      // say why a live queue is being changed, as an auto attendant does
      const named = calls.flatMap((c) => c.differences ?? []);
      if (named.length > 0) warnings.push(`Differs from the live call queue: ${named.map(formatDifference).join('; ')}.`);
      if (calls.length === 0 && warnings.length === 0) continue;
      out.push({
        rowId: row.id,
        objectType: 'call_queue',
        upn: row.name,
        calls,
        renderedCommands: calls.map(renderCommand),
        warnings,
        plain: callQueuePlainSummary(planRow, { groups: cqGroups }),
        autoIncluded: autoIncluded.has(row.id),
      });
    }
  }

  if (sheets.includes('auto_attendants')) {
    let q = s.selectFrom('build_auto_attendants').selectAll().where('site_id', '=', query.siteId);
    if (rowIds?.length) q = q.where('id', 'in', rowIds);
    const rows = await q.execute();

    // A row's linked resource accounts resolve the same way a call
    // queue's do (raIds -> build_resource_accounts -> live Entra object
    // GUID) - an AA can have several resource accounts, or none yet,
    // exactly like a Call Queue.
    const raIds = [...new Set(rows.flatMap((r) => (r.resource_accounts as string[] | null) ?? []))];
    const [ras, crossRef, targetNames] = await Promise.all([
      raIds.length
        ? s.selectFrom('build_resource_accounts').select(['id', 'upn']).where('id', 'in', raIds).execute()
        : Promise.resolve([]),
      buildAutoAttendantCrossRef(s, query.siteId),
      buildAutoAttendantTargetNames(s, query.siteId),
    ]);
    const liveIdentity = await resolveLiveIdentityState(s, ras.map((r) => r.upn));
    const raObjectIds = new Map<string, string>();
    for (const ra of ras) {
      const oid = liveIdentity.get(ra.upn.toLowerCase())?.objectId;
      if (oid) raObjectIds.set(ra.id, oid);
    }
    const deep = await resolveAutoAttendantDeepContext(s, crossRef);
    const liveAutoAttendants = await resolveLiveAutoAttendantState(s, rows, deep);
    const namesInUse = await liveVoiceAppNamesInUse(s, 'auto_attendant', rows.map((r) => r.name));
    const awaitingDiscovery = await voiceAppsAwaitingDiscovery(s, 'auto_attendant', rows.filter((r) => !liveAutoAttendants.has(r.id)));

    const planRows: BuildAutoAttendantRow[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      language_id: row.language_id,
      time_zone_id: row.time_zone_id,
      voice_id: row.voice_id,
      voice_response_enabled: row.voice_response_enabled,
      operator: (row.operator as AutoAttendantCallableEntity) ?? null,
      default_call_flow: (row.default_call_flow as AutoAttendantCallFlow) ?? null,
      after_hours_call_flow: (row.after_hours_call_flow as AutoAttendantCallFlow) ?? null,
      holiday_call_flows: (row.holiday_call_flows as AutoAttendantHolidayCallFlow[]) ?? [],
      schedule: (row.schedule as AutoAttendantSchedule) ?? null,
      resource_accounts: (row.resource_accounts as string[] | null) ?? [],
      authorized_users: (row.authorized_users as string[] | null) ?? null,
      hide_authorized_users: (row.hide_authorized_users as string[] | null) ?? null,
      user_name_extension: row.user_name_extension,
    }));
    // 'user'-kind callable entities (operator / menu-option transfer
    // targets) need their own UPN -> live Entra Object ID resolution -
    // see buildCallableEntity's 'user' case.
    const userLiveIdentity = await resolveLiveIdentityState(s, collectAutoAttendantUserUpns(planRows));
    const userObjectIds = new Map<string, string>();
    for (const [upn, v] of userLiveIdentity) if (v.objectId) userObjectIds.set(upn, v.objectId);
    const aaGroups = await groupDisplayNames(s, voiceAppPlainGroupIds(planRows, []));

    for (const planRow of planRows) {
      const live: AutoAttendantLiveState | undefined = liveAutoAttendants.get(planRow.id);
      if (!live && namesInUse.has(planRow.name.trim().toLowerCase())) {
        out.push({ rowId: planRow.id, objectType: 'auto_attendant', upn: planRow.name, calls: [], renderedCommands: [], warnings: [], skipReasons: [nameTakenInTeamsReason('auto_attendant', planRow.name)], autoIncluded: autoIncluded.has(planRow.id) });
        continue;
      }
      if (!live && awaitingDiscovery.has(planRow.id)) {
        out.push({ rowId: planRow.id, objectType: 'auto_attendant', upn: planRow.name, calls: [], renderedCommands: [], warnings: [], skipReasons: [awaitingDiscoveryReason('auto_attendant', planRow.name)], autoIncluded: autoIncluded.has(planRow.id) });
        continue;
      }
      const calls = planAutoAttendantRow(planRow, crossRef, raObjectIds, userObjectIds, live, targetNames);
      const warnings = autoAttendantRowWarnings(planRow, crossRef, raObjectIds, userObjectIds, targetNames, live);
      // say why a live auto attendant is being changed, so a row that looks unchanged to the engineer is not a mystery
      if (live && calls.length > 0) {
        const diffs = autoAttendantDifferences(planRow, live, crossRef, userObjectIds, targetNames);
        if (diffs.length > 0) warnings.push(`Differs from the live auto attendant: ${diffs.join('; ')}.`);
      }
      if (calls.length === 0 && warnings.length === 0) continue;
      out.push({
        rowId: planRow.id,
        objectType: 'auto_attendant',
        upn: planRow.name,
        calls,
        renderedCommands: calls.map(renderCommand),
        warnings,
        plain: autoAttendantPlainSummary(planRow, { voiceApps: targetNames, groups: aaGroups }),
        hangsUpOnEveryCall: autoAttendantHangsUpOnEveryCall(planRow),
        autoIncluded: autoIncluded.has(planRow.id),
      });
    }
  }

  return out;
}

/** What an emergency step is called in the preview and the change document: the policy's name, the address, the place. */
export function e911CallName(call: CmdletInvocation): string {
  const p = call.parameters;
  if (call.objectType === 'civic_address') return [p.HouseNumber, p.StreetName, p.StreetSuffix, p.City].filter(Boolean).join(' ') || 'Civic address';
  if (call.objectType === 'lis_location') return String(p.Location ?? 'Place');
  if (call.objectType === 'lis_subnet') return `Subnet ${String(p.Subnet ?? '')}`;
  if (call.objectType === 'lis_wireless_access_point') return `Wi-Fi access point ${String(p.BSSID ?? '')}`;
  if (call.objectType === 'lis_switch') return `Switch ${String(p.ChassisID ?? '')}`;
  if (call.objectType === 'lis_port') return `Port ${String(p.PortID ?? '')} on ${String(p.ChassisID ?? '')}`;
  if (call.objectType === 'trusted_ip') return `Trusted IP ${String(p.IPAddress ?? '')}`;
  return String(p.Identity ?? call.objectType);
}

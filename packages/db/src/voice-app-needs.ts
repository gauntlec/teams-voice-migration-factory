import { voiceAppNeeds, type AutoAttendantCallableEntity, type AutoAttendantCallFlow, type AutoAttendantHolidayCallFlow, type CallQueueActionSettings, type VoiceAppNeeds } from '@tvmf/shared';
import { resolveLiveAutoAttendantState, resolveLiveCallQueueState, resolveLiveIdentityState, type Scoped } from './live-state';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What every auto attendant and call queue of a site needs, and whether each piece is in Teams (packages/shared voice-app-needs.ts).
 * "In Teams" is decided exactly as the deployment preview decides it: a voice app by its own live object (resolveLive*State), a
 * resource account by its account in Discovery's user list. Reads only this site's rows and the matching live objects.
 */
export async function siteVoiceAppNeeds(s: Scoped, siteId: string): Promise<VoiceAppNeeds[]> {
  const [aaRows, cqRows, raRows] = await Promise.all([
    s
      .selectFrom('build_auto_attendants')
      .select(['id', 'name', 'discovery_voice_app_id', 'teams_identity', 'operator', 'default_call_flow', 'after_hours_call_flow', 'holiday_call_flows', 'resource_accounts'])
      .where('site_id', '=', siteId)
      .orderBy('name')
      .execute(),
    s
      .selectFrom('build_call_queues')
      .select(['id', 'name', 'discovery_voice_app_id', 'teams_identity', 'overflow', 'timeout', 'no_agent_action', 'resource_accounts'])
      .where('site_id', '=', siteId)
      .orderBy('name')
      .execute(),
    s.selectFrom('build_resource_accounts').select(['id', 'upn', 'display_name']).where('site_id', '=', siteId).execute(),
  ]);
  if (aaRows.length === 0 && cqRows.length === 0) return [];

  const autoAttendants = aaRows.map((r) => ({
    id: r.id,
    name: r.name,
    operator: (r.operator as AutoAttendantCallableEntity | null) ?? null,
    default_call_flow: (r.default_call_flow as AutoAttendantCallFlow | null) ?? null,
    after_hours_call_flow: (r.after_hours_call_flow as AutoAttendantCallFlow | null) ?? null,
    holiday_call_flows: (r.holiday_call_flows as AutoAttendantHolidayCallFlow[] | null) ?? [],
    resource_accounts: (r.resource_accounts as string[] | null) ?? [],
  }));
  const callQueues = cqRows.map((r) => ({
    id: r.id,
    name: r.name,
    overflow: (r.overflow as CallQueueActionSettings | null) ?? null,
    timeout: (r.timeout as CallQueueActionSettings | null) ?? null,
    no_agent_action: (r.no_agent_action as CallQueueActionSettings | null) ?? null,
    resource_accounts: (r.resource_accounts as string[] | null) ?? [],
  }));

  // The voicemail groups the voice apps send calls to, named when Discovery has read the customer's groups.
  const groupIds = new Set<string>();
  const addGroup = (id: string | null | undefined) => {
    if (id && GUID_RE.test(id.trim())) groupIds.add(id.trim().toLowerCase());
  };
  for (const r of callQueues) for (const a of [r.overflow, r.timeout, r.no_agent_action]) if (a?.action === 'SharedVoicemail') addGroup(a.target);
  for (const r of autoAttendants) {
    if (r.operator?.kind === 'shared_voicemail') addGroup(r.operator.groupId);
    for (const cf of [r.default_call_flow, r.after_hours_call_flow, ...r.holiday_call_flows.map((h) => h.callFlow)]) {
      for (const o of cf?.menu.options ?? []) if (o.target?.kind === 'shared_voicemail') addGroup(o.target.groupId);
    }
  }

  const [liveAa, liveCq, liveRa, groups] = await Promise.all([
    resolveLiveAutoAttendantState(s, aaRows),
    resolveLiveCallQueueState(s, cqRows),
    resolveLiveIdentityState(s, raRows.map((r) => r.upn)),
    groupIds.size
      ? s.selectFrom('tenant_groups').select(['object_id', 'display_name']).where('object_id', 'in', [...groupIds]).execute()
      : Promise.resolve([] as { object_id: string; display_name: string }[]),
  ]);

  return voiceAppNeeds({
    autoAttendants,
    callQueues,
    resourceAccounts: raRows.map((r) => ({ id: r.id, name: r.display_name || r.upn, upn: r.upn })),
    live: {
      autoAttendants: new Set(aaRows.filter((r) => liveAa.has(r.id)).map((r) => r.id)),
      callQueues: new Set(cqRows.filter((r) => liveCq.has(r.id)).map((r) => r.id)),
      resourceAccounts: new Set(raRows.filter((r) => !!liveRa.get(r.upn.toLowerCase())?.objectId).map((r) => r.id)),
    },
    groupNames: new Map(groups.map((g) => [g.object_id.toLowerCase(), g.display_name])),
  });
}

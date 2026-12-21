import { z } from 'zod';
import {
  buildAutoAttendantFlowGraphFromLive,
  buildCallQueueFlowGraphFromLive,
  type CallFlowGraph,
  type CallFlowResourceAccount,
  type DesignAutoAttendantInput,
  type LiveVoiceApps,
} from './call-flow-graph';
import type { AutoAttendantCallableEntity } from './deployment';

/**
 * The names a call flow diagram needs, read by id (`POST /t/:tenantId/tenant-discovery/lookup`), instead of every page of every list.
 * See docs/DISCOVERY.md "Names for a call flow".
 */

/** The most ids one lookup takes. More is refused (400): send them in parts. */
export const DISCOVERY_LOOKUP_MAX_IDS = 500;
/** How many rounds a `follow` lookup goes, at most: the most voice-app hops a call can make (MAX_VOICE_APP_TRANSITIONS). */
export const DISCOVERY_LOOKUP_MAX_ROUNDS = 25;
/** How many ids a `follow` lookup reads in all, at most. Past that it stops and says `truncated`. */
export const DISCOVERY_LOOKUP_MAX_TOTAL_IDS = 20_000;

export const tenantDiscoveryLookupSchema = z
  .object({
    /** Object ids to look up: a person's Entra object id, an auto attendant's or call queue's Identity, a schedule id, a resource account's object id. */
    ids: z.array(z.string().trim().min(1).max(200)).max(DISCOVERY_LOOKUP_MAX_IDS).default([]),
    /** A voice app (tenant_objects.id): every id in its settings is looked up too, so a caller need not pick them out itself. */
    from: z.guid().optional(),
    /** Keep going: look up the ids in the voice apps found, then in the ones those lead to, until nothing new turns up. */
    follow: z.boolean().default(false),
  })
  .strict()
  .refine((v) => v.ids.length > 0 || !!v.from, { message: 'Say which ids to look up, or which voice app to start from.', path: ['ids'] });
export type TenantDiscoveryLookupInput = z.input<typeof tenantDiscoveryLookupSchema>;
export type TenantDiscoveryLookupQuery = z.infer<typeof tenantDiscoveryLookupSchema>;

/** A discovered object as the lookup returns it: what a call flow diagram reads. */
export interface DiscoveryLookupObject {
  id: string;
  object_type: string;
  object_key: string;
  display_name: string | null;
  data: Record<string, unknown>;
}
export interface DiscoveryLookupUser {
  id: string;
  entra_id: string | null;
  upn: string;
  display_name: string | null;
  account_enabled: boolean | null;
}
/** What the lookup found. Ids it did not find are simply missing: the diagram shows them the way it always has (a short id, or nothing). */
export interface TenantDiscoveryLookup {
  autoAttendants: DiscoveryLookupObject[];
  callQueues: DiscoveryLookupObject[];
  schedules: DiscoveryLookupObject[];
  resourceAccounts: DiscoveryLookupObject[];
  users: DiscoveryLookupUser[];
  /** True when a `follow` lookup stopped at its limits before it ran out of ids. */
  truncated: boolean;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Every object id (GUID) anywhere in a discovered object's settings, lower case, each once. Teams names every call target, agent, group,
 * schedule and resource account by its GUID (a phone number target is `tel:…` and needs no lookup), so these are all the ids a call flow
 * diagram can look up. Some will be nothing (a call flow's own id, an audio file): they are simply not found.
 */
export function liveObjectIdsIn(value: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 20 || v == null) return;
    if (typeof v === 'string') {
      const s = v.trim();
      if (GUID.test(s)) out.add(s.toLowerCase());
      return;
    }
    if (typeof v !== 'object') return;
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
  };
  walk(value, 0);
  return [...out];
}

/** The lists a live call flow diagram is drawn from: every list in Discovery, or just what a lookup found. */
export interface LiveCallFlowSources {
  autoAttendants: Pick<DiscoveryLookupObject, 'object_key' | 'display_name' | 'data'>[];
  callQueues: Pick<DiscoveryLookupObject, 'object_key' | 'display_name' | 'data'>[];
  schedules: Pick<DiscoveryLookupObject, 'object_key' | 'data'>[];
  resourceAccounts: Pick<DiscoveryLookupObject, 'object_key' | 'display_name' | 'data'>[];
  users: Pick<DiscoveryLookupUser, 'entra_id' | 'upn'>[];
}

/**
 * Discovery's Call flow dialog (Voice apps > Call flow): the diagram of one live auto attendant or call queue, with names put on its
 * targets from `sources`. `groupNames` (lower-case group id -> name) names a queue's agent groups. Drawing from a lookup's answer gives the
 * same diagram as drawing from every list, because the lookup returns every object the diagram reads.
 */
export function buildLiveCallFlowGraph(
  type: 'auto_attendant' | 'call_queue',
  row: Pick<DiscoveryLookupObject, 'object_key' | 'display_name' | 'data'>,
  sources: LiveCallFlowSources,
  groupNames: Record<string, string> = {},
): CallFlowGraph {
  // Get-CsAutoAttendant/Get-CsCallQueue's own CallTarget/Agent ObjectId fields are tenant_users.entra_id, not object_id.
  const usersByEntraId = new Map([...sources.users.filter((u) => u.entra_id).map((u) => [u.entra_id!.toLowerCase(), u.upn] as [string, string]), ...Object.entries(groupNames)]);
  const voiceApp = (o: Pick<DiscoveryLookupObject, 'object_key' | 'display_name' | 'data'>) => ({ name: o.display_name ?? o.object_key, data: o.data });
  const me = voiceApp(row);
  if (type === 'call_queue') {
    return buildCallQueueFlowGraphFromLive(me, usersByEntraId, { autoAttendants: sources.autoAttendants.map(voiceApp), callQueues: sources.callQueues.map(voiceApp) });
  }
  // An attendant's ApplicationInstances are its resource accounts' object ids, so the front door can name its account and number.
  const resourceAccountsByObjectId = new Map<string, CallFlowResourceAccount>(
    sources.resourceAccounts.map((o) => [
      o.object_key.toLowerCase(),
      {
        name: o.display_name ?? null,
        upn: typeof o.data.UserPrincipalName === 'string' ? o.data.UserPrincipalName : null,
        number: typeof o.data.PhoneNumber === 'string' && o.data.PhoneNumber ? o.data.PhoneNumber : null,
      },
    ]),
  );
  return buildAutoAttendantFlowGraphFromLive(
    me,
    sources.autoAttendants.map(voiceApp),
    sources.callQueues.map(voiceApp),
    sources.schedules.map((o) => ({ key: o.object_key, data: o.data })),
    usersByEntraId,
    resourceAccountsByObjectId,
  );
}

/**
 * The Teams ids of the voice apps a Design & Build auto attendant's diagram reaches that are not part of the site (`liveId`), lower case and
 * once each: in its own menus and operator, and in those of every site attendant it leads to. These are what the diagram needs from
 * Discovery; none means it needs nothing. At most DISCOVERY_LOOKUP_MAX_IDS, one lookup's worth (far more than a real menu chain has): any
 * past that are drawn as "Voice app in Teams (1a2b3c4d…)", as one Discovery doesn't know is.
 */
export function designLiveVoiceAppIds(aa: DesignAutoAttendantInput, allAutoAttendants: DesignAutoAttendantInput[]): string[] {
  const byId = new Map(allAutoAttendants.map((a) => [a.buildId, a]));
  const seen = new Set<string>();
  const ids = new Set<string>();
  const queue = [aa];
  const visit = (target: AutoAttendantCallableEntity | null | undefined) => {
    if (target?.kind !== 'auto_attendant' && target?.kind !== 'call_queue') return;
    if (target.buildId) {
      const next = target.kind === 'auto_attendant' ? byId.get(target.buildId) : undefined;
      if (next) queue.push(next);
    } else if (target.liveId) ids.add(target.liveId.toLowerCase());
  };
  for (let a = queue.shift(); a; a = queue.shift()) {
    if (seen.has(a.buildId)) continue;
    seen.add(a.buildId);
    visit(a.operator);
    for (const cf of [a.defaultCallFlow, a.afterHoursCallFlow, ...a.holidayCallFlows.map((h) => h.callFlow)]) {
      for (const opt of cf?.menu.options ?? []) visit(opt.target);
    }
  }
  return [...ids].slice(0, DISCOVERY_LOOKUP_MAX_IDS);
}

/** What a lookup found, in the shape buildAutoAttendantFlowGraphFromDesign draws a voice app outside the site from. */
export function liveVoiceAppsFrom(sources: Omit<LiveCallFlowSources, 'resourceAccounts'>): LiveVoiceApps {
  const voiceApp = (o: Pick<DiscoveryLookupObject, 'object_key' | 'display_name' | 'data'>) => ({ name: o.display_name ?? o.object_key, data: o.data });
  return {
    autoAttendants: sources.autoAttendants.map(voiceApp),
    callQueues: sources.callQueues.map(voiceApp),
    schedules: sources.schedules.map((o) => ({ key: o.object_key, data: o.data })),
    usersByEntraId: new Map(sources.users.filter((u) => u.entra_id).map((u) => [u.entra_id!.toLowerCase(), u.upn])),
  };
}

import { sql } from 'kysely';
import type { Scoped } from './live-state';

/**
 * Linking a design to what is live in Teams, once a deployment has created or found it (docs/DEPLOYMENT.md, "Linking what a run
 * creates"). Three links, each filled in only when empty and never moved to a different object:
 *
 *  - the Design & Build auto attendant or call queue remembers its Teams Identity (`teams_identity`, migration 0096);
 *  - the Site Data voice app it came from, and its Call flow, point at the discovered object (`tenant_object_id`), as Discovery's
 *    Add to site and Populate link them;
 *  - a Site Data resource account points at its discovered account, matched by UPN.
 *
 * Shared by the deployment worker, its re-check, and Populate / Add to site in the API, so there is one set of rules.
 */

export type VoiceAppKind = 'auto_attendant' | 'call_queue';

const ROW_TABLE = { auto_attendant: 'build_auto_attendants', call_queue: 'build_call_queues' } as const;
const FLOW_COLUMN = { auto_attendant: 'build_auto_attendant_id', call_queue: 'build_call_queue_id' } as const;

/** The Teams Identity of a stored auto attendant or call queue: its Get-Cs* Identity, else the key Discovery stored it under. */
export function storedVoiceAppIdentity(o: { object_key: string; data: unknown }): string {
  const id = (o.data as Record<string, unknown> | null)?.Identity;
  return typeof id === 'string' && id ? id : o.object_key;
}

/**
 * A Site Data voice app (and its Call flow) points at a discovered auto attendant or call queue. Only an empty link is filled, and
 * never with an object another Site Data voice app already has (each object belongs to one). Returns true when it now points there.
 */
export async function linkSiteDataVoiceApp(s: Scoped, voiceAppId: string, tenantObjectId: string): Promise<boolean> {
  const taken = await s.selectFrom('discovery_voice_apps').select('id').where('tenant_object_id', '=', tenantObjectId).where('id', '!=', voiceAppId).executeTakeFirst();
  if (taken) return false;
  await s
    .updateTable('discovery_voice_apps')
    .set({ tenant_object_id: tenantObjectId, updated_at: new Date().toISOString() })
    .where('id', '=', voiceAppId)
    .where('tenant_object_id', 'is', null)
    .execute();
  const app = await s.selectFrom('discovery_voice_apps').select('tenant_object_id').where('id', '=', voiceAppId).executeTakeFirst();
  if (app?.tenant_object_id !== tenantObjectId) return false;
  const flows = await s.selectFrom('discovery_flows').select('id').where('voice_app_id', '=', voiceAppId).execute();
  await linkFlows(s, flows.map((f) => f.id), tenantObjectId);
  return true;
}

/** Call flows (from `ids`) with no live object of their own point at this one, unless another flow already does. */
async function linkFlows(s: Scoped, ids: string[], tenantObjectId: string) {
  if (!ids.length) return;
  const other = await s.selectFrom('discovery_flows').select('id').where('tenant_object_id', '=', tenantObjectId).executeTakeFirst();
  if (other) return;
  const flow = await s.selectFrom('discovery_flows').select('id').where('id', 'in', ids).where('tenant_object_id', 'is', null).orderBy('created_at').executeTakeFirst();
  if (flow) await s.updateTable('discovery_flows').set({ tenant_object_id: tenantObjectId }).where('id', '=', flow.id).execute();
}

export interface VoiceAppRowLink {
  /** The Teams Identity the row deploys to now (unchanged if it already had a different one). */
  identity: string | null;
  /** The row's Site Data voice app (or its Call flow) now points at the object. */
  siteDataLinked: boolean;
  /** The row already deploys to a different Teams object, so nothing was linked. */
  conflict?: boolean;
}

/**
 * A Design & Build auto attendant or call queue and the discovered object it deploys to (`tenant_objects.id`): the row remembers
 * the object's Teams Identity, and the Site Data voice app it was made from, or the Call flow it was imported from, is linked to the
 * object. A row that already remembers a different object is left alone. Safe to run again.
 */
export async function linkVoiceAppRowToObject(s: Scoped, kind: VoiceAppKind, rowId: string, tenantObjectId: string): Promise<VoiceAppRowLink> {
  const obj = await s.selectFrom('tenant_objects').select(['object_key', 'data']).where('id', '=', tenantObjectId).where('object_type', '=', kind).executeTakeFirst();
  if (!obj) return { identity: null, siteDataLinked: false };
  const identity = storedVoiceAppIdentity(obj);
  const row = await s
    // both tables have these columns; typed as one
    .selectFrom(ROW_TABLE[kind] as 'build_call_queues')
    .select(['id', 'teams_identity', 'discovery_voice_app_id'])
    .where('id', '=', rowId)
    .executeTakeFirst();
  if (!row) return { identity: null, siteDataLinked: false };
  if (row.teams_identity && row.teams_identity.toLowerCase() !== identity.toLowerCase()) return { identity: row.teams_identity, siteDataLinked: false, conflict: true };
  if (!row.teams_identity) {
    await s
      .updateTable(ROW_TABLE[kind] as 'build_call_queues')
      .set({ teams_identity: identity })
      .where('id', '=', rowId)
      .where('teams_identity', 'is', null)
      .execute();
  }
  // The Site Data voice app the row came from, and the one behind the Call flow it was imported from.
  const flows = await s.selectFrom('discovery_flows').select(['id', 'voice_app_id']).where(FLOW_COLUMN[kind], '=', rowId).execute();
  const voiceAppIds = [...new Set([row.discovery_voice_app_id, ...flows.map((f) => f.voice_app_id)].filter((v): v is string => !!v))];
  let siteDataLinked = false;
  for (const id of voiceAppIds) {
    const app = await s.selectFrom('discovery_voice_apps').select(['kind']).where('id', '=', id).executeTakeFirst();
    if (app?.kind !== kind) continue;
    if (await linkSiteDataVoiceApp(s, id, tenantObjectId)) siteDataLinked = true;
  }
  // A Call flow with no voice app of its own (imported from the wizard and never given one) points at the object too.
  const loose = flows.filter((f) => !f.voice_app_id).map((f) => f.id);
  if (loose.length) {
    await linkFlows(s, loose, tenantObjectId);
    if (!siteDataLinked) siteDataLinked = !!(await s.selectFrom('discovery_flows').select('id').where('id', 'in', loose).where('tenant_object_id', '=', tenantObjectId).executeTakeFirst());
  }
  return { identity, siteDataLinked };
}

/**
 * A design row that a deployment found live (matched, not created): it remembers that object's Identity, and its Site Data voice app
 * is linked to the stored object when it isn't yet. Only ever fills links in (migration 0096: "only ever filled in, never changed").
 */
export async function linkVoiceAppRowToIdentity(s: Scoped, kind: VoiceAppKind, rowId: string, identity: string | null | undefined): Promise<VoiceAppRowLink> {
  if (!identity) return { identity: null, siteDataLinked: false };
  const id = identity.toLowerCase();
  const obj = await s
    .selectFrom('tenant_objects')
    .select('id')
    .where('object_type', '=', kind)
    .where('removed_at', 'is', null)
    .where((eb) => eb.or([eb(sql`lower(object_key)`, '=', id), eb(sql`lower(data->>'Identity')`, '=', id)]))
    .executeTakeFirst();
  if (obj) return linkVoiceAppRowToObject(s, kind, rowId, obj.id);
  await s
    .updateTable(ROW_TABLE[kind] as 'build_call_queues')
    .set({ teams_identity: identity })
    .where('id', '=', rowId)
    .where('teams_identity', 'is', null)
    .execute();
  return { identity, siteDataLinked: false };
}

export type StoredVoiceAppMatch = { status: 'one'; tenantObjectId: string; identity: string } | { status: 'none' } | { status: 'several'; count: number };

/**
 * The stored (discovered) object for a design row: by the Teams Identity it remembers, else by its exact name - and then only
 * when exactly one live object has that name. Several with the name are reported, never guessed between.
 */
export async function findStoredVoiceApp(s: Scoped, kind: VoiceAppKind, row: { name: string; teams_identity?: string | null }): Promise<StoredVoiceAppMatch> {
  const base = () => s.selectFrom('tenant_objects').select(['id', 'object_key', 'data']).where('object_type', '=', kind).where('removed_at', 'is', null);
  if (row.teams_identity) {
    const id = row.teams_identity.toLowerCase();
    const hit = await base()
      .where((eb) => eb.or([eb(sql`lower(object_key)`, '=', id), eb(sql`lower(data->>'Identity')`, '=', id)]))
      .executeTakeFirst();
    return hit ? { status: 'one', tenantObjectId: hit.id, identity: storedVoiceAppIdentity(hit) } : { status: 'none' };
  }
  const named = await base().where(sql`lower(display_name)`, '=', row.name.trim().toLowerCase()).execute();
  if (named.length === 1) return { status: 'one', tenantObjectId: named[0]!.id, identity: storedVoiceAppIdentity(named[0]!) };
  return named.length ? { status: 'several', count: named.length } : { status: 'none' };
}

/** Links a design row to its stored object when it can be found without guessing (findStoredVoiceApp). Returns what was found. */
export async function linkVoiceAppRowFromStored(s: Scoped, kind: VoiceAppKind, rowId: string): Promise<StoredVoiceAppMatch> {
  const row = await s
    .selectFrom(ROW_TABLE[kind] as 'build_call_queues')
    .select(['name', 'teams_identity'])
    .where('id', '=', rowId)
    .executeTakeFirst();
  if (!row) return { status: 'none' };
  const match = await findStoredVoiceApp(s, kind, row);
  if (match.status === 'one') await linkVoiceAppRowToObject(s, kind, rowId, match.tenantObjectId);
  return match;
}

/**
 * Rows that remember a Teams object Discovery has never stored, under any state: a deployment created it, and it has not been read
 * back yet. Planning them again would create a second one, so they are held back until Discovery (or the run's re-check) reads it.
 * An object Discovery saw and later found removed is not counted: that one really is gone. Pass only rows with no live object.
 */
export async function voiceAppsAwaitingDiscovery(s: Scoped, kind: VoiceAppKind, rows: { id: string; teams_identity?: string | null }[]): Promise<Set<string>> {
  const out = new Set<string>();
  const remembered = rows.filter((r) => !!r.teams_identity);
  if (!remembered.length) return out;
  const ids = [...new Set(remembered.map((r) => r.teams_identity!.toLowerCase()))];
  const seen = await s
    .selectFrom('tenant_objects')
    .select(['object_key', 'data'])
    .where('object_type', '=', kind)
    .where((eb) => eb.or([eb(sql`lower(object_key)`, 'in', ids), eb(sql`lower(data->>'Identity')`, 'in', ids)]))
    .execute();
  const known = new Set(seen.flatMap((o) => [o.object_key.toLowerCase(), storedVoiceAppIdentity(o).toLowerCase()]));
  for (const r of remembered) if (!known.has(r.teams_identity!.toLowerCase())) out.add(r.id);
  return out;
}

/** Why a row created by an earlier deployment, and not yet read back, is not created again. */
export function awaitingDiscoveryReason(kind: VoiceAppKind, name: string) {
  const what = kind === 'auto_attendant' ? 'auto attendant' : 'call queue';
  return `The ${what} "${name}" was created in Teams by an earlier deployment, but Discovery has not read it yet, so it is not created again. Run Discovery (voice apps), then deploy again to apply any other changes.`;
}

export type ResourceAccountLink = 'linked' | 'already_linked' | 'no_site_data' | 'not_discovered' | 'several';

/**
 * A Design & Build resource account's Site Data record points at the discovered resource account with the same UPN, as Add to site
 * links it: only when the record has no link yet, exactly one discovered account has that UPN, and no other record has it.
 */
export async function linkSiteDataResourceAccount(s: Scoped, buildRowId: string): Promise<ResourceAccountLink> {
  const row = await s.selectFrom('build_resource_accounts').select(['upn', 'discovery_resource_account_id']).where('id', '=', buildRowId).executeTakeFirst();
  if (!row?.discovery_resource_account_id) return 'no_site_data';
  const record = await s.selectFrom('discovery_resource_accounts').select('tenant_object_id').where('id', '=', row.discovery_resource_account_id).executeTakeFirst();
  if (!record) return 'no_site_data';
  if (record.tenant_object_id) return 'already_linked';
  const upn = row.upn.trim().toLowerCase();
  if (!upn) return 'not_discovered';
  const found = await s
    .selectFrom('tenant_objects')
    .select('id')
    .where('object_type', '=', 'resource_account')
    .where('removed_at', 'is', null)
    .where(sql`lower(data->>'UserPrincipalName')`, '=', upn)
    .where('id', 'not in', s.selectFrom('discovery_resource_accounts').select('tenant_object_id').where('tenant_object_id', 'is not', null))
    .execute();
  if (found.length === 0) return 'not_discovered';
  if (found.length > 1) return 'several';
  await s
    .updateTable('discovery_resource_accounts')
    .set({ tenant_object_id: found[0]!.id, updated_at: new Date().toISOString() })
    .where('id', '=', row.discovery_resource_account_id)
    .where('tenant_object_id', 'is', null)
    .execute();
  return 'linked';
}

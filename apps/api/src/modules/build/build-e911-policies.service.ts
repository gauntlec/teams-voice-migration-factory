import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import { tenantDb } from '@tvmf/db';
import {
  countryToIso,
  e911IsOn,
  EMERGENCY_DIAL_STRINGS,
  emergencyCallingPolicyFromNotification,
  emergencyCallingPolicyName,
  emergencyCallRoutingPolicyName,
  emergencyNumbersFromLines,
  emergencyNumbersToLines,
  e911EffectiveRequested,
  plannedPolicyId,
  PLANNED_POLICY_KEY,
  type DiscoverySiteOverview,
  type E911Notification,
  type EmergencyCallingPolicyCreateInput,
  type EmergencyCallingPolicyPatchInput,
  type EmergencyCallRoutingPolicyCreateInput,
  type EmergencyCallRoutingPolicyPatchInput,
  type EmergencyNumber,
  type PlannedPolicyKind,
  type PolicyKey,
} from '@tvmf/shared';
import { AuditService } from '../../common/audit.service';
import type { AuthedUser, TenantContext } from '../../common/request';
import { InjectDb, type Db } from '../../db/db.module';

type Scoped = ReturnType<typeof tenantDb>;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const actorOf = (u: AuthedUser) => ({ id: u.id, email: u.email });

/** Direct Routing sites (and Mixed) use an emergency call routing policy; Calling Plan and Operator Connect don't (section 3b). */
export const isDirectRoutingSite = (overview: unknown) => {
  const m = (overview as DiscoverySiteOverview | null)?.licensingModel;
  return m === 'DirectRouting' || m === 'Mixed';
};

/** How a designed policy stands against Teams, matched by name. */
export interface LiveStatus {
  live: 'in_teams' | 'differs' | 'will_be_created';
  differences: string[];
}

const lc = (v: unknown) => String(v ?? '').trim().toLowerCase();
const groupSet = (v: unknown) =>
  (Array.isArray(v) ? v.map(String) : String(v ?? '').split(/[;,]/))
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(';');

/** Section 3: an emergency calling policy compared with the one of the same name in Teams. */
function callingDifferences(row: { notification_mode: string; notification_group: string[]; dial_out_number: string; external_location_lookup: boolean; disclaimer: string; description: string }, live: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (lc(row.notification_mode) !== lc(live.NotificationMode)) out.push('notification mode');
  if (groupSet(row.notification_group) !== groupSet(live.NotificationGroup)) out.push('who is notified');
  if (lc(row.dial_out_number) !== lc(live.NotificationDialOutNumber)) out.push('dial-out number');
  if (row.external_location_lookup !== (lc(live.ExternalLocationLookupMode) === 'enabled')) out.push('remote address lookup');
  if (lc(row.disclaimer) !== lc(live.EnhancedEmergencyServiceDisclaimer)) out.push('disclaimer');
  return out;
}

const numbersKey = (list: { dial: string; mask: string; usage: string }[]) =>
  list
    .map((n) => `${n.dial}|${n.mask.replace(/\s+/g, '')}|${n.usage}`.toLowerCase())
    .sort()
    .join(',');

/** Section 3b: an emergency call routing policy compared with the one of the same name in Teams. */
function routingDifferences(row: { emergency_numbers: EmergencyNumber[]; allow_enhanced_emergency_services: boolean }, live: Record<string, unknown>): string[] {
  const out: string[] = [];
  const liveNumbers = (Array.isArray(live.EmergencyNumbers) ? (live.EmergencyNumbers as Record<string, unknown>[]) : []).map((n) => ({
    dial: String(n.EmergencyDialString ?? ''),
    mask: String(n.EmergencyDialMask ?? ''),
    usage: String(n.OnlinePSTNUsage ?? ''),
  }));
  const ours = row.emergency_numbers.map((n) => ({ dial: n.dial_string, mask: n.dial_mask, usage: n.pstn_usage }));
  if (numbersKey(ours) !== numbersKey(liveNumbers)) out.push('emergency numbers');
  if (row.allow_enhanced_emergency_services !== (live.AllowEnhancedEmergencyServices === true || lc(live.AllowEnhancedEmergencyServices) === 'true')) out.push('enhanced emergency services');
  return out;
}

async function livePolicies(s: Scoped, type: 'TeamsEmergencyCallingPolicy' | 'TeamsEmergencyCallRoutingPolicy') {
  const rows = await s.selectFrom('tenant_policies').select(['name', 'data']).where('policy_type', '=', type).where('removed_at', 'is', null).execute();
  return new Map(rows.map((r) => [r.name.toLowerCase(), r.data as Record<string, unknown>]));
}

function statusOf(live: Record<string, unknown> | undefined, differences: () => string[]): LiveStatus {
  if (!live) return { live: 'will_be_created', differences: [] };
  const d = differences();
  return { live: d.length ? 'differs' : 'in_teams', differences: d };
}

/**
 * Design & Build > Emergency calling (docs/E911-LOCATIONS.md, C2): the emergency calling policy for each site and the emergency
 * call routing policy for each country, matched to Teams by name, and given to the site's users and common area phones as
 * planned policies until they exist. Nothing here changes Teams.
 */
@Injectable()
export class BuildE911PoliciesService {
  constructor(
    @InjectDb() private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  private s(t: TenantContext) {
    return tenantDb(this.db, t.schema);
  }

  private async e911Site(t: TenantContext, siteId: string) {
    if (!GUID.test(siteId)) throw new BadRequestException('siteId must be a site id');
    const site = await this.s(t).selectFrom('discovery_sites').selectAll().where('id', '=', siteId).executeTakeFirst();
    if (!site) throw new NotFoundException('site not found');
    if (!e911IsOn(site.e911_enabled, site.country)) throw new ConflictException('E911 is off for this site. It is switched on under Tenancy > Sites.');
    return site;
  }

  /**
   * Gives a planned policy to the rows that have no choice for that kind yet. `where` narrows which rows (a site, Direct Routing
   * numbers in a country). A row with a policy already chosen is left alone: that's a design decision.
   */
  private async giveToRowsWithout(s: Scoped, kind: PlannedPolicyKind, id: string, name: string, siteIds: string[], directRoutingOnly: boolean) {
    if (!siteIds.length) return 0;
    const key: PolicyKey = PLANNED_POLICY_KEY[kind];
    const value = plannedPolicyId(kind, id);
    let given = 0;
    for (const table of ['build_users', 'build_caps'] as const) {
      let q = s
        .updateTable(table)
        .set({
          policies: sql`coalesce(policies, '{}'::jsonb) || jsonb_build_object(${key}::text, ${name}::text)`,
          policy_ids: sql`coalesce(policy_ids, '{}'::jsonb) || jsonb_build_object(${key}::text, ${value}::text)`,
        } as never)
        .where('site_id', 'in', siteIds)
        .where(sql<boolean>`coalesce(policies->>${key}, '') = ''`)
        .where(sql<boolean>`coalesce(policy_ids->>${key}, '') = ''`);
      if (directRoutingOnly) q = q.where('number_type', '=', 'DirectRouting');
      const res = await q.executeTakeFirst();
      given += Number(res.numUpdatedRows ?? 0);
    }
    return given;
  }

  /** Takes a deleted planned policy off every row that was given it, so nothing points at a policy that won't be created. */
  private async takeFromRows(s: Scoped, kind: PlannedPolicyKind, id: string) {
    const key: PolicyKey = PLANNED_POLICY_KEY[kind];
    const value = plannedPolicyId(kind, id);
    for (const table of ['build_users', 'build_caps'] as const) {
      await s
        .updateTable(table)
        .set({ policies: sql`policies - ${key}::text`, policy_ids: sql`policy_ids - ${key}::text` } as never)
        .where(sql<boolean>`policy_ids->>${key} = ${value}`)
        .execute();
    }
  }

  /** When a planned policy is renamed, the rows given it show the new name (the grant uses it). */
  private async renameOnRows(s: Scoped, kind: PlannedPolicyKind, id: string, name: string) {
    const key: PolicyKey = PLANNED_POLICY_KEY[kind];
    const value = plannedPolicyId(kind, id);
    for (const table of ['build_users', 'build_caps'] as const) {
      await s
        .updateTable(table)
        .set({ policies: sql`coalesce(policies, '{}'::jsonb) || jsonb_build_object(${key}::text, ${name}::text)` } as never)
        .where(sql<boolean>`policy_ids->>${key} = ${value}`)
        .execute();
    }
  }

  /* ----------------------------- calling policy ----------------------------- */

  async listCalling(t: TenantContext, siteId: string) {
    const s = this.s(t);
    const [rows, live] = await Promise.all([
      s.selectFrom('build_emergency_calling_policies').selectAll().where('site_id', '=', siteId).execute(),
      livePolicies(s, 'TeamsEmergencyCallingPolicy'),
    ]);
    const items = rows.map((r) => ({ ...r, ...statusOf(live.get(r.name.toLowerCase()), () => callingDifferences(r, live.get(r.name.toLowerCase())!)) }));
    return { items, total: items.length, page: 1, limit: Math.max(items.length, 1) };
  }

  async createCalling(t: TenantContext, u: AuthedUser, input: EmergencyCallingPolicyCreateInput) {
    const site = await this.e911Site(t, input.site_id);
    const s = this.s(t);
    const exists = await s.selectFrom('build_emergency_calling_policies').select('id').where('site_id', '=', site.id).executeTakeFirst();
    if (exists) throw new ConflictException('This site already has its emergency calling policy. Edit that one.');
    const { site_id: _s, from_site, ...rest } = input;
    const fromSite = from_site !== false ? emergencyCallingPolicyFromNotification((site.e911_notification as E911Notification | null) ?? null) : {};
    const values = { ...fromSite, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) } as Record<string, unknown>;
    const name = (values.name as string | undefined) ?? emergencyCallingPolicyName(site.sitecode);
    const row = await s
      .insertInto('build_emergency_calling_policies')
      .values({ ...values, name, site_id: site.id } as never)
      .returningAll()
      .executeTakeFirstOrThrow();
    const given = await this.giveToRowsWithout(s, 'emergency_calling', row.id, row.name, [site.id], false);
    await this.audit.tenant(t.schema, 'build.emergency_calling_policy_created', { actor: actorOf(u), targetType: 'build_emergency_calling_policy', targetId: row.id, detail: { siteId: site.id, name: row.name, given } });
    return { ...row, given };
  }

  async patchCalling(t: TenantContext, u: AuthedUser, id: string, patch: EmergencyCallingPolicyPatchInput) {
    const s = this.s(t);
    const before = await s.selectFrom('build_emergency_calling_policies').selectAll().where('id', '=', id).executeTakeFirst();
    if (!before) throw new NotFoundException('not found');
    const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const row = await s
      .updateTable('build_emergency_calling_policies')
      .set({ ...set, updated_at: sql`now()` } as never)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (row.name !== before.name) await this.renameOnRows(s, 'emergency_calling', id, row.name);
    await this.audit.tenant(t.schema, 'build.emergency_calling_policy_updated', { actor: actorOf(u), targetType: 'build_emergency_calling_policy', targetId: id, detail: { changed: Object.keys(set) } });
    return row;
  }

  async deleteCalling(t: TenantContext, u: AuthedUser, id: string) {
    const s = this.s(t);
    const row = await s.selectFrom('build_emergency_calling_policies').select(['id', 'name', 'site_id']).where('id', '=', id).executeTakeFirst();
    if (!row) throw new NotFoundException('not found');
    await this.takeFromRows(s, 'emergency_calling', id);
    await s.deleteFrom('build_emergency_calling_policies').where('id', '=', id).execute();
    await this.audit.tenant(t.schema, 'build.emergency_calling_policy_deleted', { actor: actorOf(u), targetType: 'build_emergency_calling_policy', targetId: id, detail: { name: row.name, siteId: row.site_id } });
    return { ok: true };
  }

  /** Gives the site's policy again to the users and common area phones with none (after more were added). */
  async giveCalling(t: TenantContext, u: AuthedUser, id: string) {
    const s = this.s(t);
    const row = await s.selectFrom('build_emergency_calling_policies').select(['id', 'name', 'site_id']).where('id', '=', id).executeTakeFirst();
    if (!row) throw new NotFoundException('not found');
    const given = await this.giveToRowsWithout(s, 'emergency_calling', row.id, row.name, [row.site_id], false);
    await this.audit.tenant(t.schema, 'build.emergency_calling_policy_given', { actor: actorOf(u), targetType: 'build_emergency_calling_policy', targetId: id, detail: { given } });
    return { given };
  }

  /* ----------------------------- routing policy ----------------------------- */

  /** The countries with a Direct Routing site that has E911 on, and their site ids. */
  private async directRoutingCountries(s: Scoped) {
    const sites = await s.selectFrom('discovery_sites').select(['id', 'country', 'e911_enabled', 'overview', 'e911_requested']).execute();
    const out = new Map<string, { siteIds: string[]; dynamic: boolean }>();
    for (const x of sites) {
      if (!e911IsOn(x.e911_enabled, x.country) || !isDirectRoutingSite(x.overview)) continue;
      const iso = countryToIso(x.country);
      if (!iso) continue;
      if (!out.has(iso)) out.set(iso, { siteIds: [], dynamic: false });
      const c = out.get(iso)!;
      c.siteIds.push(x.id);
      const asked = e911EffectiveRequested(x.e911_requested, (x.overview as DiscoverySiteOverview | null)?.licensingModel);
      if ((['internal_subnets', 'wifi_access_points', 'switches', 'switch_ports'] as const).some((i) => asked[i] !== 'not_asked')) c.dynamic = true;
    }
    return out;
  }

  async listRouting(t: TenantContext) {
    const s = this.s(t);
    const [rows, live, countries, usages] = await Promise.all([
      s.selectFrom('build_emergency_call_routing_policies').selectAll().orderBy('country').execute(),
      livePolicies(s, 'TeamsEmergencyCallRoutingPolicy'),
      this.directRoutingCountries(s),
      this.pstnUsages(t),
    ]);
    const items = rows.map((r) => {
      const numbers = (r.emergency_numbers as unknown as EmergencyNumber[]) ?? [];
      const usage = numbers.find((n) => n.pstn_usage)?.pstn_usage ?? '';
      return {
        ...r,
        emergency_numbers: emergencyNumbersToLines(numbers),
        pstn_usage: usage,
        pstn_usage_in_teams: !!usage && usages.includes(usage),
        ...statusOf(live.get(r.name.toLowerCase()), () => routingDifferences({ emergency_numbers: numbers, allow_enhanced_emergency_services: r.allow_enhanced_emergency_services }, live.get(r.name.toLowerCase())!)),
      };
    });
    const needed = [...countries.keys()].filter((c) => !rows.some((r) => r.country === c)).sort();
    return { items, total: items.length, page: 1, limit: Math.max(items.length, 1), needed };
  }

  /** The PSTN usages Discovery read from Teams (Get-CsOnlinePstnUsage). */
  async pstnUsages(t: TenantContext): Promise<string[]> {
    const rows = await this.s(t).selectFrom('tenant_objects').select('object_key').where('object_type', '=', 'pstn_usage').where('removed_at', 'is', null).orderBy('object_key').execute();
    return rows.map((r) => r.object_key);
  }

  async createRouting(t: TenantContext, u: AuthedUser, input: EmergencyCallRoutingPolicyCreateInput) {
    const s = this.s(t);
    const country = input.country.toUpperCase();
    const exists = await s.selectFrom('build_emergency_call_routing_policies').select('id').where('country', '=', country).executeTakeFirst();
    if (exists) throw new ConflictException(`There is already an emergency call routing policy for ${country}. Edit that one.`);
    const countries = await this.directRoutingCountries(s);
    const c = countries.get(country);
    const usage = input.pstn_usage ?? '';
    const numbers = input.emergency_numbers ? emergencyNumbersFromLines(input.emergency_numbers, usage) : (EMERGENCY_DIAL_STRINGS[country] ?? []).map((d) => ({ dial_string: d, dial_mask: '', pstn_usage: usage }));
    const row = await s
      .insertInto('build_emergency_call_routing_policies')
      .values({
        country,
        name: input.name ?? emergencyCallRoutingPolicyName(country),
        description: input.description ?? '',
        emergency_numbers: JSON.stringify(numbers),
        allow_enhanced_emergency_services: input.allow_enhanced_emergency_services ?? c?.dynamic ?? true,
      } as never)
      .returningAll()
      .executeTakeFirstOrThrow();
    const given = await this.giveToRowsWithout(s, 'emergency_call_routing', row.id, row.name, c?.siteIds ?? [], true);
    await this.audit.tenant(t.schema, 'build.emergency_call_routing_policy_created', { actor: actorOf(u), targetType: 'build_emergency_call_routing_policy', targetId: row.id, detail: { country, name: row.name, given } });
    return { ...row, given };
  }

  async patchRouting(t: TenantContext, u: AuthedUser, id: string, patch: EmergencyCallRoutingPolicyPatchInput) {
    const s = this.s(t);
    const before = await s.selectFrom('build_emergency_call_routing_policies').selectAll().where('id', '=', id).executeTakeFirst();
    if (!before) throw new NotFoundException('not found');
    const set: Record<string, unknown> = {};
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.description !== undefined) set.description = patch.description;
    if (patch.allow_enhanced_emergency_services !== undefined) set.allow_enhanced_emergency_services = patch.allow_enhanced_emergency_services;
    if (patch.emergency_numbers !== undefined || patch.pstn_usage !== undefined) {
      const current = (before.emergency_numbers as unknown as EmergencyNumber[]) ?? [];
      const usage = patch.pstn_usage ?? current.find((n) => n.pstn_usage)?.pstn_usage ?? '';
      const lines = patch.emergency_numbers ?? emergencyNumbersToLines(current);
      set.emergency_numbers = JSON.stringify(emergencyNumbersFromLines(lines, usage));
    }
    const row = await s
      .updateTable('build_emergency_call_routing_policies')
      .set({ ...set, updated_at: sql`now()` } as never)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (row.name !== before.name) await this.renameOnRows(s, 'emergency_call_routing', id, row.name);
    await this.audit.tenant(t.schema, 'build.emergency_call_routing_policy_updated', { actor: actorOf(u), targetType: 'build_emergency_call_routing_policy', targetId: id, detail: { changed: Object.keys(set) } });
    return row;
  }

  async deleteRouting(t: TenantContext, u: AuthedUser, id: string) {
    const s = this.s(t);
    const row = await s.selectFrom('build_emergency_call_routing_policies').select(['id', 'name', 'country']).where('id', '=', id).executeTakeFirst();
    if (!row) throw new NotFoundException('not found');
    await this.takeFromRows(s, 'emergency_call_routing', id);
    await s.deleteFrom('build_emergency_call_routing_policies').where('id', '=', id).execute();
    await this.audit.tenant(t.schema, 'build.emergency_call_routing_policy_deleted', { actor: actorOf(u), targetType: 'build_emergency_call_routing_policy', targetId: id, detail: { name: row.name, country: row.country } });
    return { ok: true };
  }

  /** Gives a country's policy again to the Direct Routing users and common area phones there with none. */
  async giveRouting(t: TenantContext, u: AuthedUser, id: string) {
    const s = this.s(t);
    const row = await s.selectFrom('build_emergency_call_routing_policies').select(['id', 'name', 'country']).where('id', '=', id).executeTakeFirst();
    if (!row) throw new NotFoundException('not found');
    const c = (await this.directRoutingCountries(s)).get(row.country);
    const given = await this.giveToRowsWithout(s, 'emergency_call_routing', row.id, row.name, c?.siteIds ?? [], true);
    await this.audit.tenant(t.schema, 'build.emergency_call_routing_policy_given', { actor: actorOf(u), targetType: 'build_emergency_call_routing_policy', targetId: id, detail: { given } });
    return { given };
  }

  /* ---------------------------- planned choices ---------------------------- */

  /**
   * The planned policies a row at the site can be given (section 3, "Planned policies"): the site's emergency calling policy,
   * every country's emergency call routing policy, and the site's Shared Calling policies. One already in Teams under the same
   * name is left out: the live one is in the list already.
   */
  async plannedChoices(t: TenantContext, siteId: string) {
    if (!GUID.test(siteId)) throw new BadRequestException('siteId must be a site id');
    const s = this.s(t);
    const [calling, routing, shared, live] = await Promise.all([
      s.selectFrom('build_emergency_calling_policies').select(['id', 'name']).where('site_id', '=', siteId).execute(),
      s.selectFrom('build_emergency_call_routing_policies').select(['id', 'name', 'country']).orderBy('country').execute(),
      s.selectFrom('build_shared_calling_policies').select(['id', 'name']).where('site_id', '=', siteId).orderBy('name').execute(),
      s
        .selectFrom('tenant_policies')
        .select(['policy_type', 'name'])
        .where('policy_type', 'in', ['TeamsEmergencyCallingPolicy', 'TeamsEmergencyCallRoutingPolicy', 'TeamsSharedCallingRoutingPolicy'])
        .where('removed_at', 'is', null)
        .execute(),
    ]);
    const liveNames = new Set(live.map((l) => `${l.policy_type}::${l.name.toLowerCase()}`));
    const out: { key: PolicyKey; value: string; label: string }[] = [];
    for (const r of calling) if (!liveNames.has(`TeamsEmergencyCallingPolicy::${r.name.toLowerCase()}`)) out.push({ key: 'emergency_calling_policy', value: plannedPolicyId('emergency_calling', r.id), label: `${r.name} (planned)` });
    for (const r of routing) if (!liveNames.has(`TeamsEmergencyCallRoutingPolicy::${r.name.toLowerCase()}`)) out.push({ key: 'emergency_call_routing_policy', value: plannedPolicyId('emergency_call_routing', r.id), label: `${r.name} (planned, ${r.country})` });
    for (const r of shared) if (!liveNames.has(`TeamsSharedCallingRoutingPolicy::${r.name.toLowerCase()}`)) out.push({ key: 'shared_calling_policy', value: plannedPolicyId('shared_calling', r.id), label: `${r.name} (planned)` });
    return out;
  }
}

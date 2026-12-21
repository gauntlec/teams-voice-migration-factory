import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import { lastDiscoverySyncAt, loadVoiceProfiles, planIdentityRows, platformDb, policySettingsByName, resolveLiveNumberTypes, tenantDb, type DB } from '@tvmf/db';
import {
  compareDesignWithProfile,
  identityRowWarnings,
  lineUriToNumber,
  POLICY_KIND_TO_TENANT_TYPE,
  POLICY_KINDS,
  renderCommand,
  type ComparePeopleQuery,
  type ComparePerson,
  type DesignCompareQuery,
  type DesignCompareResponse,
  type PolicyKey,
  type VoiceProfile,
} from '@tvmf/shared';
import type { TenantContext } from '../../common/request';
import { InjectDb, type Db } from '../../db/db.module';
import { assertSiteInScope, isSiteScoped } from '../data-collection/site-scope';

type Scoped = ReturnType<typeof tenantDb>;

/** Turned off in Teams: never offered by a picker (the same rule as every other person picker). */
const switchedOn = (v: boolean | null) => v !== false;

/**
 * "Compare users" from more places than Discovery > Users (docs/DISCOVERY.md, "Compare two users"):
 * - the picker for the other side (switched-on people only, as every person picker),
 * - the people an incident names (affected people linked to it, and whoever reported it when they are a person in the tenant),
 * - a Design & Build user or common area phone next to Teams for its own address, or next to another person
 *   (shared/design-compare.ts). Compared with Teams, "differs" is the deployment planner's answer (planIdentityRows), the same plan a
 *   deployment sends and Planned changes lists.
 */
@Injectable()
export class VoiceCompareService {
  constructor(@InjectDb() private readonly db: Db) {}

  private s(t: TenantContext): Scoped {
    return tenantDb(this.db as Kysely<DB>, t.schema);
  }

  /** The "Compare with..." picker: up to 20 switched-on people whose name or address matches. */
  async people(t: TenantContext, q: ComparePeopleQuery): Promise<ComparePerson[]> {
    let query = this.s(t)
      .selectFrom('tenant_users')
      .select(['id', 'upn', 'display_name', 'account_enabled'])
      .where('removed_at', 'is', null)
      .where((eb) => eb.or([eb('account_enabled', 'is', null), eb('account_enabled', '=', true)]));
    if (q.exclude) query = query.where('id', '!=', q.exclude);
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      query = query.where((eb) => eb.or([eb('upn', 'ilike', like), eb('display_name', 'ilike', like)]));
    }
    const rows = await query.orderBy(sql`display_name is null`).orderBy('display_name').orderBy('upn').limit(20).execute();
    return rows.map((r) => ({ id: r.id, upn: r.upn, displayName: r.display_name, accountEnabled: r.account_enabled }));
  }

  /**
   * The people an incident names, to start a comparison from: its affected people (items of kind "user"), then whoever reported it when
   * their address is a person in the tenant. An affected person Discovery does not know is listed without an id.
   */
  async incidentPeople(t: TenantContext, incidentId: string): Promise<ComparePerson[]> {
    if (!t.managedServices) throw new ForbiddenException('Managed Services is not switched on for this customer.');
    const s = this.s(t);
    const incident = await s.selectFrom('incidents').select(['id', 'site_id', 'reporter_id']).where('id', '=', incidentId).executeTakeFirst();
    if (!incident) throw new NotFoundException('incident not found');
    // the same rule as opening the incident: a site contact sees only their own sites' incidents
    if (isSiteScoped(t)) assertSiteInScope(t, incident.site_id);
    const [items, reporter] = await Promise.all([
      s.selectFrom('incident_items').select(['ref', 'label']).where('incident_id', '=', incidentId).where('kind', '=', 'user').orderBy('created_at').execute(),
      platformDb(this.db).selectFrom('users').select('email').where('id', '=', incident.reporter_id).executeTakeFirst(),
    ]);
    const affected = items.map((i) => i.ref.trim()).filter((v) => v.includes('@'));
    const reporterUpn = reporter?.email?.trim() || null;
    const wanted = [...new Set([...affected, ...(reporterUpn ? [reporterUpn] : [])].map((u) => u.toLowerCase()))];
    const known = wanted.length
      ? await s
          .selectFrom('tenant_users')
          .select(['id', 'upn', 'display_name', 'account_enabled'])
          .where('removed_at', 'is', null)
          .where(sql<string>`lower(upn)`, 'in', wanted)
          .execute()
      : [];
    const byUpn = new Map(known.map((u) => [u.upn.toLowerCase(), u]));
    const out: ComparePerson[] = [];
    const seen = new Set<string>();
    for (const upn of affected) {
      const key = upn.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const u = byUpn.get(key);
      const label = items.find((i) => i.ref.trim().toLowerCase() === key)?.label ?? null;
      out.push({ id: u?.id ?? null, upn: u?.upn ?? upn, displayName: u?.display_name ?? label, accountEnabled: u?.account_enabled ?? null, source: 'affected' });
    }
    const r = reporterUpn ? byUpn.get(reporterUpn.toLowerCase()) : undefined;
    if (r && !seen.has(r.upn.toLowerCase())) out.push({ id: r.id, upn: r.upn, displayName: r.display_name, accountEnabled: r.account_enabled, source: 'reporter' });
    return out;
  }

  /** A Design & Build user or common area phone next to Teams for its own address, or next to another person (`with`). */
  async design(t: TenantContext, q: DesignCompareQuery): Promise<DesignCompareResponse> {
    const s = this.s(t);
    const table = q.sheet === 'users' ? 'build_users' : 'build_caps';
    const objectType = q.sheet === 'users' ? 'user' : 'cap';
    const stored = await s.selectFrom(table).select(['id', 'site_id', 'upn', 'hidden']).where('id', '=', q.rowId).executeTakeFirst();
    if (!stored || stored.hidden) throw new NotFoundException('That row is not in Design & Build.');
    assertSiteInScope(t, stored.site_id);

    // The planner, exactly as a deployment and Planned changes run it (with the reasons a deployment would leave the row out).
    const [plan] = await planIdentityRows(s, table, objectType, stored.site_id, [stored.id], true);
    if (!plan?.input) throw new NotFoundException('That row is not in Design & Build.');
    const input = plan.input;

    const against = q.with ? 'person' : 'teams';
    // Teams for the row's own address (also where its name comes from), and the other person when one was picked
    const profiles = await loadVoiceProfiles(s, { upns: [stored.upn], ids: q.with ? [q.with] : [] });
    const own = [...profiles.values()].find((p) => p.upn.toLowerCase() === stored.upn.toLowerCase()) ?? null;
    let other: VoiceProfile | null = own;
    if (q.with) {
      other = profiles.get(q.with) ?? null;
      if (!other) throw new NotFoundException('That person is not in Discovery.');
      if (!switchedOn(other.accountEnabled)) throw new BadRequestException("That person's account is switched off in Teams. Pick someone else.");
    }

    const designedPolicies = POLICY_KINDS.flatMap((k) => {
      const name = input.policies?.[k.key];
      const type = POLICY_KIND_TO_TENANT_TYPE[k.key];
      return name && type ? [{ key: k.key as PolicyKey, type, name }] : [];
    });
    const settings = designedPolicies.length ? await policySettingsByName(s) : new Map<string, Record<string, unknown>>();
    const designPolicySettings: Partial<Record<PolicyKey, Record<string, unknown> | null>> = {};
    for (const p of designedPolicies) designPolicySettings[p.key] = settings.get(`${p.type}:${p.name.toLowerCase()}`) ?? null;

    const otherNumber = lineUriToNumber(other?.number ?? null);
    const numberTypes = otherNumber ? await resolveLiveNumberTypes(s, [otherNumber, otherNumber.startsWith('+') ? otherNumber.slice(1) : `+${otherNumber}`]) : new Map<string, string>();
    const otherNumberType = otherNumber ? (numberTypes.get(otherNumber) ?? numberTypes.get(otherNumber.startsWith('+') ? otherNumber.slice(1) : `+${otherNumber}`) ?? null) : null;

    const result = compareDesignWithProfile({
      row: input,
      objectType,
      against,
      other,
      otherName: against === 'teams' ? 'Teams' : (other?.displayName ?? other?.upn ?? 'Them'),
      calls: against === 'teams' ? plan.calls : undefined,
      rejectedNumber: plan.rejectedNumber ?? null,
      otherNumberType,
      designPolicySettings,
    });

    const warnings = [
      ...plan.skipReasons.map((r) => `A deployment leaves this row out: ${r}`),
      ...identityRowWarnings({ e164: input.e164, number_type: input.number_type, policies: input.policies }),
    ];
    return {
      ...result,
      design: { rowId: stored.id, sheet: q.sheet, upn: stored.upn, displayName: own?.displayName ?? null, siteId: stored.site_id },
      against,
      other,
      source:
        against === 'teams'
          ? 'What differs comes from the deployment planner: the same plan Planned changes shows and a deployment sends, worked out from the last Discovery sync.'
          : 'The designed values compared with this person as Discovery last read them. Nothing is planned against another person.',
      plannedCommands: against === 'teams' ? plan.calls.map(renderCommand) : [],
      warnings,
      dataAsOf: await lastDiscoverySyncAt(s),
    };
  }
}

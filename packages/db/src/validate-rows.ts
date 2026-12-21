import { sql } from 'kysely';
import { PLANNED_POLICY_KEY, isPlannedPolicyId, parsePlannedPolicyId, POLICY_KINDS, POLICY_KIND_TO_TENANT_TYPE, lineUriToNumber, policyMatchesLive, usageLocationMismatch, userAccountProblems, blockingIssues, type BuildRowValidation, type NumberChange, type PolicyKey } from '@tvmf/shared';
import { resolvePlannedPolicyNames, type Scoped } from './live-state';

export interface IdentityRow {
  id: string;
  upn: string;
  e164: string | null;
  number_type: string | null;
  policies: Record<string, string | null> | null;
  policy_ids: Record<string, string | null> | null;
  /** the site the row belongs to, for the usage location check */
  site_id?: string | null;
  /** the Site Data user this row came from, for the requested-number check (users only) */
  discovery_user_id?: string | null;
  /** the Site Data common area phone this row came from, for the number change check (CAPs only) */
  discovery_cap_id?: string | null;
  /** the engineer's accept/reject of a number change (build_users/build_caps.number_decision) */
  number_decision?: unknown;
  /** false for a resource account with no number: it needs no phone licence (default true) */
  needsPhoneLicence?: boolean;
  /** a resource account: its account is disabled by design (Teams creates it that way; it never signs in), so that is not flagged */
  resourceAccount?: boolean;
}

/** Last 10 digits, the loose number match used everywhere else. */
const numKey = (v: string | null | undefined): string => String(v ?? '').replace(/\D/g, '').slice(-10);

/**
 * Live-vs-target validation for build_users/build_caps/build_resource_accounts rows - the replacement
 * for the build workbook's manually-refreshed `G-*` columns. Everything it compares against is already
 * collected by Discovery (tenant_users, tenant_policies) or is other build_* rows in the same tenant
 * (duplicate number detection); this never talks to the customer tenant itself. Shared by Design & Build
 * (which shows the result) and the deployment (which leaves out rows with a blocking issue).
 * Batched so a whole grid validates in a handful of queries, not one per row.
 */
export async function validateIdentityRows(s: Scoped, rows: IdentityRow[]): Promise<Map<string, BuildRowValidation>> {
    const out = new Map<string, BuildRowValidation>();
    if (rows.length === 0) return out;

    const upns = [...new Set(rows.map((r) => r.upn.toLowerCase()))];
    const tenantUsers = upns.length
      ? await s
          .selectFrom('tenant_users')
          .select(['upn', 'enterprise_voice_enabled', 'line_uri', 'policies', 'account_enabled', 'assigned_plans', 'feature_types', 'usage_location'])
          .where('removed_at', 'is', null)
          .where(sql`lower(upn)`, 'in', upns)
          .execute()
      : [];
    const byUpn = new Map(tenantUsers.map((u) => [u.upn.toLowerCase(), u]));

    // The country of each site, as the ISO code Teams uses for a usage location.
    const siteIds = [...new Set(rows.map((r) => r.site_id).filter((v): v is string => !!v))];
    const siteRows = siteIds.length ? await s.selectFrom('discovery_sites').select(['id', 'country', 'review_status']).where('id', 'in', siteIds).execute() : [];
    const siteCountry = new Map(siteRows.map((r) => [r.id, r.country] as const));
    const siteReview = new Map(siteRows.map((r) => [r.id, r.review_status] as const));

    // Every distinct target policy value in play, grouped by the tenant policy
    // type it would be granted against, so "does this policy exist" is one
    // query per type instead of one per row per policy.
    const targetsByType = new Map<string, Set<string>>();
    for (const row of rows) {
      for (const kind of POLICY_KINDS) {
        const value = row.policies?.[kind.key];
        const tenantType = POLICY_KIND_TO_TENANT_TYPE[kind.key];
        if (!value || !tenantType) continue;
        if (!targetsByType.has(tenantType)) targetsByType.set(tenantType, new Set());
        targetsByType.get(tenantType)!.add(value);
      }
    }
    const knownPolicyNames = new Set<string>(); // "type::name"
    for (const [policyType, names] of targetsByType) {
      const found = await s
        .selectFrom('tenant_policies')
        .select('name')
        .where('policy_type', '=', policyType)
        .where('removed_at', 'is', null)
        .where('name', 'in', [...names])
        .execute();
      for (const f of found) knownPolicyNames.add(`${policyType}::${f.name}`);
    }

    // Rows with a policy_ids link (see BuildService.resolvePolicyIds) get
    // checked against the linked tenant_policies row directly instead of by
    // name - a rename doesn't break the link, it just makes the stored
    // policies.<key> text stale (surfaced separately as "renamed" below).
    const allLinked = [
      ...new Set(rows.flatMap((r) => POLICY_KINDS.map((k) => r.policy_ids?.[k.key]).filter((v): v is string => !!v))),
    ];
    // A planned policy (E911 C2) is a Design & Build row the deployment creates; it counts as known while that row exists.
    const linkedIds = allLinked.filter((v) => !isPlannedPolicyId(v));
    const plannedNames = await resolvePlannedPolicyNames(s, allLinked);
    const linkedPolicies = linkedIds.length
      ? await s.selectFrom('tenant_policies').select(['id', 'name', 'policy_type', 'removed_at']).where('id', 'in', linkedIds).execute()
      : [];
    const byLinkedId = new Map(linkedPolicies.map((p) => [p.id, p]));

    // Design & Build imports a *copy* of the number Site Data already
    // assigned (see BuildService.populateUsers/populateCaps) - it doesn't
    // take over the claim, so the phone_numbers inventory can no longer tell
    // us "does another build row have this too". Count occurrences directly
    // across every build_users/build_caps/build_resource_accounts row in the
    // tenant instead (not just this batch, and not just this site - a
    // duplicate assignment across two sites is just as real a problem at
    // deployment time).
    const e164s = [...new Set(rows.map((r) => r.e164).filter((v): v is string => !!v))];
    const dupeCounts = new Map<string, number>();
    if (e164s.length) {
      const [uRows, cRows, raRows] = await Promise.all([
        s.selectFrom('build_users').select('e164').where('e164', 'in', e164s).execute(),
        s.selectFrom('build_caps').select('e164').where('e164', 'in', e164s).execute(),
        s.selectFrom('build_resource_accounts').select('phone_number as e164').where('phone_number', 'in', e164s).execute(),
      ]);
      for (const r of [...uRows, ...cRows, ...raRows]) {
        if (!r.e164) continue;
        dupeCounts.set(r.e164, (dupeCounts.get(r.e164) ?? 0) + 1);
      }
    }

    // What the customer asked for in Site Data vs what is assigned to them.
    const dUserIds = [...new Set(rows.map((r) => r.discovery_user_id).filter((v): v is string => !!v))];
    const requestedByDUser = new Map<string, { requested: string; assigned: string | null }>();
    if (dUserIds.length) {
      const dUsers = await s
        .selectFrom('discovery_users as u')
        .leftJoin('phone_numbers as n', (join) => join.onRef('n.holder_id', '=', 'u.id').on('n.holder_type', '=', 'user'))
        .select(['u.id as id', 'u.requested_number as requested_number', 'n.e164 as e164'])
        .where('u.id', 'in', dUserIds)
        .where('u.requested_number', 'is not', null)
        .execute();
      for (const u of dUsers) {
        const req = numKey(u.requested_number);
        if (req !== '' && req !== numKey(u.e164)) requestedByDUser.set(u.id, { requested: u.requested_number!, assigned: u.e164 });
      }
    }

    // The number Site Data assigned to each person. Only compared once the site has been submitted for
    // review: before that the design is still being shaped and a different number is no surprise.
    const assignedByHolder = new Map<string, string>();
    for (const [holderType, ids] of [
      ['user', dUserIds],
      ['cap', [...new Set(rows.map((r) => r.discovery_cap_id).filter((v): v is string => !!v))]],
    ] as const) {
      if (!ids.length) continue;
      const held = await s.selectFrom('phone_numbers').select(['holder_id', 'e164']).where('holder_type', '=', holderType).where('holder_id', 'in', ids).execute();
      for (const h of held) if (h.holder_id) assignedByHolder.set(`${holderType}:${h.holder_id}`, h.e164);
    }

    // Site Data's own policy choice for each row it came from: the calling policy, through the site's calling policy map, gives the
    // voice routing policy (BuildService.populateUsers/populateCaps). Compared with Teams below.
    const siteDataRouting = await siteDataVoiceRouting(s, rows);

    for (const row of rows) {
      const live = byUpn.get(row.upn.toLowerCase());
      const policyMismatches: BuildRowValidation['policyMismatches'] = [];
      const unknownPolicies: BuildRowValidation['unknownPolicies'] = [];
      const renamedPolicies: BuildRowValidation['renamedPolicies'] = [];
      const untracked: PolicyKey[] = [];
      for (const kind of POLICY_KINDS) {
        const value = row.policies?.[kind.key];
        if (!value) continue;
        const tenantType = POLICY_KIND_TO_TENANT_TYPE[kind.key];
        if (!tenantType) {
          untracked.push(kind.key);
          continue;
        }
        const linkedId = row.policy_ids?.[kind.key];
        const linked = linkedId ? byLinkedId.get(linkedId) : undefined;
        // effectiveTarget is what a deployment would actually grant right
        // now - the live name behind the link when one resolves, otherwise
        // the stored text. Used for the mismatch-vs-live-assignment check
        // below so a rename doesn't produce a false mismatch either.
        let effectiveTarget = value;
        const planned = parsePlannedPolicyId(linkedId);
        if (planned) {
          const plannedName = PLANNED_POLICY_KEY[planned.kind] === kind.key ? plannedNames.get(linkedId!) : undefined;
          if (plannedName === undefined) unknownPolicies.push({ key: kind.key, label: kind.label, value });
          else effectiveTarget = plannedName;
        } else if (linkedId) {
          if (!linked || linked.removed_at || linked.policy_type !== tenantType) {
            unknownPolicies.push({ key: kind.key, label: kind.label, value });
          } else {
            effectiveTarget = linked.name;
            if (linked.name !== value) {
              renamedPolicies.push({ key: kind.key, label: kind.label, storedName: value, liveName: linked.name });
            }
          }
        } else if (!knownPolicyNames.has(`${tenantType}::${value}`)) {
          unknownPolicies.push({ key: kind.key, label: kind.label, value });
        }
        const liveValue = (live?.policies as Record<string, string | null> | null)?.[tenantType] ?? null;
        // "Global" = no per-user assignment, which Teams reports as no value.
        if (!policyMatchesLive(effectiveTarget, liveValue)) {
          policyMismatches.push({ key: kind.key, label: kind.label, target: effectiveTarget, live: liveValue });
        }
      }
      // Site Data and Teams disagree, and the design uses Site Data's: worth telling the engineer (bug report "Populate leaves policies
      // blank"). Only when Teams has a policy of its own for the user - the Global default is not a choice someone made.
      const siteDataPolicyDiffers: NonNullable<BuildRowValidation['siteDataPolicyDiffers']> = [];
      const fromSiteData = siteDataRouting.get(row.id);
      if (fromSiteData) {
        const key: PolicyKey = 'voice_routing_policy';
        const liveValue = (live?.policies as Record<string, string | null> | null)?.[POLICY_KIND_TO_TENANT_TYPE[key]!] ?? null;
        const targetId = row.policy_ids?.[key];
        const usesSiteData = targetId ? targetId === fromSiteData.id : row.policies?.[key] === fromSiteData.name;
        if (usesSiteData && liveValue && !policyMatchesLive(fromSiteData.name, liveValue)) {
          siteDataPolicyDiffers.push({ key, label: POLICY_KINDS.find((k) => k.key === key)!.label, siteData: fromSiteData.name, live: liveValue });
        }
      }
      const account = live
        ? userAccountProblems(
            { accountEnabled: live.account_enabled, assignedPlans: live.assigned_plans as unknown[] | undefined, featureTypes: live.feature_types ?? undefined },
            row.needsPhoneLicence ?? true,
          )
        : { accountDisabled: false, noPhoneLicence: false };
      // A designed number that differs from the live one, or from Site Data's once the site is submitted.
      let numberChange: NumberChange | null = null;
      if (row.e164) {
        const liveNumber = lineUriToNumber(live?.line_uri);
        const dcNumber = row.discovery_user_id ? assignedByHolder.get(`user:${row.discovery_user_id}`) : row.discovery_cap_id ? assignedByHolder.get(`cap:${row.discovery_cap_id}`) : undefined;
        const submitted = !!row.site_id && siteReview.get(row.site_id) !== undefined && siteReview.get(row.site_id) !== 'draft';
        const liveDiffers = !!liveNumber && numKey(liveNumber) !== numKey(row.e164);
        const dcDiffers = submitted && !!dcNumber && numKey(dcNumber) !== numKey(row.e164);
        if (liveDiffers || dcDiffers) {
          numberChange = { designed: row.e164, live: liveDiffers ? liveNumber : null, dataCollection: dcDiffers ? dcNumber! : null, decision: 'pending' };
          // a decision only stands for the very numbers it was made against
          const d = row.number_decision as { decision?: string; designed?: string; live?: string | null; dataCollection?: string | null } | null | undefined;
          if (
            d && (d.decision === 'accepted' || d.decision === 'rejected') &&
            numKey(d.designed) === numKey(numberChange.designed) &&
            numKey(d.live) === numKey(numberChange.live) &&
            numKey(d.dataCollection) === numKey(numberChange.dataCollection)
          ) {
            numberChange.decision = d.decision;
          }
        }
      }
      out.set(row.id, {
        existsInTenant: !!live,
        usageLocationMismatch: live ? usageLocationMismatch(live.usage_location, row.site_id ? siteCountry.get(row.site_id) : null) : null,
        // A resource account is always disabled for sign-in: only a person's (or a common area phone's) disabled account is a problem.
        accountDisabled: row.resourceAccount ? false : account.accountDisabled,
        noPhoneLicence: account.noPhoneLicence,
        enterpriseVoiceEnabled: live?.enterprise_voice_enabled ?? null,
        liveLineUri: live?.line_uri ?? null,
        numberConflict: !!row.e164 && (dupeCounts.get(row.e164) ?? 0) > 1,
        numberTypeMissing: !!row.e164 && !row.number_type,
        numberChange,
        requestedNumberMismatch: requestedMismatch(row.discovery_user_id ? requestedByDUser.get(row.discovery_user_id) : undefined, row.e164),
        policyMismatches,
        unknownPolicies,
        renamedPolicies,
        untracked,
        siteDataPolicyDiffers,
      });
    }
    return out;
}

/**
 * The voice routing policy Site Data asks for, for each row that came from a Site Data user or common area phone with a calling
 * policy that the site's calling policy map turns into a tenant policy. Rows without one are not in the map.
 */
async function siteDataVoiceRouting(s: Scoped, rows: IdentityRow[]): Promise<Map<string, { id: string; name: string }>> {
  const out = new Map<string, { id: string; name: string }>();
  const userIds = [...new Set(rows.map((r) => r.discovery_user_id).filter((v): v is string => !!v))];
  const capIds = [...new Set(rows.map((r) => r.discovery_cap_id).filter((v): v is string => !!v))];
  if (!userIds.length && !capIds.length) return out;
  const [users, caps] = await Promise.all([
    userIds.length ? s.selectFrom('discovery_users').select(['id', 'site_id', 'calling_policy_id']).where('id', 'in', userIds).where('calling_policy_id', 'is not', null).execute() : [],
    capIds.length ? s.selectFrom('discovery_caps').select(['id', 'site_id', 'calling_policy_id']).where('id', 'in', capIds).where('calling_policy_id', 'is not', null).execute() : [],
  ]);
  const source = new Map<string, { site_id: string | null; calling_policy_id: string | null }>([...users.map((u) => [`user:${u.id}`, u] as const), ...caps.map((c) => [`cap:${c.id}`, c] as const)]);
  const siteIds = [...new Set([...source.values()].map((v) => v.site_id).filter((v): v is string => !!v))];
  if (!siteIds.length) return out;
  const mapped = await s
    .selectFrom('calling_policy_site_map as m')
    .innerJoin('tenant_policies as tp', 'tp.id', 'm.tenant_policy_id')
    .select(['m.site_id as site_id', 'm.discovery_calling_policy_id as calling_policy_id', 'tp.id as id', 'tp.name as name'])
    .where('m.site_id', 'in', siteIds)
    .where('tp.removed_at', 'is', null)
    .execute();
  const bySitePolicy = new Map(mapped.map((m) => [`${m.site_id}:${m.calling_policy_id}`, { id: m.id, name: m.name }]));
  for (const row of rows) {
    const src = row.discovery_user_id ? source.get(`user:${row.discovery_user_id}`) : row.discovery_cap_id ? source.get(`cap:${row.discovery_cap_id}`) : undefined;
    const hit = src?.site_id && src.calling_policy_id ? bySitePolicy.get(`${src.site_id}:${src.calling_policy_id}`) : undefined;
    if (hit) out.set(row.id, hit);
  }
  return out;
}

/**
 * The customer's requested number against the number the design gives the row (bug report "Number not in Range"): Design &
 * Build decides the number, so giving the row the requested number clears it. A different number chosen in Design & Build
 * (not the one Site Data assigned) is the engineer's answer to the request: kept as a record, not a blocking issue.
 * `fromSiteData` is the request and the number Site Data assigned, present only when those two differ.
 */
export function requestedMismatch(fromSiteData: { requested: string; assigned: string | null } | undefined, designed: string | null | undefined): BuildRowValidation['requestedNumberMismatch'] {
  if (!fromSiteData || numKey(fromSiteData.requested) === numKey(designed)) return null;
  const chosenInDesign = !!designed && numKey(designed) !== numKey(fromSiteData.assigned);
  return { requested: fromSiteData.requested, assigned: designed ?? null, ...(chosenInDesign ? { chosenInDesign: true } : {}) };
}

/**
 * Why a deployment leaves each of these rows out: the blocking issues, as sentences.
 * Rows that can be deployed are not in the map.
 */
export async function identitySkipReasons(s: Scoped, rows: IdentityRow[]): Promise<Map<string, string[]>> {
  const validated = await validateIdentityRows(s, rows);
  const out = new Map<string, string[]>();
  for (const row of rows) {
    const reasons = blockingIssues(validated.get(row.id)).map((i) => i.detail);
    if (reasons.length) out.set(row.id, reasons);
  }
  return out;
}

/**
 * The rows whose number change the engineer rejected (and the decision still stands: neither number has moved since). A deployment
 * does not assign the designed number to these; the user keeps whatever number they have in Teams. `live` is that number, if any.
 */
export async function rejectedNumberChanges(s: Scoped, rows: IdentityRow[]): Promise<Map<string, { designed: string; live: string | null; dataCollection: string | null }>> {
  const out = new Map<string, { designed: string; live: string | null; dataCollection: string | null }>();
  const candidates = rows.filter((r) => (r.number_decision as { decision?: string } | null | undefined)?.decision === 'rejected');
  if (!candidates.length) return out;
  const validated = await validateIdentityRows(s, candidates);
  for (const r of candidates) {
    const nc = validated.get(r.id)?.numberChange;
    if (nc && nc.decision === 'rejected') out.set(r.id, { designed: nc.designed, live: nc.live, dataCollection: nc.dataCollection });
  }
  return out;
}

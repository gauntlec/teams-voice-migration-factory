import type { tenantDb } from '@tvmf/db';
import {
  bssidProblems,
  civicAddressLink,
  countryToIso,
  type EmergencyNumber,
  chassisIdProblems,
  civicAddressDifferences,
  e911AddressLine,
  e911AddressMissing,
  e911Issue,
  e911Missing,
  E911_ADDRESS_FIELDS,
  E911_ASK_LABEL,
  E911_ITEM_LABEL,
  E911_ITEMS,
  internalSubnetProblems,
  liveCivicAddressFrom,
  liveLisLocationFrom,
  networkSiteSubnetProblems,
  sameE911Address,
  samePlaceName,
  splitE911Address,
  trustedIpProblems,
  type BuildIssueRow,
  type E911AddressFields,
  type E911BuildAddress,
  type E911BuildView,
  type E911Item,
  type E911ValueProblem,
  type LiveCivicAddress,
  type LiveLisLocation,
  type ValidationIssue,
} from '@tvmf/shared';
import { e911CountsBySite } from '../data-collection/e911-counts';
import { siteE911 } from '../data-collection/data-collection.service';
import { isDirectRoutingSite } from './build-e911-policies.service';

type TenantDb = ReturnType<typeof tenantDb>;

/*
 * E911 chunk C1b (docs/E911-LOCATIONS.md, sections 3a and 4): Design & Build reads what Site Data collected, splits the
 * addresses, matches them to what Discovery read from Teams, and lists what won't deploy. Read-only against Teams; the
 * deployment (C3) uses the same picture.
 */

export const E911_MAIN_REF = 'main';

/** Everything the view and the issues need for one site, read once. */
async function load(s: TenantDb, siteId: string) {
  const site = await s.selectFrom('discovery_sites').selectAll().where('id', '=', siteId).executeTakeFirst();
  if (!site) return null;
  const [extra, rows, places, createdPlaces, live, counts] = await Promise.all([
    s.selectFrom('discovery_site_addresses').select(['id', 'label', 'address', 'latitude', 'longitude']).where('site_id', '=', siteId).orderBy('sort_order').execute(),
    s.selectFrom('build_e911_addresses').selectAll().where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_locations').select(['id', 'name', 'address_id']).where('site_id', '=', siteId).orderBy('sort_order').orderBy('name').execute(),
    s.selectFrom('build_e911_places').select(['place_id', 'live_location_id']).where('site_id', '=', siteId).execute(),
    s
      .selectFrom('tenant_objects')
      .select(['object_type', 'data'])
      .where('object_type', 'in', ['civic_address', 'emergency_location'])
      .where('removed_at', 'is', null)
      .execute(),
    e911CountsBySite(s, [siteId]),
  ]);
  const base = siteE911(site, extra);
  const c = counts.get(siteId)!;
  const e911 = { ...base, counts: c, missing: e911Missing({ ...base, confirmed: !!base.confirmation }, c) };
  const liveAddresses: LiveCivicAddress[] = live.filter((o) => o.object_type === 'civic_address').map((o) => liveCivicAddressFrom(o.data as Record<string, unknown>));
  const liveLocations: LiveLisLocation[] = live.filter((o) => o.object_type === 'emergency_location').map((o) => liveLisLocationFrom(o.data as Record<string, unknown>));
  return { site, extra, rows, places, createdPlaces: new Map(createdPlaces.map((c) => [c.place_id, c.live_location_id])), liveAddresses, liveLocations, e911 };
}

type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;

const fieldsOf = (row: Record<string, unknown>): E911AddressFields =>
  Object.fromEntries(E911_ADDRESS_FIELDS.map((f) => [f, String(row[f] ?? '')])) as E911AddressFields;

/** Each of the site's addresses with its split fields, how it stands against Teams, and its places. */
function addressesOf(d: Loaded, companyName: string): E911BuildAddress[] {
  const sources = [
    { ref: E911_MAIN_REF, addressId: null as string | null, label: 'Main address', text: (d.site.address ?? '').trim(), latitude: d.site.latitude, longitude: d.site.longitude },
    ...d.extra.map((a) => ({ ref: a.id, addressId: a.id as string | null, label: a.label?.trim() || 'Additional address', text: a.address.trim(), latitude: a.latitude, longitude: a.longitude })),
  ].filter((a) => a.text);
  return sources.map((src) => {
    const row = d.rows.find((r) => (r.address_id ?? null) === src.addressId);
    const fields = row ? fieldsOf(row as unknown as Record<string, unknown>) : splitE911Address(src.text, d.site.country, companyName);
    const liveLink = row?.live_link ?? 'auto';
    // Which civic address in Teams it is: one a deployment created (C3), one an engineer picked, or the one that matches.
    const link = civicAddressLink({ split: !!row, fields, liveLink, createdId: row?.live_civic_address_id ?? null }, d.liveAddresses);
    const state: E911BuildAddress['match']['state'] = link.state;
    const live: LiveCivicAddress | undefined = link.live ?? undefined;
    const candidates = link.candidates;
    const latitude = src.latitude == null ? null : Number(src.latitude);
    const longitude = src.longitude == null ? null : Number(src.longitude);
    const liveHere = live ? d.liveLocations.filter((l) => l.civicAddressId === live!.id && l.name) : [];
    return {
      ref: src.ref,
      label: src.label,
      siteDataText: src.text,
      split: !!row,
      fields,
      changedInSiteData: !!row && !sameE911Address(row.source_text, src.text),
      latitude,
      longitude,
      missing: e911AddressMissing(fields, latitude, longitude),
      liveLink,
      match: {
        state,
        live: live ? { id: live.id, line: e911AddressLine(live.fields), validationStatus: live.validationStatus, differences: civicAddressDifferences(fields, live.fields) } : null,
        candidates: candidates.map((l) => ({ id: l.id, line: e911AddressLine(l.fields), validationStatus: l.validationStatus })),
      },
      places: d.places
        .filter((p) => (p.address_id ?? null) === src.addressId)
        .map((p) => {
          const made = d.createdPlaces.get(p.id);
          const m = made ? { id: made } : liveHere.find((l) => samePlaceName(l.name, p.name));
          return { id: p.id, name: p.name, state: m ? ('in_teams' as const) : ('will_be_created' as const), liveLocationId: m?.id ?? null };
        }),
    };
  });
}

/** Every collected value with a problem, by list: the raw row's id, what to call it, and the problems. */
async function valueProblems(s: TenantDb, siteId: string) {
  const [subnets, aps, switches, ips, netSites] = await Promise.all([
    s.selectFrom('discovery_network').select(['id', 'subnet', 'mask']).where('site_id', '=', siteId).where('scope', '=', 'internal').execute(),
    s.selectFrom('discovery_wireless_access_points').select(['id', 'bssid']).where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_switches').select(['id', 'chassis_id']).where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_trusted_ips').select(['id', 'ip_address', 'mask']).where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_network_sites').select(['id', 'name', 'subnets']).where('site_id', '=', siteId).execute(),
  ]);
  const out: { item: E911Item; rowId: string; name: string; problems: E911ValueProblem[] }[] = [];
  const add = (item: E911Item, rowId: string, name: string, problems: E911ValueProblem[]) => {
    if (problems.length) out.push({ item, rowId, name, problems });
  };
  for (const r of subnets) add('internal_subnets', r.id, `Subnet ${r.subnet}${r.mask != null ? `/${r.mask}` : ''}`, internalSubnetProblems(r.subnet, r.mask));
  for (const r of aps) add('wifi_access_points', r.id, `Wi-Fi access point ${r.bssid}`, bssidProblems(r.bssid));
  for (const r of switches) add('switches', r.id, `Switch ${r.chassis_id}`, chassisIdProblems(r.chassis_id));
  for (const r of ips) add('trusted_ips', r.id, `Trusted IP ${r.ip_address}${r.mask != null ? `/${r.mask}` : ''}`, trustedIpProblems(r.ip_address, r.mask));
  for (const r of netSites) add('network_site', r.id, `Network site ${r.name}`, networkSiteSubnetProblems(r.subnets));
  return out;
}

/** Design & Build > Emergency locations for one site. Nothing but the switch when E911 is off. */
export async function e911BuildView(s: TenantDb, siteId: string, companyName: string): Promise<E911BuildView | null> {
  const d = await load(s, siteId);
  if (!d) return null;
  if (!d.e911.on) return { on: false, label: d.e911.label, requested: null, missing: [], addresses: [], items: [] };
  const problems = await valueProblems(s, siteId);
  return {
    on: true,
    label: d.e911.label,
    requested: d.e911.requested,
    missing: d.e911.missing,
    addresses: addressesOf(d, companyName),
    items: E911_ITEMS.filter((i) => d.e911.requested[i] !== 'not_asked' || d.e911.counts[i] > 0).map((i) => ({
      item: i,
      label: E911_ITEM_LABEL[i],
      asked: E911_ASK_LABEL[d.e911.requested[i]],
      count: d.e911.counts[i],
      problems: problems.filter((p) => p.item === i).length,
    })),
  };
}

/** What an address still needs before Teams will take it, as lines on the Validation issues tab. */
function addressIssues(a: E911BuildAddress): ValidationIssue[] {
  const issue = (severity: ValidationIssue['severity'], label: string, detail: string): ValidationIssue => ({ code: 'e911_address', severity, label, detail });
  const where = `${a.label} (${a.siteDataText.replace(/\s+/g, ' ')})`;
  const out: ValidationIssue[] = [];
  if (!a.split) return [issue('warning', 'Address not split yet', `${where} hasn't been split into the fields Teams needs. Split it on Design & Build > Emergency locations and check the result.`)];
  if (a.changedInSiteData) out.push(issue('warning', 'Address changed in Site Data', `${where} changed in Site Data after it was split here. Split it again, or check the fields still match.`));
  if (a.match.state === 'created')
    out.push(issue('warning', 'Waiting for validation', `${where} was created in Teams by a deployment. Validate it in Teams admin center (Locations > Emergency addresses); numbers and network items are given it once the next Discovery sync reads it as validated.`));
  if (a.match.state === 'choose') out.push(issue('warning', 'Several matches in Teams', `${where} matches ${a.match.candidates.length} civic addresses in Teams. Choose which one it is on Design & Build > Emergency locations.`));
  if (a.match.state === 'will_be_created' && a.missing.length)
    out.push(issue('blocking', 'Address incomplete', `${where} is missing ${a.missing.join(', ')}. Teams won't take the address without ${a.missing.length === 1 ? 'it' : 'them'}.`));
  if (a.match.live && a.match.live.validationStatus.toLowerCase() !== 'validated')
    out.push(
      issue(
        'warning',
        'Not validated in Teams',
        `${where} is in Teams but reads as "${a.match.live.validationStatus}". Numbers and network items can't use it until it's validated in Teams admin center (Locations > Emergency addresses).`,
      ),
    );
  if (a.match.live && a.match.live.differences.length)
    out.push(
      issue(
        'warning',
        'Differs from Teams',
        `${where} differs from the address in Teams in: ${a.match.live.differences.join(', ').replace(/_/g, ' ')}. Voxshift doesn't change an address in Teams; check which is right.`,
      ),
    );
  return out;
}

/** The E911 lines on the Validation issues tab: the addresses, then each collected value that won't deploy. None while E911 is off. */
export async function e911SiteIssues(s: TenantDb, siteId: string, companyName: string): Promise<BuildIssueRow[]> {
  const d = await load(s, siteId);
  if (!d || !d.e911.on) return [];
  const out: BuildIssueRow[] = [];
  for (const a of addressesOf(d, companyName)) {
    for (const issue of addressIssues(a)) out.push({ sheet: 'e911', rowId: a.ref === E911_MAIN_REF ? siteId : a.ref, upn: '', displayName: `Address: ${a.label}`, issue });
  }
  for (const p of await valueProblems(s, siteId)) for (const problem of p.problems) out.push({ sheet: 'e911', rowId: p.rowId, upn: '', displayName: p.name, issue: e911Issue(problem) });
  out.push(...(await rowLocationIssues(s, d)), ...(await policyIssues(s, d)));
  return out;
}

/** Whether a row's Emergency location (emergency_place) points at something that exists, or is no location at all. */
function placeOf(v: string | null, d: Loaded): 'ok' | 'none' | 'gone' {
  const hasMain = !!(d.site.address ?? '').trim();
  if (v == null) return hasMain ? 'ok' : 'none';
  if (v === 'none') return 'none';
  if (v === 'main') return hasMain ? 'ok' : 'gone';
  if (v.startsWith('address:')) return d.extra.some((a) => a.id === v.slice(8)) ? 'ok' : 'gone';
  if (v.startsWith('live:')) {
    const id = v.slice(5);
    return d.liveLocations.some((l) => l.id === id) || d.liveAddresses.some((a) => a.defaultLocationId === id) ? 'ok' : 'gone';
  }
  return d.places.some((p) => p.id === v) ? 'ok' : 'gone';
}

/**
 * Section 5: a Calling Plan number, or a resource account a Shared Calling policy uses, must have an emergency location (blocks);
 * a common area phone without one is a warning; a location that's gone, or an old free-text id Discovery doesn't know, too.
 */
async function rowLocationIssues(s: TenantDb, d: Loaded): Promise<BuildIssueRow[]> {
  const siteId = d.site.id;
  const [users, caps, ras, shared] = await Promise.all([
    s.selectFrom('build_users').select(['id', 'upn', 'e164', 'number_type', 'emergency_place']).where('site_id', '=', siteId).where('hidden', '=', false).execute(),
    s.selectFrom('build_caps').select(['id', 'upn', 'display_name', 'e164', 'number_type', 'emergency_place']).where('site_id', '=', siteId).where('hidden', '=', false).execute(),
    s.selectFrom('build_resource_accounts').select(['id', 'upn', 'display_name', 'phone_number', 'number_type', 'emergency_place', 'location_id']).where('site_id', '=', siteId).execute(),
    s.selectFrom('build_shared_calling_policies').select('resource_account_id').where('site_id', '=', siteId).execute(),
  ]);
  const sharedRas = new Set(shared.map((x) => x.resource_account_id).filter(Boolean));
  const issue = (severity: ValidationIssue['severity'], label: string, detail: string): ValidationIssue => ({ code: 'e911_location', severity, label, detail });
  const gone = issue('warning', 'Emergency location not found', "The emergency location chosen for this number isn't there any more (a place or address was removed, or it's gone from Teams). Choose where it is again.");
  const out: BuildIssueRow[] = [];
  for (const r of users) {
    const p = placeOf(r.emergency_place, d);
    if (p === 'gone') out.push({ sheet: 'users', rowId: r.id, upn: r.upn, displayName: null, issue: gone });
    else if (p === 'none' && r.e164 && r.number_type === 'CallingPlan')
      out.push({ sheet: 'users', rowId: r.id, upn: r.upn, displayName: null, issue: issue('blocking', 'No emergency location', `A Calling Plan number needs an emergency location. Choose where ${r.upn} is in the Emergency location column.`) });
  }
  for (const r of caps) {
    const p = placeOf(r.emergency_place, d);
    if (p === 'gone') out.push({ sheet: 'caps', rowId: r.id, upn: r.upn, displayName: r.display_name, issue: gone });
    else if (p === 'none' && r.e164)
      out.push({
        sheet: 'caps',
        rowId: r.id,
        upn: r.upn,
        displayName: r.display_name,
        issue:
          r.number_type === 'CallingPlan'
            ? issue('blocking', 'No emergency location', 'A Calling Plan number needs an emergency location. Choose where this phone is in the Emergency location column.')
            : issue('warning', 'No emergency location', "A common area phone's emergency location is sent straight to the emergency centre. Choose where this phone is in the Emergency location column."),
      });
  }
  for (const r of ras) {
    const legacy = (r.location_id ?? '').trim();
    if (r.emergency_place == null && legacy) {
      out.push({ sheet: 'resource-accounts', rowId: r.id, upn: r.upn, displayName: r.display_name, issue: issue('warning', 'Old emergency location ID', `The emergency location ID "${legacy}" typed here before isn't a location Discovery found in Teams. Choose where the number is in the Emergency location column.`) });
      continue;
    }
    const p = placeOf(r.emergency_place, d);
    if (p === 'gone') out.push({ sheet: 'resource-accounts', rowId: r.id, upn: r.upn, displayName: r.display_name, issue: gone });
    else if (p === 'none' && r.phone_number && sharedRas.has(r.id))
      out.push({ sheet: 'resource-accounts', rowId: r.id, upn: r.upn, displayName: r.display_name, issue: issue('blocking', 'No emergency location', "A Shared Calling policy uses this account, so its number needs an emergency location, whatever its type. Choose where it is in the Emergency location column.") });
    else if (p === 'none' && r.phone_number && r.number_type === 'CallingPlan')
      out.push({ sheet: 'resource-accounts', rowId: r.id, upn: r.upn, displayName: r.display_name, issue: issue('blocking', 'No emergency location', 'A Calling Plan number needs an emergency location. Choose where it is in the Emergency location column.') });
  }
  return out;
}

/** Sections 3 and 3b: the site's emergency calling policy, its country's routing policy (Direct Routing), and dynamic emergency calling. */
async function policyIssues(s: TenantDb, d: Loaded): Promise<BuildIssueRow[]> {
  const siteId = d.site.id;
  const issue = (severity: ValidationIssue['severity'], label: string, detail: string): ValidationIssue => ({ code: 'e911_policy', severity, label, detail });
  const out: BuildIssueRow[] = [];
  const calling = await s.selectFrom('build_emergency_calling_policies').selectAll().where('site_id', '=', siteId).executeTakeFirst();
  if (!calling)
    out.push({ sheet: 'emergency-calling', rowId: siteId, upn: '', displayName: 'Emergency calling policy', issue: issue('warning', 'No emergency calling policy', "The site has no emergency calling policy yet, so nobody is told of an emergency call. Make it from the site's notification requirements on Design & Build > Emergency calling.") });
  else if (calling.dial_out_number && calling.notification_mode === 'NotificationOnly')
    out.push({ sheet: 'emergency-calling', rowId: calling.id, upn: '', displayName: `Policy ${calling.name}`, issue: issue('warning', 'Dial-out number not used', `Teams only dials ${calling.dial_out_number} into the call when the security desk is conferenced in. With "Notify only" it isn't called.`) });

  if (isDirectRoutingSite(d.site.overview)) {
    const country = countryToIso(d.site.country);
    const routing = country ? await s.selectFrom('build_emergency_call_routing_policies').selectAll().where('country', '=', country).executeTakeFirst() : undefined;
    if (!routing)
      out.push({ sheet: 'emergency-calling', rowId: siteId, upn: '', displayName: 'Emergency call routing policy', issue: issue('warning', 'No emergency call routing policy', `A Direct Routing site needs an emergency call routing policy for its country${country ? ` (${country})` : ''}, so Teams knows which numbers are emergency calls and how to route them. Add it on Design & Build > Emergency calling.`) });
    else {
      const numbers = (routing.emergency_numbers as unknown as EmergencyNumber[]) ?? [];
      const usages = new Set(
        (await s.selectFrom('tenant_objects').select('object_key').where('object_type', '=', 'pstn_usage').where('removed_at', 'is', null).execute()).map((u) => u.object_key),
      );
      const name = `Policy ${routing.name}`;
      if (!numbers.length) out.push({ sheet: 'emergency-calling', rowId: routing.id, upn: '', displayName: name, issue: issue('blocking', 'No emergency numbers', `${routing.name} has no emergency numbers, so no call would be treated as an emergency call.`) });
      const missing = [...new Set(numbers.map((n) => n.pstn_usage))].filter((u) => !u || !usages.has(u));
      if (missing.length)
        out.push({
          sheet: 'emergency-calling',
          rowId: routing.id,
          upn: '',
          displayName: name,
          issue: issue(
            'blocking',
            'PSTN usage not in Teams',
            missing.includes('')
              ? `${routing.name} has no PSTN usage chosen. Choose the one whose voice route carries emergency calls; Voxshift doesn't create PSTN usages.`
              : `${routing.name} routes by "${missing.join('", "')}", which isn't a PSTN usage in Teams (as of the last Discovery sync). Voxshift doesn't create PSTN usages or voice routes.`,
          ),
        });
    }
    if (d.e911.counts.internal_subnets === 0)
      out.push({ sheet: 'e911', rowId: siteId, upn: '', displayName: 'Internal subnets', issue: { code: 'e911_value', severity: 'warning', label: 'No internal subnets', detail: "A Direct Routing site with no internal subnets linked to places won't give Teams clients a dynamic location; emergency calls fall back to each number's own location." } });
  }
  return out;
}

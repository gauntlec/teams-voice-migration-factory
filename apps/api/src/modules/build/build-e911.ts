import type { tenantDb } from '@tvmf/db';
import {
  bssidProblems,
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
  sameCivicAddress,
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
  const [extra, rows, places, live, counts] = await Promise.all([
    s.selectFrom('discovery_site_addresses').select(['id', 'label', 'address', 'latitude', 'longitude']).where('site_id', '=', siteId).orderBy('sort_order').execute(),
    s.selectFrom('build_e911_addresses').selectAll().where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_locations').select(['id', 'name', 'address_id']).where('site_id', '=', siteId).orderBy('sort_order').orderBy('name').execute(),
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
  return { site, extra, rows, places, liveAddresses, liveLocations, e911 };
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
    const candidates = row ? d.liveAddresses.filter((l) => sameCivicAddress(fields, l.fields)) : [];
    const picked = liveLink !== 'auto' && liveLink !== 'new' ? d.liveAddresses.find((l) => l.id === liveLink) : undefined;
    let state: E911BuildAddress['match']['state'];
    let live: LiveCivicAddress | undefined;
    if (!row) state = 'not_split';
    else if (picked) [state, live] = ['in_teams', picked];
    else if (liveLink === 'new' || candidates.length === 0) state = 'will_be_created';
    else if (candidates.length === 1) [state, live] = ['in_teams', candidates[0]];
    else state = 'choose';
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
          const m = liveHere.find((l) => samePlaceName(l.name, p.name));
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
  return out;
}

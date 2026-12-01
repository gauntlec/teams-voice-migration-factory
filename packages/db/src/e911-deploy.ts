import {
  civicAddressLink,
  countryToIso,
  e911AddressMissing,
  e911IsOn,
  E911_ADDRESS_FIELDS,
  liveCivicAddressFrom,
  liveLisLocationFrom,
  planCivicAddress,
  planEmergencyCallingPolicy,
  planEmergencyCallRoutingPolicy,
  planLisLocation,
  samePlaceName,
  civicAddressVar,
  bssidProblems,
  chassisIdProblems,
  e911EffectiveRequested,
  e911PlaceRef,
  internalSubnetProblems,
  ipv4NetworkId,
  normalizeMac,
  planNetworkIdentifier,
  planTrustedIp,
  trustedIpProblems,
  type E911ValueProblem,
  type CmdletInvocation,
  type DiscoverySiteOverview,
  type E911AddressFields,
  type EmergencyNumber,
  type LiveCivicAddress,
} from '@tvmf/shared';
import { sql } from 'kysely';
import type { Scoped } from './live-state';

/*
 * E911 chunk C3 (docs/E911-LOCATIONS.md, sections 4 and 6): what a deployment does for emergency calling at a site, and where each
 * number's emergency location is in Teams. Used by the worker and the What-If preview, so both plan the same thing.
 */

/** A number as its digits, for matching however it was written. */
const numKey = (v: string | null | undefined) => String(v ?? '').replace(/\D/g, '');

const isDirectRouting = (overview: unknown) => {
  const m = (overview as DiscoverySiteOverview | null)?.licensingModel;
  return m === 'DirectRouting' || m === 'Mixed';
};

const fieldsOf = (row: Record<string, unknown>): E911AddressFields =>
  Object.fromEntries(E911_ADDRESS_FIELDS.map((f) => [f, String(row[f] ?? '')])) as E911AddressFields;

/** One of a site's addresses: Site Data's, Design & Build's split, and which civic address in Teams it is. */
export interface E911DeployAddress {
  /** discovery_site_addresses.id, or null for the main address */
  addressId: string | null;
  label: string;
  buildId: string | null;
  fields: E911AddressFields;
  latitude: number | null;
  longitude: number | null;
  link: ReturnType<typeof civicAddressLink>;
  /** what a deployment created, read back (build_e911_addresses) */
  createdId: string | null;
  createdDefaultLocationId: string | null;
}

/** Everything about a site's emergency calling that planning needs, read once. Null when the site isn't there; `on` false while E911 is off. */
export async function loadE911Deploy(s: Scoped, siteId: string) {
  const site = await s.selectFrom('discovery_sites').selectAll().where('id', '=', siteId).executeTakeFirst();
  if (!site) return null;
  const on = e911IsOn(site.e911_enabled, site.country);
  const [extra, rows, places, created, live] = await Promise.all([
    s.selectFrom('discovery_site_addresses').select(['id', 'label', 'address', 'latitude', 'longitude']).where('site_id', '=', siteId).orderBy('sort_order').execute(),
    s.selectFrom('build_e911_addresses').selectAll().where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_locations').select(['id', 'name', 'address_id']).where('site_id', '=', siteId).orderBy('sort_order').orderBy('name').execute(),
    s.selectFrom('build_e911_places').select(['place_id', 'live_location_id']).where('site_id', '=', siteId).execute(),
    s.selectFrom('tenant_objects').select(['object_type', 'data']).where('object_type', 'in', ['civic_address', 'emergency_location']).where('removed_at', 'is', null).execute(),
  ]);
  const liveAddresses = live.filter((o) => o.object_type === 'civic_address').map((o) => liveCivicAddressFrom(o.data as Record<string, unknown>));
  const liveLocations = live.filter((o) => o.object_type === 'emergency_location').map((o) => liveLisLocationFrom(o.data as Record<string, unknown>));
  const sources = [
    { addressId: null as string | null, label: 'Main address', text: (site.address ?? '').trim(), latitude: site.latitude, longitude: site.longitude },
    ...extra.map((a) => ({ addressId: a.id as string | null, label: a.label?.trim() || 'Additional address', text: a.address.trim(), latitude: a.latitude, longitude: a.longitude })),
  ].filter((a) => a.text);
  const addresses: E911DeployAddress[] = sources.map((src) => {
    const row = rows.find((r) => (r.address_id ?? null) === src.addressId);
    const fields = row ? fieldsOf(row as unknown as Record<string, unknown>) : fieldsOf({});
    const createdId = row?.live_civic_address_id ?? null;
    return {
      addressId: src.addressId,
      label: src.label,
      buildId: row?.id ?? null,
      fields,
      latitude: src.latitude == null ? null : Number(src.latitude),
      longitude: src.longitude == null ? null : Number(src.longitude),
      link: civicAddressLink({ split: !!row, fields, liveLink: row?.live_link ?? 'auto', createdId }, liveAddresses),
      createdId,
      createdDefaultLocationId: row?.live_default_location_id ?? null,
    };
  });
  return { site, on, addresses, places, created: new Map(created.map((c) => [c.place_id, c.live_location_id])), liveAddresses, liveLocations };
}

export type E911DeploySite = NonNullable<Awaited<ReturnType<typeof loadE911Deploy>>>;

/** Something the emergency step leaves out, and why: it goes on the run as "Not deployed". */
export interface E911NotDeployed {
  objectType: string;
  id: string;
  name: string;
  reason: string;
}

/** The place's live LocationId, when it's in Teams: one the deployment created, or one of the same name in its address. */
function placeLiveId(d: E911DeploySite, place: { id: string; name: string; address_id: string | null }, civicId: string | null): string | null {
  const created = d.created.get(place.id);
  if (created) return created;
  if (!civicId) return null;
  return d.liveLocations.find((l) => l.civicAddressId === civicId && l.name && samePlaceName(l.name, place.name))?.id ?? null;
}

/**
 * Steps 0 to 2 of section 6 for one site: the site's emergency calling policy, its country's routing policy (Direct Routing),
 * each address that isn't in Teams, and each place that isn't. Nothing while E911 is off.
 */
export async function planE911SiteCalls(
  s: Scoped,
  siteId: string,
): Promise<{ calls: CmdletInvocation[]; notDeployed: E911NotDeployed[]; befores: (Record<string, unknown> | undefined)[] }> {
  const d = await loadE911Deploy(s, siteId);
  const calls: CmdletInvocation[] = [];
  const notDeployed: E911NotDeployed[] = [];
  if (!d || !d.on) return { calls, notDeployed, befores: [] };

  const policy = await s.selectFrom('build_emergency_calling_policies').selectAll().where('site_id', '=', siteId).executeTakeFirst();
  if (policy) {
    const live = await s.selectFrom('tenant_policies').select('data').where('policy_type', '=', 'TeamsEmergencyCallingPolicy').where('removed_at', 'is', null).where('name', '=', policy.name).executeTakeFirst();
    calls.push(...planEmergencyCallingPolicy({ ...policy, notification_group: policy.notification_group ?? [] }, live?.data as Record<string, unknown> | undefined));
  }
  const country = countryToIso(d.site.country);
  if (country && isDirectRouting(d.site.overview)) {
    const routing = await s.selectFrom('build_emergency_call_routing_policies').selectAll().where('country', '=', country).executeTakeFirst();
    if (routing) {
      const numbers = (routing.emergency_numbers as unknown as EmergencyNumber[]) ?? [];
      const usages = new Set((await s.selectFrom('tenant_objects').select('object_key').where('object_type', '=', 'pstn_usage').where('removed_at', 'is', null).execute()).map((u) => u.object_key));
      const missing = numbers.filter((n) => !n.pstn_usage || !usages.has(n.pstn_usage));
      if (!numbers.length || missing.length) {
        notDeployed.push({ objectType: 'emergency_call_routing_policy', id: routing.id, name: routing.name, reason: !numbers.length ? 'It has no emergency numbers.' : 'Its PSTN usage is not in Teams (Voxshift does not create PSTN usages).' });
      } else {
        const live = await s.selectFrom('tenant_policies').select('data').where('policy_type', '=', 'TeamsEmergencyCallRoutingPolicy').where('removed_at', 'is', null).where('name', '=', routing.name).executeTakeFirst();
        calls.push(...planEmergencyCallRoutingPolicy({ ...routing, emergency_numbers: numbers }, live?.data as Record<string, unknown> | undefined));
      }
    }
  }

  for (const a of d.addresses) {
    const placesHere = d.places.filter((p) => (p.address_id ?? null) === a.addressId);
    let civic: string | { $var: string; prop: string } | null = null;
    if (a.link.state === 'in_teams') civic = a.link.live!.id;
    else if (a.link.state === 'created') civic = a.createdId;
    else if (a.link.state === 'will_be_created') {
      const missing = e911AddressMissing(a.fields, a.latitude, a.longitude);
      if (missing.length) {
        notDeployed.push({ objectType: 'civic_address', id: a.buildId!, name: a.label, reason: `It is missing ${missing.join(', ')}.` });
      } else {
        calls.push(planCivicAddress({ id: a.buildId!, fields: a.fields, latitude: a.latitude, longitude: a.longitude, description: `${d.site.sitecode} ${a.label}`.trim() }));
        civic = { $var: civicAddressVar(a.buildId!), prop: 'CivicAddressId' };
      }
    } else if (a.link.state === 'choose') {
      notDeployed.push({ objectType: 'civic_address', id: a.buildId!, name: a.label, reason: 'Several civic addresses in Teams match it: choose which one on Design & Build > Emergency locations.' });
    } else {
      notDeployed.push({ objectType: 'civic_address', id: d.site.id, name: a.label, reason: "It hasn't been split into the fields Teams needs yet (Design & Build > Emergency locations)." });
    }
    for (const p of placesHere) {
      const liveCivicId = typeof civic === 'string' ? civic : null;
      if (placeLiveId(d, p, liveCivicId)) continue;
      if (!civic) {
        notDeployed.push({ objectType: 'lis_location', id: p.id, name: p.name, reason: `Its address (${a.label}) isn't in Teams and isn't being created.` });
        continue;
      }
      calls.push(planLisLocation(p, civic));
    }
  }
  const befores: (Record<string, unknown> | undefined)[] = calls.map(() => undefined);
  await planNetworkSteps(s, d, calls, befores, notDeployed);
  return { calls, notDeployed, befores };
}

/**
 * Section 6 step 3 (C4): each internal subnet, Wi-Fi access point, switch and port mapped to its place, and each trusted IP added,
 * as collected in Site Data. Only for a place whose address Discovery reads as validated (section 4.5); a value that won't deploy
 * as typed is left out with the reason. What each identifier pointed at before is recorded for rollback.
 */
async function planNetworkSteps(
  s: Scoped,
  d: E911DeploySite,
  calls: CmdletInvocation[],
  befores: (Record<string, unknown> | undefined)[],
  notDeployed: E911NotDeployed[],
) {
  const siteId = d.site.id;
  const asked = e911EffectiveRequested(d.site.e911_requested, (d.site.overview as DiscoverySiteOverview | null)?.licensingModel);
  const [subnets, aps, switches, ports, ips, live] = await Promise.all([
    asked.internal_subnets === 'not_asked'
      ? Promise.resolve([])
      : s.selectFrom('discovery_network').select(['id', 'subnet', 'mask', 'address_id', 'place_id']).where('site_id', '=', siteId).where('scope', '=', 'internal').execute(),
    s.selectFrom('discovery_wireless_access_points').select(['id', 'bssid', 'description', 'address_id', 'place_id']).where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_switches').select(['id', 'chassis_id', 'description', 'address_id', 'place_id']).where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_switch_ports').select(['id', 'switch_id', 'port_id', 'description', 'address_id', 'place_id']).where('site_id', '=', siteId).execute(),
    s.selectFrom('discovery_trusted_ips').select(['id', 'ip_address', 'mask', 'description']).where('site_id', '=', siteId).execute(),
    s
      .selectFrom('tenant_objects')
      .select(['object_type', 'object_key', 'data'])
      .where('object_type', 'in', ['lis_subnet', 'lis_wireless_access_point', 'lis_switch', 'lis_port', 'trusted_ip'])
      .where('removed_at', 'is', null)
      .execute(),
  ]);
  const liveOf = (type: string, key: string) => {
    const hit = live.find((l) => l.object_type === type && l.object_key.toLowerCase() === key.toLowerCase());
    return hit ? (hit.data as Record<string, unknown>) : undefined;
  };
  const liveLoc = (data: Record<string, unknown> | undefined) => (data ? String(data.LocationId ?? data.locationId ?? '') || null : null);
  const resolve = e911NumberLocationResolver(d);
  const describe = (text: string | null | undefined, fallback: string) => (text ?? '').trim() || `${d.site.sitecode} ${fallback}`.trim();

  /** Plans one identifier: left out with the reason, or Set- to its place with what it pointed at before. */
  const one = (
    objectType: 'lis_subnet' | 'lis_wireless_access_point' | 'lis_switch' | 'lis_port',
    row: { id: string; address_id: string | null; place_id: string | null },
    name: string,
    identify: Record<string, string>,
    liveKey: string,
    description: string,
    problems: E911ValueProblem[],
  ) => {
    const blocking = problems.find((p) => p.severity === 'blocking');
    if (blocking) {
      notDeployed.push({ objectType, id: row.id, name, reason: `${blocking.label}: ${blocking.detail}` });
      return;
    }
    const where = resolve(e911PlaceRef(row));
    if (!where.locationId) {
      notDeployed.push({ objectType, id: row.id, name, reason: where.waiting ?? 'It has no emergency location.' });
      return;
    }
    const prev = liveLoc(liveOf(objectType, liveKey));
    for (const call of planNetworkIdentifier(objectType, row.id, identify, where.locationId, description, prev)) {
      calls.push(call);
      befores.push({ source: 'discovery_snapshot', locationId: prev });
    }
  };

  for (const r of subnets) {
    const problems = internalSubnetProblems(r.subnet, r.mask);
    const id = r.mask != null ? (ipv4NetworkId(r.subnet, r.mask) ?? r.subnet.trim()) : r.subnet.trim();
    one('lis_subnet', r, `Subnet ${r.subnet}${r.mask != null ? `/${r.mask}` : ''}`, { Subnet: id }, id, describe(null, `subnet ${id}`), problems);
  }
  for (const r of aps) {
    const bssid = normalizeMac(r.bssid);
    one('lis_wireless_access_point', r, `Wi-Fi access point ${r.bssid}`, { BSSID: bssid }, bssid, describe(r.description, 'Wi-Fi access point'), bssidProblems(r.bssid));
  }
  const chassisOf = new Map(switches.map((x) => [x.id, normalizeMac(x.chassis_id)]));
  for (const r of switches) {
    const chassis = chassisOf.get(r.id)!;
    one('lis_switch', r, `Switch ${r.chassis_id}`, { ChassisID: chassis }, chassis, describe(r.description, 'switch'), chassisIdProblems(r.chassis_id));
  }
  for (const r of ports) {
    const chassis = chassisOf.get(r.switch_id);
    if (!chassis) continue;
    const parent = switches.find((x) => x.id === r.switch_id)!;
    one('lis_port', r, `Port ${r.port_id}`, { ChassisID: chassis, PortID: r.port_id.trim() }, `${chassis}|${r.port_id.trim()}`, describe(r.description, `port ${r.port_id}`), chassisIdProblems(parent.chassis_id));
  }
  for (const r of ips) {
    const blocking = trustedIpProblems(r.ip_address, r.mask).find((p) => p.severity === 'blocking');
    if (blocking) {
      notDeployed.push({ objectType: 'trusted_ip', id: r.id, name: `Trusted IP ${r.ip_address}`, reason: `${blocking.label}: ${blocking.detail}` });
      continue;
    }
    for (const call of planTrustedIp(r.id, r.ip_address, r.mask, describe(r.description, 'trusted IP'), !!liveOf('trusted_ip', r.ip_address.trim()))) {
      calls.push(call);
      befores.push({ source: 'discovery_snapshot', existed: false });
    }
  }
}

/** Where a row's number is for emergency calls in Teams, or why it can't be set yet. */
export interface E911NumberLocation {
  locationId: string | null;
  /** set when the row has a place but it can't be given to the number yet (section 4.5) */
  waiting?: string;
}

/**
 * Turns a row's Emergency location (emergency_place) into a Teams LocationId (section 6, step 4). Only for an address Discovery
 * reads as validated (section 4.5, the validation gate); otherwise `waiting` says why. Null while E911 is off: the number's location
 * is left as it is.
 */
export function e911NumberLocationResolver(d: E911DeploySite | null): (place: string | null | undefined) => E911NumberLocation {
  if (!d || !d.on) return () => ({ locationId: null });
  const validated = (live: LiveCivicAddress | null) => !!live && live.validationStatus.toLowerCase() === 'validated';
  const gate = (a: E911DeployAddress | undefined, locationId: string | null): E911NumberLocation => {
    if (!a) return { locationId: null, waiting: 'Its address is no longer on the site.' };
    if (a.link.state === 'created') return { locationId: null, waiting: `${a.label} was created in Teams and is waiting to be validated there (Teams admin center > Locations > Emergency addresses), then for the next Discovery sync.` };
    if (a.link.state !== 'in_teams') return { locationId: null, waiting: `${a.label} isn't in Teams yet.` };
    if (!validated(a.link.live)) return { locationId: null, waiting: `${a.label} isn't validated in Teams yet (Teams admin center > Locations > Emergency addresses).` };
    if (!locationId) return { locationId: null, waiting: 'The place isn\'t in Teams yet; the next deployment creates it.' };
    return { locationId };
  };
  const byAddress = (addressId: string | null) => d.addresses.find((a) => a.addressId === addressId);
  return (place) => {
    if (place === 'none') return { locationId: null };
    if (place == null || place === 'main') {
      const a = byAddress(null);
      return gate(a, a?.link.live?.defaultLocationId || a?.createdDefaultLocationId || null);
    }
    if (place.startsWith('address:')) {
      const a = byAddress(place.slice('address:'.length));
      return gate(a, a?.link.live?.defaultLocationId || a?.createdDefaultLocationId || null);
    }
    if (place.startsWith('live:')) {
      const id = place.slice('live:'.length);
      const loc = d.liveLocations.find((l) => l.id === id);
      const addr = d.liveAddresses.find((x) => x.id === loc?.civicAddressId || x.defaultLocationId === id);
      if (!addr) return { locationId: null, waiting: `The Teams location ${id} isn't in the last Discovery sync.` };
      return validated(addr) ? { locationId: id } : { locationId: null, waiting: 'Its address isn\'t validated in Teams yet.' };
    }
    const p = d.places.find((x) => x.id === place);
    if (!p) return { locationId: null, waiting: 'The place chosen is no longer on the site.' };
    const a = byAddress(p.address_id ?? null);
    return gate(a, placeLiveId(d, p, a?.link.live?.id ?? null));
  };
}

/** The LocationId Discovery last read on each number (Get-CsPhoneNumberAssignment), by number. */
export async function liveNumberLocations(s: Scoped, numbers: (string | null | undefined)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(numbers.filter((n): n is string => !!n))];
  const out = new Map<string, string>();
  if (!wanted.length) return out;
  const keys = new Set(wanted.map((n) => numKey(n)));
  // Teams keys numbers as typed (usually +E.164); look both ways up rather than read every number in the tenant.
  const variants = [...new Set(wanted.flatMap((n) => [n, n.startsWith('+') ? n.slice(1) : `+${n}`]))];
  const rows = await s
    .selectFrom('tenant_objects')
    .select(['object_key', 'data'])
    .where('object_type', '=', 'phone_number')
    .where('removed_at', 'is', null)
    .where('object_key', 'in', variants)
    .execute();
  for (const r of rows) {
    const k = numKey(r.object_key);
    const loc = (r.data as Record<string, unknown>)?.LocationId;
    if (keys.has(k) && loc) out.set(k, String(loc));
  }
  return out;
}

/**
 * For each row with a number at a site: the LocationId its number should have (null = leave it) and the one it has now. What the
 * user, common area phone and resource account planners need for step 4. Empty while E911 is off for the site.
 */
export async function e911RowLocations(
  s: Scoped,
  siteId: string,
  rows: { id: string; emergency_place: string | null; number: string | null }[],
): Promise<Map<string, { emergency_location_id: string | null; live_location_id: string | null }>> {
  const out = new Map<string, { emergency_location_id: string | null; live_location_id: string | null }>();
  const withNumber = rows.filter((r) => r.number);
  if (!withNumber.length) return out;
  const d = await loadE911Deploy(s, siteId);
  if (!d || !d.on) return out;
  const resolve = e911NumberLocationResolver(d);
  const live = await liveNumberLocations(s, withNumber.map((r) => r.number));
  for (const r of withNumber) out.set(r.id, { emergency_location_id: resolve(r.emergency_place).locationId, live_location_id: live.get(numKey(r.number)) ?? null });
  return out;
}

/**
 * Planned policies (E911 C2) become the live ones once Discovery finds them (section 3, "Planned policies"): every user and common
 * area phone given `planned:<kind>:<id>` is moved to the tenant_policies row of the same type and name. Run after each sync.
 * Returns how many rows moved.
 */
export async function promotePlannedPolicies(s: Scoped): Promise<number> {
  const KINDS = [
    { kind: 'emergency_calling', key: 'emergency_calling_policy', table: 'build_emergency_calling_policies', type: 'TeamsEmergencyCallingPolicy' },
    { kind: 'emergency_call_routing', key: 'emergency_call_routing_policy', table: 'build_emergency_call_routing_policies', type: 'TeamsEmergencyCallRoutingPolicy' },
    { kind: 'shared_calling', key: 'shared_calling_policy', table: 'build_shared_calling_policies', type: 'TeamsSharedCallingRoutingPolicy' },
  ] as const;
  let moved = 0;
  for (const k of KINDS) {
    const [planned, live] = await Promise.all([
      s.selectFrom(k.table).select(['id', 'name']).execute(),
      s.selectFrom('tenant_policies').select(['id', 'name']).where('policy_type', '=', k.type).where('removed_at', 'is', null).execute(),
    ]);
    const liveByName = new Map(live.map((l) => [l.name.toLowerCase(), l]));
    for (const p of planned) {
      const hit = liveByName.get(p.name.toLowerCase());
      if (!hit) continue;
      const from = `planned:${k.kind}:${p.id}`;
      for (const table of ['build_users', 'build_caps'] as const) {
        const res = await s
          .updateTable(table)
          .set({
            policy_ids: sql`policy_ids || jsonb_build_object(${k.key}::text, ${hit.id}::text)`,
            policies: sql`coalesce(policies, '{}'::jsonb) || jsonb_build_object(${k.key}::text, ${hit.name}::text)`,
          } as never)
          .where(sql<boolean>`policy_ids->>${k.key} = ${from}`)
          .executeTakeFirst();
        moved += Number(res.numUpdatedRows ?? 0);
      }
    }
  }
  return moved;
}
